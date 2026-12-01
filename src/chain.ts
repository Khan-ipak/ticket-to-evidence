import type { Finding, Lang, Symptom, TicketFacts } from './types.js';
import { L, score } from './detectors/util.js';

export interface RootCause {
  chain: string[];
  narrative: string;
  confidence: number;
}

/**
 * Builds the most plausible causal chain through the findings graph
 * (edges come from Finding.leadsTo). The best chain maximizes
 * severity×confidence plus how many of the customer's symptoms it explains.
 */
export function buildRootCause(findings: Finding[], ticket: TicketFacts, lang: Lang): RootCause {
  const solid = findings.filter((f) => f.confidence >= 0.5 && f.rule !== 'clock_skew');
  if (!solid.length) {
    return {
      chain: [],
      narrative: L(
        lang,
        'No evidence-backed cause was found in the supplied logs. Widen the time window, add server/upstream logs, or check that the device timezone is right.',
        'В переданных логах не найдено подтверждённой причины. Расширьте окно времени, добавьте логи сервера/внешних систем или проверьте часовой пояс устройства.',
      ),
      confidence: 0,
    };
  }

  const byRule = new Map<string, Finding>();
  for (const f of solid) if (!byRule.has(f.rule) || score(f) > score(byRule.get(f.rule)!)) byRule.set(f.rule, f);

  const wanted = new Set<Symptom>(ticket.symptoms);
  let best: Finding[] = [];
  let bestScore = -1;

  const walk = (path: Finding[]) => {
    const last = path[path.length - 1]!;
    const explained = new Set(path.flatMap((f) => f.explains).filter((s) => wanted.has(s)));
    const s = path.reduce((a, f) => a + score(f), 0) + explained.size * 0.6;
    if (s > bestScore) {
      bestScore = s;
      best = path;
    }
    for (const next of last.leadsTo ?? []) {
      const nf = byRule.get(next);
      if (nf && !path.includes(nf)) walk([...path, nf]);
    }
  };
  for (const f of byRule.values()) walk([f]);

  const narrative = best.map((f, i) => `${i + 1}. ${f.title}. ${f.summary}`).join('\n');
  return {
    chain: best.map((f) => f.rule),
    narrative,
    confidence: Math.min(...best.map((f) => f.confidence)),
  };
}

export function unexplainedSymptoms(findings: Finding[], ticket: TicketFacts): Symptom[] {
  const covered = new Set(findings.filter((f) => f.confidence >= 0.5).flatMap((f) => f.explains));
  return ticket.symptoms.filter((s) => !covered.has(s));
}
