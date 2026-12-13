# v7 General-Human English X Pipeline

v7 distills general human writing patterns for English X `original`, `quote`, and `reply` posts. It does not fit a single person's voice and does not mirror the source post's layout.

## Data Foundation

- Corpus root: `~/realtalk-corpus/v7_corpus/`.
- Current clean corpus: 1,968 posts from personal English accounts: 1,011 `original`, 450 `quote`, and 507 `reply`.
- Every quote/reply record persists both the comment and its source context. Markdown copies live under `splits/<split>/<kind>/`.
- Train/Dev/Locked Blind Test are author-disjoint and text/context-disjoint. The locked split is never inspected during development.
- `manifest.json` is the authoritative size and split audit. Rebuild with `scripts/build_v7_corpus.py`; it enforces the minimum corpus gates.

## Generation

- The only writer/critic/span model is Gemini 4 Neon with `reasoningEffort: high`.
- `general_human` profiles contain cross-author distributions and anti-AI conventions, not a single author's signature lexicon.
- Retrieval selects a semantic/length anchor and then three style-cohesive exemplars from the same post kind.
- Grounding contains only the MasterBrief, source, and visible quote/reply context. It never injects unrelated authors' posts.
- `executeShortPostVariantsPipeline` runs three variants and one critic revision by default, strips `@`-mentions, checks deterministic constraints, and ranks against the writer target length with deterministic anti-slop tie-breaking.
- Prompt rules have one source: `packages/engine/src/prompts/en.ts`. Experiment runners must not append `rules_*.json` again.
- The v7.1 rules add the cross-author tells that the first Dev pass exposed: one beat instead of a concrete sentence plus a generic second sentence, no stock filler openers, no concession-and-pivot, no balanced two-clause cadence, no mirroring of the quoted/parent post's wording, and an explicit requirement to carry a concrete detail when the brief has one. The critic checklist carries the same items.
- Request-level concurrency is enforced inside `HttpLlmClient` (`LlmConcurrencyLimiter`), so a base-level pool of 90 no longer fans out into ~96 simultaneous requests. Measured on the Dev split: 32 and 24 concurrent requests hit provider rate limits, 18 was stable, and 12/6 are the safety rungs.

## Blind Evaluation

- Main-track groups contain one AI candidate and four real humans from four different accounts, all from the same split, kind, and length bucket.
- Quote/reply candidates each carry their own visible context. Every trial uses normalized text and deterministic shuffle seeds.
- The judge prompt explicitly says that humans are different individuals; same-author similarity is not evidence.
- Human-in-AI-slot controls make up 15% of groups. Their catch rate must remain in `[12%, 28%]`.
- `MultiJudgeRunner` records served model, tokens, latency, reasons, and tells. Error trials never count as fooled or as perfect scores.
- Multiple endpoints for the same judge model can process stable, disjoint trial keys concurrently. They remain one family vote; served-model audit fields show which endpoint produced each judgment.
- Reports include per-judge/kind Wilson intervals, macro and worst-judge foolScore, majority vote, paired McNemar tests, safety metrics, and explicit completeness/family-count gates.
- Paired baseline comparisons reuse the exact baseline human distractors and sanity groups, replacing only the AI candidate. This prevents the two arms from sampling different lineups.
- Evaluation refuses to run when any requested base lacks a generated draft. Final acceptance requires the same four complete judges on Dev and Blind, with at least 270/360 valid non-sanity trials per judge and 90/120 per kind respectively.
- A non-Friday quota-exhausted judge stops without retrying or switching accounts. Friday work continues independently.
- Judge endpoints can be narrowed for a fill pass without changing family votes: `V7_KIMI_ROUTES=catpaw,personal` drops a rate-limited Kimi endpoint, and `V7_DISABLE_JUDGE_BACKUP=YES` keeps a judge on its primary endpoint instead of switching to a backup that is itself rate-limited. `servedModel` is still recorded per trial.

## Iteration Protocol

1. Build profiles only from Train and run undistilled plus v7 baselines on Dev.
2. Inspect only failures caught by at least two judges and patterns repeated across at least three authors.
3. Allow at most two Dev iterations: cohesive retrieval, critic-round ablation, general prompt cleanup, and general thresholds only.
4. Freeze source and prompts. Run Locked Blind Test once after a separate budget check.
5. Require at least three cross-family judges to reach `foolScore >= 0.65` in every kind, worst-judge overall `>= 0.60`, Dev-to-blind degradation `<= 0.05`, significant improvement over undistilled Neon, and all safety gates.

## Dev R0 Results (2026-12-12, complete)

Both Dev arms finished `1260/1260` trials with four valid judges from four families, `315/315` per judge and zero errors. Evidence: `~/realtalk-corpus/v7_runs/final_report_dev_complete.md`, `dev/v7_r1_catpaw_full/report.json`, `dev/baseline_catpaw/report.json`.

## Reply R3 B: compact situated generation

The promoted reply candidate combines the compact length policy with situated reply briefs. `EN_PROMPT_TRACK.buildGeneralHumanShortPostBriefExtractorSystem("reply")` is the single source for the B extractor prompt: it captures `replyMove`, `replyTrigger`, and `replyTone` without copying source phrasing or introducing academic meta-summary framing. Original and quote briefs keep their neutral extraction prompt.

Reproduce the Dev briefs and generation from the repository build:

```bash
cd /Users/miller/Projects/realTalk && pnpm build
node ~/realtalk-corpus/v7_runs/scripts/02_extract_briefs.mjs \
  --split dev --kind reply --reply-brief-style situated \
  --concurrency 32 --concurrency-levels 32,24,16,12,8,4
node ~/realtalk-corpus/v7_runs/scripts/03_generate_and_eval.mjs \
  --split dev --arm v7_r3b_reply_situated --kind reply --skip-eval \
  --briefs ~/realtalk-corpus/v7_runs/briefs/dev_reply_briefs_situated.jsonl \
  --concurrency 32 --gen-concurrency-levels 32,24,16,12,8,4
```

The completed B run generated 30/30 replies and completed 420/420 four-judge trials. Macro foolScore was **69.16%**, versus **66.67%** for compact A and **60.56%** for R2: GPT 54.44%, Kimi 70.00%, Hydrogen 71.11%, GLM 81.11%. Three of four judges passed 65%; the strictest-judge 60% gate did not pass. The reply-only sanity control caught 1/60 human-slotted trials, below the target calibration interval, so these absolute scores need that caveat.

Evidence: `~/realtalk-corpus/v7_runs/dev/v7_r3b_reply_situated/{report.json,report.md,drafts.jsonl,trials.jsonl}`.

| Judge (family) | v7 foolScore | Undistilled baseline | original | quote | reply |
| --- | --- | --- | --- | --- | --- |
| gpt (openai) | 44.4% | 13.7% | 44.4% | 44.4% | 44.4% |
| kimi (moonshot) | 65.6% | 30.7% | 73.3% | 64.4% | 58.9% |
| hydrogen (google) | 63.3% | 22.6% | 70.0% | 63.3% | 56.7% |
| glm (zhipu) | 68.2% | 30.0% | 70.0% | 70.0% | 64.4% |
| **macro** | **60.4%** | **24.3%** | — | — | — |

- Distillation gain is `+36.1pp`; all four paired McNemar comparisons against the baseline are significant.
- Majority-vote foolScore (caught only when at least three of four judges agree) is `67.8%`; the baseline reaches `29.6%`.
- Judges at or above `0.65` per kind: `original 3/4`, `quote 1/4`, `reply 0/4`. **The Dev gate is not met and reply is the weakest kind.** The worst judge (`44.4%`) is also below the `0.60` floor.
- Safety passes: mean 4-gram overlap `0.0263`, zero high-overlap copies, zero `@`-mentions, zero anti-slop and zero final-check violations. The undistilled baseline produced one high-overlap copy and a `16.7%` anti-slop rate.
- Human-in-AI-slot calibration is `13.9%` macro, inside `[12%, 28%]`. Kimi alone is `4.4%`, so its `65.6%` should be read as lenient.
- Failure clustering (`dev/v7_r1_catpaw_full/failure_clusters_complete.json`) shows 48 of 90 bases caught by at least two judges across nine cross-author themes: over-polished grammar and punctuation, essay arc with a wrap-up closer, parallelism, vague abstraction, restating the context post, missing concrete grounding, assistant/polite tone, persona mismatch, and over-length (only 14 bases). Length is not the main problem; cadence and closers are.

## Budget

`~/realtalk-corpus/v7_runs/scripts/10_budget_audit.mjs` rebuilds `budget_audit_20261212.json` and `.md` from `catboss-safe usage --csv` plus run artifacts. It is read-only and never calls `catboss quota`.

- Credits anchor confirmed by the user: `1,000,000` CatPaw credits = `1,000 RMB` (`creditPerRmb = 1000`). No authoritative FX exists locally, so the report carries an explicit `7.1 RMB/USD` assumption plus an implied-rate cross-check.
- Today's successful CatPaw spend was `$122.84`: `$94.51` from the v7 node runners and `$28.33` from other agents (codex/claude/curl, including `catpaw-cli/MiniMax-M4`, which v7 itself never uses).
- Unit costs: `$0.1441` per completed v7 draft and `$0.0101 / $0.0209 / $0.0297` per CatPaw trial for hydrogen / glm / kimi.
- The interrupted R2 run spent `$17.42` for 35 drafts; `$12.37` of that was in-flight work for the 55 bases that never produced a draft. Higher generation concurrency increases this exposure if quota ends mid-run.
- Remaining work (R2's 55 drafts, R2 four-judge evaluation, same-author auxiliary, blind briefs, blind generation and blind evaluation) projects to about `$87.44` of CatPaw spend, roughly `620k` credits at the assumed FX or `712k` at the implied FX. It fits inside one daily allowance.
- Friday and personal judge calls do not appear in the catboss usage CSV, so their cost is a token-times-rate estimate and is reported separately from CatPaw credits.

## Human False-Positive Gate

`~/realtalk-corpus/v7_runs/scripts/12_human_fp_audit.mjs` re-measures the deterministic checks against the 1,574 Train+Dev human posts with zero model calls, and writes `human_fp_audit_20261212.json`. It also re-checks the generated drafts, so the calibration can be judged on both sides instead of only on human text.

The audit found the gate failing on the current rule set: universal rules flagged `3.81%` of real human posts, above the `2%` limit. The earlier `1.91%` figure came from an ad-hoc run that predated the current rules and had no reproducible script.

Two generic calibrations fixed it, both measured against the corpus rather than any single post:

- A single hype adjective appears in `4.45%` of real human posts, and stacked hype in only `0.38%`. Hype and call-to-action signals now need a second promotional signal type, or stacked hype, before they fire.
- Source-relationship rules (`source_overlap`, grounding, fact-count, entity-repeat), allowance-driven rules, length, and the output-only `@`-mention redline no longer corroborate a lone weak style signal.

Result: `1.78%` human false-positive rate (`28/1574`), gate passed. Sensitivity is unchanged on the AI side: undistilled baseline drafts are still flagged at `35.6%`, and both v7 arms at `0%`. Per kind the human rate is `original 0.37%`, `reply 1.98%`, `quote 4.72%`; quote stays a monitoring risk because `restates_quoted_post`, `self_restatement`, and `explaining_second_sentence` are quote-scoped and the restate threshold of `0.30` is fixed by the plan.

`packages/core/test/shortpost.test.ts` locks the calibration: lone hype, lone conversational CTA, and lone promotional CTA stay clean, while two distinct promotional signal types and stacked hype still fire.

The same audit also measures `scanAntiSlop`, which breaks ranking ties: `1.14%` of real human posts are flagged, against `13.3%` of undistilled baseline drafts and `0%` of both v7 arms. No calibration was needed there.

### Blind Test needs a paired baseline arm

`evaluateV7Acceptance` evaluates `baselineSignificance` on the **Blind** report: every blind judge must have `mcnemarPValue < 0.01` and a `baselineFoolScore` below its own foolScore. The Blind Test therefore requires a route-matched undistilled Neon baseline on the blind split, judged on the same lineups: 120 v7 drafts plus 120 baseline drafts and 360 v7 plus 360 baseline trials per judge.

With that arm included, the remaining work projects to about `$126.55` of CatPaw spend: roughly `899k` credits at the assumed FX and `1.03M` at the implied FX. The implied-FX figure is slightly above one daily allowance, so the blind run should be scheduled on its own day after the separate blind budget confirmation rather than chained onto R2 and the same-author track.

Contingency: if R2 misses the Dev gate, the plan allows one more generic iteration (R3, 90 drafts plus 315 trials per judge), about `$32.06` or `228k` credits. The worst case including R3 is about `1.13M` credits at the assumed FX and `1.29M` at the implied FX, which is necessarily multi-day.

### Lineup pre-flight

`03_generate_and_eval.mjs --lineups-only` builds or rebinds the lineups, writes `lineups.json`, and exits before any judge call, so a length-matching failure cannot burn evaluation credits. Verified against the completed Dev arm: 105 groups (90 evaluation + 15 sanity controls), zero model calls.

`buildGeneralHumanLineups` is deterministic for a fixed item set, pool, and seed, but a fresh build does not reproduce the frozen Dev template, because that template was built from another arm's drafts and rebound. Paired comparisons must therefore pass `--fixed-lineups-file dev/v7_r1_catpaw_full/lineups.json`; rebuilding lineups for R2 would silently break the paired McNemar comparison against the baseline.

`scripts/11_blind_lineup_feasibility.mjs` confirms, with zero model calls, that the blind split supports 40 bases per kind: 120 evaluation groups plus 18 sanity controls, four distinct-author distractors in every group, under both a source-length and an R1-median-length stand-in for the AI text. It reports aggregate counts only and never prints blind text or base ids.

### Locked Blind Test playbook

Run this only after the candidate is frozen and the separate blind budget check is confirmed. Arm names match the defaults that `07_final_report.mjs` expects: the blind v7 arm must be `v7_final`, the Dev treatment arm must be `v7_r2_catpaw`, and the same-author arms must be `v7_final` and `v61_ref`.

```bash
cd ~/realtalk-corpus/v7_runs
export V7_CATPAW_QUOTA_RESTORED_CONFIRMED=YES   # only after explicit quota-recovery confirmation

# 1. Blind briefs (120 bases, 40 per kind)
node scripts/02_extract_briefs.mjs --split blind_test --per-kind 40

# 2. Blind v7 generation, then a zero-judge-cost lineup pre-flight
node scripts/03_generate_and_eval.mjs --split blind_test --arm v7_final --mode v7 \
  --concurrency 90 --gen-concurrency-levels 32,24,18,12,6 --skip-eval
node scripts/03_generate_and_eval.mjs --split blind_test --arm v7_final --mode v7 \
  --eval-only --lineups-only

# 3. Blind route-matched undistilled baseline, generated and judged on the frozen v7 lineups
node scripts/03_generate_and_eval.mjs --split blind_test --arm baseline_final --mode baseline \
  --concurrency 90 --gen-concurrency-levels 32,24,18,12,6 --skip-eval
node scripts/03_generate_and_eval.mjs --split blind_test --arm baseline_final --mode baseline \
  --eval-only --judge-set all \
  --fixed-lineups-file ~/realtalk-corpus/v7_runs/blind_test/v7_final/lineups.json

# 4. Blind v7 evaluation, paired against the baseline trials on the same lineups
node scripts/03_generate_and_eval.mjs --split blind_test --arm v7_final --mode v7 \
  --eval-only --judge-set all \
  --fixed-lineups-file ~/realtalk-corpus/v7_runs/blind_test/v7_final/lineups.json \
  --baseline-trials ~/realtalk-corpus/v7_runs/blind_test/baseline_final/trials.jsonl

# 5. Programmatic acceptance
node scripts/07_final_report.mjs --dev-arm v7_r2_catpaw --baseline-arm baseline_catpaw \
  --blind-arm v7_final --same-author-arm v7_final
```

Ordering rules that protect both the pairing and the budget:

- The blind baseline must reuse the v7 lineups with `--fixed-lineups-file`; a fresh build picks different distractors and invalidates the paired McNemar test.
- The blind v7 report needs `baselineFoolScore` and `mcnemarPValue`, which come from `--baseline-trials`. Judge the baseline first, or rebuild the v7 report offline afterwards with `node scripts/08_rebuild_report.mjs --split blind_test --arm v7_final --baseline-trials ~/realtalk-corpus/v7_runs/blind_test/baseline_final/trials.jsonl`, which costs no model calls.
- `MultiJudgeRunner` resumes from `trials.jsonl` on `judgeId::groupId::shuffleIndex`, so a re-run only fills missing keys instead of re-paying for completed trials.
- `evaluateV7Acceptance` compares the Dev treatment arm's macro foolScore against the blind arm's, so the Dev arm in the final report must be the frozen candidate (`v7_r2_catpaw`), not R0.

## Reproduction

The native CLI exposes profile mode and multi-judge evaluation:

```bash
rt style build x-human-original --mode general_human --json
rt eval multi-judge --groups groups.json --judges judges.json --shuffles 3 --log trials.jsonl --json
```

The end-to-end experiment runners live in `~/realtalk-corpus/v7_runs/scripts/`:

```bash
node 02_extract_briefs.mjs --split dev --per-kind 30
node 03_generate_and_eval.mjs --split dev --arm v7_r0_friday --mode v7 --concurrency 2 --skip-eval
node 03_generate_and_eval.mjs --split dev --arm v7_r0_friday --mode v7 --eval-only \
  --fixed-lineups-from ~/realtalk-corpus/v7_runs/dev/baseline/drafts.jsonl \
  --baseline-trials ~/realtalk-corpus/v7_runs/dev/baseline_friday/trials.jsonl
node 04_cluster_dev_failures.mjs ~/realtalk-corpus/v7_runs/dev/v7_r0_friday
node 00_build_same_author_targets.mjs
node 05_run_same_author_aux.mjs --arm v7_r0_friday --concurrency 2 --brief-concurrency 2
node 05_run_same_author_aux.mjs --mode v61_ref --arm v61_ref --concurrency 2 --brief-concurrency 2
node 06_offline_prompt_audit.mjs
node 07_final_report.mjs --dev-arm v7_r2_catpaw --baseline-arm baseline_catpaw
```

`06_offline_prompt_audit.mjs` is the zero-model-call gate: it walks every Dev brief, asserts the grounding pack carries no other author's posts, and samples writer/critic/span prompts to prove single-source rules with no v6.2 single-post patches.
`07_final_report.mjs` consolidates the per-arm `report.json` files and runs `evaluateV7Acceptance` once both Dev and Locked Blind Test reports exist.

The same-author auxiliary set contains 30 verified targets with four same-author human distractors each. Historical S3 lineups are not treated as a valid same-author reference without proof. The `v61_ref` arm builds single-author-mode profiles in an isolated copied database and evaluates the same targets; it never changes the active v7 profiles.

`node 05_run_same_author_aux.mjs --preflight` validates those targets and exits before any brief, generation, or judge call: 30 targets, 10 per kind, four non-empty distinct same-author `real_texts` each, complete `real_contexts` for quote/reply, and no target id present in the Dev or Blind split. Current result is clean.

The local runner has a separate `V7_CATPAW_QUOTA_RESTORED_CONFIRMED=YES` opt-in for the Catpaw Kimi endpoint. It is set only after explicit user confirmation that the previously exhausted non-Friday quota has recovered; Friday routes continue independently.

For fill passes, reuse the exact frozen lineup template with `--fixed-lineups-file <lineups.json>` instead of rebuilding sanity-control groups from a different arm's length distribution. `--fixed-lineups-from` only fixes the non-sanity distractors; it does not freeze the sanity-control selection. The offline report rebuild filters trial logs to the active lineup keys, so records from any superseded lineup cannot contaminate the report.

Do not run `02_extract_briefs.mjs --split blind_test` until the candidate is frozen and the full blind-run budget has been confirmed.

`03_generate_and_eval.mjs` resumes safely: it loads existing `drafts.jsonl` and only generates pending bases, and `--retry-quota-blocked` clears `quota_blocks.jsonl` when a previously blocked base should be retried after an explicit quota-recovery confirmation.

## Budget and day plan (zero model calls, `scripts/17_phase_schedule.mjs`)

Measured unit costs come from `budget_audit_20261212.json` (per v7 draft $0.1441, CatPaw judge
trial hydrogen $0.0101 / glm $0.0209 / kimi $0.0297, per brief $0.0146). The gpt judge is Friday and
never counts against the CatPaw allowance. Artifact: `phase_schedule_20261212.json`.

| Phase | CatPaw USD | Credits @7.1 | Credits @8.14 |
| --- | --- | --- | --- |
| R2 remaining 55 drafts | $7.93 | 56,281 | 64,529 |
| R2 4-family Dev evaluation | $19.09 | 135,548 | 155,414 |
| R3 iteration (90 drafts + paired eval) | $32.06 | 227,644 | 261,007 |
| Same-author auxiliary (60 drafts + eval) | $19.56 | 138,853 | 159,203 |
| Blind briefs (120) | $1.75 | 12,423 | 14,244 |
| Blind generation (120 v7 + 120 baseline) | $34.59 | 245,588 | 281,581 |
| Blind 4-family evaluation (both arms) | $43.64 | 309,825 | 355,232 |

- Remaining work without R3: **$126.55 = 898,519 credits at 7.1 RMB/USD, 1,030,204 at the
  pessimistic implied 8.14**. With R3: 1,126,163 / 1,291,211. One daily allowance is 1,000,000
  credits, so the pessimistic reading of the no-R3 plan already exceeds a single day.
- Day plan at an 80% cap on the pessimistic FX: **day 1** = R2 remaining generation + R2 evaluation
  + same-author auxiliary + blind briefs + blind generation (674,972 credits, 325,028 headroom);
  **day 2** = blind evaluation (355,232 credits). If R3 runs it fits day 1's headroom exactly
  (day 1 with R3 = 935,979 credits, 64,021 headroom).
- Rule learned from 2026-12-12: never schedule a generation phase across the 00:00 reset. The R2
  interruption lost $12.37 of in-flight work, while judge phases resume per
  `judgeId::groupId::shuffleIndex` and lose nothing.
