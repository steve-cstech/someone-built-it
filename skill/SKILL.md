---
name: someone-built-it
description: "Checks a one-sentence app idea against existing products, prices and how crowded the space is, with a link behind every claim. Use when a person describes an app idea and asks whether it already exists, who else has built it, or whether the space is crowded. It finds what exists; it does not say whether the idea will work."
license: MIT
compatibility: "Needs Node 22 or later, network access, and the ANTHROPIC_API_KEY and BRAVE_SEARCH_API_KEY environment variables already set."
---

# someone-built-it

Runs the `someone-built-it` command line tool on one app idea and reports what it found. It searches the web and the Apple App Store, opens the pages it finds, and returns a report in which every rival links to a page the run opened.

## When to use it

Use it when a person describes an app idea and asks whether it exists, who else has built it, or whether the space is crowded. Do not use it to judge whether an idea is good or will succeed. It cannot do that.

## Before you run it

1. Write the idea as one plain sentence about what the app does and who it is for. It must be at least 10 characters.
2. Pick the country as a two-letter ISO code such as `gb` or `us`. The tool's default is `gb`. If the person has not said where the app is for and it matters, ask.
3. The idea text leaves this machine. If it looks confidential (a client name, an unreleased product), check with the person before running.
4. Both keys must already be in the environment: `ANTHROPIC_API_KEY` and `BRAVE_SEARCH_API_KEY`. Never read a `.env` file, print a key, write a key into a file, or ask the person to paste one into the chat.

## Run it

```
npx someone-built-it "<idea>" --country <code> --json --out <file>
```

- Replace `<idea>` with the sentence, in double quotes, and `<code>` with the country code. Choose `<file>` as a path to a new file in a temporary or working folder, for example `sbi-report.md`.
- With `--json` and `--out` together, the markdown report is written to `<file>` and the JSON report to `<file>.json` (so `sbi-report.md` gives `sbi-report.md.json`). Nothing is printed to stdout. Progress, the cost line and the privacy sentence go to stderr.
- A run takes about 2 minutes. Give the command a timeout of at least 5 minutes, or run it in the background and wait for it to finish.
- Use the default depth. Do not add `--depth full`, `--browser` or `--max-pages` unless the person asks. The privacy sentence below is the one for the default run.
- Exit codes: 0 report written; 1 the run failed (say so and give the error line); 2 bad arguments (fix the idea or the country code and run once more); 3 a key is missing (tell the person which one the message names, and that it must be set in their environment).

## Read the report

Read `<file>.json`. The fields that matter:

- `verdict`: one of `CROWDED`, `CONTESTED` or `OPEN ON THESE SOURCES`, with the reason in `verdictReason`. `OPEN ON THESE SOURCES` means no direct rival turned up in the sources searched. It does not mean nobody has built it.
- `flags`: `freeIncumbent` (a direct rival costs nothing), `someoneSmallEarns` (a small team shows earnings) and `lowConfidence` (few pages could be opened). Say which flags are true.
- `direct`: rivals that do the same job for the same audience. Each has `name`, `url`, `evidence` (a sentence from the page) and `facts` (price, free tier, where based, when last updated, ratings count, when the page gave them).
- `partial`: rivals that overlap only in part, with the same fields.
- `earnings`: any earnings found, each with a link. Say whether each is `verified` (and by whom) or `self-reported`.
- `unchecked`: what the run could not check, each with a `what` and a `reason`.
- `sourcesUnavailable`: sources that could not be searched at all.
- `pagesOpened`, `checkedOn` and `cappedAt` (present only if the run stopped at the page cap).

The markdown file holds the same report laid out for a person. Offer its path.

## What to tell the person

1. The verdict and its reason, then the direct rivals and the partial rivals, each with its link from `url`.
2. The flags that are true.
3. The `unchecked` list and `sourcesUnavailable`, relayed verbatim: every `what` and `reason`, unedited and none left out, even when the list is long. If a list is empty, say so.
4. The privacy sentence, relayed verbatim:

   Your idea text is sent to anthropic, brave and the Apple App Store search and to nobody else.

   The tool prints this to stderr on its first run on a machine only, so it may not appear in the output. Give it to the person every time anyway.

## Rules

- Never predict success, demand or revenue, and never say the idea is good, bad or promising. The tool finds what exists and nothing more.
- When `direct` is empty, say "none found in the sources checked". Never write "no competitors", "nobody has built this" or "the market is empty".
- Name only rivals that appear in `direct`, `partial` or `earnings`, and link each one to the `url` the report gives. Do not add products from memory, and do not add a rival you did not see in the report.
- Do not rewrite a rival's `evidence` or `facts`. Quote them as given, and leave a fact out if the report does not hold it.
- Do not run it again to get a different answer. If the person wants another check, change the idea or the country and say that you did.
- The tool does not search Google Play, and it is tuned for the UK and English. Say so if the person asks about Android or another country.
