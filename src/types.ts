export type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
export type Lane = 'client' | 'server' | 'upstream';
export type Lang = 'en' | 'ru';

/** One normalized log line from any source. */
export interface LogEvent {
  /** Stable citation id: `<source>:<line>` */
  id: string;
  source: string;
  lane: Lane;
  line: number;
  /** epoch ms, UTC */
  ts: number;
  level: Level;
  tag?: string;
  message: string;
  raw: string;
  /** Normalized structured fields (requestId, status, latencyMs, path, ...) */
  fields: Record<string, string>;
}

export type Symptom =
  | 'hang'
  | 'error_shown'
  | 'double_charge'
  | 'money_not_arrived'
  | 'crash'
  | 'logout'
  | 'otp'
  | 'cannot_login'
  | 'slow'
  | 'wrong_balance';

export interface TicketFacts {
  id: string;
  title: string;
  text: string;
  /** Best guess of when the problem happened (epoch ms UTC) */
  incidentAt?: number;
  windowStart: number;
  windowEnd: number;
  amounts: number[];
  currency?: string;
  platform?: 'android' | 'ios' | 'web';
  appVersion?: string;
  device?: string;
  symptoms: Symptom[];
  steps: string[];
}

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface EvidenceRef {
  eventId: string;
  note: string;
}

export interface Finding {
  rule: string;
  title: string;
  severity: Severity;
  /** 0..1 */
  confidence: number;
  summary: string;
  evidence: EvidenceRef[];
  explains: Symptom[];
  recommendations: string[];
  /** Rule ids that this finding plausibly causes (used to build the causal chain). */
  leadsTo?: string[];
  /** Free-form numeric facts used by repro/report generators. */
  facts?: Record<string, number | string>;
}

export interface SourceSummary {
  name: string;
  path: string;
  lane: Lane;
  format: string;
  lines: number;
  events: number;
  inWindow: number;
}

export interface Investigation {
  tool: { name: string; version: string };
  generatedAt: string;
  lang: Lang;
  /** Display offset (minutes east of UTC) — the device/ticket timezone. */
  tzOffsetMin: number;
  ticket: TicketFacts;
  sources: SourceSummary[];
  /** Events inside the investigation window (redacted). */
  timeline: LogEvent[];
  findings: Finding[];
  rootCause: {
    chain: string[];
    narrative: string;
    confidence: number;
  };
  unexplained: Symptom[];
  redactions: number;
  repro: { steps: string[]; script: string };
}
