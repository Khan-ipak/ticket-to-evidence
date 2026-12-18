import type { Symptom, TicketFacts } from './types.js';
import { wallToUtc } from './time.js';

/**
 * Multilingual keyword map (English, Russian, Uzbek latin/cyrillic).
 * Matching is case-insensitive on the raw ticket text.
 */
const SYMPTOMS: Record<Symptom, RegExp[]> = {
  double_charge: [
    /double[- ]?(charg|debit|payment)|charged twice|debited twice|two (charges|debits)|duplicate (payment|transfer|charge)/i,
    /(списал|снял|списан|снят)\p{L}*\s+(дважды|два раза|двойн)|дважды\s+(списал|снял|спис)|двойн\p{L}+\s+(списан|оплат|перевод)|два раза\s+(списал|снял)|два (sms|смс)\p{L}* о списании/iu,
    /ikki marta\s+(yechil|yechib|o['‘`]?tdi|to['‘`]?la)|ikki baravar/iu,
  ],
  hang: [
    /\b(hang|hung|stuck|froze|frozen|spinner|spinning|loading forever|infinite loading)\b/i,
    /завис|зависл|крутил|крутит|крутилк|бесконечн\p{L}* загрузк|долго (гру|крут)|не грузит|подвис/iu,
    /qotib qol|osilib qol|yuklanmayapti|aylanib turibdi/iu,
  ],
  error_shown: [
    /\berror\b|went wrong|failed|failure|declined|(didn'?t|doesn'?t|does not|did not) go through|try again later/i,
    /ошибк|не удалось|что-то пошло не так|отказ|отклон|не прош[её]л|не прошла|не проходит|попробуйте позже/iu,
    /xato|xatolik|amalga oshmadi|rad etildi|eskirgan|o['ʻ‘`]tmadi/iu,
  ],
  money_not_arrived: [
    /(not|never|didn'?t|hasn'?t|has not) (arrive|receive|credit|got|get)|money (is )?missing|not credited|where is (my|the) money/i,
    /не (пришл|поступил|зачисл|дошл|получил)|деньги не|где (мои )?деньги|до сих пор (ничего )?нет|ничего не (пришло|получил)|завис\p{L}* в обработке/iu,
    /pul (kelmadi|tushmadi|yetib kelmadi)|tushmadi|pul qayerda|hali ham (kelmadi|yo['ʻ‘`]q)/iu,
  ],
  crash: [
    /\bcrash|closes itself|force clos|app (closed|quit)|kicks? me out of the app/i,
    /вылет|крашит|закрывается сам|самопроизвольно закр/iu,
    /yopilib qol|chiqib ket/iu,
  ],
  logout: [
    /logged out|log(s|ged)? me out|session expired|signed out/i,
    /выкинул\p{L}* из (аккаунт|приложен)|разлогин|сесси\p{L}+ (истекл|законч)/iu,
    /akkauntdan chiqarib/iu,
  ],
  otp: [/\b(otp|sms code|verification code|one[- ]time)\b/i, /смс[- ]?код|sms[- ]?код|код подтвержд|код не прих/iu, /sms[- ]?kod|tasdiqlash kodi/iu],
  cannot_login: [/can'?t (log ?in|sign in)|unable to (log ?in|sign in)|login fail/i, /не могу (войти|зайти)|не входит|не пускает/iu, /kira olmayapman/iu],
  slow: [/\b(slow|takes forever|very long)\b/i, /медленн|тормоз|очень долго|долго/iu, /sekin/iu],
  wrong_balance: [
    /wrong balance|balance (is )?(wrong|not updated|outdated|stale|old)|old balance/i,
    /(неправильн|неверн|стар|не тот)\p{L}* баланс|баланс\p{L}* (старый|неправильн|неверн|не обнов|не измен)|не обновля\p{L}* баланс/iu,
    /balans (noto['ʻ‘`]g['ʻ‘`]ri|yangilanmadi|eski|o['ʻ‘`]zgarmadi)/iu,
  ],
};

const CURRENCY: Array<[RegExp, string]> = [
  [/^(сум|sum|so['‘`]?m|uzs)$/i, 'UZS'],
  [/^(руб|rub|₽|р\.?)$/i, 'RUB'],
  [/^(usd|\$|долл\w*)$/i, 'USD'],
  [/^(eur|€|евро)$/i, 'EUR'],
  [/^(kzt|тенге|₸)$/i, 'KZT'],
];

export interface ParseTicketOptions {
  /** Offset (minutes east of UTC) of times written in the ticket. */
  tzOffsetMin: number;
  /** Fallback id, e.g. derived from the file name. */
  fallbackId?: string;
  /** Used when the ticket mentions a date without a year. */
  referenceYear?: number;
}

function firstMatch(re: RegExp, s: string): RegExpExecArray | null {
  re.lastIndex = 0;
  return re.exec(s);
}

export function parseTicket(text: string, opts: ParseTicketOptions): TicketFacts {
  const lines = text.split(/\r?\n/);
  const titleLine = lines.find((l) => l.trim().length > 0) ?? 'Untitled ticket';
  const title = titleLine.replace(/^#+\s*/, '').replace(/^(subject|тема|mavzu)\s*:\s*/i, '').trim();

  const idM = firstMatch(/\b([A-Z][A-Z0-9]{1,9}-\d{1,7})\b/, text) ?? firstMatch(/(?:ticket|тикет|обращение|заявка|№|#)\s*[:#№]?\s*(\d{3,})/i, text);
  const id = idM?.[1] ?? opts.fallbackId ?? 'TICKET';

  const incidentAt = extractDateTime(text, opts.tzOffsetMin, opts.referenceYear);

  const symptoms = (Object.keys(SYMPTOMS) as Symptom[]).filter((s) => SYMPTOMS[s].some((re) => re.test(text)));

  const { amounts, currency } = extractAmounts(text);

  const platform = /\b(iphone|ios|ipad)\b/i.test(text)
    ? 'ios'
    : /\b(android|samsung|xiaomi|redmi|pixel|huawei|honor|oppo|vivo|realme|tecno|infinix)\b/i.test(text)
      ? 'android'
      : /\b(web|browser|браузер|сайт)\b/i.test(text)
        ? 'web'
        : undefined;

  const verM = firstMatch(/(?:app version|версия( приложения)?|version|versiya|\bv)\s*[:.]?\s*(\d+\.\d+(?:\.\d+){0,2})/i, text);
  const devM = firstMatch(/\b((?:Samsung|Galaxy|Xiaomi|Redmi|Poco|Pixel|iPhone|Huawei|Honor|Oppo|Vivo|Realme|Tecno|Infinix)(?:[ -][A-Z0-9][A-Za-z0-9+]{0,11}){0,3})/i, text);

  return {
    id,
    title,
    text,
    incidentAt,
    windowStart: 0,
    windowEnd: 0,
    amounts,
    currency,
    platform,
    appVersion: verM?.[2],
    device: devM?.[1]?.trim(),
    symptoms,
    steps: extractSteps(lines),
  };
}

function extractDateTime(text: string, tz: number, refYear?: number): number | undefined {
  const year = refYear ?? new Date().getUTCFullYear();
  const found: number[] = [];
  // ISO-ish: 2026-11-28 14:02(:11)
  for (const m of text.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)[ T](\d{1,2}):(\d\d)(?::(\d\d))?/g)) {
    found.push(wallToUtc(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0), 0, tz));
  }
  // European: 28.11.2026 [в|около|at|soat] 14:02
  for (const m of text.matchAll(/\b(\d{1,2})[./](\d{1,2})(?:[./](20\d\d|\d\d))?\D{0,12}?\b(\d{1,2}):(\d\d)(?::(\d\d))?/g)) {
    const d = +m[1]!;
    const mo = +m[2]!;
    if (d < 1 || d > 31 || mo < 1 || mo > 12) continue;
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : year;
    found.push(wallToUtc(y, mo, d, +m[4]!, +m[5]!, +(m[6] ?? 0), 0, tz));
  }
  // The incident precedes the moment it was reported, so the earliest time wins.
  return found.length ? Math.min(...found) : undefined;
}

function extractAmounts(text: string): { amounts: number[]; currency?: string } {
  const re = /(\d{1,3}(?:[   ,.]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(сум|sum|so['‘`]?m|uzs|руб\.?|rub|₽|usd|\$|eur|€|тенге|kzt|₸)(?![\p{L}])/giu;
  const amounts: number[] = [];
  let currency: string | undefined;
  for (const m of text.matchAll(re)) {
    const whole = (m[1] ?? '').replace(/[   ,.]/g, '');
    const n = Number(whole) + (m[2] ? Number(`0.${m[2]}`) : 0);
    if (Number.isFinite(n) && n > 0) amounts.push(n);
    const cur = m[3] ?? '';
    currency ??= CURRENCY.find(([r]) => r.test(cur))?.[1];
  }
  return { amounts: [...new Set(amounts)], currency };
}

function extractSteps(lines: string[]): string[] {
  const start = lines.findIndex((l) => /^\s*#*\s*(steps|шаги|что делал|qadamlar)\b/i.test(l));
  const scope = start >= 0 ? lines.slice(start + 1) : lines;
  const steps: string[] = [];
  for (const l of scope) {
    const m = /^\s*(?:\d+[.)]|[-*•])\s+(.+)$/.exec(l);
    if (m) steps.push(m[1]!.trim());
    else if (start >= 0 && steps.length > 0 && /^\s*#/.test(l)) break;
  }
  return steps.slice(0, 20);
}
