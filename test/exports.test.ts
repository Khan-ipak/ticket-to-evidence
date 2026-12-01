import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLog, detectFormat } from '../src/sources/parse.js';
import { parseCsv } from '../src/sources/exports.js';
import { investigate } from '../src/investigate.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EX = join(ROOT, 'examples/stuck-transfer');
const read = (p: string) => readFileSync(p, 'utf8');
const opts = { name: 'backend', lane: 'server' as const, tzOffsetMin: 0, year: 2026 };
const backendLines = read(join(EX, 'backend.jsonl')).trim().split('\n');
const backendObjs = backendLines.map((l) => JSON.parse(l) as Record<string, unknown>);

const ticketText = read(join(EX, 'ticket.md'));
const chainWith = (backendContent: string) =>
  investigate({
    ticketText,
    deviceTz: '+05:00',
    logs: [
      { name: 'logcat', path: join(EX, 'logcat.txt') },
      { name: 'backend', content: backendContent },
      { name: 'processing', path: join(EX, 'processing.log') },
    ],
  });
const reference = chainWith(read(join(EX, 'backend.jsonl')));

test('Elasticsearch _search response gives the same chain as the JSONL file', () => {
  const es = { took: 5, hits: { total: { value: backendObjs.length }, hits: backendObjs.map((o, i) => ({ _index: 'logs-transfer', _id: String(i), _source: o })) } };
  const content = JSON.stringify(es, null, 2);
  assert.equal(detectFormat(content), 'es-search');
  const inv = chainWith(content);
  assert.deepEqual(inv.rootCause.chain, reference.rootCause.chain);
  // Citations point to the hit number.
  const dup = inv.findings.find((f) => f.rule === 'duplicate_operation')!;
  assert.ok(dup.evidence.some((e) => e.eventId === 'backend:13'));
});

test('ECS fields: @timestamp, log.level, http.response.status_code, event.duration (ns), trace.id', () => {
  const es = {
    hits: {
      hits: [
        {
          _source: {
            '@timestamp': '2026-11-28T09:02:36.604Z',
            log: { level: 'WARN' },
            message: 'response not delivered: client closed request',
            service: { name: 'transfer-api' },
            http: { request: { method: 'POST' }, response: { status_code: 499 } },
            url: { path: '/api/v2/transfers/p2p' },
            event: { duration: 32993000000 },
            trace: { id: 'abc123' },
            labels: { requestId: 'req-7f3a2c' },
          },
        },
      ],
    },
  };
  const { events } = parseLog(JSON.stringify(es), opts);
  const e = events[0]!;
  assert.equal(e.level, 'warn');
  assert.equal(e.tag, 'transfer-api');
  assert.equal(e.fields.status, '499');
  assert.equal(e.fields.method, 'POST');
  assert.equal(e.fields.path, '/api/v2/transfers/p2p');
  assert.equal(e.fields.latencyMs, '32993');
  assert.equal(e.fields.traceId, 'abc123');
  assert.equal(e.fields.requestId, 'req-7f3a2c');
});

test('OpenSearch/ES _msearch wrapper and plain JSON arrays', () => {
  const msearch = { responses: [{ hits: { hits: backendObjs.slice(0, 2).map((o) => ({ _source: o })) } }] };
  assert.equal(parseLog(JSON.stringify(msearch), opts).events.length, 2);
  const arr = JSON.stringify(backendObjs.slice(0, 3));
  assert.equal(detectFormat(arr), 'json-array');
  assert.equal(parseLog(arr, opts).events.length, 3);
});

test('Loki query_range: JSON lines and logfmt lines, nanosecond timestamps, labels', () => {
  const ns = (iso: string) => String(Date.parse(iso)) + '000000';
  const loki = {
    status: 'success',
    data: {
      resultType: 'streams',
      result: [
        { stream: { app: 'transfer-api', level: 'info' }, values: backendObjs.map((o) => [ns(String(o.ts)), JSON.stringify(o)]).reverse() },
      ],
    },
  };
  const content = JSON.stringify(loki);
  assert.equal(detectFormat(content), 'loki');
  const inv = chainWith(content);
  assert.deepEqual(inv.rootCause.chain, reference.rootCause.chain);

  const logfmt = {
    status: 'success',
    data: { resultType: 'streams', result: [{ stream: { app: 'gw', level: 'error' }, values: [[ns('2026-11-28T09:02:36.000Z'), 'method=POST path=/api/v2/transfers/p2p status=504 duration_ms=30001 msg="upstream timeout"']] }] },
  };
  const e = parseLog(JSON.stringify(logfmt), opts).events[0]!;
  assert.equal(new Date(e.ts).toISOString(), '2026-11-28T09:02:36.000Z');
  assert.equal(e.level, 'error');
  assert.equal(e.tag, 'gw');
  assert.equal(e.fields.status, '504');
  assert.equal(e.fields.latencyMs, '30001');
});

test('logcli --output=jsonl records', () => {
  const content = backendObjs
    .slice(0, 3)
    .map((o) => JSON.stringify({ labels: { app: 'transfer-api' }, line: JSON.stringify(o), timestamp: String(o.ts).replace('Z', '000000Z') }))
    .join('\n');
  const { events, format } = parseLog(content, opts);
  assert.equal(format, 'jsonl');
  assert.equal(events.length, 3);
  assert.equal(events[0]!.fields.requestId, 'req-a01b77');
  assert.equal(events[0]!.message, 'request received');
});

test('Kibana Discover CSV export (browser-timezone dates, quoted cells)', () => {
  const csv = [
    '"@timestamp","log.level",message,requestId,"http.response.status_code",path',
    '"Nov 28, 2026 @ 14:02:36.604",warn,"response not delivered: client closed request, see ""gw""",req-7f3a2c,499,/api/v2/transfers/p2p',
    '"Nov 28, 2026 @ 14:02:43.511",info,"response sent",req-91bc0e,200,/api/v2/transfers/p2p',
  ].join('\n');
  assert.equal(detectFormat(csv), 'csv');
  const { events } = parseLog(csv, { ...opts, tzOffsetMin: 300 });
  assert.equal(events.length, 2);
  assert.equal(new Date(events[0]!.ts).toISOString(), '2026-11-28T09:02:36.604Z');
  assert.equal(events[0]!.level, 'warn');
  assert.match(events[0]!.message, /see "gw"/);
  assert.equal(events[0]!.fields.status, '499');
  assert.equal(events[0]!.id, 'backend:1');
});

test('CSV parser edge cases', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x\ny","q""z"\n'), [
    ['a', 'b'],
    ['x\ny', 'q"z'],
  ]);
});
