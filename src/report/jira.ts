import type { Investigation } from '../types.js';
import { fmtClock, fmtDateTime } from '../time.js';
import { chainFindings, dedupe, eventMap, maxSeverity, oneLine, symptomName, t, verdictLine } from './common.js';

export interface JiraOptions {
  projectKey?: string;
  issueType?: string;
}

const PRIORITY = { critical: 'Highest', high: 'High', medium: 'Medium', low: 'Low' } as const;

function wiki(s: string): string {
  return s.replace(/([{}[\]|])/g, '\\$1');
}

/**
 * Jira REST v2 "create issue" payload (POST /rest/api/2/issue).
 * Description uses Jira wiki markup so it renders on both Server/DC and Cloud (v2 API).
 */
export function renderJira(inv: Investigation, opts: JiraOptions = {}): Record<string, unknown> {
  const { lang, ticket } = inv;
  const tz = inv.tzOffsetMin;
  const evs = eventMap(inv);
  const chain = chainFindings(inv);
  const last = chain[chain.length - 1];
  const sev = maxSeverity(inv) ?? 'medium';

  const d: string[] = [];
  d.push(`h2. ${t(lang, 'verdict')}`);
  d.push(`${wiki(verdictLine(inv))} (${t(lang, 'confidence')} ${Math.round(inv.rootCause.confidence * 100)}%)`);
  d.push('');
  d.push(`||${t(lang, 'ticket')}|${wiki(ticket.id)}|`);
  if (ticket.incidentAt) d.push(`||${t(lang, 'incident')}|${fmtDateTime(ticket.incidentAt, tz)}|`);
  if (ticket.device) d.push(`||${t(lang, 'device')}|${wiki(ticket.device)}${ticket.platform ? `, ${ticket.platform}` : ''}|`);
  if (ticket.appVersion) d.push(`||${t(lang, 'app')}|${ticket.appVersion}|`);
  if (ticket.symptoms.length) d.push(`||${t(lang, 'symptoms')}|${ticket.symptoms.map((s) => symptomName(s, lang)).join(', ')}|`);
  d.push('');
  d.push(`h2. ${t(lang, 'chain')}`);
  chain.forEach((f) => d.push(`# *${wiki(f.title)}* — ${wiki(f.summary)}`));
  d.push('');
  d.push(`h2. ${t(lang, 'evidenceEv')}`);
  for (const f of chain) {
    d.push(`h3. ${wiki(f.title)}`);
    d.push(`||${t(lang, 'time')}||${t(lang, 'where')}||${t(lang, 'what')}||`);
    for (const r of f.evidence) {
      const e = evs.get(r.eventId);
      d.push(`|${e ? fmtClock(e.ts, tz) : '-'}|{{${r.eventId}}}|${wiki(r.note)}|`);
    }
    d.push('{noformat}');
    for (const r of f.evidence) {
      const e = evs.get(r.eventId);
      if (e) d.push(`${r.eventId}  ${oneLine(e.raw, 220)}`);
    }
    d.push('{noformat}');
  }
  d.push('');
  d.push(`h2. ${t(lang, 'repro')}`);
  inv.repro.steps.forEach((s) => d.push(`# ${wiki(s)}`));
  d.push('');
  d.push(`h2. ${t(lang, 'actions')}`);
  dedupe(chain.flatMap((f) => f.recommendations)).forEach((a) => d.push(`* ${wiki(a)}`));
  d.push('');
  d.push(`_${inv.redactions} ${t(lang, 'redacted')}. ${t(lang, 'generated')} ${inv.tool.name} v${inv.tool.version}._`);

  return {
    fields: {
      project: { key: opts.projectKey ?? 'PROJ' },
      issuetype: { name: opts.issueType ?? 'Bug' },
      summary: oneLine(`[${ticket.id}] ${last ? last.title : ticket.title}`, 250),
      priority: { name: PRIORITY[sev] },
      labels: dedupe(['ticket-to-evidence', ...chain.map((f) => f.rule.replace(/_/g, '-'))]),
      description: d.join('\n'),
    },
  };
}
