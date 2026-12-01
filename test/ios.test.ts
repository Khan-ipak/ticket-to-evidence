import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLog, detectFormat } from '../src/sources/parse.js';
import { ipsToText } from '../src/sources/ios.js';
import { investigate } from '../src/investigate.js';
import { renderMarkdown } from '../src/report/markdown.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EX = join(ROOT, 'examples/stuck-transfer');
const FX = join(ROOT, 'test/fixtures');
const read = (p: string) => readFileSync(p, 'utf8');
const opts = { name: 'ios', lane: 'client' as const, tzOffsetMin: 0, year: 2026 };

test('detects iOS formats', () => {
  assert.equal(detectFormat(read(join(EX, 'ios.log'))), 'ios');
  assert.equal(detectFormat(read(join(FX, 'crash.ips'))), 'ios-crash');
  assert.equal(detectFormat(read(join(FX, 'crash.txt'))), 'ios-crash');
  assert.equal(detectFormat(read(join(FX, 'ios.ndjson'))), 'jsonl');
});

test('unified log styles: default, syslog/Xcode, compact', () => {
  const lines = [
    '2026-11-28 14:02:03.405311+0500 0x2f1c     Default     0x0                  812    0    DemoBank: (CFNetwork) [com.apple.CFNetwork:Default] Task <X>.<1> finished with error [-1001] Error Domain=NSURLErrorDomain Code=-1001 "The request timed out."',
    '2026-11-28 14:02:03.405311+0500 DemoBank[812:12345] → POST https://api.x/api/v2/transfers/p2p requestId=r1',
    '2026-11-28 14:02:03.405 Er DemoBank[812:2f1c] [uz.demobank:transfer] transfer failed',
  ].join('\n');
  const { events, format } = parseLog(lines, { ...opts, tzOffsetMin: 300 });
  assert.equal(format, 'ios');
  assert.equal(events.length, 3);
  for (const e of events) assert.equal(new Date(e.ts).toISOString(), '2026-11-28T09:02:03.405Z');
  const [a, b, c] = events;
  assert.equal(a!.fields.error, 'NSURLErrorTimedOut');
  assert.equal(a!.fields.process, 'DemoBank');
  assert.equal(b!.fields.method, 'POST');
  assert.equal(b!.fields.path, '/api/v2/transfers/p2p');
  assert.equal(b!.fields.direction, 'request');
  assert.equal(c!.level, 'error');
  assert.equal(c!.tag, 'uz.demobank:transfer');
});

test('ndjson from `log show --style ndjson`', () => {
  const { events } = parseLog(read(join(FX, 'ios.ndjson')), opts);
  assert.equal(new Date(events[0]!.ts).toISOString(), '2026-03-03T04:00:00.100Z');
  assert.equal(events[0]!.fields.path, '/api/v1/login');
  assert.equal(events[1]!.level, 'error');
  assert.equal(events[1]!.fields.error, 'NSURLErrorServerCertificateUntrusted');
});

test('stuck-transfer with an iOS client log gives the same causal chain as with logcat', () => {
  const ticketText = read(join(EX, 'ticket.md'));
  const backend = [
    { name: 'backend', path: join(EX, 'backend.jsonl') },
    { name: 'processing', path: join(EX, 'processing.log') },
  ];
  const android = investigate({ ticketText, deviceTz: '+05:00', logs: [{ name: 'logcat', path: join(EX, 'logcat.txt') }, ...backend] });
  const ios = investigate({ ticketText, deviceTz: '+05:00', logs: [{ name: 'ios', path: join(EX, 'ios.log') }, ...backend] });
  assert.deepEqual(ios.rootCause.chain, android.rootCause.chain);
  assert.deepEqual(ios.unexplained, []);
  const dup = ios.findings.find((f) => f.rule === 'duplicate_operation')!;
  assert.ok(dup.evidence.some((e) => e.eventId.startsWith('ios:') && /Retry/.test(e.note)), 'cites the iOS retry tap');
  const md = renderMarkdown(ios);
  assert.ok(!md.includes('8600123456789012') && !md.includes('998901234567'), 'PII redacted');
});

test('.ips JSON crash: uncaught exception name and first app frame', () => {
  const text = ipsToText(read(join(FX, 'crash.ips')));
  assert.match(text, /Exception Type:\s+EXC_CRASH \(SIGABRT\)/);
  const inv = investigate({ ticketText: 'app crashes on the cards screen 01.03.2026 10:15', deviceTz: '+05:00', logs: [{ name: 'crash', path: join(FX, 'crash.ips'), lane: 'client' }] });
  const crash = inv.findings.find((f) => f.rule === 'app_crash')!;
  assert.equal(crash.facts?.exception, 'NSRangeException');
  assert.match(crash.summary, /CardsViewController\.tableView\(_:cellForRowAt:\)/);
  assert.deepEqual(inv.unexplained, []);
});

test('text crash report: EXC_BAD_ACCESS and app frame (skips libobjc/UIKit)', () => {
  const inv = investigate({ ticketText: 'closes itself when I confirm payment 02.03.2026 18:40', deviceTz: '+05:00', logs: [{ name: 'report', path: join(FX, 'crash.txt') }] }); // lane inferred from content
  const crash = inv.findings.find((f) => f.rule === 'app_crash')!;
  assert.equal(crash.facts?.exception, 'EXC_BAD_ACCESS (SIGSEGV)');
  assert.match(crash.summary, /PaymentConfirmViewModel\.confirm\(\)/);
});

test('iOS certificate error is detected as a TLS failure', () => {
  const inv = investigate({ ticketText: "can't log in 2026-03-03 09:00", deviceTz: '+05:00', logs: [{ name: 'ios', path: join(FX, 'ios.ndjson'), lane: 'client' }] });
  assert.ok(inv.findings.some((f) => f.rule === 'tls_failure'));
});
