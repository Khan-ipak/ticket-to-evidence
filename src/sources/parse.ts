import type { Lane, LogEvent } from '../types.js';
import { wallToUtc } from '../time.js';
import { extractFromMessage, normalizeLevel, putField } from './fields.js';

export type LogFormat = 'logcat' | 'jsonl' | 'text';

export interface ParseOptions {
  name: string;
  lane: Lane;
  /** Offset (min east of UTC) for timestamps that carry no zone (logcat, naive text). */
  tzOffsetMin: number;
  /** Year for logcat lines (logcat threadtime has no year). */
  year: number;
}

export interface ParseResult {
  format: LogFormat;
  lines: number;
  events: LogEvent[];
}

const LOGCAT = /^(\d\d)-(\d\d)\s+(\d\d):(\d\d):(\d\d)\.(\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.+?)\s*:\s?(.*)$/;
const ISO_PREFIX = /^\[?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d{1,9})?)(Z|[+-]\d\d:?\d\d)?\]?\s+(?:\[?(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\]?\s+)?(.*)$/i;

export function detectFormat(content: string): LogFormat {
  const sample = content.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  if (sample.length && sample.filter((l) => l.trim().startsWith('{')).length >= sample.length * 0.6) return 'jsonl';
  if (sample.some((l) => LOGCAT.test(l))) return 'logcat';
  return 'text';
}

/** Guesses the lane from a source name: logcat/app/ios → client, gateway/processing/psp → upstream. */
export function inferLane(name: string): Lane {
  const n = name.toLowerCase();
  if (/(logcat|android|ios|client|app|mobile|device|frontend|web)/.test(n)) return 'client';
  if (/(gateway|processing|upstream|psp|acquir|issuer|switch|vendor|partner|provider|core|abs|cbs)/.test(n)) return 'upstream';
  return 'server';
}

export function parseLog(content: string, opts: ParseOptions): ParseResult {
  const format = detectFormat(content);
  const rawLines = content.split(/\r?\n/);
  const events: LogEvent[] = [];
  let last: LogEvent | undefined;

  rawLines.forEach((raw, i) => {
    if (!raw.trim()) return;
    const line = i + 1;
    const ev =
      format === 'jsonl' ? parseJsonLine(raw, line, opts) : format === 'logcat' ? parseLogcatLine(raw, line, opts) : parseTextLine(raw, line, opts);
    if (ev) {
      events.push(ev);
      last = ev;
    } else if (last && format === 'text') {
      // Continuation (stack trace) for plain text logs: attach to previous event.
      last.message += `\n${raw}`;
      last.raw += `\n${raw}`;
    }
  });

  events.sort((a, b) => a.ts - b.ts || a.line - b.line);
  return { format, lines: rawLines.length, events };
}

function mk(opts: ParseOptions, line: number, ts: number, level: string | undefined, message: string, raw: string, tag?: string): LogEvent {
  return {
    id: `${opts.name}:${line}`,
    source: opts.name,
    lane: opts.lane,
    line,
    ts,
    level: normalizeLevel(level),
    tag,
    message,
    raw,
    fields: {},
  };
}

function parseLogcatLine(raw: string, line: number, opts: ParseOptions): LogEvent | null {
  const m = LOGCAT.exec(raw);
  if (!m) return null;
  const ts = wallToUtc(opts.year, +m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!, opts.tzOffsetMin);
  const ev = mk(opts, line, ts, m[9], m[11] ?? '', raw, m[10]?.trim());
  ev.fields.pid = m[7]!;
  extractFromMessage(ev.message, ev.fields);
  return ev;
}

function parseTs(v: unknown, tz: number): number | undefined {
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  if (typeof v !== 'string') return undefined;
  if (/^\d{10,13}$/.test(v)) return parseTs(Number(v), tz);
  const hasZone = /(Z|[+-]\d\d:?\d\d)$/.test(v);
  const t = Date.parse(hasZone ? v : v.replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return undefined;
  return hasZone ? t : t - tz * 60_000;
}

function parseJsonLine(raw: string, line: number, opts: ParseOptions): LogEvent | null {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const flat: Record<string, unknown> = {};
  flatten(obj, '', flat);
  const tsKey = ['ts', 'timestamp', '@timestamp', 'time', 'datetime', 'date', 't'].find((k) => k in flat);
  const ts = tsKey ? parseTs(flat[tsKey], opts.tzOffsetMin) : undefined;
  if (ts === undefined) return null;
  const level = String(flat.level ?? flat.severity ?? flat.lvl ?? flat.loglevel ?? 'info');
  const message = String(flat.msg ?? flat.message ?? flat.event ?? flat.text ?? '');
  const ev = mk(opts, line, ts, level, message, raw, typeof flat.logger === 'string' ? flat.logger : typeof flat.service === 'string' ? flat.service : undefined);
  for (const [k, v] of Object.entries(flat)) {
    if (k === tsKey || ['level', 'severity', 'msg', 'message'].includes(k)) continue;
    const leaf = k.includes('.') ? k.split('.').pop()! : k;
    putField(ev.fields, leaf, v);
  }
  extractFromMessage(message, ev.fields);
  return ev;
}

function flatten(o: unknown, prefix: string, out: Record<string, unknown>): void {
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) {
    out[prefix] = o;
  }
}

function parseTextLine(raw: string, line: number, opts: ParseOptions): LogEvent | null {
  const m = ISO_PREFIX.exec(raw);
  if (!m) return null;
  const ts = parseTs(`${m[1]!.replace(',', '.')}${m[2] ?? ''}`, opts.tzOffsetMin);
  if (ts === undefined) return null;
  const ev = mk(opts, line, ts, m[3], m[4] ?? '', raw);
  extractFromMessage(ev.message, ev.fields);
  return ev;
}
