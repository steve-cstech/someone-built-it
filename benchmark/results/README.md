# Benchmark results

Each run of `npx tsx benchmark/run.ts` writes one folder here, named `<date>-<label>`, holding one file per case per repeat: `<caseId>-run<n>.json`. Each file is a `RunResult` (the report plus its cost). `benchmark/score.ts` reads a folder and scores it.

How to read the numbers:

- **Repeats share the 24-hour page cache.** Repeat 1 fetches the pages; repeats 2 and 3 mostly reuse them, so they vary mainly in the search results and the model's answers, not in the pages. The spread between low and high is therefore narrower than it would be with a cold cache, and later repeats can cost less than the first.
- **The cost trial uses an empty cache for every case**, so its estimate is a cold-cache figure and is likely to be on the high side for a three-repeat run (unverified until a full run is compared with its trial).
- **Cost** counts both providers: model tokens and search calls (`RunResult.cost.usd`).
- Key values and absolute home paths are removed before a file is written. The run folder is stored relative to the repository root.
- A folder that already holds runs is never overwritten; choose a new `--label`.
- Held-back results are produced once, at the release milestone, and never used to tune anything.
