/**
 * Evaluation harness: runs every case folder that has an expected.json and checks
 * that the root-cause chain contains the expected rules and that the expected
 * symptoms are explained. Use it as a regression suite for your own solved cases.
 *
 * expected.json:
 * { "tz": "+05:00", "logs": { "logcat": "logcat.txt", ... },
 *   "rootCause": ["rule", ...], "explained": ["symptom", ...] }
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { investigate } from './investigate.js';
import type { Investigation, Lang, Symptom } from './types.js';

export interface CaseExpectation {
  tz?: string;
  window?: number;
  logs: Record<string, string>;
  rootCause: string[];
  explained?: Symptom[];
}

export interface CaseResult {
  name: string;
  pass: boolean;
  chain: string[];
  missingRules: string[];
  unexplained: Symptom[];
  findings: string[];
  inv: Investigation;
}

export function findCases(root: string): string[] {
  if (existsSync(join(root, 'expected.json'))) return [root];
  return readdirSync(root)
    .map((n) => join(root, n))
    .filter((p) => statSync(p).isDirectory() && existsSync(join(p, 'expected.json')))
    .sort();
}

export function runCase(dir: string, lang: Lang = 'en'): CaseResult {
  const exp = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as CaseExpectation;
  const inv = investigate({
    ticketText: readFileSync(join(dir, 'ticket.md'), 'utf8'),
    logs: Object.entries(exp.logs).map(([name, file]) => ({ name, path: join(dir, file) })),
    deviceTz: exp.tz,
    windowMs: exp.window,
    lang,
  });
  const missingRules = exp.rootCause.filter((r) => !inv.rootCause.chain.includes(r));
  const unexplained = (exp.explained ?? []).filter((s) => inv.unexplained.includes(s) || !inv.ticket.symptoms.includes(s));
  return {
    name: dir.split(/[\\/]/).pop()!,
    pass: missingRules.length === 0 && unexplained.length === 0,
    chain: inv.rootCause.chain,
    missingRules,
    unexplained,
    findings: inv.findings.map((f) => f.rule),
    inv,
  };
}

export function formatResults(results: CaseResult[]): string {
  const lines = results.map((r) => {
    const why = [r.missingRules.length ? `missing in chain: ${r.missingRules.join(', ')}` : '', r.unexplained.length ? `not explained: ${r.unexplained.join(', ')}` : '']
      .filter(Boolean)
      .join('; ');
    return `${r.pass ? 'PASS' : 'FAIL'}  ${r.name.padEnd(26)} chain: ${r.chain.join(' → ') || '—'}${why ? `\n      ${why}` : ''}`;
  });
  const passed = results.filter((r) => r.pass).length;
  lines.push('', `${passed}/${results.length} cases pass`);
  return lines.join('\n');
}
