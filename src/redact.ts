/**
 * PII / secret redaction. Runs on every piece of text that leaves the tool
 * (reports, Jira payloads, MCP responses). Deterministic and dependency-free.
 */

export interface RedactResult {
  text: string;
  count: number;
}

const NAME_LABELS = ['клиента', 'клиент', 'фио', 'получатель', 'отправитель', 'владелец', 'держатель', 'mijoz', 'oluvchi', 'jo‘natuvchi', "jo'natuvchi", 'customer', 'client', 'cardholder', 'full_name', 'fullname', 'full name', 'recipient', 'sender'];

/** Case-insensitive literal for a word, without making the whole pattern case-insensitive. */
function ci(word: string): string {
  return [...word].map((c) => (c.toLowerCase() !== c.toUpperCase() ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
}

function maskKeepEnds(v: string, head: number, tail: number): string {
  const x = v.trim();
  if (x.length <= head + tail) return '*'.repeat(x.length);
  return x.slice(0, head) + '*'.repeat(Math.max(3, x.length - head - tail)) + x.slice(x.length - tail);
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

interface Rule {
  name: string;
  re: RegExp;
  replace: (m: string, ...groups: string[]) => string | null;
}

const RULES: Rule[] = [
  {
    name: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
    replace: () => '[JWT]',
  },
  {
    name: 'bearer',
    re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (_m, kind) => `${kind} [TOKEN]`,
  },
  {
    name: 'secret-kv',
    re: /\b(password|passwd|pwd|pin|cvv|cvc|otp|otp_code|sms_code|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)(["']?\s*[:=]\s*["']?)([^\s"',;}&]+)/gi,
    replace: (_m, k, sep) => `${k}${sep}[REDACTED]`,
  },
  {
    name: 'email',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replace: (m) => {
      const [user, domain] = m.split('@');
      return `${(user ?? '').slice(0, 1)}***@${domain}`;
    },
  },
  {
    // Labelled personal ids: "ПИНФЛ: 31234567890123", "passport=AA1234567", "ИНН 123456789", "JSHSHIR 3..."
    name: 'labelled-id',
    re: /(?<![\p{L}])(pinfl|пинфл|jshshir|жшшир|passport|pasport|паспорт|паспорта|inn|инн|stir|snils|снилс)(["']?\s*(?:[:=№#]|серия и номер|номер)?\s*["']?\s*)([A-ZА-Я]{0,2}\s?\d[\d -]{4,18}\d)/giu,
    replace: (_m, k, sep, v) => `${k}${sep}${maskKeepEnds(v, /^[A-ZА-Я]{2}/.test(v.trim()) ? 2 : 0, 2)}`,
  },
  {
    // Labelled names: "Клиент: Азизов Б.", "ФИО: Иванов Иван Иванович", "Mijoz: Karimov A.", {"sender":"Ivan Petrov"}
    // Keywords are case-insensitive; the name itself must start with a capital letter.
    name: 'labelled-name',
    re: new RegExp(
      String.raw`(?<![\p{L}])(${NAME_LABELS.map(ci).join('|')})(["']?[ \t]*[:=—-][ \t]*["']?)(\p{Lu}[\p{L}'ʻ‘\u0060-]+(?:[ \t]+\p{Lu}[\p{L}'ʻ‘\u0060.-]*){0,2})`,
      'gu',
    ),
    replace: (_m, k, sep, v) => `${k}${sep}${v.charAt(0)}***`,
  },
  {
    // Uzbek PINFL (ЖШШИР): 14 digits, first digit 3-6.
    name: 'pinfl',
    re: /(?<![\w-])[3-6]\d{13}(?![\w-])/g,
    replace: (m) => maskKeepEnds(m, 1, 2),
  },
  {
    // Passport / ID-card: two latin letters + 7 digits (AA1234567, AD 1234567).
    name: 'passport',
    re: /(?<![\w-])[A-Z]{2}\s?\d{7}(?![\w-])/g,
    replace: (m) => maskKeepEnds(m.replace(/\s/, ''), 2, 2),
  },
  {
    // Uzbek bank accounts: 20 digits starting with 2, optionally in groups of 4/5.
    name: 'account',
    re: /(?<![\w-])2\d{3,4}(?:[ ]?\d{3,5}){3,4}(?![\w-])/g,
    replace: (m) => {
      const d = m.replace(/\s/g, '');
      if (d.length !== 20) return null;
      return `${d.slice(0, 5)}***********${d.slice(-4)}`;
    },
  },
  {
    // Card numbers: 13-19 digits, optional single spaces/dashes between groups, Luhn-valid.
    name: 'pan',
    // Contiguous 13-19 digits, or 4-digit groups separated by single spaces/dashes.
    // Not glued to letters/dashes, so ids like TR-20261128-001876 survive.
    re: /(?<![\w-])(?:\d{13,19}|\d{4}(?:[ -]\d{4}){2}[ -]\d{1,7}|\d{4}[ -]\d{6}[ -]\d{4,5})(?![\w-])/g,
    replace: (m) => {
      const digits = m.replace(/[ -]/g, '');
      if (digits.length < 13 || digits.length > 19 || !luhnValid(digits)) return null;
      return `${digits.slice(0, 4)} **** **** ${digits.slice(-4)}`;
    },
  },
  {
    // International phone numbers: +998 90 123 45 67, +7 (912) 345-67-89, +14155550100
    name: 'phone',
    re: /\+\d{1,3}[\s-]?\(?\d{2,3}\)?[\s-]?\d{2,4}[\s-]?\d{2,4}[\s-]?\d{0,4}\b/g,
    replace: (m) => {
      const digits = m.replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) return null;
      return `+${digits.slice(0, 3)} *** ** ${digits.slice(-2)}`;
    },
  },
];

export interface RedactOptions {
  /** Extra words/phrases to mask everywhere (names, addresses, company-specific ids). Case-insensitive. */
  terms?: string[];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redact(input: string, opts: RedactOptions = {}): RedactResult {
  let count = 0;
  let text = input;
  const terms = (opts.terms ?? []).map((t) => t.trim()).filter((t) => t.length >= 2).sort((a, b) => b.length - a.length);
  if (terms.length) {
    const re = new RegExp(terms.map(escapeRe).join('|'), 'giu');
    text = text.replace(re, () => {
      count++;
      return '[MASKED]';
    });
  }
  for (const rule of RULES) {
    text = text.replace(rule.re, (m: string, ...rest: unknown[]) => {
      const groups = rest.filter((g): g is string => typeof g === 'string');
      const out = rule.replace(m, ...groups);
      if (out === null) return m;
      count++;
      return out;
    });
  }
  return { text, count };
}

/** Redacts and accumulates into a shared counter. */
export class Redactor {
  count = 0;
  constructor(private readonly opts: RedactOptions = {}) {}
  apply(s: string): string {
    const r = redact(s, this.opts);
    this.count += r.count;
    return r.text;
  }
}
