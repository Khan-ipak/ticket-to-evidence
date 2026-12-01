import type { Investigation, LogEvent } from '../types.js';
import { fmtClock, fmtDateTime } from '../time.js';
import { chainFindings, dedupe, eventMap, fmtAmount, oneLine, severityName, symptomName, t, verdictLine } from './common.js';

const SEV_ICON = { critical: '🔴', high: '🟠', medium: '🟡', low: '⚪' } as const;

function mdEscape(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/`/g, "'");
}

export function renderMarkdown(inv: Investigation): string {
  const { lang, ticket } = inv;
  const tz = inv.tzOffsetMin;
  const evs = eventMap(inv);
  const chain = chainFindings(inv);
  const out: string[] = [];

  out.push(`# ${t(lang, 'evidencePack')}: ${ticket.id}`);
  out.push('');
  out.push(`> ${mdEscape(ticket.title)}`);
  out.push('');
  out.push(`**${t(lang, 'verdict')}:** ${verdictLine(inv)}  `);
  out.push(`**${t(lang, 'confidence')}:** ${Math.round(inv.rootCause.confidence * 100)}%`);
  out.push('');

  out.push(`| | |`);
  out.push(`|---|---|`);
  if (ticket.incidentAt) out.push(`| ${t(lang, 'incident')} | ${fmtDateTime(ticket.incidentAt, tz)} |`);
  out.push(`| ${t(lang, 'window')} | ${fmtClock(ticket.windowStart, tz)} – ${fmtClock(ticket.windowEnd, tz)} |`);
  if (ticket.device || ticket.platform) out.push(`| ${t(lang, 'device')} | ${[ticket.device, ticket.platform].filter(Boolean).join(', ')} |`);
  if (ticket.appVersion) out.push(`| ${t(lang, 'app')} | ${ticket.appVersion} |`);
  if (ticket.amounts.length) out.push(`| ${t(lang, 'amount')} | ${ticket.amounts.map((a) => fmtAmount(a, ticket.currency)).join(', ')} |`);
  if (ticket.symptoms.length) out.push(`| ${t(lang, 'symptoms')} | ${ticket.symptoms.map((s) => symptomName(s, lang)).join(', ')} |`);
  out.push('');

  // Chain
  out.push(`## ${t(lang, 'chain')}`);
  out.push('');
  if (chain.length) {
    chain.forEach((f, i) => out.push(`${i + 1}. ${SEV_ICON[f.severity]} **${f.title}** — ${f.summary}`));
  } else {
    out.push(inv.rootCause.narrative);
  }
  out.push('');

  // Sequence diagram
  const seq = mermaidSequence(inv);
  if (seq) {
    out.push(`## ${t(lang, 'sequence')}`);
    out.push('');
    out.push('```mermaid');
    out.push(seq);
    out.push('```');
    out.push('');
  }

  // Findings
  out.push(`## ${t(lang, 'findings')}`);
  out.push('');
  if (!inv.findings.length) out.push(t(lang, 'noFindings'));
  for (const f of inv.findings) {
    out.push(`### ${SEV_ICON[f.severity]} ${f.title}`);
    out.push('');
    out.push(`\`${f.rule}\` · ${t(lang, 'severity')}: ${severityName(f.severity, lang)} · ${t(lang, 'confidence')}: ${Math.round(f.confidence * 100)}%`);
    out.push('');
    out.push(f.summary);
    out.push('');
    out.push(`| ${t(lang, 'time')} | ${t(lang, 'where')} | ${t(lang, 'what')} | ${t(lang, 'line')} |`);
    out.push('|---|---|---|---|');
    for (const ref of f.evidence) {
      const e = evs.get(ref.eventId);
      out.push(`| ${e ? fmtClock(e.ts, tz) : '—'} | \`${ref.eventId}\` | ${mdEscape(ref.note)} | \`${mdEscape(oneLine(e?.raw ?? '', 140))}\` |`);
    }
    out.push('');
  }

  // Coverage
  if (ticket.symptoms.length) {
    out.push(`## ${t(lang, 'coverage')}`);
    out.push('');
    for (const s of ticket.symptoms) {
      const by = inv.findings.filter((f) => f.confidence >= 0.5 && f.explains.includes(s)).map((f) => `\`${f.rule}\``);
      out.push(by.length ? `- ✅ ${symptomName(s, lang)} — ${t(lang, 'explainedBy')} ${by.join(', ')}` : `- ❓ ${symptomName(s, lang)} — **${t(lang, 'notExplained')}**`);
    }
    out.push('');
  }

  // Actions
  const actions = dedupe([...chain, ...inv.findings].flatMap((f) => f.recommendations));
  if (actions.length) {
    out.push(`## ${t(lang, 'actions')}`);
    out.push('');
    actions.forEach((a) => out.push(`- [ ] ${a}`));
    out.push('');
  }

  // Repro
  out.push(`## ${t(lang, 'repro')}`);
  out.push('');
  inv.repro.steps.forEach((s, i) => out.push(`${i + 1}. ${s}`));
  out.push('');
  out.push(`${t(lang, 'script')}: \`repro.sh\``);
  out.push('');

  // Sources
  out.push(`## ${t(lang, 'sources')}`);
  out.push('');
  out.push(`| Source | ${t(lang, 'lane')} | ${t(lang, 'format')} | ${t(lang, 'events')} | ${t(lang, 'inWindow')} |`);
  out.push('|---|---|---|---|---|');
  for (const s of inv.sources) out.push(`| ${s.name} (\`${s.path}\`) | ${t(lang, s.lane)} | ${s.format} | ${s.events} | ${s.inWindow} |`);
  out.push('');
  out.push(`🔒 ${inv.redactions} ${t(lang, 'redacted')}. ${t(lang, 'generated')} ${inv.tool.name} v${inv.tool.version}.`);
  out.push('');
  return out.join('\n');
}

/* ----------------------------- Mermaid sequence ----------------------------- */

function mm(s: string): string {
  return oneLine(s, 90).replace(/[;#]/g, ',').replace(/[<>]/g, '');
}

export function mermaidSequence(inv: Investigation): string | null {
  const evs = eventMap(inv);
  const chain = chainFindings(inv);
  const refs = new Map<string, string>();
  for (const f of chain) for (const r of f.evidence) if (!refs.has(r.eventId)) refs.set(r.eventId, r.note);
  const items = [...refs.entries()]
    .map(([id, note]) => ({ e: evs.get(id), note }))
    .filter((x): x is { e: LogEvent; note: string } => !!x.e)
    .sort((a, b) => a.e.ts - b.e.ts);
  if (items.length < 2) return null;

  const tz = inv.tzOffsetMin;
  const lanes = dedupe(items.map((x) => x.e.lane));
  const order = (['client', 'server', 'upstream'] as const).filter((l) => lanes.includes(l));
  const label = { client: `📱 ${t(inv.lang, 'client')}`, server: `🖥️ ${t(inv.lang, 'server')}`, upstream: `🏦 ${t(inv.lang, 'upstream')}` };
  const lines = ['sequenceDiagram', '  autonumber'];
  for (const l of order) lines.push(`  participant ${l} as ${label[l]}`);

  for (const { e, note } of items) {
    const at = fmtClock(e.ts, tz).slice(0, 8);
    const text = `${at} ${mm(note)}`;
    if (e.lane === 'client' && e.fields.direction === 'request' && order.includes('server')) {
      lines.push(`  client->>server: ${text}`);
    } else if (e.lane === 'server' && /^(2\d\d|499)$/.test(e.fields.status ?? '') && order.includes('client')) {
      lines.push(`  server--xclient: ${text}`);
    } else if (e.lane === 'upstream' && order.includes('server')) {
      lines.push(`  upstream-->>server: ${text}`);
    } else {
      lines.push(`  Note over ${e.lane}: ${text}`);
    }
  }
  return lines.join('\n');
}
