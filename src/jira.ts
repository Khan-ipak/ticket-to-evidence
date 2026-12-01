/**
 * Creates the Jira issue from an evidence pack.
 *
 * Safety rules:
 *  - Nothing is sent without explicit confirmation (`confirm: true`).
 *  - Credentials only come from the environment, never from CLI arguments:
 *      Jira Cloud:      JIRA_EMAIL + JIRA_API_TOKEN   (Basic auth)
 *      Server / DC:     JIRA_TOKEN                    (Personal Access Token, Bearer)
 *  - Only the already-redacted pack is uploaded.
 *
 * Uses REST API v2 (wiki-markup description), which both Cloud and Server/DC accept.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export interface JiraCreateOptions {
  packDir: string;
  url: string;
  projectKey?: string;
  issueType?: string;
  /** Attach report.html + evidence.json (default true). */
  attach?: boolean;
  /** Must be true, or only a preview is returned. */
  confirm: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface JiraPreview {
  project: string;
  issueType: string;
  summary: string;
  priority?: string;
  labels: string[];
  descriptionHead: string;
  attachments: string[];
  endpoint: string;
  auth: 'basic' | 'bearer' | 'missing';
}

export interface JiraCreateResult {
  created: boolean;
  preview: JiraPreview;
  key?: string;
  browseUrl?: string;
  attached?: string[];
  warnings: string[];
}

type Payload = { fields: Record<string, any> };

function loadPayload(packDir: string, projectKey?: string, issueType?: string): Payload {
  const p = join(packDir, 'jira-issue.json');
  if (!existsSync(p)) throw new Error(`No jira-issue.json in ${packDir}. Run "t2e investigate" first (format must include "jira").`);
  const payload = JSON.parse(readFileSync(p, 'utf8')) as Payload;
  if (projectKey) payload.fields.project = { key: projectKey };
  if (issueType) payload.fields.issuetype = { name: issueType };
  if (!payload.fields.project?.key || payload.fields.project.key === 'PROJ') {
    throw new Error('Jira project key is not set. Pass --project KEY (or --jira-project when investigating).');
  }
  return payload;
}

function authHeader(env: NodeJS.ProcessEnv): { header?: string; kind: JiraPreview['auth'] } {
  if (env.JIRA_EMAIL && env.JIRA_API_TOKEN) {
    return { header: `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64')}`, kind: 'basic' };
  }
  if (env.JIRA_TOKEN) return { header: `Bearer ${env.JIRA_TOKEN}`, kind: 'bearer' };
  return { kind: 'missing' };
}

function baseUrl(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
    throw new Error('Jira URL must use https (credentials would be sent in clear text).');
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

export function previewJira(opts: Omit<JiraCreateOptions, 'confirm'>): JiraPreview {
  const payload = loadPayload(opts.packDir, opts.projectKey, opts.issueType);
  const f = payload.fields;
  const attachments = opts.attach === false ? [] : ['report.html', 'evidence.json'].filter((n) => existsSync(join(opts.packDir, n)));
  return {
    project: f.project.key,
    issueType: f.issuetype?.name ?? 'Bug',
    summary: f.summary,
    priority: f.priority?.name,
    labels: f.labels ?? [],
    descriptionHead: String(f.description ?? '').split('\n').slice(0, 6).join('\n'),
    attachments,
    endpoint: `${baseUrl(opts.url)}/rest/api/2/issue`,
    auth: authHeader(opts.env ?? process.env).kind,
  };
}

async function jiraError(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const j = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> };
    return [...(j.errorMessages ?? []), ...Object.entries(j.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join('; ') || text.slice(0, 300);
  } catch {
    return `${res.status} ${text.slice(0, 300)}`;
  }
}

export async function createJiraIssue(opts: JiraCreateOptions): Promise<JiraCreateResult> {
  const preview = previewJira(opts);
  const warnings: string[] = [];
  if (!opts.confirm) return { created: false, preview, warnings };

  const env = opts.env ?? process.env;
  const auth = authHeader(env);
  if (!auth.header) {
    throw new Error('No Jira credentials in the environment. Set JIRA_EMAIL + JIRA_API_TOKEN (Cloud) or JIRA_TOKEN (Server/DC).');
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const base = baseUrl(opts.url);
  const headers = { Authorization: auth.header, 'Content-Type': 'application/json', Accept: 'application/json' };
  const payload = loadPayload(opts.packDir, opts.projectKey, opts.issueType);

  let res = await doFetch(`${base}/rest/api/2/issue`, { method: 'POST', headers, body: JSON.stringify(payload) });
  if (res.status === 400) {
    // Many Jira projects hide or rename the priority field; retry once without it.
    const msg = await jiraError(res);
    if (/priority/i.test(msg) && payload.fields.priority) {
      delete payload.fields.priority;
      warnings.push(`Priority was not accepted by this project (${msg}); created without it.`);
      res = await doFetch(`${base}/rest/api/2/issue`, { method: 'POST', headers, body: JSON.stringify(payload) });
    } else {
      throw new Error(`Jira rejected the issue: ${msg}`);
    }
  }
  if (res.status === 401 || res.status === 403) throw new Error(`Jira refused the credentials (${res.status}). Check the token and that you can create issues in ${preview.project}.`);
  if (!res.ok) throw new Error(`Jira error: ${await jiraError(res)}`);
  const created = (await res.json()) as { key: string };

  const attached: string[] = [];
  for (const name of preview.attachments) {
    const form = new FormData();
    form.append('file', new Blob([readFileSync(join(opts.packDir, name))]), basename(name));
    const r = await doFetch(`${base}/rest/api/2/issue/${created.key}/attachments`, {
      method: 'POST',
      headers: { Authorization: auth.header, 'X-Atlassian-Token': 'no-check', Accept: 'application/json' },
      body: form,
    });
    if (r.ok) attached.push(name);
    else warnings.push(`Could not attach ${name}: ${await jiraError(r)}`);
  }

  return { created: true, preview, key: created.key, browseUrl: `${base}/browse/${created.key}`, attached, warnings };
}

export function formatPreview(p: JiraPreview): string {
  return [
    `Jira:        ${p.endpoint}`,
    `Project:     ${p.project}   Type: ${p.issueType}${p.priority ? `   Priority: ${p.priority}` : ''}`,
    `Summary:     ${p.summary}`,
    `Labels:      ${p.labels.join(', ') || '—'}`,
    `Attachments: ${p.attachments.join(', ') || '—'}`,
    `Auth:        ${p.auth === 'basic' ? 'JIRA_EMAIL + JIRA_API_TOKEN' : p.auth === 'bearer' ? 'JIRA_TOKEN' : 'MISSING (set JIRA_EMAIL+JIRA_API_TOKEN or JIRA_TOKEN)'}`,
    '',
    p.descriptionHead,
    '…',
  ].join('\n');
}
