#!/usr/bin/env node
/**
 * Renders docs/demo-<lang>.gif: the terminal run of `t2e demo`, then a scroll through report.html.
 * Deterministic: every frame is a screenshot of a known state, no screen recording.
 *
 * Requirements (dev only): `npm run build`, Playwright with Chromium (`npx playwright install chromium`), ffmpeg.
 * Usage: node scripts/make-demo-gif.mjs [ru|en]
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lang = process.argv[2] === 'en' ? 'en' : 'ru';
const W = 1200;
const H = 720;
const FPS = 10;
const OUT = join(ROOT, 'docs', `demo-${lang}.gif`);

const work = mkdtempSync(join(tmpdir(), 't2e-gif-'));
const frames = join(work, 'frames');
mkdirSync(frames);
const pack = join(work, 'pack');

// 1. Real CLI output, with colors.
const cmd = `npx ticket-to-evidence demo --lang ${lang}`;
const out = execFileSync(process.execPath, [join(ROOT, 'dist/src/cli.js'), 'demo', '--lang', lang, '--out', pack], {
  env: { ...process.env, FORCE_COLOR: '1', NO_COLOR: '' },
  encoding: 'utf8',
}).replaceAll(pack, `evidence/demo-${lang}`);

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const ANSI = { 1: 'b', 2: 'dim', 31: 'red', 32: 'green', 33: 'yellow', 36: 'cyan' };
function ansiToHtml(line) {
  let html = '';
  const open = [];
  for (const part of line.split(/(\x1b\[\d+m)/)) {
    const m = /\x1b\[(\d+)m/.exec(part);
    if (!m) html += esc(part);
    else if (m[1] === '0') html += '</span>'.repeat(open.splice(0).length);
    else if (ANSI[m[1]]) {
      open.push(1);
      html += `<span class="${ANSI[m[1]]}">`;
    }
  }
  return html + '</span>'.repeat(open.length);
}
// Keep the screen calm: of the written files show only the HTML report.
const outLines = out
  .replace(/\n+$/, '')
  .split('\n')
  .filter((l) => !/→.*evidence\//.test(l) || /report\.html/.test(l))
  .map(ansiToHtml);

const termPage = (typed, shown, cursor) => `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#0d0f12;font:16px/1.5 ui-monospace,"JetBrains Mono",Menlo,monospace;color:#e8e6e1}
.win{margin:28px;border:1px solid #262b34;border-radius:12px;background:#14171c;height:${H - 58}px;overflow:hidden;box-shadow:0 20px 60px #0008}
.bar{height:36px;border-bottom:1px solid #262b34;display:flex;align-items:center;gap:8px;padding:0 14px}
.bar i{width:12px;height:12px;border-radius:50%;display:inline-block}.bar span{margin-left:12px;color:#5b626e;font-size:13px}
pre{margin:0;padding:16px 20px;white-space:pre-wrap;word-break:break-word;font:inherit}
.p{color:#34d399}.b{font-weight:700}.dim{color:#8b929e}.red{color:#ff6b4a}.green{color:#34d399}.yellow{color:#f5b83d}.cyan{color:#4ac2ff}
.cur{background:#e8e6e1;color:#14171c}
</style></head><body><div class="win"><div class="bar"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i><span>~/support — zsh</span></div>
<pre><span class="p">➜</span> ${esc(typed)}${cursor ? '<span class="cur"> </span>' : ''}
${shown.join('\n')}</pre></div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: W, height: H }, colorScheme: 'dark' });
let n = 0;
const snap = async (times = 1) => {
  const file = join(frames, `f${String(n).padStart(4, '0')}.png`);
  await page.screenshot({ path: file });
  n++;
  for (let i = 1; i < times; i++) {
    execFileSync('cp', [file, join(frames, `f${String(n).padStart(4, '0')}.png`)]);
    n++;
  }
};

// Scene 1: typing + output
for (let i = 0; i <= cmd.length; i += 2) {
  await page.setContent(termPage(cmd.slice(0, i), [], true));
  await snap();
}
await page.setContent(termPage(cmd, [], true));
await snap(4);
for (let i = 1; i <= outLines.length; i++) {
  await page.setContent(termPage(cmd, outLines.slice(0, i), false));
  await snap();
}
await snap(28);

// Scene 2: the HTML report
await page.goto('file://' + join(pack, 'report.html'));
await page.waitForLoadState('load');
await snap(18);
const y = async (sel) => page.evaluate((s) => document.querySelector(s).getBoundingClientRect().top + window.scrollY - 70, sel);
const scrollTo = async (target, steps) => {
  const from = await page.evaluate(() => window.scrollY);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    await page.evaluate((v) => window.scrollTo(0, v), from + (target - from) * e);
    await snap();
  }
};
await scrollTo(await y('.tl'), 16);
await snap(30);
await scrollTo(await y('.card'), 14);
await snap(30);
await browser.close();

// Encode: two-pass palette for a small, crisp GIF.
const palette = join(work, 'palette.png');
const scale = 'scale=960:-1:flags=lanczos';
execFileSync('ffmpeg', ['-y', '-v', 'error', '-framerate', String(FPS), '-i', join(frames, 'f%04d.png'), '-vf', `${scale},palettegen=max_colors=128:stats_mode=diff`, palette]);
execFileSync('ffmpeg', [
  '-y', '-v', 'error', '-framerate', String(FPS), '-i', join(frames, 'f%04d.png'), '-i', palette,
  '-lavfi', `${scale}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`, '-loop', '0', OUT,
]);
rmSync(work, { recursive: true, force: true });
console.log(`${OUT}  ${n} frames  ${(statSync(OUT).size / 1024 / 1024).toFixed(2)} MB`);
