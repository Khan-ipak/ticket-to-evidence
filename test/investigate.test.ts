import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { investigate } from '../src/investigate.js';
import { renderJira } from '../src/report/jira.js';
import { renderMarkdown } from '../src/report/markdown.js';
import { renderHtml } from '../src/report/html.js';
import { handleRpc } from '../src/mcp.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EX = join(ROOT, 'examples/stuck-transfer');
const demoLogs = () => [
  { name: 'logcat', path: join(EX, 'logcat.txt') },
  { name: 'backend', path: join(EX, 'backend.jsonl') },
  { name: 'processing', path: join(EX, 'processing.log') },
];
const demo = (lang: 'en' | 'ru' = 'en') => investigate({ ticketText: readFileSync(join(EX, 'ticket.md'), 'utf8'), logs: demoLogs(), deviceTz: '+05:00', lang });

test('demo: finds the full causal chain with evidence', () => {
  const inv = demo();
  assert.deepEqual(inv.rootCause.chain, ['slow_dependency', 'client_timeout_server_success', 'duplicate_operation']);
  assert.ok(inv.rootCause.confidence >= 0.85);
  assert.deepEqual(inv.unexplained, []);

  const dup = inv.findings.find((f) => f.rule === 'duplicate_operation')!;
  assert.equal(dup.severity, 'critical');
  assert.equal(dup.facts?.duplicateOp, 'TR-20261128-001877');
  const ids = dup.evidence.map((e) => e.eventId);
  assert.ok(ids.includes('backend:13'), 'cites the skipped duplicate check');
  assert.ok(ids.includes('logcat:19'), 'cites the retry tap');

  const to = inv.findings.find((f) => f.rule === 'client_timeout_server_success')!;
  assert.equal(to.facts?.requestId, 'req-7f3a2c');

  // Every cited event is present in the timeline (reports can resolve it).
  const tl = new Set(inv.timeline.map((e) => e.id));
  for (const f of inv.findings) for (const e of f.evidence) assert.ok(tl.has(e.eventId), e.eventId);
});

test('demo: no PII leaks into any output', () => {
  const inv = demo();
  const all = [JSON.stringify(inv), renderMarkdown(inv), renderHtml(inv), JSON.stringify(renderJira(inv))].join('\n');
  for (const secret of ['8600123456789012', '8600 1234 5678 9012', '998901234567', '90 123 45 67', 'b.azizov', 'eyJzdWIi']) {
    assert.ok(!all.includes(secret), `leaked: ${secret}`);
  }
  assert.ok(inv.redactions > 5);
});

test('russian report', () => {
  const md = renderMarkdown(demo('ru'));
  assert.match(md, /Цепочка причин/);
  assert.match(md, /исполнена дважды/);
  assert.match(md, /```mermaid/);
});

test('jira payload', () => {
  const j = renderJira(demo(), { projectKey: 'MOB' }) as { fields: Record<string, any> };
  assert.equal(j.fields.project.key, 'MOB');
  assert.equal(j.fields.priority.name, 'Highest');
  assert.ok(j.fields.labels.includes('duplicate-operation'));
  assert.match(j.fields.description, /h2\./);
});

const backend = (lines: object[]) => lines.map((l) => JSON.stringify(l)).join('\n');

test('idempotency working (same operation returned twice) is NOT a duplicate', () => {
  const inv = investigate({
    ticketText: 'Charged twice? 2026-01-10 10:00',
    logs: [
      {
        name: 'backend',
        content: backend([
          { ts: '2026-01-10T10:00:00Z', msg: 'request received', requestId: 'a', method: 'POST', path: '/v1/payments', idempotencyKey: 'k1', amount: 5 },
          { ts: '2026-01-10T10:00:01Z', msg: 'payment completed', requestId: 'a', paymentId: 'P1', state: 'COMPLETED' },
          { ts: '2026-01-10T10:00:20Z', msg: 'request received', requestId: 'b', method: 'POST', path: '/v1/payments', idempotencyKey: 'k1', amount: 5 },
          { ts: '2026-01-10T10:00:20.1Z', msg: 'idempotent replay', requestId: 'b', paymentId: 'P1', state: 'COMPLETED' },
        ]),
      },
    ],
  });
  assert.equal(inv.findings.find((f) => f.rule === 'duplicate_operation'), undefined);
  assert.deepEqual(inv.unexplained, ['double_charge'], 'honestly reports the unexplained symptom');
});

test('new idempotency key on every retry is a duplicate with a specific cause', () => {
  const inv = investigate({
    ticketText: 'double charge 2026-01-10 10:00',
    logs: [
      {
        name: 'backend',
        content: backend([
          { ts: '2026-01-10T10:00:00Z', msg: 'request received', requestId: 'a', method: 'POST', path: '/v1/payments', idempotencyKey: 'k1', amount: 5 },
          { ts: '2026-01-10T10:00:01Z', msg: 'done', requestId: 'a', paymentId: 'P1', state: 'COMPLETED' },
          { ts: '2026-01-10T10:00:20Z', msg: 'request received', requestId: 'b', method: 'POST', path: '/v1/payments', idempotencyKey: 'k2', amount: 5 },
          { ts: '2026-01-10T10:00:21Z', msg: 'done', requestId: 'b', paymentId: 'P2', state: 'COMPLETED' },
        ]),
      },
    ],
  });
  const dup = inv.findings.find((f) => f.rule === 'duplicate_operation');
  assert.ok(dup);
  assert.match(dup.summary, /new idempotency key on every retry/);
});

test('android crash: exception and first app frame', () => {
  const log = [
    '03-01 10:15:00.000  100  100 E AndroidRuntime: FATAL EXCEPTION: main',
    '03-01 10:15:00.001  100  100 E AndroidRuntime: Process: com.bank.app, PID: 100',
    '03-01 10:15:00.002  100  100 E AndroidRuntime: java.lang.NullPointerException: Attempt to invoke virtual method on a null object reference',
    '03-01 10:15:00.003  100  100 E AndroidRuntime: \tat android.view.View.performClick(View.java:7448)',
    '03-01 10:15:00.004  100  100 E AndroidRuntime: \tat com.bank.app.profile.ProfileActivity.onCreate(ProfileActivity.kt:42)',
  ].join('\n');
  const inv = investigate({ ticketText: 'app crashes 01.03.2026 10:15', logs: [{ name: 'logcat', content: log }], year: 2026 });
  const crash = inv.findings.find((f) => f.rule === 'app_crash')!;
  assert.match(crash.title, /NullPointerException/);
  assert.match(crash.summary, /ProfileActivity\.onCreate/);
  assert.deepEqual(inv.unexplained, []);
});

test('TLS pinning failure and wrong timezone are both surfaced', () => {
  const inv = investigate({
    ticketText: "can't log in 2026-01-10 15:00",
    deviceTz: '+05:00',
    logs: [
      { name: 'logcat', content: '01-10 15:00:01.000  1  1 E OkHttp: javax.net.ssl.SSLPeerUnverifiedException: Certificate pinning failure!' },
    ],
  });
  assert.ok(inv.findings.some((f) => f.rule === 'tls_failure'));
  assert.deepEqual(inv.unexplained, []);

  const skew = investigate({
    ticketText: 'error 2026-01-10 15:00',
    deviceTz: '+00:00', // wrong on purpose: device is really +05:00
    logs: [
      { name: 'logcat', content: '01-10 15:00:00.000  1  1 I OkHttp: --> POST https://x/api/pay requestId=r9' },
      { name: 'backend', content: '{"ts":"2026-01-10T10:00:00.200Z","msg":"request received","requestId":"r9"}' },
    ],
    windowMs: 24 * 3600_000,
  });
  const f = skew.findings.find((x) => x.rule === 'clock_skew');
  assert.ok(f);
  assert.match(f.summary, /5 h timezone/);
});

test('no evidence → honest "not found" instead of a made-up cause', () => {
  const inv = investigate({ ticketText: 'app is slow 2026-01-10 10:00', logs: [{ name: 'backend', content: '{"ts":"2026-01-10T10:00:00Z","msg":"ok","status":200,"latencyMs":40}' }] });
  assert.equal(inv.rootCause.chain.length, 0);
  assert.match(inv.rootCause.narrative, /No evidence-backed cause/);
  assert.deepEqual(inv.unexplained, ['slow']);
});

test('MCP: initialize, tools/list, tools/call', async () => {
  const init = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })) as any;
  assert.equal(init.result.serverInfo.name, 'ticket-to-evidence');
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = (await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as any;
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ['investigate_ticket', 'create_jira_issue', 'redact_text']);
  const call = (await handleRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'investigate_ticket', arguments: { ticket_path: join(EX, 'ticket.md'), tz: '+05:00', logs: demoLogs() } },
  })) as any;
  assert.match(call.result.content[0].text, /executed twice/);
  const bad = (await handleRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } })) as any;
  assert.equal(bad.result.isError, true);
  const unknown = (await handleRpc({ jsonrpc: '2.0', id: 5, method: 'nope' })) as any;
  assert.equal(unknown.error.code, -32601);
});

test('CLI end-to-end writes the evidence pack', () => {
  const out = mkdtempSync(join(tmpdir(), 't2e-'));
  execFileSync(process.execPath, [join(ROOT, 'dist/src/cli.js'), 'demo', '--out', out], { env: { ...process.env, NO_COLOR: '1' } });
  assert.deepEqual(readdirSync(out).sort(), ['evidence.json', 'jira-issue.json', 'report.html', 'report.md', 'repro.md', 'repro.sh']);
  assert.match(readFileSync(join(out, 'repro.sh'), 'utf8'), /toxiproxy-cli toxic add -t latency/);
});
