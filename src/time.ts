/** Time helpers. All internal timestamps are epoch milliseconds in UTC. */

/** Parses "+05:00", "+0500", "-03:30", "Z", "UTC" into minutes east of UTC. */
export function parseTzOffset(tz: string | undefined): number {
  if (!tz) return 0;
  const s = tz.trim();
  if (/^(z|utc|gmt)$/i.test(s)) return 0;
  const m = /^([+-])(\d{1,2}):?(\d{2})?$/.exec(s);
  if (!m) throw new Error(`Unsupported timezone offset "${tz}". Use a form like +05:00.`);
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/** Builds a UTC epoch from wall-clock parts in a fixed-offset timezone. */
export function wallToUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s = 0,
  ms = 0,
  offsetMin = 0,
): number {
  return Date.UTC(y, mo - 1, d, h, mi, s, ms) - offsetMin * 60_000;
}

/** Parses durations like "15m", "90s", "2h", "500ms". */
export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i.exec(s.trim());
  if (!m) throw new Error(`Bad duration "${s}". Use e.g. 15m, 90s, 2h.`);
  const n = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  return unit === 'ms' ? n : unit === 's' ? n * 1e3 : unit === 'm' ? n * 6e4 : n * 36e5;
}

/** Formats an epoch as HH:MM:SS.mmm in the given offset. */
export function fmtClock(ts: number, offsetMin = 0): string {
  const d = new Date(ts + offsetMin * 60_000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
}

export function fmtDateTime(ts: number, offsetMin = 0): string {
  const d = new Date(ts + offsetMin * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  const sign = offsetMin >= 0 ? '+' : '-';
  const off = Math.abs(offsetMin);
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} (UTC${sign}${p(Math.floor(off / 60))}:${p(off % 60)})`;
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}
