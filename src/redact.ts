/**
 * PII / secret redaction. Runs on every piece of text that leaves the tool
 * (reports, Jira payloads, MCP responses). Deterministic and dependency-free.
 */

export interface RedactResult {
  text: string;
  count: number;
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

export function redact(input: string): RedactResult {
  let count = 0;
  let text = input;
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
  apply(s: string): string {
    const r = redact(s);
    this.count += r.count;
    return r.text;
  }
}
