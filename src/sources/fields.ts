import type { Level } from '../types.js';

/** Canonical field names and the aliases that map onto them. */
const ALIASES: Record<string, string[]> = {
  requestId: ['requestid', 'request_id', 'reqid', 'req_id', 'x-request-id', 'xrequestid', 'correlationid', 'correlation_id', 'cid'],
  traceId: ['traceid', 'trace_id', 'trace', 'x-trace-id'],
  operationId: ['transferid', 'transfer_id', 'paymentid', 'payment_id', 'txid', 'tx_id', 'transactionid', 'transaction_id', 'operationid', 'operation_id', 'orderid', 'order_id'],
  idempotencyKey: ['idempotencykey', 'idempotency_key', 'idempotency-key', 'x-idempotency-key', 'idemkey'],
  status: ['status', 'http_status', 'httpstatus', 'status_code', 'statuscode', 'code_http', 'response_status'],
  latencyMs: ['latencyms', 'latency_ms', 'latency', 'duration_ms', 'durationms', 'duration', 'took', 'tookms', 'took_ms', 'elapsed_ms', 'elapsedms', 'rt'],
  method: ['method', 'http_method', 'verb'],
  path: ['path', 'url', 'uri', 'endpoint', 'route', 'nserrorfailingurlstringkey', 'nserrorfailingurlkey', 'request_url', 'requesturl'],
  amount: ['amount', 'sum', 'value'],
  userId: ['userid', 'user_id', 'clientid', 'client_id', 'customerid', 'customer_id', 'uid'],
  state: ['state', 'result', 'outcome', 'transfer_status', 'payment_status'],
  error: ['error', 'err', 'exception'],
  errorCode: ['error_code', 'errorcode'],
  responseCode: ['responsecode', 'response_code', 'rc', 'iso_code', 'isocode', 'isoresponsecode', 'actioncode', 'action_code', 'declinecode', 'decline_code'],
  messageId: ['messageid', 'message_id', 'msgid', 'msg_id', 'smsid', 'sms_id'],
  providerState: ['providerstate', 'provider_state', 'provider_status', 'providerstatus'],
  otpId: ['otpid', 'otp_id', 'challengeid', 'challenge_id'],
};

const NSURL_ERRORS: Record<string, string> = {
  '-1001': 'NSURLErrorTimedOut',
  '-1003': 'NSURLErrorCannotFindHost',
  '-1004': 'NSURLErrorCannotConnectToHost',
  '-1005': 'NSURLErrorNetworkConnectionLost',
  '-1009': 'NSURLErrorNotConnectedToInternet',
  '-1200': 'NSURLErrorSecureConnectionFailed',
  '-1202': 'NSURLErrorServerCertificateUntrusted',
  '-999': 'NSURLErrorCancelled',
};

const LOOKUP = new Map<string, string>();
for (const [canon, list] of Object.entries(ALIASES)) {
  LOOKUP.set(canon.toLowerCase(), canon);
  for (const a of list) LOOKUP.set(a, canon);
}

export function canonicalKey(k: string): string {
  return LOOKUP.get(k.toLowerCase()) ?? k;
}

/** Adds a value under its canonical name without overwriting an existing one. */
export function putField(fields: Record<string, string>, key: string, value: unknown): void {
  if (value === undefined || value === null || typeof value === 'object') {
    if (value === null) fields[canonicalKey(key)] ??= 'null';
    return;
  }
  let canon = canonicalKey(key);
  let v = String(value);
  // "status=COMPLETED" is a business state, not an HTTP status.
  if (canon === 'status' && !/^\d{3}$/.test(v.trim())) canon = 'state';
  if (canon === 'latencyMs') v = normalizeLatency(v);
  if (canon === 'path') v = urlPath(v);
  fields[canon] ??= v;
}

function normalizeLatency(v: string): string {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s)?$/i.exec(v.trim());
  if (!m) return v;
  const n = Number(m[1]);
  return String(Math.round(m[2]?.toLowerCase() === 's' ? n * 1000 : n));
}

function urlPath(v: string): string {
  const m = /^https?:\/\/[^/]+(\/[^?\s]*)/i.exec(v);
  return m ? m[1]! : v.split('?')[0]!;
}

/**
 * Extracts structured hints from free-text log messages:
 *  - key=value / key: value pairs
 *  - OkHttp / URLSession style request & response lines
 *  - HTTP status + latency in common shapes
 *  - exception class names
 */
export function extractFromMessage(msg: string, fields: Record<string, string>): void {
  for (const m of msg.matchAll(/\b([A-Za-z][\w.-]{1,40})=("([^"]*)"|'([^']*)'|[^\s,;)]+)/g)) {
    const key = m[1]!;
    const val = m[3] ?? m[4] ?? m[2]!;
    putField(fields, key, val);
  }

  // HTTP header lines logged by interceptors: "X-Request-Id: req-7f3a"
  const hdr = /^\s*([A-Za-z][\w-]{1,40})\s*:\s*(\S+)\s*$/.exec(msg);
  if (hdr && LOOKUP.has(hdr[1]!.toLowerCase().replace(/^x-/, '').replace(/-/g, ''))) {
    putField(fields, hdr[1]!.toLowerCase().replace(/^x-/, '').replace(/-/g, ''), hdr[2]);
  }

  // OkHttp "--> POST https://…", iOS/Alamofire style "→ POST https://…" / "Request: POST https://…"
  let m = /(?:-->|→|->|Request:)\s*(GET|POST|PUT|PATCH|DELETE)\s+(\S+)/.exec(msg);
  if (m) {
    putField(fields, 'method', m[1]);
    putField(fields, 'path', m[2]);
    fields.direction ??= 'request';
  }
  // OkHttp: "<-- 200 OK https://... (1840ms)"
  m = /(?:<--|←|<-|Response:)\s*(\d{3})\b/.exec(msg);
  if (m) {
    putField(fields, 'status', m[1]);
    const url = /(?:<--|←|<-|Response:).*?(https?:\/\/\S+)/.exec(msg);
    if (url) putField(fields, 'path', url[1]);
    const ms = /\((\d+)\s*ms/.exec(msg);
    if (ms) putField(fields, 'latencyMs', ms[1]);
    fields.direction ??= 'response';
  }
  // OkHttp: "<-- HTTP FAILED: java.net.SocketTimeoutException: timeout"
  m = /<--\s+HTTP FAILED:\s*([\w.$]+)/.exec(msg);
  if (m) {
    putField(fields, 'error', m[1]!.split('.').pop());
    fields.direction ??= 'response';
  }
  // Generic access-log shape: "POST /api/x 200 1840ms"
  m = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)\s+(\d{3})\b(?:\s+(\d+(?:\.\d+)?)\s*(ms|s))?/.exec(msg);
  if (m) {
    putField(fields, 'method', m[1]);
    putField(fields, 'path', m[2]);
    putField(fields, 'status', m[3]);
    if (m[4]) putField(fields, 'latencyMs', `${m[4]}${m[5]}`);
  }
  // "(32800ms)" / "took 32.8s" / "in 1840 ms"
  if (!fields.latencyMs) {
    m = /\b(?:took|in|after|latency|elapsed)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(msg) ?? /\((\d+(?:\.\d+)?)\s*(ms)\)/.exec(msg);
    if (m) putField(fields, 'latencyMs', `${m[1]}${m[2]}`);
  }
  // NSURLErrorDomain Code=-1001 → NSURLErrorTimedOut, etc.
  if (!fields.error) {
    const ns = /NSURLErrorDomain Code=(-?\d+)|\[(-\d{3,4})\]/.exec(msg);
    const code = ns?.[1] ?? ns?.[2];
    if (code && NSURL_ERRORS[code]) putField(fields, 'error', NSURL_ERRORS[code]);
  }
  // Exception names
  if (!fields.error) {
    m = /\b((?:[a-z]\w*\.)*[A-Z]\w*(?:Exception|Error))\b/.exec(msg);
    if (m) putField(fields, 'error', m[1]!.split('.').pop());
  }
}

export function normalizeLevel(v: string | undefined): Level {
  const s = (v ?? '').toLowerCase();
  if (s === 'v' || s.startsWith('trace') || s === 'verbose') return 'trace';
  if (s === 'd' || s.startsWith('debug')) return 'debug';
  if (s === 'w' || s.startsWith('warn')) return 'warn';
  if (s === 'e' || s.startsWith('err') || s === 'severe') return 'error';
  if (s === 'f' || s === 'a' || s.startsWith('fatal') || s.startsWith('crit') || s === 'assert' || s === 'panic') return 'fatal';
  return 'info';
}
