---
name: ticket-to-evidence
description: Investigate a customer support ticket (complaint, "app froze", "charged twice", "money didn't arrive", crash, logout, OTP) against mobile, backend and upstream logs, and produce an evidence-backed root cause plus a Jira-ready defect. Use when the user shares a ticket together with logs, or asks why a customer's operation failed.
---

# ticket-to-evidence

You turn a support ticket into a defect that a developer cannot argue with: every claim cites a log line.

## 1. Collect inputs

- **Ticket**: save the customer's text to `ticket.md` as-is (any language: en/ru/uz). Keep the time the customer gave.
- **Logs**: one file per source. Name them so the lane is obvious:
  - client: `logcat`, `ios`, `app`
  - server: `backend`, `api`, service names
  - upstream: `processing`, `gateway`, `psp`, `core`
- **Timezone**: ask for the device/ticket timezone if it isn't obvious (e.g. Tashkent = `+05:00`). Logcat has no zone and no year; a wrong `--tz` shifts everything.
- If a device is connected and the issue is reproducible: `t2e capture --package <pkg>` dumps logcat + device facts.

## 2. Run

```bash
npx ticket-to-evidence investigate \
  --ticket ticket.md \
  --log logcat=logcat.txt --log backend=backend.jsonl --log processing=processing.log \
  --tz +05:00 --lang ru --jira-project MOB --package com.bank.app
```

Or call the MCP tool `investigate_ticket` if the `t2e` MCP server is configured.

## 3. Read the result critically

Open `evidence/<ID>/report.md`.

- Explain the **root-cause chain** in plain words and **quote the evidence ids** (`backend:12`) for each step.
- Look at **symptom coverage**. A symptom marked "not explained" means the logs don't support it yet. Say so and ask for the missing source (e.g. SMS-provider log, the other service). Never invent a cause for it.
- If there is a `clock_skew` finding, re-run with the correct `--tz` before concluding anything.
- If there are no findings, widen `--window 60m`, check `--at`, or ask for more logs.

## 4. Deliver

- `report.html`: share with the team.
- Jira: run `t2e jira --pack evidence/<ID> --url <jira> --dry-run` (or MCP `create_jira_issue` with `confirm: false`), show the preview to the user, and create it (`--yes` / `confirm: true`) **only after they explicitly approve**. Credentials come from `JIRA_EMAIL`+`JIRA_API_TOKEN` or `JIRA_TOKEN`; never ask the user to paste a token into chat.
- `repro.sh` / `repro.md`: hand to QA to reproduce on a test environment.
- For the customer-facing reply, use only what's in the chain (e.g. "the second debit will be reversed"). No internal ids, no raw logs.

## Rules

- All output is PII-redacted by default (cards, phones, emails, tokens, OTP/CVV). Never use `--no-redact` for anything you share.
- Before pasting raw log lines in chat, run them through `t2e redact` / the `redact_text` tool.
- Refunds/reversals are a human decision: recommend, don't execute.
