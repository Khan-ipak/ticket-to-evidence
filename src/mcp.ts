/**
 * Minimal, dependency-free MCP server over stdio (newline-delimited JSON-RPC 2.0).
 * Lets Claude Code, Cursor, Codex and other MCP clients run investigations.
 *
 *   claude mcp add t2e -- npx -y ticket-to-evidence mcp
 */
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { investigate, VERSION } from './investigate.js';
import { renderMarkdown } from './report/markdown.js';
import { writeEvidencePack } from './write.js';
import { redact } from './redact.js';
import { parseDuration } from './time.js';
import { createJiraIssue, formatPreview } from './jira.js';
import type { Lane, Lang } from './types.js';

interface RpcRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'investigate_ticket',
    description:
      'Investigate a customer support ticket against log files (Android logcat, backend JSON logs, upstream/processing logs). ' +
      'Correlates events across client/server/upstream, detects known failure patterns (client timeout while server succeeded, duplicate money operations without idempotency, slow dependencies, crashes, ANR, auth expiry, TLS pinning, 5xx, network loss, OTP), ' +
      'builds an evidence-backed root-cause chain where every claim cites a log line (source:line), redacts PII, and returns a markdown report. ' +
      'Optionally writes an evidence pack (report.md, report.html, evidence.json, jira-issue.json, repro.sh).',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_text: { type: 'string', description: 'Ticket text as written by the customer/agent. Either this or ticket_path.' },
        ticket_path: { type: 'string', description: 'Path to a ticket file.' },
        logs: {
          type: 'array',
          description: 'Log files. Lane is inferred from the name (logcat/app → client, gateway/processing/psp → upstream, else server) unless given.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              lane: { type: 'string', enum: ['client', 'server', 'upstream'] },
            },
            required: ['name', 'path'],
          },
        },
        tz: { type: 'string', description: 'Timezone of the ticket and of zone-less logs such as logcat, e.g. +05:00. Default +00:00.' },
        at: { type: 'string', description: 'Override incident time (ISO 8601 with offset).' },
        window: { type: 'string', description: 'Half-width of the analysis window, e.g. 15m (default).' },
        lang: { type: 'string', enum: ['en', 'ru'], description: 'Report language.' },
        out_dir: { type: 'string', description: 'If set, write the full evidence pack to this directory.' },
        jira_project: { type: 'string', description: 'Jira project key for jira-issue.json.' },
        mask: { type: 'array', items: { type: 'string' }, description: 'Extra words to mask in the output (customer names, addresses).' },
      },
      required: ['logs'],
    },
  },
  {
    name: 'create_jira_issue',
    description:
      'Create a Jira issue from an evidence pack written by investigate_ticket (out_dir). ' +
      'ALWAYS call it first with confirm=false to get a preview, show the preview to the user, and only call again with confirm=true after the user explicitly approves. ' +
      'Credentials are read from the server environment (JIRA_EMAIL+JIRA_API_TOKEN for Cloud, JIRA_TOKEN for Server/DC).',
    inputSchema: {
      type: 'object',
      properties: {
        pack_dir: { type: 'string', description: 'Evidence pack directory containing jira-issue.json.' },
        url: { type: 'string', description: 'Jira base URL, e.g. https://company.atlassian.net' },
        project: { type: 'string', description: 'Project key override.' },
        confirm: { type: 'boolean', description: 'false → preview only. true → create (only after the user approved the preview).' },
      },
      required: ['pack_dir', 'url', 'confirm'],
    },
  },
  {
    name: 'redact_text',
    description: 'Mask card numbers (Luhn-checked), phones, emails, JWTs, bearer tokens and secrets (password/otp/cvv/api keys) in text before sharing it.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, mask: { type: 'array', items: { type: 'string' } } }, required: ['text'] },
  },
];

async function callTool(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  if (name === 'create_jira_issue') {
    const opts = { packDir: String(args.pack_dir ?? ''), url: String(args.url ?? ''), projectKey: typeof args.project === 'string' ? args.project : undefined };
    const res = await createJiraIssue({ ...opts, confirm: args.confirm === true });
    if (!res.created) {
      return { content: [{ type: 'text', text: `PREVIEW ONLY — nothing was sent.\n\n${formatPreview(res.preview)}\n\nShow this to the user. Call again with confirm=true only after they explicitly approve.` }] };
    }
    return { content: [{ type: 'text', text: `Created ${res.key}: ${res.browseUrl}${res.attached?.length ? `\nAttached: ${res.attached.join(', ')}` : ''}${res.warnings.length ? `\nWarnings: ${res.warnings.join('; ')}` : ''}` }] };
  }
  if (name === 'redact_text') {
    const r = redact(String(args.text ?? ''), { terms: Array.isArray(args.mask) ? args.mask.map(String) : undefined });
    return { content: [{ type: 'text', text: r.text }] };
  }
  if (name === 'investigate_ticket') {
    const ticketText = typeof args.ticket_text === 'string' ? args.ticket_text : typeof args.ticket_path === 'string' ? readFileSync(args.ticket_path, 'utf8') : '';
    const logs = (Array.isArray(args.logs) ? args.logs : []) as Array<{ name: string; path: string; lane?: Lane }>;
    if (!logs.length) throw new Error('logs[] is required');
    const at = typeof args.at === 'string' ? Date.parse(args.at) : undefined;
    const inv = investigate({
      ticketText,
      logs: logs.map((l) => ({ name: l.name, path: l.path, lane: l.lane })),
      deviceTz: typeof args.tz === 'string' ? args.tz : undefined,
      incidentAt: at !== undefined && !Number.isNaN(at) ? at : undefined,
      windowMs: typeof args.window === 'string' ? parseDuration(args.window) : undefined,
      lang: (args.lang === 'ru' ? 'ru' : 'en') as Lang,
      mask: Array.isArray(args.mask) ? args.mask.map(String) : undefined,
    });
    let text = renderMarkdown(inv);
    if (typeof args.out_dir === 'string') {
      const files = writeEvidencePack(inv, args.out_dir, undefined, { projectKey: typeof args.jira_project === 'string' ? args.jira_project : undefined });
      text += `\n\nFiles written:\n${files.map((f) => `- ${f}`).join('\n')}\n`;
    }
    return { content: [{ type: 'text', text }] };
  }
  throw new Error(`Unknown tool: ${name}`);
}

export async function handleRpc(req: RpcRequest): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: req.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: req.id ?? null, error: { code, message } });
  const isNotification = req.id === undefined || req.id === null;

  switch (req.method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ticket-to-evidence', version: VERSION },
        instructions:
          'Use investigate_ticket when a user shares a support ticket/complaint and log files. Every finding cites log lines as source:line; quote those ids when you explain the cause. Never paste raw logs back to the user without redact_text.',
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = String(req.params?.name ?? '');
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return reply(await callTool(name, args));
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
      }
    }
    default:
      if (isNotification) return null;
      return fail(-32601, `Method not found: ${req.method}`);
  }
}

export function startMcpServer(): Promise<void> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let req: RpcRequest;
      try {
        req = JSON.parse(line) as RpcRequest;
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        return;
      }
      void handleRpc(req).then((res) => {
        if (res) process.stdout.write(JSON.stringify(res) + '\n');
      });
    });
    rl.on('close', () => resolve());
  });
}
