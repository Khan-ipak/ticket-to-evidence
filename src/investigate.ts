import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Investigation, Lang, LogEvent, SourceSummary } from './types.js';
import { parseTicket } from './ticket.js';
import { detectFormat, inferLane, parseLog } from './sources/parse.js';
import { runDetectors } from './detectors/rules.js';
import { buildRootCause, unexplainedSymptoms } from './chain.js';
import { buildRepro } from './repro.js';
import { Redactor } from './redact.js';
import { parseTzOffset } from './time.js';
import type { Lane } from './types.js';

export const VERSION = '0.2.0';

export interface LogInput {
  name: string;
  /** Path on disk, or omit and pass `content`. */
  path?: string;
  content?: string;
  lane?: Lane;
}

export interface InvestigateOptions {
  ticketText: string;
  ticketName?: string;
  logs: LogInput[];
  /** Timezone of times written in the ticket and in zone-less logs (logcat). Default +00:00. */
  deviceTz?: string;
  /** Half-width of the investigation window around the incident time, ms. Default 15 min. */
  windowMs?: number;
  lang?: Lang;
  /** Android package name, used in the repro script. */
  appPackage?: string;
  /** Year for logcat (no year in the format). Default: year of the incident or current year. */
  year?: number;
  /** Overrides the incident time parsed from the ticket (epoch ms UTC). */
  incidentAt?: number;
  /** Extra words to mask in every output (customer names, addresses...). */
  mask?: string[];
  /** Set false to keep raw text (never do this for reports you share). Default true. */
  redact?: boolean;
}

export function investigate(opts: InvestigateOptions): Investigation {
  const lang: Lang = opts.lang ?? 'en';
  const tz = parseTzOffset(opts.deviceTz ?? '+00:00');
  const windowMs = opts.windowMs ?? 15 * 60_000;

  const ticket = parseTicket(opts.ticketText, { tzOffsetMin: tz, fallbackId: opts.ticketName, referenceYear: opts.year });
  if (opts.incidentAt !== undefined) ticket.incidentAt = opts.incidentAt;
  const year = opts.year ?? (ticket.incidentAt ? new Date(ticket.incidentAt).getUTCFullYear() : new Date().getUTCFullYear());

  const all: LogEvent[] = [];
  const sources: SourceSummary[] = [];
  for (const log of opts.logs) {
    const content = log.content ?? readFileSync(log.path!, 'utf8');
    // Device formats are always the client, whatever the file is called.
    const fmt = detectFormat(content);
    const lane = log.lane ?? (fmt === 'logcat' || fmt === 'ios' || fmt === 'ios-crash' ? 'client' : inferLane(log.name));
    const parsed = parseLog(content, { name: log.name, lane, tzOffsetMin: tz, year });
    all.push(...parsed.events);
    sources.push({ name: log.name, path: log.path ? basename(log.path) : '(inline)', lane, format: parsed.format, lines: parsed.lines, events: parsed.events.length, inWindow: 0 });
  }
  all.sort((a, b) => a.ts - b.ts || a.source.localeCompare(b.source) || a.line - b.line);

  if (ticket.incidentAt !== undefined) {
    ticket.windowStart = ticket.incidentAt - windowMs;
    ticket.windowEnd = ticket.incidentAt + windowMs;
  } else if (all.length) {
    ticket.windowStart = all[0]!.ts;
    ticket.windowEnd = all[all.length - 1]!.ts;
  }

  const windowEvents = all.filter((e) => e.ts >= ticket.windowStart && e.ts <= ticket.windowEnd);
  for (const s of sources) s.inWindow = windowEvents.filter((e) => e.source === s.name).length;

  const findings = runDetectors({ ticket, events: all, windowEvents, lang, tzOffsetMin: tz }).sort((a, b) => b.confidence * sev(b.severity) - a.confidence * sev(a.severity));
  const rootCause = buildRootCause(findings, ticket, lang);
  const chainFindings = rootCause.chain.map((r) => findings.find((f) => f.rule === r)!).filter(Boolean);
  const repro = buildRepro(ticket, chainFindings, lang, opts.appPackage);

  // Everything below leaves the tool: redact.
  const red = new Redactor({ terms: opts.mask });
  const doRedact = opts.redact !== false;
  const R = (s: string) => (doRedact ? red.apply(s) : s);

  // Timeline = window events + any cited evidence that falls outside the window.
  const cited = new Set(findings.flatMap((f) => f.evidence.map((x) => x.eventId)));
  const inWin = new Set(windowEvents.map((e) => e.id));
  const timelineSrc = [...windowEvents, ...all.filter((e) => cited.has(e.id) && !inWin.has(e.id))].sort((a, b) => a.ts - b.ts || a.line - b.line);
  const timeline = timelineSrc.map((e) => ({ ...e, message: R(e.message), raw: R(e.raw), fields: Object.fromEntries(Object.entries(e.fields).map(([k, v]) => [k, R(v)])) }));
  ticket.text = R(ticket.text);
  ticket.title = R(ticket.title);
  ticket.steps = ticket.steps.map(R);
  for (const f of findings) {
    f.summary = R(f.summary);
    f.evidence = f.evidence.map((e) => ({ ...e, note: R(e.note) }));
  }
  repro.steps = repro.steps.map(R);

  return {
    tool: { name: 'ticket-to-evidence', version: VERSION },
    generatedAt: new Date().toISOString(),
    lang,
    tzOffsetMin: tz,
    ticket,
    sources,
    timeline,
    findings,
    rootCause: { ...rootCause, narrative: R(rootCause.narrative) },
    unexplained: unexplainedSymptoms(findings, ticket),
    redactions: red.count,
    repro,
  };
}

function sev(s: string): number {
  return s === 'critical' ? 1 : s === 'high' ? 0.8 : s === 'medium' ? 0.55 : 0.3;
}

/** Finds an event by citation id, e.g. "logcat:42". */
export function eventById(inv: Investigation, id: string): LogEvent | undefined {
  return inv.timeline.find((e) => e.id === id);
}
