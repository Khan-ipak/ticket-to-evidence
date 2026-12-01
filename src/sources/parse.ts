import type { Lane, LogEvent } from '../types.js';
import { wallToUtc } from '../time.js';
import { extractFromMessage, normalizeLevel, putField } from './fields.js';
import { isIosCrash, isIosLogLine, parseIosCrash, parseIosLine } from './ios.js';
import { detectExport, parseExport, type ExportFormat } from './exports.js';

export type LogFormat = 'logcat' | 'jsonl' | 'ios' | 'ios-crash' | ExportFormat | 'text';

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
  if (isIosCrash(content)) return 'ios-crash';
  const exp = detectExport(content);
  if (exp) return exp.format;
  const sample = content.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  if (sample.length && sample.filter((l) => l.trim().startsWith('{')).length >= sample.length * 0.6) return 'jsonl';
  if (sample.some((l) => LOGCAT.test(l))) return 'logcat';
  if (sample.filter((l) => isIosLogLine(l)).length >= Math.max(1, sample.length * 0.3)) return 'ios';
  return 'text';
}

/** Guesses the lane from a source name: logcat/app/ios → client, gateway/processing/psp → upstream. */
export function inferLane(name: string): Lane {
  const n = name.toLowerCase();
  if (/(logcat|android|ios|client|app|mobile|device|frontend|web|crash|ips|sysdiagnose)/.test(n)) return 'client';
  if (/(gateway|processing|upstream|psp|acquir|issuer|switch|vendor|partner|provider|core|abs|cbs)/.test(n)) return 'upstream';
  return 'server';
}

export function parseLog(content: string, opts: ParseOptions): ParseResult {
  const format = detectFormat(content);
  const rawLines = content.split(/\r?\n/);
  if (format === 'es-search' || format === 'loki' || format === 'json-array' || format === 'csv') {
    const events = parseExport(content, detectExport(content)!, opts).sort((a, b) => a.ts - b.ts || a.line - b.line);
    return { format, lines: rawLines.length, events };
  }
  if (format === 'ios-crash') {
    const events = parseIosCrash(content, opts);
    return { format, lines: rawLines.length, events };
  }
  const events: LogEvent[] = [];
  let last: LogEvent | undefined;

  rawLines.forEach((raw, i) => {
    if (!raw.trim()) return;
    const line = i + 1;
    const ev =
      format === 'jsonl'
        ? parseJsonLine(raw, line, opts)
        : format === 'logcat'
          ? parseLogcatLine(raw, line, opts)
          : format === 'ios'
            ? parseIosLine(raw, line, opts)
            : parseTextLine(raw, line, opts);
    if (ev) {
      events.push(ev);
      last = ev;
    } else if (last && (format === 'text' || format === 'ios')) {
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

export function parseTs(v: unknown, tz: number): number | undefined {
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  if (typeof v !== 'string') return undefined;
  if (/^\d{10,13}$/.test(v)) return parseTs(Number(v), tz);
  if (/^\d{16,19}$/.test(v)) return Math.round(Number(v.slice(0, 13)) + Number('0.' + v.slice(13)));
  // Kibana Discover CSV: "Nov 28, 2026 @ 14:02:03.611" (browser timezone)
  const kb = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4}) @ (\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?$/.exec(v.trim());
  if (kb) {
    const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(kb[1]!) + 1;
    if (mo > 0) return wallToUtc(+kb[3]!, mo, +kb[2]!, +kb[4]!, +kb[5]!, +kb[6]!, Number((kb[7] ?? '0').padEnd(3, '0')), tz);
  }
  // "2026-11-28 14:02:03.405123+0500" (Apple) → "2026-11-28T14:02:03.405+05:00"
  const s = v
    .trim()
    .replace(/^(\d{4}-\d\d-\d\d) (\d)/, '$1T$2')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/\s?([+-]\d\d)(\d\d)$/, '$1:$2');
  const hasZone = /(Z|[+-]\d\d:?\d\d)$/.test(s);
  const t = Date.parse(hasZone ? s : s + 'Z');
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
  if (!obj || typeof obj !== 'object') return null;
  return parseJsonObject(obj, raw, line, opts);
}

const TS_KEYS = ['ts', 'timestamp', '@timestamp', 'time', 'datetime', 'date', 't', 'Time', 'Timestamp'];
const LEVEL_KEYS = ['level', 'severity', 'lvl', 'loglevel', 'messageType', 'log.level', 'severity_text', 'levelname'];
const MSG_KEYS = ['msg', 'message', 'eventMessage', 'event', 'text', 'line', 'log', 'body'];

/**
 * Normalizes one structured record. Understands plain JSON logs, Elasticsearch hits
 * (`_source`), ECS fields, Loki/logcli records (`line` + `labels`), iOS ndjson.
 */
export function parseJsonObject(input: Record<string, unknown>, raw: string, line: number, opts: ParseOptions): LogEvent | null {
  let obj = input;
  // Elasticsearch / OpenSearch hit
  if (obj._source && typeof obj._source === 'object') obj = { ...(obj._source as Record<string, unknown>) };
  // Loki/logcli record whose line is itself JSON: merge it (line fields win)
  if (typeof obj.line === 'string' && obj.line.trim().startsWith('{')) {
    try {
      const inner = JSON.parse(obj.line) as Record<string, unknown>;
      const { line: _l, ...rest } = obj;
      obj = { ...rest, ...inner };
      raw = String(input.line ?? raw);
    } catch {
      /* not JSON, keep as text */
    }
  }

  const flat: Record<string, unknown> = {};
  flatten(obj, '', flat);
  const tsKey = TS_KEYS.find((k) => k in flat && flat[k] !== '' && flat[k] !== null);
  const ts = tsKey ? parseTs(flat[tsKey], opts.tzOffsetMin) : undefined;
  if (ts === undefined) return null;
  const levelKey = LEVEL_KEYS.find((k) => typeof flat[k] === 'string');
  const msgKey = MSG_KEYS.find((k) => typeof flat[k] === 'string');
  const message = msgKey ? String(flat[msgKey]) : '';
  const tag = ['logger', 'service', 'service.name', 'app', 'job', 'container', 'labels.app'].map((k) => flat[k]).find((v): v is string => typeof v === 'string');
  const ev = mk(opts, line, ts, levelKey ? String(flat[levelKey]) : 'info', message, raw, tag);

  // ECS: event.duration is in nanoseconds; trace.id is the trace.
  if (typeof flat['event.duration'] === 'number' || /^\d+$/.test(String(flat['event.duration'] ?? ''))) {
    putField(ev.fields, 'latencyMs', String(Math.round(Number(flat['event.duration']) / 1e6)));
  }
  if (flat['trace.id'] !== undefined) putField(ev.fields, 'traceId', flat['trace.id']);

  for (const [k, v] of Object.entries(flat)) {
    if (k === tsKey || k === levelKey || k === msgKey || k === 'event.duration' || k === 'trace.id' || k.startsWith('_')) continue;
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
