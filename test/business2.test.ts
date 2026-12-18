import { test } from 'node:test';
import assert from 'node:assert/strict';
import { investigate } from '../src/investigate.js';

const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n');
const run = (ticketText: string, logs: Array<{ name: string; content: string }>) => investigate({ ticketText, logs });
const rules = (inv: ReturnType<typeof investigate>) => inv.findings.map((f) => f.rule);

test('provider: a failed notify that succeeds on retry is not reported', () => {
  const inv = run('money did not arrive 2026-01-10 10:00', [
    {
      name: 'backend',
      content: jl([
        { ts: '2026-01-10T10:00:00Z', msg: 'payment completed', paymentId: 'P1', state: 'COMPLETED', amount: 5 },
        { ts: '2026-01-10T10:00:10Z', msg: 'provider notify failed: timeout', paymentId: 'P1' },
        { ts: '2026-01-10T10:01:10Z', msg: 'provider notify confirmed', paymentId: 'P1', providerState: 'CONFIRMED' },
      ]),
    },
  ]);
  assert.ok(!rules(inv).includes('provider_not_confirmed'));
});

test('cache: a hit within its TTL is fine', () => {
  const inv = run('wrong balance 2026-01-10 10:00', [{ name: 'edge', content: jl([{ ts: '2026-01-10T10:00:00Z', msg: 'cache hit', cache: 'HIT', ageSec: 12, ttlSec: 30 }]) }]);
  assert.ok(!rules(inv).includes('stale_cache'));
  assert.deepEqual(inv.unexplained, ['wrong_balance'], 'honestly unexplained');
});

test('lock: a blocked card is not a locked login; a single 401 is not a lock', () => {
  const inv = run('error 2026-01-10 10:00', [
    {
      name: 'backend',
      content: jl([
        { ts: '2026-01-10T10:00:00Z', msg: 'card temporarily blocked after repeated attempts', card: '4140****7710' },
        { ts: '2026-01-10T10:00:05Z', msg: 'pin check failed', path: '/api/v1/auth/pin', status: 401 },
      ]),
    },
  ]);
  assert.ok(!rules(inv).includes('account_locked'));
});

test('antifraud: an allowed evaluation is not a block', () => {
  const inv = run('error 2026-01-10 10:00', [{ name: 'antifraud', content: jl([{ ts: '2026-01-10T10:00:00Z', msg: 'risk evaluated', score: 12, threshold: 80, action: 'ALLOW' }]) }]);
  assert.ok(!rules(inv).includes('fraud_block'));
});

test('429 alone is reported as rate limiting, not as a locked account', () => {
  const inv = run('error 2026-01-10 10:00', [{ name: 'backend', content: jl([{ ts: '2026-01-10T10:00:00Z', msg: 'too many requests', path: '/api/v1/cards', status: 429 }]) }]);
  const f = inv.findings.find((x) => x.rule === 'account_locked');
  assert.ok(f);
  assert.match(f.title, /429/);
});

test('ticket phrases: wrong balance and "did not go through" (ru / uz / en)', () => {
  const sym = (t: string) => run(t, [{ name: 'backend', content: '{"ts":"2026-01-10T10:00:00Z","msg":"ok"}' }]).ticket.symptoms;
  for (const t of ['В приложении старый баланс', 'Баланс не обновляется', "Balans yangilanmadi", 'My balance is not updated']) assert.ok(sym(t).includes('wrong_balance'), t);
  for (const t of ['Платёж не прошёл', 'Оплата не проходит', "To'lov o'tmadi", "The payment didn't go through"]) assert.ok(sym(t).includes('error_shown'), t);
});
