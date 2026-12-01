import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, luhnValid } from '../src/redact.js';
import { parseTicket } from '../src/ticket.js';
import { parseLog, detectFormat, inferLane } from '../src/sources/parse.js';
import { parseTzOffset, wallToUtc } from '../src/time.js';

test('luhn', () => {
  assert.equal(luhnValid('8600123456789012'), true);
  assert.equal(luhnValid('8600123456789013'), false);
});

test('redacts card numbers only when Luhn-valid', () => {
  const r = redact('pan 8600 1234 5678 9012, json "8600123456789012", not a card 1234567890123');
  assert.match(r.text, /8600 \*\*\*\* \*\*\*\* 9012/);
  assert.doesNotMatch(r.text, /8600123456789012|8600 1234 5678 9012/);
  assert.match(r.text, /1234567890123/);
});

test('does not mangle ids that contain long digit runs', () => {
  const r = redact('transferId=TR-20261128-001876 rrn=633209871 ts=2026-11-28T09:02:03.611Z');
  assert.equal(r.count, 0);
});

test('redacts phones, emails, JWTs, bearer tokens and secrets', () => {
  const r = redact(
    'tel +998 90 123 45 67 mail b.azizov@example.com Authorization: Bearer abcdefghijklmnop jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl otp=482913 "cvv":"123"',
  );
  assert.doesNotMatch(r.text, /123 45 67|azizov|abcdefghijklmnop|482913|eyJzdWIi/);
  assert.match(r.text, /otp=\[REDACTED\]/);
  assert.match(r.text, /"cvv":"\[REDACTED\]"/);
});

test('timezone helpers', () => {
  assert.equal(parseTzOffset('+05:00'), 300);
  assert.equal(parseTzOffset('-0330'), -210);
  assert.equal(parseTzOffset('Z'), 0);
  assert.equal(new Date(wallToUtc(2026, 11, 28, 14, 2, 0, 0, 300)).toISOString(), '2026-11-28T09:02:00.000Z');
});

test('parses a Russian ticket: id, earliest time, amount, symptoms, device, steps', () => {
  const t = parseTicket(
    `# SUP-1: Двойное списание
Обращение принято 28.11.2026 15:10
28.11.2026 около 14:02 перевёл 1 500 000 сум, приложение крутило загрузку, показало ошибку. С карты списали дважды.
Samsung Galaxy A54, версия приложения 4.12.0
Шаги:
1. Открыть переводы
2. Нажать «Перевести»`,
    { tzOffsetMin: 300 },
  );
  assert.equal(t.id, 'SUP-1');
  assert.equal(new Date(t.incidentAt!).toISOString(), '2026-11-28T09:02:00.000Z');
  assert.deepEqual(t.amounts, [1500000]);
  assert.equal(t.currency, 'UZS');
  assert.equal(t.appVersion, '4.12.0');
  assert.equal(t.device, 'Samsung Galaxy A54');
  assert.equal(t.platform, 'android');
  for (const s of ['double_charge', 'hang', 'error_shown'] as const) assert.ok(t.symptoms.includes(s), s);
  assert.deepEqual(t.steps, ['Открыть переводы', 'Нажать «Перевести»']);
});

test('parses Uzbek and English symptoms', () => {
  const uz = parseTicket('Pul ikki marta yechildi, ilova qotib qoldi', { tzOffsetMin: 0 });
  assert.ok(uz.symptoms.includes('double_charge'));
  assert.ok(uz.symptoms.includes('hang'));
  const en = parseTicket('I was logged out and the money never arrived. 2026-03-01 10:15', { tzOffsetMin: 0 });
  assert.ok(en.symptoms.includes('logout'));
  assert.ok(en.symptoms.includes('money_not_arrived'));
  assert.equal(new Date(en.incidentAt!).toISOString(), '2026-03-01T10:15:00.000Z');
});

test('detects formats and lanes', () => {
  assert.equal(detectFormat('{"ts":1}\n{"ts":2}'), 'jsonl');
  assert.equal(detectFormat('11-28 14:01:42.118  8121  8121 I Tag: hi'), 'logcat');
  assert.equal(detectFormat('2026-11-28T09:02:03Z INFO x'), 'text');
  assert.equal(inferLane('logcat'), 'client');
  assert.equal(inferLane('processing'), 'upstream');
  assert.equal(inferLane('transfer-api'), 'server');
});

test('logcat: applies device timezone and extracts OkHttp fields', () => {
  const log = [
    '11-28 14:02:03.405  8121  8160 I okhttp.OkHttpClient: --> POST https://api.x/api/v2/transfers/p2p',
    '11-28 14:02:03.405  8121  8160 I okhttp.OkHttpClient: X-Request-Id: req-1',
    '11-28 14:02:33.419  8121  8160 I okhttp.OkHttpClient: <-- HTTP FAILED: java.net.SocketTimeoutException: timeout',
    '11-28 14:02:43.731  8121  8162 I okhttp.OkHttpClient: <-- 200 OK https://api.x/api/v2/transfers/p2p (1849ms)',
  ].join('\n');
  const { events } = parseLog(log, { name: 'logcat', lane: 'client', tzOffsetMin: 300, year: 2026 });
  assert.equal(new Date(events[0]!.ts).toISOString(), '2026-11-28T09:02:03.405Z');
  assert.equal(events[0]!.fields.method, 'POST');
  assert.equal(events[0]!.fields.path, '/api/v2/transfers/p2p');
  assert.equal(events[0]!.fields.direction, 'request');
  assert.equal(events[1]!.fields.requestId, 'req-1');
  assert.equal(events[2]!.fields.error, 'SocketTimeoutException');
  assert.equal(events[3]!.fields.status, '200');
  assert.equal(events[3]!.fields.latencyMs, '1849');
});

test('jsonl: canonical fields, business state vs http status', () => {
  const { events } = parseLog(
    '{"ts":"2026-11-28T09:02:36.601Z","msg":"transfer completed","request_id":"r1","transfer_id":"T1","status":"COMPLETED","duration_ms":12}\n{"@timestamp":"2026-11-28T09:02:36.700Z","message":"sent","status":499,"latency":"3.2s"}',
    { name: 'backend', lane: 'server', tzOffsetMin: 0, year: 2026 },
  );
  assert.equal(events[0]!.fields.requestId, 'r1');
  assert.equal(events[0]!.fields.operationId, 'T1');
  assert.equal(events[0]!.fields.state, 'COMPLETED');
  assert.equal(events[0]!.fields.status, undefined);
  assert.equal(events[1]!.fields.status, '499');
  assert.equal(events[1]!.fields.latencyMs, '3200');
});
