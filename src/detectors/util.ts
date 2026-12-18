import type { Finding, Lang, LogEvent, Severity, TicketFacts } from '../types.js';

export interface DetectContext {
  ticket: TicketFacts;
  /** All events from all sources, sorted by time (not only in-window ones). */
  events: LogEvent[];
  /** Events inside the investigation window. */
  windowEvents: LogEvent[];
  lang: Lang;
  /** Display timezone (minutes east of UTC) for times quoted in summaries. */
  tzOffsetMin?: number;
}

export type Detector = (ctx: DetectContext) => Finding[];

export const L = (lang: Lang, en: string, ru: string): string => (lang === 'ru' ? ru : en);

export const MONEY_PATH = /(transfer|payment|pay\b|\/pay|p2p|withdraw|payout|charge|debit|send-money|perevod|oplata|topup|top-up)/i;

export function isMoneyPath(p: string | undefined): boolean {
  return !!p && MONEY_PATH.test(p);
}

export function httpStatus(e: LogEvent): number | undefined {
  const s = e.fields.status;
  return s && /^\d{3}$/.test(s) ? Number(s) : undefined;
}

export function isSuccess(e: LogEvent): boolean {
  const st = httpStatus(e);
  const state = e.fields.state ?? '';
  // 202 Accepted / PENDING mean "taken for processing", not "done".
  if (/^(pending|processing|in_progress|accepted|created|unknown|queued|reversed|refunded|cancelled|canceled|failed|rejected|declined|expired)$/i.test(state)) return false;
  if (st === 202) return false;
  if (st !== undefined && st >= 200 && st < 300) return true;
  if (/^(completed|complete|success|succeeded|ok|done|approved|paid|settled|executed)$/i.test(state)) return true;
  return /\b(completed|succeeded|successfully|approved|settled)\b/i.test(e.message) && !/\bnot\b|\bfail/i.test(e.message);
}

/** Picks the event that best represents "operation finished": explicit final state first. */
export function completion(list: LogEvent[]): LogEvent | undefined {
  return list.find((e) => /^(completed|complete|success|succeeded|done|executed|settled|paid)$/i.test(e.fields.state ?? '')) ?? list.find(isSuccess);
}

export function isTimeout(e: LogEvent): boolean {
  return /timeout|timedout/i.test(e.fields.error ?? '') || /\btimed?[ -]?out\b|\btimeout\b|NSURLErrorTimedOut|-1001\b/i.test(e.message);
}

export function latency(e: LogEvent): number | undefined {
  const v = e.fields.latencyMs;
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function idemMissing(e: LogEvent): boolean {
  const k = e.fields.idempotencyKey;
  if (k !== undefined) return /^(null|none|nil|undefined|-|)$/i.test(k.trim());
  return /(no|missing|without|absent)\s+idempotency|idempotency[- _]?key\s+(missing|absent|not set|is null)|duplicate check skipped/i.test(e.message);
}

const SEV_W: Record<Severity, number> = { critical: 1, high: 0.8, medium: 0.55, low: 0.3 };
export function score(f: Finding): number {
  return SEV_W[f.severity] * f.confidence;
}

export function groupBy<T>(arr: T[], key: (t: T) => string | undefined): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of arr) {
    const k = key(x);
    if (k === undefined) continue;
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
}

export function sec(ms: number): string {
  return (ms / 1000).toFixed(1).replace(/\.0$/, '');
}
