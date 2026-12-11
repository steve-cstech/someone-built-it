# someone-built-it

[![CI](https://github.com/steve-cstech/someone-built-it/actions/workflows/ci.yml/badge.svg)](https://github.com/steve-cstech/someone-built-it/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)
![Node 22+](https://img.shields.io/badge/node-%E2%89%A522-339933.svg)

**Has someone already built your app idea?** Give it one sentence. It searches the web and the App Store, opens the pages, and tells you who already does it, what they charge and how crowded the space is. Every rival in the report links to a page the run actually opened.

It's a TypeScript command-line tool and an agent skill, built around one rule: **an AI research agent should not be able to make things up.** That rule is enforced in code, not in a prompt.

> **Status, December 2026:** works end to end on real searches. The 79-idea accuracy benchmark is being built, so there is no published score yet. Not on npm yet.

## What a run looks like

A real run (11 Dec 2026, on Claude Haiku 5.5: 91 seconds, $0.11 for the model and search together), trimmed:

```text
# Has someone built it? A web app that helps hobby beekeepers in the UK log hive inspections
  and get reminders for varroa treatments (GB)

Verdict: CROWDED
Flags: Free incumbent
Checked 11 Dec 2026 · 36 pages opened · 0 sources unavailable
Understood as: log hive inspections and get varroa treatment reminders · for hobby beekeepers · UK · web app

## Direct rivals (17)
| Name            | Based            | Price            | Free tier | Evidence                                          |
| HiveLog         |                  | Free $0forever   | Yes       | "Log inspections, track mite counts and varroa    |
|                 |                  |                  |           |  treatments…" hivelog.io                          |
| BeehiveTracker  |                  | Starter £4.95/mo | Yes       | "Track hives, inspections, tasks, weather…"       |
|                 |                  |                  |           |  beehivetracker.co.uk                             |
| Metre2          | made in the UK   | £4.99 ONE-OFF    | Yes       | "The Season view lays out every hive's year…"     |
|                 |                  |                  |           |  metre2.co.uk                                     |
  … 14 more

## Does anyone small earn from this?
none found in the sources checked

## What I could not check
- Google Play: no official search. Store pages were opened only where the web linked to them
- 42 more candidates were not opened: --max-pages cap reached (all are listed in report.json)

## How the verdict was reached
17 direct rivals with live product pages, 11 with a free tier: CROWDED (rule 1)
Thresholds: CROWDED at 5 or more direct rivals … These are conventions, not findings.
```

Each quote is copied from the rival's own page. A blank cell means the page didn't say, and the tool doesn't guess.

## The honesty rules, and where the code enforces them

Language models are good at sounding sure. These eight rules keep this one honest, and the code enforces them; the prompt can't switch them off.

| # | Rule | How it is enforced |
|---|---|---|
| 1 | Every rival and every figure links to a page **this run opened**. | The report builder throws `UnlinkedClaimError` on any row whose address isn't in the run's set of opened pages ([`src/report/build.ts`](src/report/build.ts)). |
| 2 | No rival comes from the model's memory. | The classify step's only input is a fetched page. A name the model suggests stays a candidate until its page is opened and judged ([`src/pipeline/classify.ts`](src/pipeline/classify.ts)). |
| 3 | Never "no competitors". | The wording is fixed: "none found in the sources checked". A test checks that the forbidden phrase can't appear. |
| 4 | A missing fact stays blank. | Extracted facts are checked against a schema. A null is dropped, never filled in, and a ratings count must be written on the page itself ([`src/pipeline/extract.ts`](src/pipeline/extract.ts)). |
| 5 | Revenue is labelled verified or self-reported, and a verified figure names its verifier. | A verified figure with no verifier written on the page is rejected ([`src/pipeline/earnings.ts`](src/pipeline/earnings.ts)). |
| 6 | A page that fails to load is reported, never dropped silently. | Every failure, refusal and cap overflow goes under "What I could not check", and `report.json` keeps every entry. |
| 7 | Every report carries its date and the number of pages opened. | Part of the fixed report layout. |
| 8 | The verdict describes crowding only. | The tool never says whether an idea will succeed, and a test fails if the report does. |

Each run also writes a **trail**: every query, every page opened and every decision, so a result can be audited after the fact.

## How it works

One pipeline of nine steps, shared by the CLI and the agent skill:

```mermaid
flowchart LR
  A[Understand<br/>the idea] --> B[Write<br/>queries] --> C[Search<br/>web · App Store · GitHub]
  C --> D[Open pages<br/>cache · robots.txt · rate limits] --> E[Classify<br/>direct · partial · not a rival]
  E --> F[Extract facts<br/>price · free tier · ratings] --> G[Earnings<br/>indie revenue listings]
  G --> H[Verdict<br/>rules in config] --> I[Report<br/>markdown + JSON + trail]
```

- **Sources and providers sit behind small interfaces**: the model (Anthropic Claude), web search (Brave), the App Store and GitHub. Each has one default adapter.
- **The model is a setting.** Opus 5.5 (the default), Sonnet 5.5 or Haiku 5.5, chosen with `--model`. Every model request and every search call is priced, and each run reports what it cost.
- **Model answers are checked against a schema.** A failure gets one retry. After that the candidate is dropped and listed, never guessed.
- **The verdict is plain rules, not model judgement.** CROWDED means 5 or more direct rivals, or a free direct rival with 10,000 or more ratings. The thresholds live in [`verdict.config.json`](verdict.config.json) and are printed in every report.
- **What counts as a direct rival** is written down in [`docs/rival-rule.md`](docs/rival-rule.md), and that file is the classify prompt: same job, same audience, and live in the chosen country.

## How it will be measured

A tool like this is only worth something if you know how often it's right. The benchmark is part of the repo.

- **Test set:** 79 real app ideas, each with known rivals. It is split with a fixed seed into **50 development ideas** and **29 held back**. The held-back ideas are scored once, at release, and never used to tune prompts or rules. A check on 11 Dec 2026 found none of the held-back idea sentences in the source, the tests or the docs. An automated version is planned before release.
- **Metrics:**
  - **recall:** the share of known rivals found;
  - **hit rate:** the share of ideas where at least one known rival is found;
  - **link validity:** the share of cited pages that still load and still contain the quoted sentence.
  
  Each idea is run 3 times, and the score gives the low, middle and high of those runs.
- **Baseline:** the same ideas sent to a plain model with web search. A careful pipeline has to beat that baseline to justify itself.
- **Costs stated up front:** before any benchmark run, a 5-idea trial measures the cost, and the full run refuses to start without an explicit yes.

The score table will go here, dated, with failures included.

## Engineering notes

- **1,096 tests** run offline on every push (lint, type-check, tests and build in [CI](.github/workflows/ci.yml)). Pipeline tests replay saved search results and pages, so the suite costs nothing to run.
- **SSRF protection.** The tool fetches addresses it didn't choose: search results, links and redirects. A guarded undici `Agent` checks every resolved IP at connection time, which also defeats DNS rebinding. It refuses private, loopback, link-local and metadata ranges, including IPv6 and IPv4-mapped forms, and checks every redirect hop ([`src/sources/netguard.ts`](src/sources/netguard.ts)).
- **Hostile page text.** Text taken from pages is escaped before it reaches the report: markdown, HTML, auto-link triggers, terminal escape sequences and bidi overrides. A page can't plant a link, a script or a terminal command in the report. Pandoc tests confirm the report contains no link other than the pages the run opened.
- **Optional headless browser** for pages that load empty. Chromium runs behind a proxy that can't resolve and a host-resolver rule that blocks everything, so every request goes through the same guard.
- **A polite crawler.** It follows robots.txt as RFC 9309 sets out (a site whose robots.txt errors or can't be reached is skipped), names itself in its User-Agent, caches pages for 24 hours, keeps at most 6 requests in flight, and waits at least 1 second between requests to the same host.
- **No secrets in the trail.** Key values are redacted from everything the trail writes.
- **Provider facts are looked up, not assumed.** Prices, rate limits and API behaviour are recorded with their dates in [`docs/providers.md`](docs/providers.md), with what is still unverified marked as such.

## Run it from source

You need Node 22 or later, an [Anthropic API key](https://console.anthropic.com/) and a [Brave Search API key](https://brave.com/search/api/).

```sh
git clone https://github.com/steve-cstech/someone-built-it.git
cd someone-built-it
npm install && npm run build
cp .env.example .env    # then fill in ANTHROPIC_API_KEY and BRAVE_SEARCH_API_KEY
node --env-file=.env dist/cli.js "A web app that helps hobby beekeepers in the UK log hive inspections" --country gb --model claude-haiku-5-5
```

Useful options: `--depth full` (opens more pages and also searches GitHub), `--json`, `--out <file>`, `--max-pages <n>`, `--browser`. Run with `--help` for the full list.

**Privacy:** your idea text is sent to the model provider (Anthropic), the search provider (Brave) and the Apple App Store search, and to nobody else. At `--depth full`, GitHub's repository search gets it too. The tool says this on its first run.

### As an agent skill

[`skill/SKILL.md`](skill/SKILL.md) lets an agent such as Claude Code run the tool when someone asks "has anyone built this?". It tells the agent to give the privacy sentence before each run, to keep keys out of the chat, and to quote the idea safely for the shell. To install it:

```sh
mkdir -p ~/.claude/skills && cp -R skill ~/.claude/skills/someone-built-it
```

## What it can't do

- **Google Play has no official search,** so Play pages are opened only when the web links to them. Every report says so.
- **UK and English by default.** Other countries work with `--country`, but the test set is UK-focused.
- **Results go stale.** A report is a snapshot, dated.
- **It finds what exists. It doesn't judge whether your idea is good.**
- **Judgement varies by model.** In the run above, Haiku counted a printable inspection template as a direct rival. Comparing models on the benchmark is part of the plan.

## Licence

[MIT](LICENSE)
