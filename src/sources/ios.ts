/**
 * iOS sources:
 *  - Unified logging (`log show` default / syslog / compact styles, Xcode console)
 *  - Crash reports: classic text format and the modern two-part `.ips` JSON
 * (`log show --style ndjson` is handled by the JSON-lines parser.)
 */
import type { Level, LogEvent } from '../types.js';
import { wallToUtc } from '../time.js';
import { extractFromMessage, normalizeLevel } from './fields.js';
import type { ParseOptions } from './parse.js';

const TS = String.raw`(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?`;
const ZONE = String.raw`\s?([+-]\d\d:?\d\d)`;

/** `log show` default style: ts zone thread type activity pid ttl process: (lib) [subsystem:cat] msg */
const DEFAULT_STYLE = new RegExp(
  String.raw`^${TS}${ZONE}\s+0x[0-9a-f]+\s+(Default|Info|Debug|Error|Fault|Activity|State|Signpost)\s+0x[0-9a-f]+\s+(\d+)\s+\d+\s+([^:]+?):\s+(?:\(([^)]+)\)\s+)?(?:\[([^\]]+)\]\s+)?(.*)$`,
);
/** syslog style and Xcode console: ts zone [host] Process[pid(:tid)]: (lib) [subsystem:cat] msg */
const SYSLOG_STYLE = new RegExp(
  String.raw`^${TS}${ZONE}\s+(?:[\w.-]+\s+)?([A-Za-z][\w .-]*?)\[(\d+)(?::[0-9a-fx]+)?\]:?\s+(?:<(\w+)>:?\s+)?(?:\(([^)]+)\)\s+)?(?:\[([^\]]+)\]\s+)?(.*)$`,
);
/** compact style (no zone): ts Type Process[pid:tid] [subsystem:cat] msg */
const COMPACT_STYLE = new RegExp(String.raw`^${TS}\s+(Df|Db|In|Er|Ft|E|F|I|D|A)\s+([^\[\s]+)\[(\d+):[0-9a-fx]+\]\s+(?:\[([^\]]+)\]\s+)?(.*)$`);

const TYPE_LEVEL: Record<string, Level> = {
  default: 'info',
  info: 'info',
  in: 'info',
  i: 'info',
  df: 'info',
  debug: 'debug',
  db: 'debug',
  d: 'debug',
  error: 'error',
  er: 'error',
  e: 'error',
  fault: 'fatal',
  ft: 'fatal',
  f: 'fatal',
  notice: 'info',
  warning: 'warn',
  critical: 'fatal',
};

function zoneMinutes(z: string): number {
  const m = /^([+-])(\d\d):?(\d\d)$/.exec(z);
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

function tsFrom(m: RegExpExecArray, zone: number): number {
  const ms = Number(((m[7] ?? '') + '000').slice(0, 3));
  return wallToUtc(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!, ms, zone);
}

export function isIosLogLine(raw: string): boolean {
  return DEFAULT_STYLE.test(raw) || SYSLOG_STYLE.test(raw) || COMPACT_STYLE.test(raw);
}

export function parseIosLine(raw: string, line: number, opts: ParseOptions): LogEvent | null {
  let m = DEFAULT_STYLE.exec(raw);
  let ts: number;
  let level: Level;
  let proc: string;
  let pid: string;
  let sub: string | undefined;
  let lib: string | undefined;
  let msg: string;
  if (m) {
    ts = tsFrom(m, zoneMinutes(m[8]!));
    level = TYPE_LEVEL[m[9]!.toLowerCase()] ?? 'info';
    pid = m[10]!;
    proc = m[11]!.trim();
    lib = m[12];
    sub = m[13];
    msg = m[14] ?? '';
  } else if ((m = SYSLOG_STYLE.exec(raw))) {
    ts = tsFrom(m, zoneMinutes(m[8]!));
    proc = m[9]!.trim();
    pid = m[10]!;
    level = m[11] ? (TYPE_LEVEL[m[11].toLowerCase()] ?? normalizeLevel(m[11])) : 'info';
    lib = m[12];
    sub = m[13];
    msg = m[14] ?? '';
  } else if ((m = COMPACT_STYLE.exec(raw))) {
    ts = tsFrom(m, opts.tzOffsetMin);
    level = TYPE_LEVEL[m[8]!.toLowerCase()] ?? 'info';
    proc = m[9]!;
    pid = m[10]!;
    sub = m[11];
    msg = m[12] ?? '';
  } else {
    return null;
  }
  const ev: LogEvent = {
    id: `${opts.name}:${line}`,
    source: opts.name,
    lane: opts.lane,
    line,
    ts,
    level,
    tag: sub ?? lib ?? proc,
    message: msg,
    raw,
    fields: { pid, process: proc },
  };
  if (/Terminating app due to uncaught exception/.test(msg) && level !== 'fatal') ev.level = 'fatal';
  extractFromMessage(msg, ev.fields);
  return ev;
}

/* ------------------------------- Crash reports ------------------------------ */

export function isIosCrash(content: string): boolean {
  const head = content.slice(0, 4000);
  if (/^\{.*"bug_type"\s*:\s*"(309|109)"/m.test(head)) return true;
  return /^Incident Identifier:/m.test(head) || (/^Exception Type:/m.test(head) && /^(Hardware Model|Process):/m.test(head));
}

interface IpsFrame {
  imageIndex?: number;
  symbol?: string;
  imageOffset?: number;
  symbolLocation?: number;
  sourceFile?: string;
  sourceLine?: number;
}

/** Converts the two-part `.ips` JSON crash report to the classic text layout. */
export function ipsToText(content: string): string {
  const nl = content.indexOf('\n');
  const body = JSON.parse(content.slice(nl + 1)) as Record<string, any>;
  const images: Array<{ name?: string }> = body.usedImages ?? [];
  const frameLine = (f: IpsFrame, i: number) => {
    const img = images[f.imageIndex ?? -1]?.name ?? '???';
    const sym = f.symbol ? `${f.symbol} + ${f.symbolLocation ?? 0}` : `0x${(f.imageOffset ?? 0).toString(16)}`;
    const src = f.sourceFile ? ` (${f.sourceFile}:${f.sourceLine ?? 0})` : '';
    return `${String(i).padEnd(4)}${img.padEnd(30)}\t0x0 ${sym}${src}`;
  };
  const out: string[] = [];
  out.push(`Process:             ${body.procName ?? '?'} [${body.pid ?? '?'}]`);
  out.push(`Version:             ${body.bundleInfo?.CFBundleShortVersionString ?? '?'}`);
  out.push(`Date/Time:           ${body.captureTime ?? ''}`);
  out.push(`Hardware Model:      ${body.modelCode ?? '?'}`);
  out.push(`OS Version:          ${body.osVersion?.train ?? '?'}`);
  out.push('');
  const ex = body.exception ?? {};
  out.push(`Exception Type:  ${ex.type ?? '?'}${ex.signal ? ` (${ex.signal})` : ''}`);
  if (ex.codes) out.push(`Exception Codes: ${ex.codes}`);
  if (body.termination?.indicator) out.push(`Termination Reason: ${body.termination.namespace ?? ''} ${body.termination.indicator}`);
  const asi = body.asi as Record<string, string[]> | undefined;
  if (asi) {
    out.push('');
    out.push('Application Specific Information:');
    for (const lines of Object.values(asi)) for (const l of lines) out.push(l);
  }
  if (Array.isArray(body.lastExceptionBacktrace)) {
    out.push('');
    out.push('Last Exception Backtrace:');
    (body.lastExceptionBacktrace as IpsFrame[]).forEach((f, i) => out.push(frameLine(f, i)));
  }
  const threads = (body.threads ?? []) as Array<{ triggered?: boolean; frames?: IpsFrame[] }>;
  const crashed = threads.findIndex((t) => t.triggered);
  if (crashed >= 0) {
    out.push('');
    out.push(`Thread ${crashed} Crashed:`);
    (threads[crashed]!.frames ?? []).forEach((f, i) => out.push(frameLine(f, i)));
  }
  return out.join('\n') + '\n';
}

/** Parses a text crash report into events sharing the crash timestamp. */
export function parseIosCrash(content: string, opts: ParseOptions): LogEvent[] {
  const text = /^\{/.test(content.trimStart()) ? ipsToText(content.trimStart()) : content;
  const lines = text.split(/\r?\n/);
  const dt = lines.map((l) => /^(?:Date\/Time|Crashed At):\s+(.+)$/.exec(l)?.[1]).find(Boolean);
  const m = dt ? new RegExp(`${TS}(?:${ZONE})?`).exec(dt) : null;
  if (!m) return [];
  const ts = tsFrom(m, m[8] ? zoneMinutes(m[8]) : opts.tzOffsetMin);
  const proc = lines.map((l) => /^Process:\s+(\S+)/.exec(l)?.[1]).find(Boolean) ?? '';
  const exType = lines.map((l) => /^Exception Type:\s+(.+)$/.exec(l)?.[1]).find(Boolean) ?? 'crash';
  const uncaught = lines.map((l) => /uncaught exception '([\w.]+)'/.exec(l)?.[1]).find(Boolean);

  const events: LogEvent[] = [];
  const push = (line: number, raw: string, message: string, level: Level = 'fatal') =>
    events.push({ id: `${opts.name}:${line}`, source: opts.name, lane: opts.lane, line, ts, level, tag: 'crash', message, raw, fields: { process: proc } });

  const typeLine = lines.findIndex((l) => /^Exception Type:/.test(l));
  push(typeLine + 1, lines[typeLine] ?? '', `Terminating app ${proc}: ${exType.trim()}${uncaught ? ` — uncaught exception '${uncaught}'` : ''}`);
  let inFrames = false;
  lines.forEach((l, i) => {
    if (i === typeLine) return;
    if (/^(Exception Codes|Termination Reason|Exception Reason|Crashed Thread):/.test(l) || /Terminating app due to uncaught exception/.test(l)) {
      push(i + 1, l, l.trim(), 'error');
      return;
    }
    if (/^(Last Exception Backtrace|Thread \d+ Crashed)/.test(l)) {
      inFrames = true;
      push(i + 1, l, l.trim(), 'error');
      return;
    }
    if (inFrames) {
      if (!l.trim()) inFrames = false;
      else if (/^\d+\s+\S+/.test(l)) push(i + 1, l, l.trim(), 'error');
    }
  });
  return events;
}

/** Frameworks that never contain the bug's root frame. */
export const IOS_SYSTEM_IMAGES = /^(UIKitCore|UIKit|CoreFoundation|Foundation|libobjc\.A\.dylib|libsystem_\w+\.dylib|libdispatch\.dylib|libswiftCore\.dylib|libc\+\+abi\.dylib|libc\+\+\.1\.dylib|GraphicsServices|dyld|SwiftUI|CoreFoundation|QuartzCore|CFNetwork|libxpc\.dylib|FrontBoardServices|BaseBoard|\?\?\?)$/;
