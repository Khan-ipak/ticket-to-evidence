import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { investigate } from '../src/investigate.js';
import { findCases, runCase } from '../src/eval.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n');
const rules = (inv: ReturnType<typeof investigate>) => inv.findings.map((f) => f.rule);

test('every example case passes its expected.json', () => {
  const cases = findCases(join(ROOT, 'examples'));
  assert.ok(cases.length >= 5);
  for (const c of cases) {
    const r = runCase(c);
    assert.ok(r.pass, `${r.name}: chain=${r.chain.join('→')} missing=${r.missingRules} unexplained=${r.unexplained}`);
  }
});

test('stuck pending: a 202 that later completes is NOT stuck', () => {
  const inv = investigate({
    ticketText: 'money did not arrive 2026-01-10 10:00',
    logs: [
      {
        name: 'backend',
        content: jl([
          { ts: '2026-01-10T10:00:00Z', msg: 'request received', requestId: 'r1', method: 'POST', path: '/v1/transfers', amount: 10 },
          { ts: '2026-01-10T10:00:01Z', msg: 'accepted', requestId: 'r1', transferId: 'T1', state: 'PENDING', status: 202 },
          { ts: '2026-01-10T10:00:40Z', msg: 'credited', transferId: 'T1', state: 'COMPLETED' },
        ]),
      },
    ],
  });
  assert.ok(!rules(inv).includes('operation_stuck_pending'));
  assert.ok(!rules(inv).includes('duplicate_operation'));
});

test('stuck pending without a final status says so (no invented reversal)', () => {
  const inv = investigate({
    ticketText: 'деньги не пришли 10.01.2026 10:00',
    logs: [
      {
        name: 'backend',
        content: jl([
          { ts: '2026-01-10T10:00:00Z', msg: 'request received', requestId: 'r1', method: 'POST', path: '/v1/transfers', amount: 10 },
          { ts: '2026-01-10T10:00:01Z', msg: 'accepted', requestId: 'r1', transferId: 'T1', state: 'PENDING', status: 202 },
        ]),
      },
    ],
  });
  const f = inv.findings.find((x) => x.rule === 'operation_stuck_pending')!;
  assert.match(f.title, /stuck/);
  assert.equal(f.facts?.reversed, 0);
});

test('two different customers paying the same endpoint are not a duplicate', () => {
  const inv = investigate({
    ticketText: 'charged twice 2026-01-10 10:00',
    logs: [
      {
        name: 'backend',
        content: jl([
          { ts: '2026-01-10T10:00:00Z', msg: 'request received', requestId: 'a', method: 'POST', path: '/v1/payments', userId: 'u1', amount: 5 },
          { ts: '2026-01-10T10:00:01Z', msg: 'done', requestId: 'a', paymentId: 'P1', state: 'COMPLETED' },
          { ts: '2026-01-10T10:00:20Z', msg: 'request received', requestId: 'b', method: 'POST', path: '/v1/payments', userId: 'u2', amount: 5 },
          { ts: '2026-01-10T10:00:21Z', msg: 'done', requestId: 'b', paymentId: 'P2', state: 'COMPLETED' },
        ]),
      },
    ],
  });
  assert.ok(!rules(inv).includes('duplicate_operation'));
});

test('decline codes: approvals (00) are ignored; 91 is a system-side problem', () => {
  const ok = investigate({ ticketText: 'error 2026-01-10 10:00', logs: [{ name: 'processing', content: '2026-01-10T10:00:00Z INFO authorize rrn=1 APPROVED rc=00' }] });
  assert.ok(!rules(ok).includes('business_decline'));
  const sys = investigate({ ticketText: 'error 2026-01-10 10:00', logs: [{ name: 'processing', content: '2026-01-10T10:00:00Z WARN authorize rrn=1 DECLINED rc=91' }] });
  const f = sys.findings.find((x) => x.rule === 'business_decline')!;
  assert.equal(f.severity, 'medium');
  assert.equal(f.facts?.customerSide, 0);
});

test('SMS delivered in time is not flagged', () => {
  const inv = investigate({
    ticketText: 'sms code problem 2026-01-10 10:00',
    logs: [
      { name: 'backend', content: jl([{ ts: '2026-01-10T10:00:00Z', msg: 'otp generated', otpId: 'o1', ttlSec: 120 }]) },
      {
        name: 'sms-gateway',
        content: jl([
          { ts: '2026-01-10T10:00:00.300Z', msg: 'sms submitted to provider', otpId: 'o1', messageId: 'm1' },
          { ts: '2026-01-10T10:00:04Z', msg: 'delivery report', messageId: 'm1', dlr: 'DELIVERED' },
        ]),
      },
    ],
  });
  assert.ok(!rules(inv).includes('sms_delivery_delay'));
});

test('401 on OTP verification is not reported as an expired session', () => {
  const inv = investigate({
    ticketText: 'code expired 2026-01-10 10:00',
    logs: [{ name: 'backend', content: jl([{ ts: '2026-01-10T10:00:00Z', msg: 'otp verify failed: OTP expired', path: '/api/v1/auth/otp/verify', status: 401 }]) }],
  });
  assert.ok(!rules(inv).includes('auth_expired'));
  assert.ok(rules(inv).includes('otp_problem'));
});

test('ticket phrases: money not arrived (ru / uz / en)', () => {
  for (const t of ['Получатель не получил деньги', 'Где деньги? Прошло два часа', 'Pul hali ham kelmadi', "The money hasn't arrived yet"]) {
    const inv = investigate({ ticketText: t, logs: [{ name: 'backend', content: '{"ts":"2026-01-10T10:00:00Z","msg":"ok"}' }] });
    assert.ok(inv.ticket.symptoms.includes('money_not_arrived'), t);
  }
});
