# Evidence pack: SUP-48213

> SUP-48213: Двойное списание при переводе на карту

**Verdict:** Latency spike in external dependency (processing) → App reported failure, but the server completed the operation → The same money operation was executed twice  
**Confidence:** 90%

| | |
|---|---|
| Incident time | 2026-11-28 14:02:00 (UTC+05:00) |
| Window analysed | 13:47:00.000 – 14:17:00.000 |
| Device | Samsung Galaxy A54, android |
| App version | 4.12.0 |
| Amount | 1 500 000 UZS |
| Symptoms reported | Charged twice, App hung / endless loading, Error shown to the customer, Slow |

## Root-cause chain

1. 🟠 **Latency spike in external dependency (processing)** — External dependency (processing) answered in 32.8 s (typical: 1.1 s, ×31).
2. 🟠 **App reported failure, but the server completed the operation** — The client timeout (30 s) is shorter than the time the backend needed (33 s). The user saw an error while the money operation actually succeeded.
3. 🔴 **The same money operation was executed twice** — Two /api/v2/transfers/p2p requests 38.5 s apart were both executed (TR-20261128-001876, TR-20261128-001877): requests carry no idempotency key, so the backend cannot tell a retry from a new transfer.

## What actually happened

```mermaid
sequenceDiagram
  autonumber
  participant client as 📱 Client
  participant server as 🖥️ Backend
  participant upstream as 🏦 Upstream
  client->>server: 14:02:03 App sends POST /api/v2/transfers/p2p (requestId req-7f3a2c)
  Note over server: 14:02:03 Backend receives the same request
  Note over client: 14:02:33 App gives up after 30 s and reports a failure
  upstream-->>server: 14:02:36 processing took 32.8 s
  Note over server: 14:02:36 …but the backend completes the operation 3.2 s later
  server--xclient: 14:02:36 Server notices the client already disconnected
  Note over client: 14:02:41 Customer taps "Retry" after the error
  client->>server: 14:02:41 App sends the operation again as a new request req-91bc0e
  Note over server: 14:02:42 2nd request req-91bc0e 38.5 s later, same amount 1500000, no idempotency key
  Note over server: 14:02:42 Backend explicitly skips the duplicate check
  Note over server: 14:02:43 executed again as TR-20261128-001877: the customer is charged twice
```

## Findings

### 🔴 The same money operation was executed twice

`duplicate_operation` · Severity: Critical · Confidence: 96%

Two /api/v2/transfers/p2p requests 38.5 s apart were both executed (TR-20261128-001876, TR-20261128-001877): requests carry no idempotency key, so the backend cannot tell a retry from a new transfer.

| Time | Where | What it proves | Log line |
|---|---|---|---|
| 14:02:03.611 | `backend:5` | 1st request req-7f3a2c, amount 1500000, no idempotency key | `{"ts":"2026-11-28T09:02:03.611Z","level":"info","service":"transfer-api","msg":"request received","requestId":"req-7f3a2c","method":"POST",…` |
| 14:02:36.601 | `backend:10` | executed as TR-20261128-001876 | `{"ts":"2026-11-28T09:02:36.601Z","level":"info","service":"transfer-api","msg":"transfer completed","requestId":"req-7f3a2c","transferId":"…` |
| 14:02:41.877 | `logcat:19` | Customer taps "Retry" after the error | `11-28 14:02:41.877 8121 8121 I ErrorDialog: retry tapped` |
| 14:02:41.882 | `logcat:21` | App sends the operation again as a new request req-91bc0e | `11-28 14:02:41.882 8121 8162 I okhttp.OkHttpClient: --> POST https://api.demobank.example/api/v2/transfers/p2p` |
| 14:02:42.090 | `backend:12` | 2nd request req-91bc0e 38.5 s later, same amount 1500000, no idempotency key | `{"ts":"2026-11-28T09:02:42.090Z","level":"info","service":"transfer-api","msg":"request received","requestId":"req-91bc0e","method":"POST",…` |
| 14:02:42.101 | `backend:13` | Backend explicitly skips the duplicate check | `{"ts":"2026-11-28T09:02:42.101Z","level":"warn","service":"transfer-api","msg":"Idempotency-Key header missing, duplicate check skipped","r…` |
| 14:02:43.470 | `backend:17` | executed again as TR-20261128-001877: the customer is charged twice | `{"ts":"2026-11-28T09:02:43.470Z","level":"info","service":"transfer-api","msg":"transfer completed","requestId":"req-91bc0e","transferId":"…` |

### 🟠 App reported failure, but the server completed the operation

`client_timeout_server_success` · Severity: High · Confidence: 93%

The client timeout (30 s) is shorter than the time the backend needed (33 s). The user saw an error while the money operation actually succeeded.

| Time | Where | What it proves | Log line |
|---|---|---|---|
| 14:02:03.405 | `logcat:8` | App sends POST /api/v2/transfers/p2p (requestId req-7f3a2c) | `11-28 14:02:03.405 8121 8160 I okhttp.OkHttpClient: --> POST https://api.demobank.example/api/v2/transfers/p2p` |
| 14:02:03.611 | `backend:5` | Backend receives the same request | `{"ts":"2026-11-28T09:02:03.611Z","level":"info","service":"transfer-api","msg":"request received","requestId":"req-7f3a2c","method":"POST",…` |
| 14:02:33.419 | `logcat:16` | App gives up after 30 s and reports a failure | `11-28 14:02:33.419 8121 8160 I okhttp.OkHttpClient: <-- HTTP FAILED: java.net.SocketTimeoutException: timeout` |
| 14:02:36.601 | `backend:10` | …but the backend completes the operation 3.2 s later | `{"ts":"2026-11-28T09:02:36.601Z","level":"info","service":"transfer-api","msg":"transfer completed","requestId":"req-7f3a2c","transferId":"…` |
| 14:02:36.604 | `backend:11` | Server notices the client already disconnected | `{"ts":"2026-11-28T09:02:36.604Z","level":"warn","service":"transfer-api","msg":"response not delivered: client closed request","requestId":…` |

### 🟠 Latency spike in external dependency (processing)

`slow_dependency` · Severity: High · Confidence: 90%

External dependency (processing) answered in 32.8 s (typical: 1.1 s, ×31).

| Time | Where | What it proves | Log line |
|---|---|---|---|
| 14:02:36.519 | `processing:8` | processing took 32.8 s | `2026-11-28T09:02:36.519Z INFO authorize rrn=633209871 APPROVED took 32788ms` |

## Symptom coverage

- ✅ Charged twice — explained by `duplicate_operation`
- ✅ App hung / endless loading — explained by `client_timeout_server_success`, `slow_dependency`
- ✅ Error shown to the customer — explained by `client_timeout_server_success`
- ✅ Slow — explained by `client_timeout_server_success`, `slow_dependency`

## Recommended actions

- [ ] Check processing health/SLA for this period and add a latency alert (p99 > 10 s).
- [ ] Add a circuit breaker / bounded timeout towards this dependency with a clear "pending" outcome.
- [ ] Never show a terminal error for a money operation after a client timeout: show "status is being confirmed" and poll the operation status by its id.
- [ ] Align timeouts: client timeout must exceed server/upstream timeout (now 30 s vs 33 s), or switch to async 202 + status polling.
- [ ] Refund/reverse the duplicate operation TR-20261128-001877 and notify the customer.
- [ ] Make Idempotency-Key mandatory on money-moving endpoints; reject requests without it (HTTP 400).
- [ ] Generate the key once per user intent (on the confirm screen) and reuse it for every retry.
- [ ] Add a backend safety net: block an identical transfer (same sender, recipient, amount) within N minutes without explicit confirmation.

## Reproduction

1. Install the app version from the ticket (4.12.0) on a test device/emulator (customer: Samsung Galaxy A54).
2. In the test environment, add ≥ 33 s latency to "processing" (e.g. Toxiproxy / WireMock fixed delay).
3. Главная → Переводы → На карту
4. Ввести номер карты получателя и сумму 1 500 000 сум
5. Нажать «Перевести»
6. Дождаться ошибки и нажать «Повторить»
7. When the app shows the error, immediately tap "Retry" / submit the same operation again.
8. Expected (bug reproduced): Latency spike in external dependency (processing) → App reported failure, but the server completed the operation → The same money operation was executed twice

Capture script: `repro.sh`

## Sources analysed

| Source | Lane | Format | Events | In window |
|---|---|---|---|---|
| logcat (`logcat.txt`) | Client | logcat | 28 | 28 |
| backend (`backend.jsonl`) | Backend | jsonl | 22 | 22 |
| processing (`processing.log`) | Upstream | text | 12 | 12 |

🔒 15 personal data items redacted. Generated by ticket-to-evidence v0.1.0.
