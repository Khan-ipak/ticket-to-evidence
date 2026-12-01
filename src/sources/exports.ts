/**
 * Exports from log platforms:
 *  - Elasticsearch / OpenSearch `_search` responses (Kibana "Inspect → Response", curl, Dev Tools)
 *  - Grafana Loki `query_range` responses (API, Grafana "Query inspector → Data")
 *  - A plain JSON array of records
 *  - CSV with a header row (Kibana Discover "Share → CSV", Grafana, any SIEM)
 * Each record becomes one event; its "line" is the record's 1-based position, so
 * citations like `backend:12` point to the 12th hit/row of the export.
 */
import type { LogEvent } from '../types.js';
import { parseJsonObject, type ParseOptions } from './parse.js';

export type ExportFormat = 'es-search' | 'loki' | 'json-array' | 'csv';

export function detectExport(content: string): { format: ExportFormat; data?: unknown } | null {
  const t = content.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    let data: unknown;
    try {
      data = JSON.parse(t);
    } catch {
      return null; // NDJSON or broken JSON: handled elsewhere
    }
    if (Array.isArray(data)) return data.length && typeof data[0] === 'object' ? { format: 'json-array', data } : null;
    const d = data as Record<string, any>;
    if (Array.isArray(d?.hits?.hits)) return { format: 'es-search', data };
    if (Array.isArray(d?.responses) && Array.isArray(d.responses[0]?.hits?.hits)) return { format: 'es-search', data: d.responses[0] };
    if (d?.data?.resultType === 'streams' && Array.isArray(d.data.result)) return { format: 'loki', data };
    // Grafana query inspector wraps Loki frames differently; plain object logs fall through to JSONL.
    return null;
  }
  const first = t.split(/\r?\n/, 1)[0] ?? '';
  if (first.includes(',') && /(^|,)"?(@timestamp|timestamp|time|ts|date|datetime|_time)"?(,|$)/i.test(first)) return { format: 'csv' };
  return null;
}

export function parseExport(content: string, fmt: { format: ExportFormat; data?: unknown }, opts: ParseOptions): LogEvent[] {
  const events: LogEvent[] = [];
  const add = (obj: Record<string, unknown>, raw: string, n: number) => {
    const ev = parseJsonObject(obj, raw, n, opts);
    if (ev) events.push(ev);
  };

  switch (fmt.format) {
    case 'es-search': {
      const hits = (fmt.data as { hits: { hits: Array<Record<string, unknown>> } }).hits.hits;
      hits.forEach((h, i) => add(h, JSON.stringify(h._source ?? h), i + 1));
      break;
    }
    case 'json-array':
      (fmt.data as Array<Record<string, unknown>>).forEach((r, i) => add(r, JSON.stringify(r), i + 1));
      break;
    case 'loki': {
      const streams = (fmt.data as { data: { result: Array<{ stream?: Record<string, string>; values: Array<[string, string]> }> } }).data.result;
      const rows: Array<{ ns: string; line: string; labels: Record<string, string> }> = [];
      for (const s of streams) for (const [ns, line] of s.values) rows.push({ ns, line, labels: s.stream ?? {} });
      rows.sort((a, b) => (a.ns.length - b.ns.length) || a.ns.localeCompare(b.ns));
      rows.forEach((r, i) => add({ ...r.labels, timestamp: r.ns, line: r.line }, r.line, i + 1));
      break;
    }
    case 'csv': {
      const rows = parseCsv(content);
      const header = rows.shift() ?? [];
      const lines = content.split(/\r?\n/);
      rows.forEach((cells, i) => {
        const obj: Record<string, unknown> = {};
        header.forEach((h, j) => {
          const v = cells[j];
          if (v !== undefined && v !== '' && v !== '-') obj[h.trim()] = /^-?\d+(\.\d+)?$/.test(v) && !/^0\d/.test(v) && v.length < 16 ? Number(v) : v;
        });
        add(obj, lines[i + 1] ?? cells.join(','), i + 1);
      });
      break;
    }
  }
  return events;
}

/** RFC 4180 CSV (quoted fields, escaped quotes, newlines inside quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}
