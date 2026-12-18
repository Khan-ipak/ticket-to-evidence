/**
 * Detectors for money-flow outcomes and platform policies that are not crashes or timeouts:
 * operations stuck in PENDING, issuer declines (ISO 8583 response codes), late SMS delivery
 * for one-time codes, and app versions rejected by the server.
 */
import type { EvidenceRef, Finding, LogEvent } from '../types.js';
import { type Detector, L, groupBy, httpStatus, isMoneyPath, sec } from './util.js';
import { fmtClock } from '../time.js';

const ev = (e: LogEvent, note: string): EvidenceRef => ({ eventId: e.id, note });

const PENDING = /^(pending|processing|in_progress|accepted|unknown|queued|awaiting_confirmation)$/i;
const FINAL_OK = /^(completed|complete|success|succeeded|done|executed|settled|paid)$/i;
const FINAL_UNDONE = /^(reversed|refunded|cancelled|canceled|failed|rejected|declined|expired|voided)$/i;

/* -------------------------------------------------------------------------- */
/* Money operation left in PENDING (and possibly reversed later)              */
/* -------------------------------------------------------------------------- */
export const operationStuckPending: Detector = (ctx) => {
  const { lang, events, ticket } = ctx;
  const out: Finding[] = [];
  const byOp = groupBy(
    events.filter((e) => e.fields.operationId),
    (e) => e.fields.operationId,
  );
  for (const [opId, list] of byOp) {
    const pending = list.find((e) => PENDING.test(e.fields.state ?? '') || httpStatus(e) === 202);
    if (!pending || pending.ts < ticket.windowStart || pending.ts > ticket.windowEnd) continue;
    const reqIds = new Set(list.map((e) => e.fields.requestId).filter(Boolean));
    const related = events.filter((e) => e.fields.operationId === opId || (e.fields.requestId && reqIds.has(e.fields.requestId)));
    const money = related.some((e) => isMoneyPath(e.fields.path)) || related.some((e) => e.fields.amount);
    if (!money) continue;
    if (related.some((e) => FINAL_OK.test(e.fields.state ?? ''))) continue;

    const undone = related.find((e) => FINAL_UNDONE.test(e.fields.state ?? '') || /\b(revers(ed|al)|refund(ed)?|cancell?ed)\b/i.test(e.message) && e.ts > pending.ts);
    const start = related.find((e) => e.lane !== 'client') ?? pending;
    // Upstream lines around the operation that show the dependency never confirmed it.
    const upstream = events.filter(
      (e) =>
        e.lane === 'upstream' &&
        e.ts >= start.ts - 2_000 &&
        e.ts <= (undone?.ts ?? start.ts + 120_000) + 5_000 &&
        /no response|not respond|unknown|timed? ?out|not confirmed|unconfirmed|reconcil|revers/i.test(e.message),
    );
    const polls = related.filter((e) => e.ts > pending.ts && PENDING.test(e.fields.state ?? '') && e !== pending);
    const clientGaveUp = events.find((e) => e.lane === 'client' && e.ts > pending.ts && /stop(ped)? polling|give up|gave up/i.test(e.message));
    const amount = related.find((e) => e.fields.amount)?.fields.amount;
    const tz = ctx.tzOffsetMin ?? 0;

    const evidence: EvidenceRef[] = [ev(pending, L(lang, `Operation ${opId} accepted but left ${pending.fields.state ?? 'pending'}`, `Операция ${opId} принята, но осталась в статусе ${pending.fields.state ?? 'PENDING'}`))];
    for (const u of upstream.slice(0, 3)) evidence.push(ev(u, L(lang, 'Upstream did not confirm the operation', 'Внешняя система не подтвердила операцию')));
    if (polls.length) evidence.push(ev(polls[polls.length - 1]!, L(lang, `Still pending after ${polls.length} status check(s)`, `Всё ещё в обработке после ${polls.length} проверок статуса`)));
    if (clientGaveUp) evidence.push(ev(clientGaveUp, L(lang, 'App stops checking the status', 'Приложение перестаёт проверять статус')));
    if (undone) evidence.push(ev(undone, L(lang, `Operation ${undone.fields.state ?? 'reversed'} ${sec(undone.ts - pending.ts)} s later`, `Операция ${(undone.fields.state ?? 'отменена').toUpperCase()} через ${Math.round((undone.ts - pending.ts) / 60_000)} мин`)));

    const when = undone ? fmtClock(undone.ts, tz).slice(0, 5) : '';
    out.push({
      rule: 'operation_stuck_pending',
      title: undone
        ? L(lang, 'Money operation never completed and was reversed', 'Денежная операция не завершилась и была отменена')
        : L(lang, 'Money operation is stuck in PENDING', 'Денежная операция зависла в обработке'),
      severity: 'high',
      confidence: upstream.length ? 0.9 : 0.75,
      summary: undone
        ? L(
            lang,
            `${opId}${amount ? ` (${amount})` : ''} stayed pending because ${upstream.length ? 'the upstream never confirmed it' : 'no final status arrived'}; it was ${undone.fields.state?.toLowerCase() ?? 'reversed'} at ${when}. The recipient got nothing; the sender's funds were returned.`,
            `${opId}${amount ? ` (${amount})` : ''} остался в обработке, потому что ${upstream.length ? 'внешняя система так и не подтвердила зачисление' : 'финальный статус не пришёл'}; в ${when} операция отменена (${undone.fields.state ?? 'REVERSED'}). Получатель ничего не получил, деньги вернулись отправителю.`,
          )
        : L(
            lang,
            `${opId}${amount ? ` (${amount})` : ''} has no final status in the logs: funds are on hold and the recipient has not been credited.`,
            `У ${opId}${amount ? ` (${amount})` : ''} в логах нет финального статуса: деньги заблокированы, получателю не зачислены.`,
          ),
      evidence,
      explains: ['money_not_arrived', 'hang'],
      recommendations: undone
        ? [
            L(lang, `Tell the customer the transfer was cancelled at ${when} and the money returned to their card; they can retry.`, `Сообщить клиенту: перевод отменён в ${when}, деньги вернулись на карту, можно повторить.`),
            L(lang, 'Notify the customer (push) when a pending operation is reversed — the app stopped checking earlier.', 'Отправлять клиенту push при отмене зависшей операции — приложение перестало проверять статус раньше.'),
            L(lang, 'Alert when the share of operations pending > 5 min grows for an issuer.', 'Добавить алерт на рост доли операций в обработке дольше 5 минут по эмитенту.'),
          ]
        : [
            L(lang, 'Check the operation in the processing/reconciliation system before answering the customer.', 'Проверить операцию в процессинге/сверке, прежде чем отвечать клиенту.'),
            L(lang, 'Escalate to the upstream if no final status within the SLA.', 'Эскалировать во внешнюю систему, если финального статуса нет в рамках SLA.'),
          ],
      facts: { operationId: opId, reversed: undone ? 1 : 0 },
    });
  }
  return out.slice(0, 3);
};

/* -------------------------------------------------------------------------- */
/* Issuer / processing declines (ISO 8583 response codes)                     */
/* -------------------------------------------------------------------------- */
const RC: Record<string, { en: string; ru: string; customer: boolean }> = {
  '05': { en: 'do not honor', ru: 'эмитент отказал без уточнения причины', customer: true },
  '14': { en: 'invalid card number', ru: 'неверный номер карты', customer: true },
  '41': { en: 'lost card', ru: 'карта заявлена утерянной', customer: true },
  '43': { en: 'stolen card', ru: 'карта заявлена украденной', customer: true },
  '51': { en: 'insufficient funds', ru: 'недостаточно средств', customer: true },
  '54': { en: 'expired card', ru: 'срок действия карты истёк', customer: true },
  '55': { en: 'incorrect PIN', ru: 'неверный PIN', customer: true },
  '57': { en: 'transaction not permitted to cardholder', ru: 'операция запрещена для этой карты', customer: true },
  '61': { en: 'exceeds amount limit', ru: 'превышен лимит по сумме', customer: true },
  '62': { en: 'restricted card', ru: 'карта ограничена', customer: true },
  '65': { en: 'exceeds frequency limit', ru: 'превышен лимит по количеству операций', customer: true },
  '75': { en: 'PIN tries exceeded', ru: 'превышено число попыток ввода PIN', customer: true },
  '91': { en: 'issuer unavailable', ru: 'эмитент недоступен', customer: false },
  '96': { en: 'system malfunction', ru: 'системная ошибка процессинга', customer: false },
};

export const businessDecline: Detector = (ctx) => {
  const { lang } = ctx;
  const hits = ctx.windowEvents
    .map((e) => {
      const code = (e.fields.responseCode ?? '').replace(/^0+(?=\d\d$)/, '').padStart(2, '0');
      return code && code !== '00' && RC[code] ? { e, code } : undefined;
    })
    .filter((x): x is { e: LogEvent; code: string } => !!x);
  if (!hits.length) return [];
  const byCode = groupBy(hits, (h) => h.code);
  const [code, list] = [...byCode.entries()].sort((a, b) => b[1].length - a[1].length)[0]!;
  const info = RC[code]!;
  // Count attempts once: the same decline is usually logged by the backend and by processing.
  const attempts = Math.max(...[...groupBy(list, (h) => h.e.source).values()].map((l) => l.length));
  // Prefer a masked card number (what support and the customer recognize) over an internal id.
  const near = (e: LogEvent) => ctx.windowEvents.filter((x) => Math.abs(x.ts - e.ts) < 2_000);
  const card =
    list.flatMap((h) => near(h.e)).map((x) => x.fields.card ?? /\b(\d{4}\*{2,}\d{4})\b/.exec(x.message)?.[1]).find(Boolean) ??
    ctx.windowEvents.find((e) => e.fields.cardId)?.fields.cardId;
  const shownAs = ctx.windowEvents.find((e) => e.lane === 'client' && /declin|отклон|rad etil|not permitted|show alert|show error/i.test(e.message) && e.ts >= list[0]!.e.ts);
  const generic = !!shownAs && !new RegExp(info.en.split(' ')[0]!, 'i').test(shownAs.message) && !/средств|limit|лимит|PIN|срок/i.test(shownAs.message);

  const evidence: EvidenceRef[] = list.slice(0, 3).map((h) => ev(h.e, L(lang, `Declined: code ${h.code} (${info.en})`, `Отказ: код ${h.code} (${info.ru})`)));
  if (shownAs) evidence.push(ev(shownAs, generic ? L(lang, 'The app shows a generic message without the reason', 'Приложение показывает общее сообщение без причины') : L(lang, 'What the customer saw', 'Что увидел клиент')));

  return [
    {
      rule: 'business_decline',
      title: L(lang, `Declined by the card issuer: ${info.en} (code ${code})`, `Отказ эмитента: ${info.ru} (код ${code})`),
      severity: info.customer ? 'low' : 'medium',
      confidence: 0.92,
      summary: info.customer
        ? L(
            lang,
            `${attempts === 1 ? 'The attempt was' : `${attempts} attempts were`} declined with code ${code} — ${info.en}${card ? ` on card ${card}` : ''}. This is a decision of the card issuer, not a system failure.${generic ? ' The app did not tell the customer why.' : ''}`,
            `${attempts === 1 ? 'Операция отклонена' : `Отклонено попыток: ${attempts}`} с кодом ${code} — ${info.ru}${card ? ` (карта ${card})` : ''}. Это решение эмитента карты, а не сбой системы.${generic ? ' Приложение не сообщило клиенту причину.' : ''}`,
          )
        : L(lang, `${attempts} attempt(s) failed with code ${code} — ${info.en}: a processing/issuer-side problem.`, `Неудачных попыток: ${attempts}, код ${code} — ${info.ru}: проблема на стороне процессинга/эмитента.`),
      evidence,
      explains: ['error_shown'],
      recommendations: [
        ...(info.customer
          ? [L(lang, `Explain to the customer: ${info.en}${card ? ` on ${card}` : ''}; suggest another card or fixing the cause.`, `Объяснить клиенту: ${info.ru}${card ? ` на карте ${card}` : ''}; предложить другую карту или устранить причину.`)]
          : [L(lang, 'Check issuer/processing availability for this period.', 'Проверить доступность эмитента/процессинга за этот период.')]),
        ...(generic ? [L(lang, 'Map decline codes to clear messages in the app (and offer another card for code 51).', 'Показывать в приложении понятную причину отказа по коду (для кода 51 — предлагать другую карту).')] : []),
      ],
      facts: { code, attempts, card: card ?? '', customerSide: info.customer ? 1 : 0 },
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* One-time code delivered after it expired                                   */
/* -------------------------------------------------------------------------- */
export const smsDeliveryDelay: Detector = (ctx) => {
  const { lang, events } = ctx;
  const submits = ctx.windowEvents.filter((e) => e.fields.messageId && /submit|sent|send/i.test(e.message) && !/deliver|dlr/i.test(e.message));
  const rows: Array<{ submit: LogEvent; dlr: LogEvent; delay: number; ttl?: number; gen?: LogEvent }> = [];
  for (const s of submits) {
    const dlr = events.find((e) => e.fields.messageId === s.fields.messageId && e.ts > s.ts && /deliver|dlr/i.test(e.message + ' ' + (e.fields.dlr ?? '')));
    if (!dlr) continue;
    const otpId = s.fields.otpId;
    const gen = otpId ? events.find((e) => e.fields.otpId === otpId && e.fields.ttlSec) : undefined;
    rows.push({ submit: s, dlr, delay: dlr.ts - s.ts, ttl: gen ? Number(gen.fields.ttlSec) * 1000 : undefined, gen });
  }
  const late = rows.filter((r) => (r.ttl ? r.delay > r.ttl : r.delay > 60_000));
  if (!late.length) return [];
  const worst = late.reduce((a, b) => (b.delay > a.delay ? b : a));
  const provider = worst.submit.fields.provider ?? worst.dlr.fields.provider;
  const ttl = worst.ttl;
  const delays = late.map((r) => r.delay);
  const evidence: EvidenceRef[] = [];
  if (worst.gen) evidence.push(ev(worst.gen, L(lang, `Code created, valid for ${sec(ttl!)} s`, `Код создан, действует ${sec(ttl!)} с`)));
  evidence.push(ev(worst.submit, L(lang, `SMS handed to ${provider ?? 'the provider'}`, `SMS передано провайдеру ${provider ?? ''}`.trim())));
  evidence.push(ev(worst.dlr, L(lang, `Delivered after ${sec(worst.delay)} s`, `Доставлено через ${sec(worst.delay)} с`)));
  return [
    {
      rule: 'sms_delivery_delay',
      title: L(lang, `SMS codes arrive after they expire${provider ? ` (${provider})` : ''}`, `SMS-коды приходят уже истёкшими${provider ? ` (${provider})` : ''}`),
      severity: 'high',
      confidence: ttl ? 0.92 : 0.75,
      summary: L(
        lang,
        `${late.length} of ${rows.length} SMS were delivered in ${sec(Math.min(...delays))}–${sec(Math.max(...delays))} s${ttl ? `, while the code lives ${sec(ttl)} s` : ''}. Every code was already expired when the customer could type it.`,
        `${late.length} из ${rows.length} SMS доставлены за ${sec(Math.min(...delays))}–${sec(Math.max(...delays))} с${ttl ? `, а код живёт ${sec(ttl)} с` : ''}. Каждый код приходил клиенту уже истёкшим.`,
      ),
      evidence,
      explains: ['otp', 'cannot_login'],
      recommendations: [
        L(lang, `Escalate delivery latency to ${provider ?? 'the SMS provider'}; switch traffic to a backup provider meanwhile.`, `Эскалировать задержку доставки ${provider ?? 'SMS-провайдеру'}; на это время переключить трафик на резервного провайдера.`),
        L(lang, 'Alert on SMS delivery time (DLR) p95 > 30 s; offer push / in-app confirmation as a fallback.', 'Добавить алерт на время доставки SMS (DLR) p95 > 30 с; предложить подтверждение через push как запасной вариант.'),
      ],
      leadsTo: ['otp_problem'],
      facts: { maxDelayMs: worst.delay, ttlMs: ttl ?? 0 },
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* App version rejected by the server                                         */
/* -------------------------------------------------------------------------- */
export const clientVersionRejected: Detector = (ctx) => {
  const { lang } = ctx;
  const hits = ctx.windowEvents.filter(
    (e) => httpStatus(e) === 426 || /(app|client) version .*(below|not supported|unsupported|outdated|too old)|upgrade required|force[_ -]?update required|minimum supported version/i.test(e.message),
  );
  if (!hits.length) return [];
  const why = hits.find((e) => e.fields.minVersion || /version/i.test(e.message)) ?? hits[0]!;
  const appVersion = why.fields.appVersion ?? ctx.ticket.appVersion;
  const minVersion = why.fields.minVersion ?? /minimum(?: supported)? (?:version )?(\d+\.\d+(?:\.\d+)?)/i.exec(why.message)?.[1];
  const generic = ctx.windowEvents.find((e) => e.lane === 'client' && e.ts >= hits[0]!.ts && /unexpected status|something went wrong|что-то пошло не так|unknown error/i.test(e.message));
  const evidence: EvidenceRef[] = [ev(why, L(lang, `Server rejects app ${appVersion ?? ''}${minVersion ? ` (minimum ${minVersion})` : ''}`.trim(), `Сервер отклоняет приложение ${appVersion ?? ''}${minVersion ? ` (минимум ${minVersion})` : ''}`.trim()))];
  const r426 = hits.find((e) => httpStatus(e) === 426 && e !== why);
  if (r426) evidence.push(ev(r426, 'HTTP 426 Upgrade Required'));
  if (generic) evidence.push(ev(generic, L(lang, 'The old app does not handle 426 and shows a generic error', 'Старое приложение не обрабатывает 426 и показывает общую ошибку')));
  return [
    {
      rule: 'client_version_rejected',
      title: L(lang, `App version ${appVersion ?? ''} is no longer supported`.replace('  ', ' '), `Версия приложения ${appVersion ?? ''} больше не поддерживается`.replace('  ', ' ')),
      severity: 'medium',
      confidence: 0.93,
      summary: L(
        lang,
        `The server requires ${minVersion ? `at least ${minVersion}` : 'a newer app'} and answers ${appVersion ?? 'this version'} with 426.${generic ? ' The app shows a generic error instead of asking to update.' : ''}`,
        `Сервер требует ${minVersion ? `версию не ниже ${minVersion}` : 'более новое приложение'} и отвечает версии ${appVersion ?? ''} кодом 426.${generic ? ' Приложение показывает общую ошибку вместо просьбы обновиться.' : ''}`,
      ),
      evidence,
      explains: ['cannot_login', 'error_shown'],
      recommendations: [
        L(lang, 'Tell the customer to update the app from the store.', 'Попросить клиента обновить приложение в магазине приложений.'),
        L(lang, 'Before raising the minimum version, make sure the old versions render the 426 response as an "update the app" message (or use a remote force-update flag).', 'Прежде чем поднимать минимальную версию, убедиться, что старые версии показывают ответ 426 как «обновите приложение» (или использовать удалённый флаг принудительного обновления).'),
      ],
      facts: { appVersion: appVersion ?? '', minVersion: minVersion ?? '' },
    },
  ];
};
