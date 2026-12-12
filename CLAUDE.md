# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`someone-built-it` is a TypeScript CLI (and agent skill in `skill/SKILL.md`) that checks a one-sentence app idea against existing products. Its core design rule: **the model must not be able to make things up**, and that is enforced in code, not prompts. The eight honesty rules and where each is enforced are listed in the README table; keep them intact when changing the pipeline or report.

## Commands

Node 22+ (`.nvmrc` says 24; CI uses 24). ESM throughout (`"type": "module"`, NodeNext), so relative imports end in `.js`.

```sh
npm run lint          # eslint .
npm run typecheck     # tsc --noEmit over src, benchmark and test
npm run check:rule    # gate: docs/rival-rule.md is fit to be the classify prompt
npm test              # vitest run (fully offline)
npm run build         # tsc -p tsconfig.build.json -> dist/
npx vitest run test/verdict.test.ts      # one file
npx vitest run -t "some test name"       # by name
npm run dev -- "<idea>" --country gb     # run from source via tsx (needs keys in env)
node --env-file=.env dist/cli.js "<idea>" --country gb   # run the build
```

CI runs lint, typecheck, check:rule, test and build, in that order.

Keys: `ANTHROPIC_API_KEY`, `BRAVE_SEARCH_API_KEY` (required), `GITHUB_TOKEN` (optional), `SBI_MODEL` (optional, `--model` overrides). `SBI_VERDICT_CONFIG` points at an alternative thresholds file. A real run costs money; tests never touch the network.

## Architecture

**One pipeline, `runPipeline` in `src/pipeline/run.ts`**, shared by the CLI and the benchmark. Steps: understand → write queries → search all sources → open pages → classify → page discovery (products named on opened pages, one level only) → broadened retry (only when no direct rival) → extract facts → earnings search → verdict → report. All page opening across every pass shares one `--max-pages` budget; part of it is reserved for earnings.

**Dependency injection everywhere.** `RunOptions` takes the `ModelProvider`, `SearchProvider`, `Source[]` and a `fetch` function. `src/cli.ts` wires the real ones (Anthropic, Brave, App Store, GitHub, guarded fetch with cache/robots/browser); tests wire fakes.

- `src/providers/model.ts`: `ModelProvider.complete()` takes a zod schema plus an optional `validate` rule. `withSchemaRetry` gives one retry, then throws `SchemaError`. Usage/cost is attached to errors (`attachUsage`/`usageOf`, `attachSpend`/`spentOf`) so failed-but-billed calls are still counted.
- `src/sources/source.ts`: a `Source` catches its own provider errors and returns `unavailable` rather than throwing. An unavailable `main` source lowers confidence.
- Per-candidate model failures become entries in `unchecked` ("What I could not check") and never abort the run; 401/403 do abort. If every classify call fails, the run throws rather than reporting "no rivals".

**Where the honesty rules live in code:**
- `src/report/build.ts` throws `UnlinkedClaimError` if any rival or figure's URL isn't in the run's set of opened pages. A `Rival` can only be made via `toRival()` from an `OpenedPage`.
- `docs/rival-rule.md` **is the classify system prompt** (read at runtime by `src/pipeline/classify.ts`, shipped in the npm `files`). `benchmark/rule-ready.ts` (`npm run check:rule`) fails it on placeholders, "Status: draft", working notes, or fewer than 5 worked examples. Edit it as prompt text only.
- The verdict (`src/pipeline/verdict.ts`) is plain rules over thresholds in `verdict.config.json`, not model judgement.
- Fixed wording: never "no competitors" (it is "none found in the sources checked"), and the report never judges whether an idea will succeed. Tests assert both.
- Page text is escaped before reaching the report (markdown/HTML/terminal escapes/bidi); secrets are redacted from the report (`redactDeep`) and everything the trail writes.

**Network safety:** all fetches go through `src/sources/netguard.ts` (undici Agent checking resolved IPs at connect time and every redirect; refuses private/loopback/link-local/metadata ranges). Robots.txt, a 24h page cache, a User-Agent, and per-host rate limits are in `src/sources/`. The optional Playwright browser is forced through the same guard.

**Trail:** each run writes `runs/<run-id>/` (queries, hits, pages, decisions, report) via `src/trail/writer.ts`. `--record <dir>` (hidden option) turns a run into replay fixtures via `src/record.ts`.

## Tests

- `test/helpers/replay.ts` `loadReplay(name)` wires a fixture folder under `test/fixtures/replay/<name>/` (`hits.json`, `pages/*.json`, `model.json`) into fakes. Model replies for classify/extract are keyed `classify:<url>` / `extract:<url>` so concurrency order doesn't matter.
- `test/helpers/fakes.ts` holds `FakeModelProvider` / `FakeSearchProvider`; `test/helpers/stub-network.ts` is preloaded into a spawned CLI (`node --import tsx --import <it> src/cli.ts`) to run the real adapters end to end with a fake global fetch. Test-only fakes belong in `test/helpers`, not `src`.
- `test/browser-real.test.ts` is skipped unless Playwright's Chromium is installed.

## Benchmark

`benchmark/` (runner, scorer, model-with-web-search baseline, precision sheets, dev/held-back split) is built and tested offline but has **not been run**; the case set is not in the repo. Don't claim scores. Run scripts with `npx tsx benchmark/<script>.ts`. Held-back results must never be used to tune anything. See `benchmark/results/README.md`.

## Docs conventions

- `docs/providers.md` records provider prices, limits and API behaviour with dates; anything not checked is marked unverified. Update it rather than asserting provider facts from memory.
- Gitignored and private, never to be committed: `docs/HANDOVER.md`, `docs/superpowers/`, `docs/rival-rule-notes.md`, `docs/providers-private.md`, `runs/`, the spec PDF.
