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
  '59': { en: 'suspected fraud', ru: 'подозрение на мошенничество', customer: true },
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

/* -------------------------------------------------------------------------- */
/* Paid at the bank, the service provider never confirmed                     */
/* -------------------------------------------------------------------------- */
const PROVIDER_FAIL = /(notify|notification|callback|delivery to provider|provider)\b.*\b(failed|error|timeout|rejected)|not confirmed by provider|manual queue|provider (error|rejected|unavailable)/i;

export const providerNotConfirmed: Detector = (ctx) => {
  const { lang, events, ticket } = ctx;
  const out: Finding[] = [];
  const byOp = groupBy(
    events.filter((e) => e.fields.operationId),
    (e) => e.fields.operationId,
  );
  for (const [opId, list] of byOp) {
    const done = list.find((e) => FINAL_OK.test(e.fields.state ?? ''));
    if (!done || done.ts < ticket.windowStart || done.ts > ticket.windowEnd) continue;
    const fails = list.filter((e) => e.ts >= done.ts && (PROVIDER_FAIL.test(e.message) || /^(not_confirmed|failed|rejected|unknown)$/i.test(e.fields.providerState ?? '')));
    if (!fails.length) continue;
    // A later confirmation means the retry worked: nothing to report.
    const confirmed = list.some((e) => e.ts > fails[0]!.ts && (/^(confirmed|delivered|success|completed)$/i.test(e.fields.providerState ?? '') || /(provider|notify|callback)\b.*\b(confirmed|succeeded|delivered|ok)\b/i.test(e.message)) && !PROVIDER_FAIL.test(e.message));
    if (confirmed) continue;
    const last = fails[fails.length - 1]!;
    const provider = list.find((e) => e.fields.provider)?.fields.provider;
    const manual = fails.some((e) => /manual queue|manual/i.test(e.message));
    const shownOk = events.find((e) => e.lane === 'client' && e.ts >= done.ts - 5_000 && e.ts <= done.ts + 60_000 && /success|успешно|muvaffaqiyatli/i.test(e.message));
    const evidence: EvidenceRef[] = [ev(done, L(lang, `Bank side: ${opId} completed (card debited)`, `На стороне банка: ${opId} выполнен (деньги списаны)`))];
    if (shownOk) evidence.push(ev(shownOk, L(lang, 'App shows "success" before the provider confirmed', 'Приложение показывает «успешно» до подтверждения поставщиком')));
    for (const f of fails.slice(0, 3)) evidence.push(ev(f, L(lang, `Provider${provider ? ` ${provider}` : ''} did not confirm`, `Поставщик${provider ? ` ${provider}` : ''} не подтвердил платёж`)));
    if (fails.length > 3) evidence.push(ev(last, L(lang, manual ? 'Gave up, moved to manual queue' : 'Last failed attempt', manual ? 'Попытки исчерпаны, платёж в ручной очереди' : 'Последняя неудачная попытка')));
    out.push({
      rule: 'provider_not_confirmed',
      title: L(lang, 'Paid at the bank, but the service provider never got the payment', 'Банк списал деньги, но поставщик услуги платёж не получил'),
      severity: 'high',
      confidence: 0.9,
      summary: L(
        lang,
        `${opId} is completed at the bank, but notifying ${provider ?? 'the provider'} failed ${fails.length} time(s)${manual ? ' and the payment was moved to a manual queue' : ''}. The provider does not see the payment.`,
        `${opId} выполнен в банке, но уведомить ${provider ?? 'поставщика'} не удалось (${fails.length} попытк.)${manual ? ', платёж ушёл в ручную очередь' : ''}. Поставщик платежа не видит.`,
      ),
      evidence,
      explains: ['money_not_arrived'],
      recommendations: [
        L(lang, `Resend ${opId} to the provider from the manual queue (or refund) and tell the customer when.`, `Повторно отправить ${opId} поставщику из ручной очереди (или вернуть деньги) и сообщить клиенту срок.`),
        ...(shownOk ? [L(lang, 'Show "payment accepted, waiting for the provider" until the provider confirms, not "success".', 'До подтверждения поставщиком показывать «платёж принят, ожидаем подтверждения», а не «успешно».')] : []),
        L(lang, `Alert on provider notify failures for ${provider ?? 'each provider'}.`, `Добавить алерт на ошибки уведомления поставщика ${provider ?? ''}.`.trim()),
      ],
      facts: { operationId: opId, attempts: fails.length },
    });
  }
  return out.slice(0, 3);
};

/* -------------------------------------------------------------------------- */
/* Stale data served from a cache                                             */
/* -------------------------------------------------------------------------- */
const secs = (v: string | undefined) => (v === undefined ? undefined : Number(String(v).replace(/s$/i, '')));

export const staleCache: Detector = (ctx) => {
  const { lang, events } = ctx;
  const hits = ctx.windowEvents.filter((e) => /hit/i.test(e.fields.cache ?? '') || /\bcache[= ]hit\b/i.test(e.message));
  const stale = hits
    .map((e) => {
      const age = secs(e.fields.ageSec ?? e.fields.age);
      const ttl = secs(e.fields.ttlSec ?? e.fields.ttl);
      return { e, age, ttl };
    })
    .filter((x) => x.age !== undefined && Number.isFinite(x.age) && (x.ttl ? x.age > x.ttl * 2 : x.age > 600));
  if (!stale.length) return [];
  const worst = stale.reduce((a, b) => (b.age! > a.age! ? b : a));
  const invalidation = events.find((e) => e.ts <= worst.e.ts && /invalidat\w*.*(fail|error)|(purge|evict)\w*.*(fail|error)|cache.*(publish|broker).*(fail|unavailable)/i.test(e.message));
  const changed = events.find((e) => e.ts < worst.e.ts && e.ts > worst.e.ts - worst.age! * 1000 && FINAL_OK.test(e.fields.state ?? '') && (e.fields.amount || e.fields.operationId));
  const path = worst.e.fields.path ?? stale.find((x) => x.e.fields.path)?.e.fields.path;
  const evidence: EvidenceRef[] = [];
  if (changed) evidence.push(ev(changed, L(lang, `Data changed: ${changed.fields.operationId ?? 'operation'} posted`, `Данные изменились: проведена операция ${changed.fields.operationId ?? ''}`.trim())));
  if (invalidation) evidence.push(ev(invalidation, L(lang, 'Cache invalidation failed', 'Сброс кэша не удался')));
  for (const s of stale.slice(0, 2)) evidence.push(ev(s.e, L(lang, `Served from cache, ${Math.round(s.age! / 60)} min old${s.ttl ? ` (TTL ${s.ttl} s)` : ''}`, `Ответ из кэша возрастом ${Math.round(s.age! / 60)} мин${s.ttl ? ` (TTL ${s.ttl} с)` : ''}`)));
  return [
    {
      rule: 'stale_cache',
      title: L(lang, `Outdated data from cache${path ? ` (${path})` : ''}`, `Устаревшие данные из кэша${path ? ` (${path})` : ''}`),
      severity: 'medium',
      confidence: worst.ttl ? 0.92 : 0.75,
      summary: L(
        lang,
        `${path ?? 'The response'} is served from cache ${Math.round(worst.age! / 60)} min old${worst.ttl ? ` while its TTL is ${worst.ttl} s` : ''}${changed ? `, after ${changed.fields.operationId ?? 'a change'} was posted` : ''}${invalidation ? '; the invalidation failed' : ''}. The customer sees data from before the change.`,
        `${path ?? 'Ответ'} отдаётся из кэша возрастом ${Math.round(worst.age! / 60)} мин${worst.ttl ? ` при TTL ${worst.ttl} с` : ''}${changed ? `, хотя после этого проведена операция ${changed.fields.operationId ?? ''}` : ''}${invalidation ? '; сброс кэша не удался' : ''}. Клиент видит данные до изменения.`,
      ),
      evidence,
      explains: ['wrong_balance'],
      recommendations: [
        L(lang, 'Purge the cache entry for this customer now.', 'Сбросить запись кэша для этого клиента.'),
        L(lang, 'Enforce the TTL at the cache (max-age), retry failed invalidations, alert on cache age > TTL.', 'Соблюдать TTL на уровне кэша (max-age), повторять неудачные сбросы, алерт на возраст кэша больше TTL.'),
      ],
      facts: { ageSec: worst.age!, ttlSec: worst.ttl ?? 0 },
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* Login locked after failed attempts / rate limited                          */
/* -------------------------------------------------------------------------- */
export const accountLocked: Detector = (ctx) => {
  const { lang } = ctx;
  const tz = ctx.tzOffsetMin ?? 0;
  // Login/account locks only: a blocked *card* is antifraud's business (fraud_block).
  const lock = ctx.windowEvents.find(
    (e) => !/\bcard\b|карт/i.test(e.message) && (/locked after|account (is )?(locked|blocked)|(login|sign-?in|user) (is )?(temporarily )?(locked|blocked)|too many (failed )?(attempts|tries)/i.test(e.message) || !!e.fields.lockedUntil),
  );
  const r423 = ctx.windowEvents.filter((e) => httpStatus(e) === 423);
  const r429 = ctx.windowEvents.filter((e) => httpStatus(e) === 429);
  if (!lock && !r423.length && !r429.length) return [];
  const rateOnly = !lock && !r423.length;
  const until = (lock?.fields.lockedUntil && Date.parse(lock.fields.lockedUntil)) || undefined;
  const why = `${lock?.fields.lockReason ?? ''} ${lock?.message ?? ''}`;
  const reason = /pin/i.test(why) ? 'PIN' : /password|парол/i.test(why) ? L(lang, 'password', 'пароля') : /otp|sms|code|код/i.test(why) ? L(lang, 'code', 'кода') : undefined;
  const attempts = lock?.fields.failedAttempts ?? /after (\d+)/.exec(lock?.message ?? '')?.[1];
  const shown = ctx.windowEvents.find((e) => e.lane === 'client' && /try again later|попробуйте позже|keyinroq|something went wrong|что-то пошло не так/i.test(e.message));
  const firstFail = ctx.windowEvents.find((e) => httpStatus(e) === 401 && /pin|password|login|auth/i.test((e.fields.path ?? '') + e.message));
  const evidence: EvidenceRef[] = [];
  if (firstFail) evidence.push(ev(firstFail, L(lang, 'First failed attempt', 'Первая неудачная попытка')));
  if (lock) evidence.push(ev(lock, L(lang, `Locked${attempts ? ` after ${attempts} failed attempts` : ''}${until ? ` until ${fmtClock(until, tz).slice(0, 5)}` : ''}`, `Заблокировано${attempts ? ` после ${attempts} неудачных попыток` : ''}${until ? ` до ${fmtClock(until, tz).slice(0, 5)}` : ''}`)));
  const resp = r423[0] ?? r429[0];
  if (resp) evidence.push(ev(resp, `HTTP ${httpStatus(resp)}`));
  if (shown) evidence.push(ev(shown, L(lang, 'The app shows no reason and no unlock time', 'Приложение не показывает причину и время разблокировки')));
  return [
    {
      rule: 'account_locked',
      title: rateOnly
        ? L(lang, 'Requests are rate-limited (HTTP 429)', 'Запросы ограничены по частоте (HTTP 429)')
        : L(lang, `Login is locked${reason ? ` after failed ${reason} attempts` : ''}`, `Вход заблокирован${reason ? ` после неверного ввода ${reason}` : ''}`),
      severity: 'low',
      confidence: lock ? 0.93 : 0.8,
      summary: rateOnly
        ? L(lang, `${r429.length} request(s) rejected with 429 Too Many Requests.`, `${r429.length} запрос(ов) отклонены с кодом 429 Too Many Requests.`)
        : L(
            lang,
            `This is a protection, not a failure: ${attempts ? `${attempts} wrong attempts` : 'repeated failures'} locked the login${until ? ` until ${fmtClock(until, tz).slice(0, 5)}` : ''}.${shown ? ' The app only says "try again later".' : ''}`,
            `Это защита, а не сбой: ${attempts ? `после ${attempts} неверных попыток` : 'после повторных ошибок'} вход заблокирован${until ? ` до ${fmtClock(until, tz).slice(0, 5)}` : ''}.${shown ? ' Приложение пишет только «Попробуйте позже».' : ''}`,
          ),
      evidence,
      explains: ['cannot_login', 'error_shown'],
      recommendations: rateOnly
        ? [L(lang, 'Check what client loop causes the burst; show a clear wait message.', 'Проверить, какой цикл в клиенте создаёт всплеск запросов; показывать понятное сообщение об ожидании.')]
        : [
            L(lang, `Tell the customer why${until ? ` and when it unlocks (${fmtClock(until, tz).slice(0, 5)})` : ''}; offer recovery via SMS / call center.`, `Объяснить клиенту причину${until ? ` и время разблокировки (${fmtClock(until, tz).slice(0, 5)})` : ''}; предложить восстановление через SMS / колл-центр.`),
            L(lang, 'Show the lock reason and unlock time in the app for HTTP 423.', 'Для ответа 423 показывать в приложении причину блокировки и время разблокировки.'),
          ],
      facts: { until: until ?? 0 },
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* Blocked by antifraud                                                       */
/* -------------------------------------------------------------------------- */
export const fraudBlock: Detector = (ctx) => {
  const { lang } = ctx;
  const blocks = ctx.windowEvents.filter(
    (e) => (/antifraud|anti-fraud|fraud|risk/i.test(`${e.tag ?? ''} ${e.source} ${e.message}`) && /block|declin|deny|reject/i.test(`${e.fields.action ?? ''} ${e.message}`)) || e.fields.responseCode === '59',
  );
  if (!blocks.length) return [];
  const ruleEv = blocks.find((e) => e.fields.rule || e.fields.score);
  const cardBlock = blocks.find((e) => /card.*(temporar\w*|fully)? ?block|CARD_TEMP_BLOCK|card blocked/i.test(`${e.fields.action ?? ''} ${e.message}`));
  const card = blocks.map((e) => e.fields.card).find(Boolean);
  // The same attempt is logged by antifraud and by processing: count per source, take the max.
  const attempts = Math.max(1, ...[...groupBy(blocks.filter((e) => e !== cardBlock), (e) => e.source).values()].map((l) => l.length));
  const evidence: EvidenceRef[] = [];
  if (ruleEv) evidence.push(ev(ruleEv, L(lang, `Rule ${ruleEv.fields.rule ?? ''}: risk score ${ruleEv.fields.score ?? '?'}${ruleEv.fields.threshold ? ` > ${ruleEv.fields.threshold}` : ''}`.trim(), `Правило ${ruleEv.fields.rule ?? ''}: оценка риска ${ruleEv.fields.score ?? '?'}${ruleEv.fields.threshold ? ` при пороге ${ruleEv.fields.threshold}` : ''}`.trim())));
  const rc59 = blocks.find((e) => e.fields.responseCode === '59');
  if (rc59) evidence.push(ev(rc59, L(lang, 'Declined: code 59 (suspected fraud)', 'Отказ: код 59 (подозрение на мошенничество)')));
  if (cardBlock) evidence.push(ev(cardBlock, L(lang, 'The whole card is temporarily blocked', 'Карта временно заблокирована целиком')));
  return [
    {
      rule: 'fraud_block',
      title: cardBlock ? L(lang, 'Card blocked by antifraud', 'Карта заблокирована антифродом') : L(lang, 'Payment blocked by antifraud', 'Платёж заблокирован антифродом'),
      severity: 'medium',
      confidence: ruleEv ? 0.93 : 0.8,
      summary: L(
        lang,
        `Antifraud blocked ${attempts} attempt(s)${card ? ` on ${card}` : ''}${ruleEv?.fields.rule ? ` by rule ${ruleEv.fields.rule}` : ''}.${cardBlock ? ' After repeated attempts the whole card was temporarily blocked, so other payments fail too.' : ''} This is a protection decision, not a system failure.`,
        `Антифрод заблокировал попыток: ${attempts}${card ? ` (карта ${card})` : ''}${ruleEv?.fields.rule ? `, правило ${ruleEv.fields.rule}` : ''}.${cardBlock ? ' После повторной попытки карта временно заблокирована целиком — поэтому не проходят и другие оплаты.' : ''} Это защитное решение, а не сбой системы.`,
      ),
      evidence,
      explains: ['error_shown'],
      recommendations: [
        L(lang, 'Verify the customer and confirm the operation (app or call center) to unblock the card.', 'Подтвердить личность клиента и операцию (в приложении или через колл-центр), чтобы разблокировать карту.'),
        L(lang, 'Offer a "travel mode" before trips abroad; tell the customer the reason instead of a generic decline.', 'Предлагать «режим путешествия» перед поездками; сообщать клиенту причину вместо общего отказа.'),
      ],
      leadsTo: ['business_decline'],
      facts: { cardBlocked: cardBlock ? 1 : 0 },
    },
  ];
};
