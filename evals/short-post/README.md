# Short-Post Humanization Benchmark (`evals/short-post/`)

This directory holds the versioned short-post / X humanization benchmark for `realTalk`.

## Files

- `manifest.json` — Versioned index of 71 evaluation rows from [`poseljacob/tweet-human-vs-ai-v5`](https://huggingface.co/datasets/poseljacob/tweet-human-vs-ai-v5) (MIT), storing **IDs, group IDs, authors, and splits only** (no redistributed tweet text in git).
  - Creator bias guard: `@jacob_posel` accounts for 18/71 eval rows upstream; `manifest.json` caps `@jacob_posel` to `5` rows in `split: "eval"` and routes the remaining 13 rows to `split: "creator_holdout"`.
- `ci-fixture.json` — 100% original synthetic builder-style short-post fixture used by unit tests and offline CI regression gates.
- `private/` (gitignored) — Local hydrated JSON fixtures materialized by `pnpm eval:short-post:hydrate`.

## Usage

### 1. Run deterministic CI benchmark locally
```bash
pnpm build
node apps/cli/dist/index.js eval short-post --fixture evals/short-post/ci-fixture.json --seed 42
```

### 2. Hydrate `poseljacob/tweet-human-vs-ai-v5` locally (private, gitignored)
```bash
pnpm eval:short-post:hydrate
# Optional: also merge local held-out X docs from ~/.realtalk/realtalk.db (e.g. karpathy-x)
node scripts/hydrate-short-post.mjs --include-local
```

### 3. Run live cross-family short-post evaluation
```bash
rt eval short-post --baseline --rubric --seed 42 --max 12
# Or evaluate an existing stored X style (e.g. karpathy-x) against the hydrated fixture:
rt eval short-post -s karpathy-x --baseline --rubric --seed 42 --max 8
```

## Metrics Reported

- **Blind Lineup `foolScore`** (seeded shuffles, cross-family judge required)
- **6-dimension Rubric** (`evaluateRubric`)
- **`scanAntiSlop` hit rate & `avgSlopPer1k`**
- **`avgSlopScore`** (`0–100` deterministic secondary signal combining rule hits, AI lexicon density, and X triad symmetry)
- **`avgStylometricDistance`**
