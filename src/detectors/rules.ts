import type { EvidenceRef, Finding, LogEvent } from '../types.js';
import {
  type Detector,
  type DetectContext,
  L,
  groupBy,
  httpStatus,
  idemMissing,
  isMoneyPath,
  isSuccess,
  isTimeout,
  completion,
  latency,
  sec,
} from './util.js';
import { IOS_SYSTEM_IMAGES } from '../sources/ios.js';
import { accountLocked, businessDecline, clientVersionRejected, fraudBlock, operationStuckPending, providerNotConfirmed, smsDeliveryDelay, staleCache } from './business.js';

const ev = (e: LogEvent, note: string): EvidenceRef => ({ eventId: e.id, note });
const serverSide = (e: LogEvent) => e.lane !== 'client';
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/* -------------------------------------------------------------------------- */
/* 1. Client gave up, server finished anyway ("phantom failure")              */
/* -------------------------------------------------------------------------- */
export const clientTimeoutServerSuccess: Detector = (ctx) => {
  const { lang, events } = ctx;
  const out: Finding[] = [];
  const timeouts = ctx.windowEvents.filter((e) => e.lane === 'client' && isTimeout(e));
  const seen = new Set<string>();

  for (const t of timeouts) {
    const req = [...events]
      .reverse()
      .find((e) => e.lane === 'client' && e.ts <= t.ts && t.ts - e.ts <= 180_000 && e.fields.direction === 'request' && (!t.fields.path || e.fields.path === t.fields.path));
    if (!req) continue;
    const rid = req.fields.requestId ?? t.fields.requestId ?? nearestClientField(events, req, 'requestId');
    const key = rid ?? req.id;
    if (seen.has(key)) continue;

    let linkedBy: 'requestId' | 'time' = 'requestId';
    let related = rid ? events.filter((e) => serverSide(e) && e.fields.requestId === rid) : [];
    if (!related.length) {
      linkedBy = 'time';
      related = events.filter((e) => serverSide(e) && e.fields.path === req.fields.path && e.ts >= req.ts - 5_000 && e.ts <= t.ts + 120_000);
    }
    if (!related.length) continue;
    const late = related.filter((e) => e.ts >= t.ts - 1_000);
    const done = completion(late) ?? late.find((e) => httpStatus(e) === 499);
    if (!done) continue;
    seen.add(key);

    const first = related[0]!;
    const clientWait = t.ts - req.ts;
    const serverTook = done.ts - first.ts;
    const closed = related.find((e) => httpStatus(e) === 499 || /client (closed|disconnected|aborted)|broken pipe/i.test(e.message));

    const evidence: EvidenceRef[] = [
      ev(req, L(lang, `App sends ${req.fields.method ?? ''} ${req.fields.path ?? ''}${rid ? ` (requestId ${rid})` : ''}`, `Приложение отправляет ${req.fields.method ?? ''} ${req.fields.path ?? ''}${rid ? ` (requestId ${rid})` : ''}`)),
      ev(first, L(lang, 'Backend receives the same request', 'Бэкенд получает этот же запрос')),
      ev(t, L(lang, `App gives up after ${sec(clientWait)} s and reports a failure`, `Приложение сдаётся через ${sec(clientWait)} с и показывает ошибку`)),
      ev(done, L(lang, `…but the backend completes the operation ${sec(done.ts - t.ts)} s later`, `…а бэкенд завершает операцию через ${sec(done.ts - t.ts)} с после этого`)),
    ];
    if (closed && closed !== done) evidence.push(ev(closed, L(lang, 'Server notices the client already disconnected', 'Сервер фиксирует, что клиент уже отключился')));

    const money = isMoneyPath(req.fields.path);
    out.push({
      rule: 'client_timeout_server_success',
      title: L(lang, 'App reported failure, but the server completed the operation', 'Приложение показало ошибку, хотя сервер выполнил операцию'),
      severity: money ? 'high' : 'medium',
      confidence: linkedBy === 'requestId' ? 0.93 : 0.7,
      summary: L(
        lang,
        `The client timeout (${sec(clientWait)} s) is shorter than the time the backend needed (${sec(serverTook)} s). The user saw an error while the ${money ? 'money operation' : 'request'} actually succeeded.`,
        `Таймаут клиента (${sec(clientWait)} с) короче, чем время обработки на бэкенде (${sec(serverTook)} с). Пользователь увидел ошибку, хотя ${money ? 'денежная операция' : 'запрос'} на самом деле прошёл${money ? 'а' : ''}.`,
      ),
      evidence,
      explains: ['hang', 'error_shown', 'slow'],
      recommendations: [
        L(lang, 'Never show a terminal error for a money operation after a client timeout: show "status is being confirmed" and poll the operation status by its id.', 'Не показывать окончательную ошибку для денежной операции после клиентского таймаута: показывать «статус уточняется» и опрашивать статус операции по её id.'),
        L(lang, `Align timeouts: client timeout must exceed server/upstream timeout (now ${sec(clientWait)} s vs ${sec(serverTook)} s), or switch to async 202 + status polling.`, `Согласовать таймауты: клиентский должен быть больше серверного/внешнего (сейчас ${sec(clientWait)} с против ${sec(serverTook)} с) или перейти на асинхронную схему 202 + опрос статуса.`),
      ],
      leadsTo: ['duplicate_operation'],
      facts: { clientTimeoutMs: clientWait, serverMs: serverTook, path: req.fields.path ?? '', requestId: rid ?? '' },
    });
  }
  return out;
};

function nearestClientField(events: LogEvent[], near: LogEvent, field: string): string | undefined {
  let best: LogEvent | undefined;
  for (const e of events) {
    if (e.lane !== 'client' || !e.fields[field] || Math.abs(e.ts - near.ts) > 2_000) continue;
    if (!best || Math.abs(e.ts - near.ts) < Math.abs(best.ts - near.ts)) best = e;
  }
  return best?.fields[field];
}

/* -------------------------------------------------------------------------- */
/* 2. The same money operation executed twice                                 */
/* -------------------------------------------------------------------------- */
export const duplicateOperation: Detector = (ctx) => {
  const { lang, events } = ctx;
  const out: Finding[] = [];

  // First server-side event per requestId on a money-moving POST endpoint.
  const byReq = groupBy(
    events.filter((e) => serverSide(e) && e.fields.requestId),
    (e) => e.fields.requestId,
  );
  const ops: Array<{ rid: string; start: LogEvent; done?: LogEvent; opId?: string; amount?: string; userId?: string; idemKey?: string; idemMissing: boolean; path?: string; all: LogEvent[] }> = [];
  for (const [rid, list] of byReq) {
    const start = list.find((e) => e.fields.path) ?? list[0]!;
    const path = list.find((e) => e.fields.path)?.fields.path;
    const method = list.find((e) => e.fields.method)?.fields.method;
    if (!isMoneyPath(path) || (method && method !== 'POST')) continue;
    if (start.ts < ctx.ticket.windowStart || start.ts > ctx.ticket.windowEnd) continue;
    const done = completion(list);
    const clientSide = events.filter((e) => e.lane === 'client' && e.fields.requestId === rid);
    const idemKeyEv = [...list, ...clientSide].find((e) => e.fields.idempotencyKey !== undefined);
    ops.push({
      rid,
      start,
      done,
      opId: list.find((e) => e.fields.operationId)?.fields.operationId,
      amount: [...list, ...clientSide].find((e) => e.fields.amount)?.fields.amount,
      userId: [...list, ...clientSide].find((e) => e.fields.userId)?.fields.userId,
      idemKey: idemKeyEv?.fields.idempotencyKey,
      idemMissing: [...list, ...clientSide].some(idemMissing),
      path,
      all: [...clientSide, ...list],
    });
  }
  ops.sort((a, b) => a.start.ts - b.start.ts);

  const used = new Set<string>();
  for (let i = 0; i < ops.length; i++) {
    const a = ops[i]!;
    if (used.has(a.rid) || !a.done) continue;
    for (let j = i + 1; j < ops.length; j++) {
      const b = ops[j]!;
      if (b.start.ts - a.start.ts > 300_000) break;
      if (used.has(b.rid) || !b.done || b.path !== a.path) continue;
      if (a.amount && b.amount && a.amount !== b.amount) continue;
      // Different customers are never a duplicate; with no customer id on either side, require a matching amount.
      if (a.userId && b.userId && a.userId !== b.userId) continue;
      if (!(a.userId && b.userId) && !(a.amount && b.amount)) continue;
      if (a.opId && b.opId && a.opId === b.opId) continue; // idempotency worked: same operation returned
      used.add(a.rid);
      used.add(b.rid);

      const sameAmount = !!a.amount && a.amount === b.amount;
      const bothMissing = a.idemMissing && b.idemMissing;
      const differentKeys = !!a.idemKey && !!b.idemKey && !a.idemMissing && !b.idemMissing && a.idemKey !== b.idemKey;
      const sameKey = !!a.idemKey && a.idemKey === b.idemKey && !a.idemMissing;

      const cause = bothMissing
        ? L(lang, 'requests carry no idempotency key, so the backend cannot tell a retry from a new transfer', 'в запросах нет ключа идемпотентности, поэтому бэкенд не отличает повтор от нового перевода')
        : differentKeys
          ? L(lang, 'the app generates a new idempotency key on every retry instead of reusing it', 'приложение генерирует новый ключ идемпотентности на каждый повтор вместо переиспользования')
          : sameKey
            ? L(lang, 'the same idempotency key was sent, but the backend did not enforce it', 'ключ идемпотентности одинаковый, но бэкенд его не проверил')
            : L(lang, 'no deduplication of retried requests is visible in the logs', 'в логах не видно дедупликации повторных запросов');

      const evidence: EvidenceRef[] = [
        ev(a.start, L(lang, `1st request ${a.rid}${a.amount ? `, amount ${a.amount}` : ''}${a.idemMissing ? ', no idempotency key' : a.idemKey ? `, key ${a.idemKey}` : ''}`, `1-й запрос ${a.rid}${a.amount ? `, сумма ${a.amount}` : ''}${a.idemMissing ? ', без ключа идемпотентности' : a.idemKey ? `, ключ ${a.idemKey}` : ''}`)),
        ev(a.done!, L(lang, `executed${a.opId ? ` as ${a.opId}` : ''}`, `исполнен${a.opId ? ` как ${a.opId}` : ''}`)),
        ev(b.start, L(lang, `2nd request ${b.rid} ${sec(b.start.ts - a.start.ts)} s later${b.amount ? `, same amount ${b.amount}` : ''}${b.idemMissing ? ', no idempotency key' : b.idemKey ? `, key ${b.idemKey}` : ''}`, `2-й запрос ${b.rid} через ${sec(b.start.ts - a.start.ts)} с${b.amount ? `, та же сумма ${b.amount}` : ''}${b.idemMissing ? ', без ключа идемпотентности' : b.idemKey ? `, ключ ${b.idemKey}` : ''}`)),
        ev(b.done!, L(lang, `executed again${b.opId ? ` as ${b.opId}` : ''}: the customer is charged twice`, `исполнен повторно${b.opId ? ` как ${b.opId}` : ''}: клиенту списали дважды`)),
      ];
      const skip = b.all.find((e) => e.lane !== 'client' && /duplicate check skipped|dedup\w* skipped/i.test(e.message));
      if (skip) evidence.splice(3, 0, ev(skip, L(lang, 'Backend explicitly skips the duplicate check', 'Бэкенд явно пропускает проверку дубликата')));
      // Client side of the retry: the tap and the second request leaving the device.
      const retries = events.filter((e) => e.lane === 'client' && e.ts > a.start.ts && e.ts <= b.start.ts && /\bretry\b|повтор/iu.test(e.message) && e.fields.direction !== 'request');
      const retryTap = retries.find((e) => /tap|click|press|нажат/iu.test(e.message)) ?? retries[retries.length - 1];
      const clientReqB = [...events].reverse().find((e) => e.lane === 'client' && e.fields.direction === 'request' && e.fields.path === b.path && e.ts <= b.start.ts + 2_000 && b.start.ts - e.ts < 10_000);
      const extra: EvidenceRef[] = [];
      if (retryTap) extra.push(ev(retryTap, L(lang, 'Customer taps "Retry" after the error', 'Клиент нажимает «Повторить» после ошибки')));
      if (clientReqB) extra.push(ev(clientReqB, L(lang, `App sends the operation again as a new request ${b.rid}`, `Приложение отправляет операцию заново как новый запрос ${b.rid}`)));
      evidence.splice(2, 0, ...extra);

      out.push({
        rule: 'duplicate_operation',
        title: L(lang, 'The same money operation was executed twice', 'Одна и та же денежная операция исполнена дважды'),
        severity: 'critical',
        confidence: sameAmount && (bothMissing || differentKeys || sameKey) ? 0.96 : sameAmount ? 0.85 : 0.7,
        summary: L(
          lang,
          `Two ${a.path} requests ${sec(b.start.ts - a.start.ts)} s apart were both executed${a.opId && b.opId ? ` (${a.opId}, ${b.opId})` : ''}: ${cause}.`,
          `Два запроса ${a.path} с разницей ${sec(b.start.ts - a.start.ts)} с оба исполнены${a.opId && b.opId ? ` (${a.opId}, ${b.opId})` : ''}: ${cause}.`,
        ),
        evidence,
        explains: ['double_charge'],
        recommendations: [
          L(lang, `Refund/reverse the duplicate operation${b.opId ? ` ${b.opId}` : ''} and notify the customer.`, `Вернуть/сторнировать дублирующую операцию${b.opId ? ` ${b.opId}` : ''} и уведомить клиента.`),
          L(lang, 'Make Idempotency-Key mandatory on money-moving endpoints; reject requests without it (HTTP 400).', 'Сделать Idempotency-Key обязательным на денежных эндпоинтах; отклонять запросы без него (HTTP 400).'),
          L(lang, 'Generate the key once per user intent (on the confirm screen) and reuse it for every retry.', 'Генерировать ключ один раз на намерение пользователя (на экране подтверждения) и переиспользовать его при каждом повторе.'),
          L(lang, 'Add a backend safety net: block an identical transfer (same sender, recipient, amount) within N minutes without explicit confirmation.', 'Добавить страховку на бэкенде: блокировать идентичный перевод (тот же отправитель, получатель, сумма) в течение N минут без явного подтверждения.'),
        ],
        facts: { firstOp: a.opId ?? a.rid, duplicateOp: b.opId ?? b.rid, amount: a.amount ?? '', gapMs: b.start.ts - a.start.ts },
      });
      break;
    }
  }
  return out;
};

/* -------------------------------------------------------------------------- */
/* 3. Slow dependency                                                         */
/* -------------------------------------------------------------------------- */
export const slowDependency: Detector = (ctx) => {
  const { lang } = ctx;
  const anySlow = ctx.windowEvents.filter((e) => serverSide(e) && (latency(e) ?? 0) >= 10_000);
  if (!anySlow.length) return [];
  // Prefer the deepest dependency: if an upstream is slow, that's the origin.
  const up = anySlow.filter((e) => e.lane === 'upstream');
  const slow = up.length ? up : anySlow;
  const worst = slow.reduce((a, b) => ((latency(b) ?? 0) > (latency(a) ?? 0) ? b : a));
  const ms = latency(worst)!;
  const where = worst.lane === 'upstream' ? L(lang, `external dependency (${worst.source})`, `внешняя система (${worst.source})`) : worst.source;
  const baseline = ctx.events.filter((e) => e.source === worst.source && e.fields.path === worst.fields.path && (latency(e) ?? 0) > 0 && (latency(e) ?? 0) < 10_000);
  const median = baseline.length ? baseline.map((e) => latency(e)!).sort((a, b) => a - b)[Math.floor(baseline.length / 2)]! : undefined;

  const evidence = slow
    .sort((a, b) => (latency(b) ?? 0) - (latency(a) ?? 0))
    .slice(0, 3)
    .map((e) => ev(e, L(lang, `${e.fields.path ?? e.tag ?? e.source} took ${sec(latency(e)!)} s`, `${e.fields.path ?? e.tag ?? e.source} занял ${sec(latency(e)!)} с`)));

  return [
    {
      rule: 'slow_dependency',
      title: L(lang, `Latency spike in ${where}`, `Всплеск задержки: ${where}`),
      severity: ms >= 30_000 ? 'high' : 'medium',
      confidence: 0.9,
      summary: L(
        lang,
        `${cap(where)} answered in ${sec(ms)} s${median ? ` (typical: ${sec(median)} s, ×${Math.round(ms / median)})` : ''}.`,
        `${cap(where)} ответила за ${sec(ms)} с${median ? ` (обычно: ${sec(median)} с, ×${Math.round(ms / median)})` : ''}.`,
      ),
      evidence,
      explains: ['slow', 'hang'],
      recommendations: [
        L(lang, `Check ${worst.source} health/SLA for this period and add a latency alert (p99 > 10 s).`, `Проверить здоровье/SLA ${worst.source} за этот период и добавить алерт по задержке (p99 > 10 с).`),
        L(lang, 'Add a circuit breaker / bounded timeout towards this dependency with a clear "pending" outcome.', 'Добавить circuit breaker / ограниченный таймаут к этой зависимости с понятным статусом «в обработке».'),
      ],
      leadsTo: ['client_timeout_server_success', 'server_errors', 'provider_not_confirmed'],
      facts: { maxLatencyMs: ms, source: worst.source, medianMs: median ?? 0 },
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* 4. Crash                                                                   */
/* -------------------------------------------------------------------------- */
export const appCrash: Detector = (ctx) => {
  const { lang } = ctx;
  const out: Finding[] = [];
  const evs = ctx.windowEvents;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!;
    const android = e.lane === 'client' && /FATAL EXCEPTION/.test(e.message);
    const ios = e.lane === 'client' && /Terminating app|EXC_[A-Z_]+|SIGABRT|SIGSEGV/.test(e.message) && (e.level === 'fatal' || e.tag === 'crash');
    if (!android && !ios) continue;
    const tail = evs.slice(i + 1, i + 60).filter((x) => x.source === e.source && x.ts - e.ts < 2_000 && (x.tag === e.tag || !e.tag));
    const all = [e, ...tail];
    const proc = e.fields.process;

    let exName: string | undefined;
    let exLine: LogEvent = e;
    for (const x of all) {
      const n =
        /uncaught exception '([\w.]+)'/.exec(x.message)?.[1] ??
        /\b(EXC_[A-Z_]+(?: \(SIG[A-Z]+\))?)/.exec(x.message)?.[1] ??
        (android && !/^\s*at /.test(x.message) && x !== e ? (x.fields.error ?? /([\w.]+(?:Exception|Error))\b/.exec(x.message)?.[1]) : undefined);
      if (n) {
        exName = n.split('.').pop();
        exLine = x;
        // Prefer the Objective-C/Swift exception name over the Mach exception type.
        if (/uncaught exception/.test(x.message) || android) break;
      }
    }
    exName ??= 'Crash';

    const androidFrame = tail.find((x) => /^\s*at\s/.test(x.message) && !/^\s*at\s+(android|java|javax|kotlin|kotlinx|com\.android|dalvik|androidx)\./.test(x.message));
    const iosFrames = tail
      .map((x) => ({ x, m: /^\s*\d+\s+(\S+)\s+(?:\t)?0x[0-9a-f]+\s+(.+?)\s*$/.exec(x.message) }))
      .filter((f): f is { x: LogEvent; m: RegExpExecArray } => !!f.m && !IOS_SYSTEM_IMAGES.test(f.m[1]!));
    const iosFrame = iosFrames.find((f) => proc && f.m[1] === proc) ?? iosFrames[0];
    const frame = androidFrame ?? iosFrame?.x;
    const frameText = androidFrame ? androidFrame.message.trim().replace(/^at\s+/, '') : iosFrame ? iosFrame.m[2]!.replace(/\s+\+\s+\d+(?=\s*(\(|$))/, '') : undefined;

    const evidence = [ev(e, L(lang, 'Process crashes', 'Процесс падает'))];
    if (exLine !== e) evidence.push(ev(exLine, L(lang, `Exception: ${exName}`, `Исключение: ${exName}`)));
    if (frame) evidence.push(ev(frame, L(lang, 'First frame in app code', 'Первый кадр в коде приложения')));
    out.push({
      rule: 'app_crash',
      title: L(lang, `App crash: ${exName}`, `Падение приложения: ${exName}`),
      severity: 'high',
      confidence: 0.95,
      summary: L(lang, `The app crashed with ${exName}${frameText ? ` at ${frameText}` : ''}.`, `Приложение упало с ${exName}${frameText ? ` в ${frameText}` : ''}.`),
      evidence,
      explains: ['crash'],
      recommendations: [
        L(lang, 'Fix the crashing code path and add a regression test reproducing the preceding state.', 'Исправить падающий участок кода и добавить регрессионный тест, воспроизводящий предшествующее состояние.'),
        L(lang, 'Check crash-reporting (Crashlytics/Sentry) for how many users hit the same signature.', 'Проверить в Crashlytics/Sentry, сколько пользователей получили эту же сигнатуру.'),
      ],
      facts: { exception: exName },
    });
    i += tail.length; // one finding per crash
  }
  return out.slice(0, 3);
};

/* -------------------------------------------------------------------------- */
/* 5. ANR                                                                     */
/* -------------------------------------------------------------------------- */
export const anr: Detector = (ctx) => {
  const { lang } = ctx;
  const e = ctx.windowEvents.find((x) => /\bANR in\b|Application Not Responding|Input dispatching timed out/.test(x.message));
  if (!e) return [];
  return [
    {
      rule: 'anr',
      title: L(lang, 'Application Not Responding (main thread blocked)', 'ANR: приложение не отвечает (заблокирован главный поток)'),
      severity: 'high',
      confidence: 0.9,
      summary: L(lang, 'Android reported an ANR: work (likely network or disk I/O) is running on the main thread.', 'Android зафиксировал ANR: на главном потоке выполняется тяжёлая работа (вероятно, сеть или диск).'),
      evidence: [ev(e, 'ANR')],
      explains: ['hang', 'crash'],
      recommendations: [L(lang, 'Pull /data/anr/traces.txt for the main-thread stack and move blocking work off the UI thread.', 'Снять /data/anr/traces.txt со стеком главного потока и вынести блокирующую работу с UI-потока.')],
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* 6. Auth / session                                                          */
/* -------------------------------------------------------------------------- */
export const authExpired: Detector = (ctx) => {
  const { lang } = ctx;
  // A 401 at login / OTP verification means wrong or expired credentials, not an expired session.
  const credentialCheck = (e: LogEvent) => /\/(login|signin|sign-in|otp|verify|password|pin)\b/i.test(e.fields.path ?? '') || /\b(otp|one[- ]time|sms code|password|pin)\b/i.test(e.message);
  const hits = ctx.windowEvents.filter(
    (e) =>
      !credentialCheck(e) &&
      (httpStatus(e) === 401 || /token (has )?expired|invalid_token|jwt expired|session (has )?expired|refresh token (invalid|expired)|unauthori[sz]ed/i.test(e.message)),
  );
  if (!hits.length) return [];
  const refreshFail = hits.find((e) => /refresh/i.test(e.message));
  return [
    {
      rule: 'auth_expired',
      title: L(lang, 'Session/token expired during the flow', 'Сессия/токен истекли посреди сценария'),
      severity: 'medium',
      confidence: refreshFail ? 0.9 : 0.75,
      summary: L(
        lang,
        `${hits.length} unauthorized response(s)${refreshFail ? ', and token refresh failed' : ''}. The user was likely forced out of the flow.`,
        `${hits.length} ответ(ов) «не авторизован»${refreshFail ? ', обновление токена не удалось' : ''}. Пользователя, вероятно, выбросило из сценария.`,
      ),
      evidence: hits.slice(0, 4).map((e) => ev(e, httpStatus(e) === 401 ? 'HTTP 401' : L(lang, 'auth error', 'ошибка авторизации'))),
      explains: ['logout', 'error_shown', 'cannot_login'],
      recommendations: [
        L(lang, 'Refresh the token proactively before long flows (e.g. before the confirm/OTP screen).', 'Обновлять токен заранее перед длинными сценариями (например, перед экраном подтверждения/OTP).'),
        L(lang, 'Preserve the user’s draft operation across re-login.', 'Сохранять черновик операции пользователя при повторном входе.'),
      ],
      leadsTo: ['app_crash'],
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* 7. TLS / pinning                                                           */
/* -------------------------------------------------------------------------- */
export const tlsFailure: Detector = (ctx) => {
  const { lang } = ctx;
  const hits = ctx.windowEvents.filter((e) => /SSLHandshakeException|CertPathValidatorException|Certificate pinning failure|SSLPeerUnverifiedException|NSURLErrorServerCertificate|errSSL|-1202\b|certificate (has )?expired/i.test(e.message));
  if (!hits.length) return [];
  const pinning = hits.some((e) => /pinning|SSLPeerUnverified/i.test(e.message));
  return [
    {
      rule: 'tls_failure',
      title: pinning ? L(lang, 'Certificate pinning failure', 'Ошибка certificate pinning') : L(lang, 'TLS handshake failure', 'Ошибка TLS-рукопожатия'),
      severity: 'high',
      confidence: 0.9,
      summary: pinning
        ? L(lang, 'The server certificate does not match the pins shipped in the app (certificate rotated?) or traffic is intercepted (proxy/antivirus on the device).', 'Сертификат сервера не совпадает с пинами в приложении (сменили сертификат?) или трафик перехватывается (прокси/антивирус на устройстве).')
        : L(lang, 'The device could not establish a TLS connection (expired/untrusted certificate, wrong device clock, or interception).', 'Устройство не смогло установить TLS-соединение (просроченный/недоверенный сертификат, неверное время на устройстве или перехват).'),
      evidence: hits.slice(0, 3).map((e) => ev(e, 'TLS')),
      explains: ['cannot_login', 'error_shown'],
      recommendations: [
        L(lang, 'Ship backup pins (next certificate key) before rotating certificates.', 'Добавлять резервные пины (ключ следующего сертификата) до ротации сертификатов.'),
        L(lang, 'Ask the customer about VPN/antivirus/corporate proxy and the device date/time setting.', 'Уточнить у клиента про VPN/антивирус/корпоративный прокси и настройку даты/времени.'),
      ],
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* 8. Server errors                                                           */
/* -------------------------------------------------------------------------- */
export const serverErrors: Detector = (ctx) => {
  const { lang } = ctx;
  const errs = ctx.windowEvents.filter((e) => {
    const s = httpStatus(e);
    return s !== undefined && s >= 500 && s !== 499;
  });
  if (!errs.length) return [];
  const byPath = groupBy(errs, (e) => `${e.fields.path ?? e.source} ${e.fields.status}`);
  const [top, list] = [...byPath.entries()].sort((a, b) => b[1].length - a[1].length)[0]!;
  const gateway = list.some((e) => /^50[234]$/.test(e.fields.status ?? ''));
  return [
    {
      rule: 'server_errors',
      title: L(lang, `Server errors: ${top}`, `Ошибки сервера: ${top}`),
      severity: 'medium',
      confidence: 0.85,
      summary: L(lang, `${errs.length} HTTP 5xx response(s) in the window; most frequent: ${top} ×${list.length}.`, `${errs.length} ответ(ов) HTTP 5xx в окне; чаще всего: ${top} ×${list.length}.`),
      evidence: list.slice(0, 3).map((e) => ev(e, `HTTP ${e.fields.status}`)),
      explains: ['error_shown'],
      recommendations: [L(lang, 'Check the service error rate for this endpoint in the same period (is it one user or everyone?).', 'Проверить долю ошибок этого эндпоинта за тот же период (один пользователь или все?).')],
      leadsTo: gateway ? ['client_timeout_server_success'] : [],
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* 9. Network loss on device                                                  */
/* -------------------------------------------------------------------------- */
export const networkLoss: Detector = (ctx) => {
  const { lang } = ctx;
  const hits = ctx.windowEvents.filter(
    (e) => e.lane === 'client' && /UnknownHostException|ConnectException|NoRouteToHost|onLost\b|network (is )?unreachable|No address associated|NSURLErrorNotConnectedToInternet|-1009\b|NSURLErrorNetworkConnectionLost|-1005\b|ECONNRESET|Connection reset/i.test(e.message),
  );
  if (!hits.length) return [];
  return [
    {
      rule: 'network_loss',
      title: L(lang, 'Device lost network connectivity', 'Устройство теряло сеть'),
      severity: 'medium',
      confidence: 0.85,
      summary: L(lang, `${hits.length} connectivity error(s) on the device during the flow.`, `${hits.length} сетевых ошибок на устройстве во время сценария.`),
      evidence: hits.slice(0, 3).map((e) => ev(e, L(lang, 'network error', 'сетевая ошибка'))),
      explains: ['hang', 'error_shown'],
      recommendations: [L(lang, 'Retry money operations only with the same idempotency key, and resume status polling after reconnect.', 'Повторять денежные операции только с тем же ключом идемпотентности и возобновлять опрос статуса после восстановления сети.')],
      leadsTo: ['client_timeout_server_success'],
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* 10. OTP                                                                    */
/* -------------------------------------------------------------------------- */
export const otpProblem: Detector = (ctx) => {
  const { lang } = ctx;
  const hits = ctx.windowEvents.filter((e) => /(otp|sms[ _-]?code|verification code)\b.*\b(expired|invalid|not delivered|undelivered|failed|rejected)|sms\b.*\b(failed|undelivered|not delivered)|code expired/i.test(e.message));
  if (!hits.length) return [];
  return [
    {
      rule: 'otp_problem',
      title: L(lang, 'OTP / SMS code problem', 'Проблема с OTP / SMS-кодом'),
      severity: 'medium',
      confidence: 0.8,
      summary: L(lang, 'The one-time code was not delivered in time or was rejected.', 'Одноразовый код не доставлен вовремя или отклонён.'),
      evidence: hits.slice(0, 3).map((e) => ev(e, 'OTP')),
      explains: ['otp', 'error_shown'],
      recommendations: [L(lang, 'Check SMS provider delivery reports for this number and time; consider push/in-app OTP fallback.', 'Проверить отчёты о доставке SMS-провайдера по номеру и времени; рассмотреть резервный OTP через push/в приложении.')],
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* 11. Clock skew / wrong timezone (protects the correlation itself)          */
/* -------------------------------------------------------------------------- */
export const clockSkew: Detector = (ctx) => {
  const { lang, events } = ctx;
  const clientReq = events.filter((e) => e.lane === 'client' && e.fields.requestId && e.fields.direction === 'request');
  const deltas: Array<{ c: LogEvent; s: LogEvent; d: number }> = [];
  for (const c of clientReq) {
    const s = events.find((e) => serverSide(e) && e.fields.requestId === c.fields.requestId);
    if (s) deltas.push({ c, s, d: s.ts - c.ts });
  }
  const bad = deltas.filter((x) => x.d < -2_000 || x.d > 60_000);
  if (!bad.length) return [];
  const x = bad[0]!;
  const hours = Math.round(x.d / 3_600_000);
  return [
    {
      rule: 'clock_skew',
      title: L(lang, 'Device and server clocks disagree', 'Часы устройства и сервера расходятся'),
      severity: 'low',
      confidence: 0.8,
      summary: L(
        lang,
        `The server received request ${x.c.fields.requestId} ${sec(x.d)} s ${x.d < 0 ? 'before' : 'after'} the app sent it.${hours ? ` Looks like a ${Math.abs(hours)} h timezone mismatch — re-run with the correct --device-tz.` : ' The device clock is probably wrong.'}`,
        `Сервер получил запрос ${x.c.fields.requestId} на ${sec(Math.abs(x.d))} с ${x.d < 0 ? 'раньше' : 'позже'}, чем приложение его отправило.${hours ? ` Похоже на сдвиг часового пояса на ${Math.abs(hours)} ч — перезапустите с правильным --device-tz.` : ' Вероятно, неверное время на устройстве.'}`,
      ),
      evidence: [ev(x.c, L(lang, 'client sends', 'клиент отправляет')), ev(x.s, L(lang, 'server receives', 'сервер получает'))],
      explains: [],
      recommendations: [L(lang, 'Correlate by requestId rather than by time; log server time in API responses.', 'Связывать события по requestId, а не по времени; логировать серверное время в ответах API.')],
      facts: { skewMs: x.d },
    },
  ];
};

export const DETECTORS: Detector[] = [
  clientTimeoutServerSuccess,
  duplicateOperation,
  slowDependency,
  appCrash,
  anr,
  authExpired,
  tlsFailure,
  serverErrors,
  networkLoss,
  otpProblem,
  clockSkew,
  operationStuckPending,
  businessDecline,
  smsDeliveryDelay,
  clientVersionRejected,
  providerNotConfirmed,
  staleCache,
  accountLocked,
  fraudBlock,
];

export function runDetectors(ctx: DetectContext): Finding[] {
  return DETECTORS.flatMap((d) => d(ctx));
}
