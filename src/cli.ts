#!/usr/bin/env node
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { investigate, VERSION, type LogInput } from './investigate.js';
import { writeEvidencePack, ALL_FORMATS, type OutputFormat } from './write.js';
import { redact } from './redact.js';
import { parseDuration } from './time.js';
import { chainFindings, symptomName } from './report/common.js';
import { renderMarkdown } from './report/markdown.js';
import { startMcpServer } from './mcp.js';
import { createJiraIssue, formatPreview, previewJira } from './jira.js';
import { findCases, formatResults, runCase } from './eval.js';
import { createInterface } from 'node:readline/promises';
import type { Investigation, Lane, Lang } from './types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLES = resolve(HERE, '../../examples');

const tty = (process.stdout.isTTY || !!process.env.FORCE_COLOR) && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c('1');
const dim = c('2');
const red = c('31');
const yellow = c('33');
const green = c('32');
const cyan = c('36');

const HELP = `
${bold('t2e')} — ticket-to-evidence ${dim(`v${VERSION}`)}
Turn a customer complaint into an evidence-backed bug report.

${bold('Usage')}
  t2e investigate --ticket <file|-> --log <name>=<path> [--log ...] [options]
  t2e demo [--lang en|ru]           Run the bundled "double charge" case
  t2e capture --package <pkg>       Dump logcat + device facts via adb
  t2e redact <file> [--mask a,b]    Print a file with PII/secrets masked
  t2e jira --pack <dir> --url <jira> Create the Jira issue from an evidence pack (asks first)
  t2e eval [dir]                    Check solved cases (folders with expected.json)
  t2e mcp                           Start the MCP server (stdio) for AI agents

${bold('Investigate options')}
  --ticket <file|->       Ticket text (markdown/plain). "-" reads stdin
  --log name=path         Log file. Lane is inferred from the name:
                            logcat|ios|app|client → client
                            gateway|processing|psp|core → upstream
                            anything else → server
                          Force a lane: --log upstream:bank=bank.log
  --tz +05:00             Timezone of the ticket and of zone-less logs (logcat)
  --at <ISO time>         Override incident time, e.g. 2026-11-28T14:02+05:00
  --window 15m            Half-width of the window around the incident
  --lang en|ru            Report language (default: en)
  --out <dir>             Output dir (default: ./evidence/<TICKET-ID>)
  --format md,html,json,jira,repro   Which files to write (default: all)
  --jira-project KEY      Project key for jira-issue.json
  --package <pkg>         Android package for repro.sh
  --print                 Also print the markdown report to stdout
  --mask "Иванов,Ташкент"  Extra words to mask everywhere (names, addresses)
  --no-redact             Keep raw PII (never share such output)

${bold('Jira options')}
  --pack <dir>            Evidence pack dir (with jira-issue.json)
  --url <https://…>       Jira base URL (Cloud or Server/DC)
  --project KEY           Override project key
  --type Bug              Issue type (default: from the pack, usually Bug)
  --yes                   Create without the interactive question
  --dry-run               Only show what would be created
  --no-attach             Don't attach report.html / evidence.json
  Credentials come from the environment only:
    Jira Cloud:  JIRA_EMAIL + JIRA_API_TOKEN      Server/DC: JIRA_TOKEN
`;

interface Args {
  _: string[];
  [k: string]: string | string[] | boolean | undefined;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (k.startsWith('no-')) {
        out[k.slice(3)] = false;
        continue;
      }
      const next = argv[i + 1];
      const val = inline ?? (next !== undefined && !next.startsWith('--') ? (i++, next) : true);
      if (k === 'log') {
        const arr = (out.log as string[] | undefined) ?? [];
        arr.push(String(val));
        out.log = arr;
      } else out[k] = val;
    } else out._.push(a);
  }
  return out;
}

function str(a: Args, k: string): string | undefined {
  const v = a[k];
  return typeof v === 'string' ? v : undefined;
}

function parseLogSpec(spec: string): LogInput {
  const m = /^(?:(client|server|upstream):)?([^=]+)=(.+)$/.exec(spec);
  if (!m) throw new Error(`Bad --log "${spec}". Use name=path or lane:name=path`);
  const path = m[3]!;
  if (!existsSync(path)) throw new Error(`Log file not found: ${path}`);
  return { name: m[2]!, path, lane: m[1] as Lane | undefined };
}

function summarize(inv: Investigation, files: string[]): void {
  const lang = inv.lang;
  const chain = chainFindings(inv);
  const sevC = { critical: red, high: red, medium: yellow, low: dim } as const;
  console.log('');
  const title = inv.ticket.title.startsWith(inv.ticket.id) ? inv.ticket.title.slice(inv.ticket.id.length).replace(/^[:\s-]+/, '') : inv.ticket.title;
  console.log(`${bold(cyan('▌ ticket-to-evidence'))} ${dim(inv.ticket.id)}  ${title}`);
  const ru = lang === 'ru';
  console.log(dim(`  ${inv.sources.map((s) => `${s.name}: ${s.inWindow}/${s.events} ${ru ? 'событий' : 'events'}`).join(' · ')} · ${ru ? `скрыто персональных данных: ${inv.redactions}` : `${inv.redactions} PII items redacted`}`));
  console.log('');
  if (chain.length) {
    console.log(bold(lang === 'ru' ? '  Цепочка причин' : '  Root-cause chain') + dim(`  (${Math.round(inv.rootCause.confidence * 100)}%)`));
    chain.forEach((f, i) => {
      console.log(`  ${sevC[f.severity]('●')} ${bold(`${i + 1}. ${f.title}`)}`);
      console.log(`    ${dim(f.summary)}`);
      console.log(`    ${dim((ru ? 'доказательства: ' : 'evidence: ') + f.evidence.map((e) => e.eventId).join(', '))}`);
    });
  } else {
    console.log(yellow('  ' + inv.rootCause.narrative));
  }
  const others = inv.findings.filter((f) => !chain.includes(f));
  if (others.length) console.log(dim(`\n  + ${others.map((f) => f.rule).join(', ')}`));
  if (inv.ticket.symptoms.length) {
    console.log('');
    for (const s of inv.ticket.symptoms) {
      const ok = !inv.unexplained.includes(s);
      console.log(`  ${ok ? green('✓') : yellow('?')} ${symptomName(s, lang)}${ok ? '' : yellow(lang === 'ru' ? '  — не объяснено логами' : '  — not explained by logs')}`);
    }
  }
  console.log('');
  for (const f of files) console.log(`  ${green('→')} ${f}`);
  console.log('');
}

function cmdInvestigate(a: Args): void {
  const ticketPath = str(a, 'ticket');
  if (!ticketPath) throw new Error('--ticket is required');
  const ticketText = ticketPath === '-' ? readFileSync(0, 'utf8') : readFileSync(ticketPath, 'utf8');
  const logs = ((a.log as string[] | undefined) ?? []).map(parseLogSpec);
  if (!logs.length) throw new Error('At least one --log name=path is required');
  const at = str(a, 'at');
  const incidentAt = at ? Date.parse(at) : undefined;
  if (at && Number.isNaN(incidentAt)) throw new Error(`Bad --at "${at}". Use ISO, e.g. 2026-11-28T14:02+05:00`);
  const lang = (str(a, 'lang') ?? 'en') as Lang;
  if (lang !== 'en' && lang !== 'ru') throw new Error('--lang must be en or ru');

  const inv = investigate({
    ticketText,
    ticketName: ticketPath === '-' ? undefined : basename(ticketPath).replace(/\.\w+$/, ''),
    logs,
    deviceTz: str(a, 'tz'),
    windowMs: str(a, 'window') ? parseDuration(str(a, 'window')!) : undefined,
    lang,
    appPackage: str(a, 'package'),
    incidentAt,
    mask: str(a, 'mask')?.split(',').map((x) => x.trim()).filter(Boolean),
    redact: a.redact !== false,
  });
  const out = str(a, 'out') ?? join('evidence', inv.ticket.id);
  const formats = (str(a, 'format')?.split(',').map((s) => s.trim()) as OutputFormat[] | undefined) ?? ALL_FORMATS;
  const files = writeEvidencePack(inv, out, formats, { projectKey: str(a, 'jira-project') });
  if (a.print) console.log(renderMarkdown(inv));
  summarize(inv, files);
  if (a.redact === false) console.error(yellow('⚠ --no-redact: output contains raw personal data. Do not share it.'));
}

function cmdDemo(a: Args): void {
  const d = join(EXAMPLES, 'stuck-transfer');
  const lang = (str(a, 'lang') ?? 'en') as Lang;
  cmdInvestigate({
    _: [],
    ticket: join(d, 'ticket.md'),
    log: [`logcat=${join(d, 'logcat.txt')}`, `backend=${join(d, 'backend.jsonl')}`, `processing=${join(d, 'processing.log')}`],
    tz: '+05:00',
    lang,
    package: 'com.demobank.mobile',
    'jira-project': 'MOB',
    out: str(a, 'out') ?? join('evidence', `demo-${lang}`),
  });
}

function cmdCapture(a: Args): void {
  const pkg = str(a, 'package');
  if (!pkg) throw new Error('--package is required');
  const out = str(a, 'out') ?? `capture-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  const adb = (...args: string[]) => execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  try {
    adb('get-state');
  } catch {
    throw new Error('adb not available or no device connected');
  }
  mkdirSync(out, { recursive: true });
  const prop = (k: string) => adb('shell', 'getprop', k).trim();
  const version = /versionName=(\S+)/.exec(adb('shell', 'dumpsys', 'package', pkg))?.[1] ?? 'unknown';
  const facts = {
    model: prop('ro.product.model'),
    android: prop('ro.build.version.release'),
    timezone: prop('persist.sys.timezone'),
    deviceTime: adb('shell', 'date', '+%Y-%m-%dT%H:%M:%S%z').trim(),
    package: pkg,
    appVersion: version,
  };
  writeFileSync(join(out, 'device.json'), JSON.stringify(facts, null, 2));
  writeFileSync(join(out, 'logcat.txt'), adb('logcat', '-d', '-v', 'threadtime'));
  try {
    writeFileSync(join(out, 'logcat-crash.txt'), adb('logcat', '-d', '-b', 'crash', '-v', 'threadtime'));
  } catch {
    /* crash buffer not available on every device */
  }
  const off = /([+-]\d{2})(\d{2})$/.exec(facts.deviceTime);
  console.log(`${green('✓')} captured to ${out}/ (device ${facts.model}, app ${version})`);
  console.log(dim(`  next: t2e investigate --ticket <ticket.md> --log logcat=${out}/logcat.txt --log backend=<backend.jsonl>${off ? ` --tz ${off[1]}:${off[2]}` : ''}`));
}

async function cmdJira(a: Args): Promise<void> {
  const packDir = str(a, 'pack');
  const url = str(a, 'url') ?? process.env.JIRA_URL;
  if (!packDir) throw new Error('--pack <evidence dir> is required');
  if (!url) throw new Error('--url <jira base url> is required (or set JIRA_URL)');
  for (const k of ['token', 'password', 'api-token']) if (a[k] !== undefined) throw new Error(`Do not pass --${k} on the command line. Use JIRA_API_TOKEN / JIRA_TOKEN environment variables.`);
  const base = { packDir, url, projectKey: str(a, 'project'), issueType: str(a, 'type'), attach: a.attach !== false };
  const preview = previewJira(base);
  console.log('');
  console.log(bold('About to create this Jira issue:'));
  console.log(formatPreview(preview));
  console.log('');
  if (a['dry-run']) return void console.log(dim('Dry run: nothing was sent.'));
  let confirm = a.yes === true;
  if (!confirm) {
    if (!process.stdin.isTTY) throw new Error('Not created: no terminal to confirm in. Re-run with --yes after reviewing the preview above.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('Create it? [y/N] ');
    rl.close();
    confirm = /^(y|yes|д|да)$/i.test(answer.trim());
  }
  if (!confirm) return void console.log(dim('Cancelled: nothing was sent.'));
  const res = await createJiraIssue({ ...base, confirm: true });
  console.log(`${green('✓')} created ${bold(res.key!)}  ${res.browseUrl}`);
  if (res.attached?.length) console.log(dim(`  attached: ${res.attached.join(', ')}`));
  for (const w of res.warnings) console.log(yellow(`  ⚠ ${w}`));
}

function cmdEval(a: Args): void {
  const root = a._[1] ?? EXAMPLES;
  const cases = findCases(root);
  if (!cases.length) throw new Error(`No case folders with expected.json in ${root}`);
  const results = cases.map((d) => runCase(d));
  console.log(formatResults(results));
  if (results.some((r) => !r.pass)) process.exitCode = 1;
}

function cmdRedact(a: Args): void {
  const file = a._[1];
  const text = !file || file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8');
  const r = redact(text, { terms: str(a, 'mask')?.split(',').map((x) => x.trim()).filter(Boolean) });
  process.stdout.write(r.text);
  console.error(dim(`${r.count} item(s) redacted`));
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (a.version) return void console.log(VERSION);
  if (!cmd || a.help || cmd === 'help') return void console.log(HELP);
  switch (cmd) {
    case 'investigate':
    case 'i':
      return cmdInvestigate(a);
    case 'demo':
      return cmdDemo(a);
    case 'capture':
      return cmdCapture(a);
    case 'redact':
      return cmdRedact(a);
    case 'mcp':
      return startMcpServer();
    case 'jira':
      return cmdJira(a);
    case 'eval':
      return cmdEval(a);
    default:
      throw new Error(`Unknown command "${cmd}". Run t2e --help`);
  }
}

main().catch((e: unknown) => {
  console.error(red(`✗ ${e instanceof Error ? e.message : String(e)}`));
  process.exit(1);
});
