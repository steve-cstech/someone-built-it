# Benchmark results

**Status:** the benchmark has not been run, so this folder holds no results. The case set (`benchmark/cases.jsonl`) is not in the repository, so `run.ts` and `score.ts` need one supplied before they can run. The notes below describe how the tooling works.

Each run of `npx tsx benchmark/run.ts` writes one folder here, named `<date>-<label>`, holding one file per case per repeat: `<caseId>-run<n>.json`. Each file is a `RunResult` (the report plus its cost). `benchmark/score.ts` reads a folder and scores it.

How to read the numbers:

- **Repeats share the 24-hour page cache.** Repeat 1 fetches the pages; repeats 2 and 3 mostly reuse them, so they vary mainly in the search results and the model's answers, not in the pages. The spread between low and high is therefore narrower than it would be with a cold cache, and later repeats can cost less than the first.
- **The cost trial uses an empty cache for every case**, so its estimate is a cold-cache figure and is likely to be on the high side for a three-repeat run (unverified until a full run is compared with its trial).
- **Cost** counts both providers: model tokens and search calls (`RunResult.cost.usd`).
- Key values and absolute home paths are removed before a file is written. The run folder is stored relative to the repository root.
- A folder that already holds runs is never overwritten; choose a new `--label`.
- Held-back results must never be used to tune anything.

## Precision check

Precision is checked by hand on 20 development ideas.

1. `npx tsx benchmark/precision-sheet.ts benchmark/results/<dir> --seed 20261210 --out benchmark/results/<date>-precision.csv` writes one row per rival the tool listed for 20 randomly chosen development ideas (the first run of each idea; ideas that listed no rival are not chosen). The steps of `docs/rival-rule.md` head the sheet as comment lines. The tool will not replace an existing file without `--force`, so a marked sheet is not lost.
2. The reviewer fills `reviewer_label` (`direct`, `partial`, `not-relevant`, or `correct-not-in-set` when the tool's label is right and the rival is missing from the known set) and `reviewer`. A second reviewer marking some of the same rows adds rows with their own name in `reviewer`.
3. `npx tsx benchmark/precision-score.ts <csv> --out <file>.json` prints precision (rows agreeing with the tool's label, `correct-not-in-set` included, over rows marked), the figure by label, a second reviewer's rows apart from the headline figure, and the rivals to add to the set.

Sheets draw only from the ids in the development side of `benchmark/split.json`, and the scorer refuses a sheet that names any other id. Twenty ideas is a small sample.
