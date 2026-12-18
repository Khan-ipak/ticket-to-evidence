# Contributing

## Setup

```bash
npm install
npm test          # builds with tsc and runs node:test
npm run demo      # runs the bundled case into ./evidence/demo-en
```

No runtime dependencies, please. The tool must stay `npx`-fast and auditable for teams that handle payment data.

## Releases

See [RELEASING.md](RELEASING.md): push a `vX.Y.Z` tag and CI publishes to npm.

## Demo GIF

`npm run demo:gif` re-renders `docs/demo-ru.gif` and `docs/demo-en.gif` from the real CLI output and report.
Needs Chromium for Playwright (`npx playwright install chromium`) and `ffmpeg`. Re-run it when the report or CLI output changes.

## Adding a detector

A detector is `(ctx: DetectContext) => Finding[]` in `src/detectors/rules.ts`.

1. Look only at what the logs prove. Every `Finding.evidence` entry must point to a real `eventId` (`source:line`).
2. Write `title`, `summary`, `recommendations` and evidence notes in **both** languages via `L(lang, en, ru)`.
3. Set `explains` to the customer symptoms this finding accounts for, and `leadsTo` to the rules it can cause.
   That's how the causal chain is built.
4. Calibrate `confidence`: higher when events are linked by ids, lower when linked only by time.
5. Add it to `DETECTORS` and add a test in `test/investigate.test.ts`, including a **negative** case
   (a situation that looks similar but is fine, like a correct idempotent replay).

## Adding a case

A case is a folder in `examples/` with `ticket.md`, the logs, `answer.md` (the real root cause in plain words) and `expected.json`
(`tz`, `logs`, the rules that must be in the root-cause chain, the symptoms that must be explained). `t2e eval` runs all of them; CI does too.
Write the case and its answer **before** touching detectors, and commit the failing baseline in the PR description.

## Adding a log format

`src/sources/parse.ts` (`detectFormat` + a line parser) and `src/sources/fields.ts` (field aliases).
Never drop unknown fields; normalize what you recognize.

## Test data

Use synthetic data only. Card numbers in fixtures must be test numbers, and phones/emails must be fake.
