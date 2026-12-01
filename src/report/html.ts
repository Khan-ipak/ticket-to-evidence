import type { Finding, Investigation, Lane, LogEvent } from '../types.js';
import { fmtClock, fmtDateTime } from '../time.js';
import { chainFindings, dedupe, eventMap, fmtAmount, oneLine, severityName, symptomName, t } from './common.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const FINDING_COLORS = ['#ff6b4a', '#f5b83d', '#4ac2ff', '#a78bfa', '#34d399', '#f472b6'];
const LANES: Lane[] = ['client', 'server', 'upstream'];

export function renderHtml(inv: Investigation): string {
  const { lang, ticket } = inv;
  const tz = inv.tzOffsetMin;
  const evs = eventMap(inv);
  const chain = chainFindings(inv);
  const colorOf = (f: Finding) => {
    const idx = [...chain, ...inv.findings.filter((x) => !chain.includes(x))].indexOf(f);
    return FINDING_COLORS[idx % FINDING_COLORS.length]!;
  };

  const conf = Math.round(inv.rootCause.confidence * 100);
  const actions = dedupe([...chain, ...inv.findings].flatMap((f) => f.recommendations));

  const facts: Array<[string, string]> = [];
  if (ticket.incidentAt) facts.push([t(lang, 'incident'), fmtDateTime(ticket.incidentAt, tz)]);
  if (ticket.device || ticket.platform) facts.push([t(lang, 'device'), [ticket.device, ticket.platform].filter(Boolean).join(' · ')]);
  if (ticket.appVersion) facts.push([t(lang, 'app'), ticket.appVersion]);
  if (ticket.amounts.length) facts.push([t(lang, 'amount'), ticket.amounts.map((a) => fmtAmount(a, ticket.currency)).join(', ')]);

  const citedIds = new Set(inv.findings.flatMap((f) => f.evidence.map((e) => e.eventId)));

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t(lang, 'evidencePack'))} · ${esc(ticket.id)}</title>
<style>
:root{--bg:#0d0f12;--panel:#14171c;--panel2:#1a1e25;--line:#262b34;--ink:#e8e6e1;--mute:#8b929e;--faint:#5b626e;--accent:#ff6b4a;--ok:#34d399;--warn:#f5b83d;
--mono:ui-monospace,SFMono-Regular,"JetBrains Mono",Menlo,Consolas,monospace;--sans:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
@media (prefers-color-scheme:light){:root{--bg:#f6f4ef;--panel:#fff;--panel2:#f1eee7;--line:#e2ddd3;--ink:#1b1d21;--mute:#5d6470;--faint:#9aa0aa}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 var(--sans)}
.wrap{max-width:1180px;margin:0 auto;padding:40px 28px 80px}
.kicker{font:600 12px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--accent);display:flex;gap:14px;align-items:center}
.kicker .stamp{border:1.5px solid var(--accent);padding:5px 8px;border-radius:3px;transform:rotate(-2deg)}
h1{font-size:30px;line-height:1.2;margin:14px 0 6px;font-weight:700;letter-spacing:-.01em}
.sub{color:var(--mute);margin:0 0 26px}
.verdict{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px 24px;display:grid;grid-template-columns:1fr auto;gap:24px;align-items:center}
.chain{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.chain .step{display:flex;gap:10px;align-items:center;background:var(--panel2);border:1px solid var(--line);border-left:4px solid var(--c);padding:9px 13px;border-radius:9px;font-weight:600;font-size:14px}
.chain .step b{font:700 12px var(--mono);color:var(--c)}
.chain .arrow{color:var(--faint);font-size:18px}
.meter{text-align:right;min-width:130px}.meter .n{font:700 34px/1 var(--mono)}.meter .l{color:var(--mute);font-size:12px;text-transform:uppercase;letter-spacing:.08em}
.bar{height:6px;background:var(--line);border-radius:3px;margin-top:8px;overflow:hidden}.bar i{display:block;height:100%;background:var(--accent)}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:1px;background:var(--line);border:1px solid var(--line);border-radius:12px;overflow:hidden;margin:18px 0 8px}
.facts div{background:var(--panel);padding:12px 16px}.facts span{display:block;color:var(--mute);font-size:12px}.facts strong{font-weight:600}
.symptoms{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 0}
.sym{font-size:13px;padding:5px 11px;border-radius:99px;border:1px solid var(--line);background:var(--panel)}
.sym.ok{border-color:color-mix(in srgb,var(--ok) 50%,transparent)}.sym.ok::before{content:"✓ ";color:var(--ok);font-weight:700}
.sym.no{border-color:color-mix(in srgb,var(--warn) 60%,transparent)}.sym.no::before{content:"? ";color:var(--warn);font-weight:700}
h2{font-size:13px;font-family:var(--mono);text-transform:uppercase;letter-spacing:.12em;color:var(--mute);margin:46px 0 14px;font-weight:600}
.tl{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px 10px 8px;overflow-x:auto}
.tl svg{display:block;min-width:860px;width:100%;height:auto}
.legend{display:grid;grid-template-columns:auto auto auto 1fr;gap:6px 14px;margin:14px 6px 6px;font-size:13.5px;align-items:baseline}
.legend .num{font:700 12px var(--mono);width:22px;height:22px;border-radius:50%;display:inline-grid;place-items:center;color:#0d0f12}
.legend .tm{font-family:var(--mono);color:var(--mute);font-size:12.5px}.legend .lane{font-size:12px;color:var(--faint);font-family:var(--mono)}
.card{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--c);border-radius:12px;padding:20px 22px;margin:0 0 14px}
.card h3{margin:0 0 6px;font-size:18px}.meta{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 10px;font:12px var(--mono);color:var(--mute)}
.meta span{background:var(--panel2);border:1px solid var(--line);padding:3px 8px;border-radius:5px}
.ev{margin:14px 0 0;border-top:1px dashed var(--line)}
.evrow{display:grid;grid-template-columns:96px 140px 1fr;gap:12px;padding:10px 0;border-bottom:1px dashed var(--line);align-items:start}
.evrow .tm{font:12.5px var(--mono);color:var(--mute);padding-top:2px}.evrow .id{font:12px var(--mono);color:var(--c);padding-top:2px;word-break:break-all}
.evrow pre{margin:6px 0 0;font:12px/1.45 var(--mono);color:var(--mute);white-space:pre-wrap;word-break:break-all;background:var(--panel2);padding:8px 10px;border-radius:6px}
.recs{margin:12px 0 0;padding-left:18px;color:var(--ink)}.recs li{margin:4px 0}
.checklist{list-style:none;padding:0;margin:0;background:var(--panel);border:1px solid var(--line);border-radius:12px}
.checklist li{padding:12px 16px 12px 44px;border-bottom:1px solid var(--line);position:relative}.checklist li:last-child{border:0}
.checklist li::before{content:"";position:absolute;left:16px;top:15px;width:14px;height:14px;border:1.5px solid var(--faint);border-radius:3px}
ol.repro{background:var(--panel);border:1px solid var(--line);border-radius:12px;margin:0;padding:16px 16px 16px 42px}ol.repro li{margin:5px 0}
details{background:var(--panel);border:1px solid var(--line);border-radius:12px;margin:12px 0 0}summary{cursor:pointer;padding:12px 16px;font-weight:600}
details pre{margin:0;padding:14px 16px;font:12px/1.5 var(--mono);overflow-x:auto;border-top:1px solid var(--line)}
table{width:100%;border-collapse:collapse;font-size:13.5px;background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:9px 14px;border-bottom:1px solid var(--line)}th{color:var(--mute);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.06em}
.log td{font:12px/1.4 var(--mono);vertical-align:top}.log tr.cited td{background:color-mix(in srgb,var(--accent) 10%,transparent)}.log .ln{color:var(--faint);white-space:nowrap}
.lc{color:#4ac2ff}.ls{color:#a78bfa}.lu{color:#f5b83d}
.lvl-error,.lvl-fatal{color:#ff6b4a}.lvl-warn{color:#f5b83d}
footer{margin-top:50px;color:var(--faint);font-size:13px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px}
@media(max-width:720px){.verdict{grid-template-columns:1fr}.meter{text-align:left}.evrow{grid-template-columns:1fr}.legend{grid-template-columns:auto auto 1fr}.legend .lane{display:none}}
</style>
</head>
<body><div class="wrap">

<div class="kicker"><span class="stamp">${esc(t(lang, 'evidencePack'))}</span><span>${esc(ticket.id)}</span></div>
<h1>${esc(ticket.title.replace(new RegExp(`^${ticket.id.replace(/[-]/g, '\\-')}[:\\s]*`), ''))}</h1>
<p class="sub">${esc(t(lang, 'window'))}: ${fmtClock(ticket.windowStart, tz).slice(0, 8)} – ${fmtClock(ticket.windowEnd, tz).slice(0, 8)} · ${inv.sources.length} ${lang === 'ru' ? 'источника' : 'sources'} · ${inv.timeline.length} ${lang === 'ru' ? 'событий' : 'events'}</p>

<section class="verdict">
  <div>
    <div class="l" style="color:var(--mute);font-size:12px;text-transform:uppercase;letter-spacing:.08em;margin-bottom:10px">${esc(t(lang, 'chain'))}</div>
    <div class="chain">${
      chain.length
        ? chain.map((f, i) => `${i ? '<span class="arrow">→</span>' : ''}<span class="step" style="--c:${colorOf(f)}"><b>${i + 1}</b>${esc(f.title)}</span>`).join('')
        : `<span>${esc(inv.rootCause.narrative)}</span>`
    }</div>
  </div>
  <div class="meter"><div class="n">${conf}%</div><div class="l">${esc(t(lang, 'confidence'))}</div><div class="bar"><i style="width:${conf}%"></i></div></div>
</section>

<div class="facts">${facts.map(([k, v]) => `<div><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`).join('')}</div>
<div class="symptoms">${ticket.symptoms
    .map((s) => `<span class="sym ${inv.unexplained.includes(s) ? 'no' : 'ok'}" title="${esc(inv.unexplained.includes(s) ? t(lang, 'notExplained') : t(lang, 'explainedBy'))}">${esc(symptomName(s, lang))}</span>`)
    .join('')}</div>

${timelineSection(inv, chain, colorOf, evs, tz)}

<h2>${esc(t(lang, 'findings'))}</h2>
${inv.findings.length ? inv.findings.map((f) => findingCard(inv, f, colorOf(f), evs, tz)).join('\n') : `<p>${esc(t(lang, 'noFindings'))}</p>`}

${actions.length ? `<h2>${esc(t(lang, 'actions'))}</h2><ul class="checklist">${actions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}

<h2>${esc(t(lang, 'repro'))}</h2>
<ol class="repro">${inv.repro.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
<details><summary>${esc(t(lang, 'script'))} · repro.sh</summary><pre>${esc(inv.repro.script)}</pre></details>

<h2>${esc(t(lang, 'sources'))}</h2>
<table><thead><tr><th>Source</th><th>${esc(t(lang, 'lane'))}</th><th>${esc(t(lang, 'format'))}</th><th>${esc(t(lang, 'events'))}</th><th>${esc(t(lang, 'inWindow'))}</th></tr></thead><tbody>
${inv.sources.map((s) => `<tr><td>${esc(s.name)} <span style="color:var(--faint)">${esc(s.path)}</span></td><td>${esc(t(lang, s.lane))}</td><td>${esc(s.format)}</td><td>${s.events}</td><td>${s.inWindow}</td></tr>`).join('')}
</tbody></table>

<details><summary>${esc(t(lang, 'allEvents'))} (${inv.timeline.length})</summary>
<table class="log"><tbody>
${inv.timeline
    .map(
      (e) =>
        `<tr class="${citedIds.has(e.id) ? 'cited' : ''}"><td class="ln">${fmtClock(e.ts, tz)}</td><td class="ln ${e.lane === 'client' ? 'lc' : e.lane === 'server' ? 'ls' : 'lu'}">${esc(e.id)}</td><td class="lvl-${e.level}">${esc(oneLine(e.message, 260))}</td></tr>`,
    )
    .join('\n')}
</tbody></table></details>

<footer><span>🔒 ${inv.redactions} ${esc(t(lang, 'redacted'))}</span><span>${esc(t(lang, 'generated'))} ${esc(inv.tool.name)} v${esc(inv.tool.version)} · ${esc(inv.generatedAt)}</span></footer>
</div></body></html>
`;
}

function findingCard(inv: Investigation, f: Finding, c: string, evs: Map<string, LogEvent>, tz: number): string {
  const { lang } = inv;
  return `<article class="card" style="--c:${c}">
  <h3>${esc(f.title)}</h3>
  <div class="meta"><span>${esc(f.rule)}</span><span>${esc(t(lang, 'severity'))}: ${esc(severityName(f.severity, lang))}</span><span>${esc(t(lang, 'confidence'))}: ${Math.round(f.confidence * 100)}%</span></div>
  <p style="margin:0">${esc(f.summary)}</p>
  <div class="ev">${f.evidence
    .map((r) => {
      const e = evs.get(r.eventId);
      return `<div class="evrow"><div class="tm">${e ? fmtClock(e.ts, tz) : '—'}</div><div class="id">${esc(r.eventId)}</div><div>${esc(r.note)}${e ? `<pre>${esc(oneLine(e.raw, 400))}</pre>` : ''}</div></div>`;
    })
    .join('')}</div>
  <ul class="recs">${f.recommendations.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
</article>`;
}

function timelineSection(inv: Investigation, chain: Finding[], colorOf: (f: Finding) => string, evs: Map<string, LogEvent>, tz: number): string {
  const { lang } = inv;
  const marks: Array<{ e: LogEvent; note: string; c: string; f: Finding }> = [];
  const seen = new Set<string>();
  for (const f of chain.length ? chain : inv.findings.slice(0, 3)) {
    for (const r of f.evidence) {
      const e = evs.get(r.eventId);
      if (!e || seen.has(e.id)) continue;
      seen.add(e.id);
      marks.push({ e, note: r.note, c: colorOf(f), f });
    }
  }
  if (marks.length < 2) return '';
  marks.sort((a, b) => a.e.ts - b.e.ts);

  const W = 1120;
  const left = 120;
  const right = 30;
  const laneH = 92;
  const top = 26;
  const lanes = LANES.filter((l) => inv.timeline.some((e) => e.lane === l));
  const H = top + lanes.length * laneH + 34;
  const t0 = marks[0]!.e.ts;
  const t1 = marks[marks.length - 1]!.e.ts;
  const pad = Math.max((t1 - t0) * 0.06, 1000);
  const a = t0 - pad;
  const b = t1 + pad;
  const x = (ts: number) => left + ((ts - a) / (b - a)) * (W - left - right);
  const y = (l: Lane) => top + lanes.indexOf(l) * laneH + laneH / 2;
  // Collision avoidance: markers closer than 26px in one lane are fanned out vertically.
  const yOf = new Map<string, number>();
  const placed = new Map<Lane, Array<{ x: number; y: number }>>();
  for (const m of marks) {
    const xs = placed.get(m.e.lane) ?? [];
    const cx = x(m.e.ts);
    const base = y(m.e.lane);
    const offsets = [0, -17, 17, -34, 34];
    const off = offsets.find((o) => !xs.some((p) => Math.abs(p.x - cx) < 24 && p.y === base + o)) ?? 0;
    xs.push({ x: cx, y: base + off });
    placed.set(m.e.lane, xs);
    yOf.set(m.e.id, base + off);
  }
  const my = (e: LogEvent) => yOf.get(e.id) ?? y(e.lane);
  const laneName = { client: `📱 ${t(lang, 'client')}`, server: `🖥 ${t(lang, 'server')}`, upstream: `🏦 ${t(lang, 'upstream')}` };

  const parts: string[] = [];
  lanes.forEach((l, i) => {
    const yy = top + i * laneH;
    parts.push(`<rect x="${left}" y="${yy + 6}" width="${W - left - right}" height="${laneH - 12}" rx="8" fill="currentColor" opacity="0.035"/>`);
    parts.push(`<text x="12" y="${y(l) + 5}" font-size="13" font-weight="600" fill="currentColor" opacity="0.75">${esc(laneName[l])}</text>`);
  });
  // ticks
  const span = b - a;
  const step = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000].find((s) => span / s <= 9) ?? 900000;
  for (let ts = Math.ceil(a / step) * step; ts <= b; ts += step) {
    parts.push(`<line x1="${x(ts)}" x2="${x(ts)}" y1="${top}" y2="${H - 26}" stroke="currentColor" opacity="0.08"/>`);
    parts.push(`<text x="${x(ts)}" y="${H - 8}" font-size="11" text-anchor="middle" fill="currentColor" opacity="0.5" font-family="ui-monospace,monospace">${fmtClock(ts, tz).slice(0, 8)}</text>`);
  }
  // background events
  for (const e of inv.timeline) {
    if (e.ts < a || e.ts > b || !lanes.includes(e.lane)) continue;
    parts.push(`<line x1="${x(e.ts)}" x2="${x(e.ts)}" y1="${y(e.lane) - 9}" y2="${y(e.lane) + 9}" stroke="currentColor" opacity="0.22" stroke-width="1.5"/>`);
  }
  // connectors between consecutive marks of the same finding
  for (const f of new Set(marks.map((m) => m.f))) {
    const ms = marks.filter((m) => m.f === f);
    for (let i = 1; i < ms.length; i++) {
      const p = ms[i - 1]!;
      const q = ms[i]!;
      const x1 = x(p.e.ts);
      const y1 = my(p.e);
      const x2 = x(q.e.ts);
      const y2 = my(q.e);
      const mx = (x1 + x2) / 2;
      parts.push(`<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" fill="none" stroke="${p.c}" stroke-width="2" opacity="0.55" ${p.e.lane === q.e.lane ? 'stroke-dasharray="4 4"' : ''}/>`);
    }
  }
  // marks
  marks.forEach((m, i) => {
    parts.push(`<g><circle cx="${x(m.e.ts)}" cy="${my(m.e)}" r="11" fill="${m.c}" stroke="var(--panel)" stroke-width="3"><title>${esc(m.note)}</title></circle><text x="${x(m.e.ts)}" y="${my(m.e) + 4}" font-size="11" font-weight="700" text-anchor="middle" fill="#0d0f12" font-family="ui-monospace,monospace">${i + 1}</text></g>`);
  });

  const legend = marks
    .map((m, i) => `<span class="num" style="background:${m.c}">${i + 1}</span><span class="tm">${fmtClock(m.e.ts, tz)}</span><span class="lane">${esc(m.e.id)}</span><span>${esc(m.note)}</span>`)
    .join('');

  return `<h2>${esc(t(lang, 'sequence'))}</h2>
<div class="tl"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t(lang, 'timeline'))}">${parts.join('')}</svg>
<div class="legend">${legend}</div></div>`;
}
