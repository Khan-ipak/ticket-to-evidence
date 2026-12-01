import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { Investigation } from './types.js';
import { renderMarkdown } from './report/markdown.js';
import { renderHtml } from './report/html.js';
import { renderJira, type JiraOptions } from './report/jira.js';

export type OutputFormat = 'md' | 'html' | 'json' | 'jira' | 'repro';
export const ALL_FORMATS: OutputFormat[] = ['md', 'html', 'json', 'jira', 'repro'];

/** Writes the evidence pack to `dir` and returns the written file paths. */
export function writeEvidencePack(inv: Investigation, dir: string, formats: OutputFormat[] = ALL_FORMATS, jira: JiraOptions = {}): string[] {
  mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  const put = (name: string, content: string) => {
    const p = join(dir, name);
    writeFileSync(p, content);
    files.push(p);
    return p;
  };
  if (formats.includes('md')) put('report.md', renderMarkdown(inv));
  if (formats.includes('html')) put('report.html', renderHtml(inv));
  if (formats.includes('json')) put('evidence.json', JSON.stringify(inv, null, 2));
  if (formats.includes('jira')) put('jira-issue.json', JSON.stringify(renderJira(inv, jira), null, 2));
  if (formats.includes('repro')) {
    put('repro.md', `# Repro: ${inv.ticket.id}\n\n${inv.repro.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n`);
    chmodSync(put('repro.sh', inv.repro.script), 0o755);
  }
  return files;
}
