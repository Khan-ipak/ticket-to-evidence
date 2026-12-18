<div align="center">

**English** · [Русский](README.md)

# ticket-to-evidence

[![npm](https://img.shields.io/npm/v/ticket-to-evidence)](https://www.npmjs.com/package/ticket-to-evidence) [![CI](https://github.com/Khan-ipak/ticket-to-evidence/actions/workflows/ci.yml/badge.svg)](https://github.com/Khan-ipak/ticket-to-evidence/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Turn a customer complaint into a bug report nobody can argue with.**

`t2e` reads a support ticket and your logs (mobile, backend, upstream), lines them up on one timeline,
finds the root-cause chain, and cites the exact log line behind every claim.
Personal data is masked automatically. You get a Jira-ready defect and a repro script.

Zero runtime dependencies · TypeScript · CLI + MCP server + agent skill · English / Русский / O‘zbek tickets

</div>

![Demo: customer complaint → root-cause chain → report](docs/demo-en.gif)

---

## The problem

Every support team knows this ticket:

> *"I sent 1 500 000 UZS, the app spun forever, then said 'Something went wrong'. I tapped Retry, and now I've been charged twice."*

Answering it means a support engineer opening logcat, Kibana and the processing logs in three tabs, converting timezones by hand,
grepping for request IDs, and finally writing a Jira ticket that a developer answers with *"can't reproduce."*

## What `t2e` does instead

```bash
npx ticket-to-evidence demo
```

```
▌ ticket-to-evidence SUP-48213  Двойное списание при переводе на карту
  logcat: 28/28 events · backend: 22/22 events · processing: 12/12 events · 15 PII items redacted

  Root-cause chain  (90%)
  ● 1. Latency spike in external dependency (processing)
    External dependency (processing) answered in 32.8 s (typical: 1.1 s, ×31).
  ● 2. App reported failure, but the server completed the operation
    The client timeout (30 s) is shorter than the time the backend needed (33 s).
  ● 3. The same money operation was executed twice
    Two /api/v2/transfers/p2p requests 38.5 s apart were both executed (TR-…876, TR-…877):
    requests carry no idempotency key, so the backend cannot tell a retry from a new transfer.
    evidence: backend:5, backend:10, logcat:19, logcat:21, backend:12, backend:13, backend:17

  ✓ Charged twice
  ✓ App hung / endless loading
  ✓ Error shown to the customer
```

It reads a Russian ticket written by a call-center agent, works out that the incident was at 14:02 Tashkent time
(not 15:10, when the ticket was filed), aligns zone-less logcat with UTC backend logs, and explains **every symptom
the customer reported**. If a symptom *isn't* backed by evidence, the report says so instead of guessing.

### What actually happened, on one screen

![Timeline](docs/timeline.png)

### Every claim cites a log line

![Finding](docs/finding.png)

## The evidence pack

![Report](docs/report-top.png)

| File | For |
|---|---|
| `report.html` | Self-contained page for the team: chain, swimlane timeline, findings, all events |
| `report.md` | GitHub/GitLab-friendly, including a **Mermaid sequence diagram** |
| `jira-issue.json` | Ready for `POST /rest/api/2/issue`: summary, priority, labels, wiki-markup description |
| `repro.md` + `repro.sh` | Steps for QA plus an adb script that records screen and logcat and prints the fault to inject (e.g. Toxiproxy latency) |
| `evidence.json` | Everything, machine-readable |

## Quick start

```bash
npx ticket-to-evidence investigate \
  --ticket ticket.md \
  --log logcat=logcat.txt \
  --log backend=backend.jsonl \
  --log processing=processing.log \
  --tz +05:00 --lang ru --jira-project MOB
```

- **Lanes are inferred from names:** `logcat`/`ios`/`app`/`crash` → client (device log formats are recognized by content too); `gateway`/`processing`/`psp`/`core` → upstream; anything else → server. Force one with `--log upstream:bank=bank.log`.
- **Formats are auto-detected:** Android logcat (`threadtime`), iOS unified log (`log show` in any style, Xcode console, `--style ndjson`), iOS crash reports (`.ips` and text), JSON lines (any of `ts`/`timestamp`/`@timestamp`, nested fields welcome), and plain text with ISO timestamps.
- **Field aliases are normalized:** `request_id`/`X-Request-Id`/`correlationId` → `requestId`, `transfer_id`/`paymentId`/`txId` → `operationId`, `duration_ms`/`took`/`latency` → `latencyMs`, and so on. OkHttp request/response lines are understood out of the box.

### Logs from Elastic / Kibana / Loki

No need to copy backend logs into files by hand: `t2e` reads platform exports as they are.

| Source | How to export |
|---|---|
| Elasticsearch / OpenSearch | A `_search` response: `curl -s 'es:9200/logs-*/_search?size=5000' -H 'Content-Type: application/json' -d @query.json > backend.json`, or Kibana → Inspect → Response |
| Kibana Discover | Share → CSV. CSV times are in the browser's timezone, so pass it as `--tz` |
| Grafana Loki | `curl -G loki:3100/loki/api/v1/query_range --data-urlencode 'query={app="transfer-api"}' --data-urlencode 'limit=5000' --data-urlencode 'start=…' --data-urlencode 'end=…' > backend.json`, or `logcli query --output=jsonl '{app="transfer-api"}' > backend.jsonl` |
| Any SIEM / spreadsheet | CSV with a header that has a `@timestamp` / `timestamp` / `time` column |

ECS fields (`log.level`, `http.response.status_code`, `url.path`, `event.duration` in nanoseconds, `trace.id`) and logfmt lines inside Loki are recognized automatically.
Evidence ids use the record number in the export: `backend:13` is the 13th hit or CSV row.

### Grab logs from a device

```bash
t2e capture --package com.bank.app     # logcat + crash buffer + model/OS/app version/timezone
```

## Detectors

| Rule | Catches | Typical customer words |
|---|---|---|
| `client_timeout_server_success` | App timed out and showed an error, but the backend finished the operation | "it said error but the money left" |
| `duplicate_operation` | Same money operation executed twice; distinguishes **missing key** / **new key per retry** / **key not enforced**, and ignores correct idempotent replays | "charged twice" |
| `slow_dependency` | Latency spike in a backend or upstream, compared with the typical latency for that source | "loading forever" |
| `app_crash` | Android `FATAL EXCEPTION` / iOS uncaught exception, with the first frame in *your* code | "the app closes itself" |
| `anr` | Main thread blocked | "frozen" |
| `auth_expired` | 401s, expired/invalid token, failed refresh | "kicked me out" |
| `tls_failure` | Pinning mismatch after cert rotation, handshake errors | "can't log in" |
| `server_errors` | 5xx grouped by endpoint | "error" |
| `network_loss` | `UnknownHost`, `onLost`, `-1009`… | "no internet" |
| `otp_problem` | Code expired, rejected or undelivered | "SMS never came" |
| `operation_stuck_pending` | A money operation left PENDING (upstream never confirmed); finds the later reversal/refund even outside the window | "money left my card but never arrived" |
| `business_decline` | Issuer decline by ISO 8583 code (51 insufficient funds, 54 expired, 61 limit, 91 issuer unavailable…); separates "the bank said no" from a failure and notices when the app hid the reason | "declined, but I have money" |
| `sms_delivery_delay` | One-time code delivered after it expired (delivery report vs code TTL) | "the code is already expired when it arrives" |
| `client_version_rejected` | Server rejects an old app version (426 / below minimum) while the app shows a generic error | "can't log in, it worked yesterday" |
| `provider_not_confirmed` | The bank debited the customer, but the service provider (mobile operator, utility) never got the payment: notify failed, payment in a manual queue | "topped up my phone, money left, balance didn't change" |
| `stale_cache` | Response served from cache older than its TTL (e.g. balance before a credit), failed invalidation | "old balance, but I got the SMS about the credit" |
| `account_locked` | Login locked after wrong PIN/password (423) with unlock time; 429 rate limiting | "it says try again later" |
| `fraud_block` | Operation or the whole card blocked by antifraud (rule, risk score, code 59) | "my card doesn't work abroad" |
| `clock_skew` | Device and server time disagree, or the wrong `--tz` was passed. It protects the investigation itself | — |

Detectors link into a causal graph (`slow_dependency → client_timeout_server_success → duplicate_operation`).
`t2e` picks the chain that is best supported and explains the most reported symptoms.

## Send to Jira

```bash
export JIRA_EMAIL=you@company.com JIRA_API_TOKEN=…   # Jira Cloud
# or: export JIRA_TOKEN=…                            # Jira Server / Data Center (Personal Access Token)

t2e jira --pack evidence/SUP-48213 --url https://company.atlassian.net --project MOB
```

`t2e` first shows exactly what will be created (project, summary, priority, labels, attachments) and asks for confirmation. Nothing is sent without a "y".
`--dry-run` only shows the issue; `--yes` creates it without asking (for scripts, after you've reviewed the preview).
`report.html` and `evidence.json` are attached, both already redacted. Tokens are read **only from environment variables**, so they never end up in shell history.
If the project doesn't allow setting priority, the issue is created without it and you get a warning.

## Checking against solved cases

`examples/` holds nine incidents with the right answer (`answer.md`) and the expected result (`expected.json`): double charge, stuck-and-reversed transfer, issuer decline, expired SMS codes, unsupported app version, provider never confirmed a payment, stale cached balance, locked login, card blocked by antifraud.

```bash
npx ticket-to-evidence eval            # built-in examples
npx ticket-to-evidence eval ./my-cases # your own solved cases
```

Put each solved case in its own folder with an `expected.json` and you get a regression suite to run on every change.

## Use it from an AI agent

`t2e` is built for agents: deterministic evidence underneath, with the agent doing the talking.

**MCP server** (Claude Code, Cursor, Codex, any MCP client):

```bash
claude mcp add t2e -- npx -y ticket-to-evidence mcp
```

Tools: `investigate_ticket`, `create_jira_issue` (preview first; creates only with `confirm: true` after a human approves), `redact_text`.

**Agent skill:** copy [`skills/ticket-to-evidence`](skills/ticket-to-evidence/SKILL.md) into `.claude/skills/` (or your agent's skills folder).
It teaches the agent to ask for the right logs and timezone, quote evidence ids, flag unexplained symptoms, and only file the Jira issue after a human confirms.

**Library:**

```ts
import { investigate, renderMarkdown } from 'ticket-to-evidence';
const inv = investigate({ ticketText, logs: [{ name: 'logcat', path: 'logcat.txt' }], deviceTz: '+05:00' });
console.log(inv.rootCause.chain, renderMarkdown(inv));
```

## Privacy by default

Everything that leaves the tool is redacted: card numbers (**Luhn-checked**, so IDs like `TR-20261128-001876` survive),
phone numbers, emails, JWTs, bearer tokens, `password`/`otp`/`pin`/`cvv`/`api_key` values, plus Uzbek PINFL, passport series/number, 20-digit bank accounts and names after labels like «Клиент:», «ФИО:», «Mijoz:», `customer:`.
Add any other words (surnames, addresses) with `--mask "Smith,12 Main St"`.
`t2e redact file.log` masks any file before you paste it anywhere. Everything runs locally; nothing is sent over the network.

## Honest by design

- No evidence means no cause. You get *"No evidence-backed cause was found"* plus what to add.
- Symptoms the logs can't explain are flagged ❓ in every report.
- Confidence for each finding and for the chain is shown. Correct idempotent replays are **not** reported as duplicates.

## Contributing

New detectors are welcome, especially from people who've debugged real payment, telecom or e-commerce incidents.
See [CONTRIBUTING.md](CONTRIBUTING.md). A detector is one function plus a test.

```bash
npm install && npm test
```

---

### Русский

Full documentation in Russian: [README.md](README.md).

## License

MIT
