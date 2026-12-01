import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { investigate } from '../src/investigate.js';
import { writeEvidencePack } from '../src/write.js';
import { createJiraIssue, previewJira } from '../src/jira.js';
import { handleRpc } from '../src/mcp.js';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EX = join(ROOT, 'examples/stuck-transfer');
const CLI = join(ROOT, 'dist/src/cli.js');

interface Req {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}
let server: Server;
let base = '';
let requests: Req[] = [];
let rejectPriority = false;
let unauthorized = false;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.setEncoding('latin1');
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      res.setHeader('Content-Type', 'application/json');
      if (unauthorized) return void res.writeHead(401).end('{"errorMessages":["Unauthorized"]}');
      if (req.url === '/rest/api/2/issue') {
        const p = JSON.parse(body);
        if (rejectPriority && p.fields.priority) return void res.writeHead(400).end('{"errors":{"priority":"Field \'priority\' cannot be set."}}');
        return void res.writeHead(201).end('{"id":"10001","key":"MOB-42"}');
      }
      if (req.url === '/rest/api/2/issue/MOB-42/attachments') return void res.writeHead(200).end('[{"id":"1"}]');
      res.writeHead(404).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
after(() => server.close());

function pack(): string {
  const dir = mkdtempSync(join(tmpdir(), 't2e-jira-'));
  const inv = investigate({
    ticketText: readFileSync(join(EX, 'ticket.md'), 'utf8'),
    deviceTz: '+05:00',
    logs: [
      { name: 'logcat', path: join(EX, 'logcat.txt') },
      { name: 'backend', path: join(EX, 'backend.jsonl') },
      { name: 'processing', path: join(EX, 'processing.log') },
    ],
  });
  writeEvidencePack(inv, dir, undefined, { projectKey: 'MOB' });
  return dir;
}
const reset = () => {
  requests = [];
  rejectPriority = false;
  unauthorized = false;
};
const cloudEnv = { JIRA_EMAIL: 'qa@example.com', JIRA_API_TOKEN: 'tok-123' };

test('preview only: without confirm nothing is sent', async () => {
  reset();
  const res = await createJiraIssue({ packDir: pack(), url: base, confirm: false, env: cloudEnv });
  assert.equal(res.created, false);
  assert.equal(res.preview.project, 'MOB');
  assert.equal(res.preview.priority, 'Highest');
  assert.equal(res.preview.auth, 'basic');
  assert.deepEqual(res.preview.attachments, ['report.html', 'evidence.json']);
  assert.equal(requests.length, 0);
});

test('Cloud: Basic auth, creates the issue, attaches the report; no PII in the payload', async () => {
  reset();
  const res = await createJiraIssue({ packDir: pack(), url: base + '/', confirm: true, env: cloudEnv });
  assert.equal(res.key, 'MOB-42');
  assert.equal(res.browseUrl, `${base}/browse/MOB-42`);
  assert.deepEqual(res.attached, ['report.html', 'evidence.json']);
  const [create, a1] = requests;
  assert.equal(create!.headers.authorization, 'Basic ' + Buffer.from('qa@example.com:tok-123').toString('base64'));
  const payload = JSON.parse(create!.body);
  assert.equal(payload.fields.project.key, 'MOB');
  assert.match(payload.fields.summary, /SUP-48213/);
  assert.ok(!create!.body.includes('8600123456789012') && !create!.body.includes('998901234567'));
  assert.equal(a1!.headers['x-atlassian-token'], 'no-check');
  assert.match(String(a1!.headers['content-type']), /multipart\/form-data/);
});

test('Server/DC: Bearer PAT; project override', async () => {
  reset();
  await createJiraIssue({ packDir: pack(), url: base, projectKey: 'SUP', attach: false, confirm: true, env: { JIRA_TOKEN: 'pat-9' } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.headers.authorization, 'Bearer pat-9');
  assert.equal(JSON.parse(requests[0]!.body).fields.project.key, 'SUP');
});

test('priority not allowed in the project → retried once without it, with a warning', async () => {
  reset();
  rejectPriority = true;
  const res = await createJiraIssue({ packDir: pack(), url: base, attach: false, confirm: true, env: cloudEnv });
  assert.equal(res.key, 'MOB-42');
  assert.equal(requests.length, 2);
  assert.match(res.warnings[0]!, /Priority/);
});

test('errors: bad credentials, missing credentials, plain http to a remote host', async () => {
  reset();
  unauthorized = true;
  await assert.rejects(createJiraIssue({ packDir: pack(), url: base, confirm: true, env: cloudEnv }), /refused the credentials/);
  reset();
  await assert.rejects(createJiraIssue({ packDir: pack(), url: base, confirm: true, env: {} }), /No Jira credentials/);
  assert.equal(requests.length, 0);
  assert.throws(() => previewJira({ packDir: pack(), url: 'http://jira.example.com', env: cloudEnv }), /must use https/);
});

test('CLI: refuses without a terminal unless --yes; --dry-run; never accepts tokens as flags', async () => {
  reset();
  const dir = pack();
  const env = { ...process.env, ...cloudEnv, NO_COLOR: '1' };
  await assert.rejects(run(process.execPath, [CLI, 'jira', '--pack', dir, '--url', base], { env }), /no terminal to confirm/);
  const dry = await run(process.execPath, [CLI, 'jira', '--pack', dir, '--url', base, '--dry-run'], { env });
  assert.match(dry.stdout, /Dry run: nothing was sent/);
  await assert.rejects(run(process.execPath, [CLI, 'jira', '--pack', dir, '--url', base, '--token', 'x'], { env }), /Do not pass --token/);
  assert.equal(requests.length, 0);
  const ok = await run(process.execPath, [CLI, 'jira', '--pack', dir, '--url', base, '--yes'], { env });
  assert.match(ok.stdout, /created MOB-42/);
});

test('MCP create_jira_issue: confirm=false returns a preview and sends nothing', async () => {
  reset();
  const r = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_jira_issue', arguments: { pack_dir: pack(), url: base, confirm: false } } })) as any;
  assert.match(r.result.content[0].text, /PREVIEW ONLY/);
  assert.equal(requests.length, 0);
});
