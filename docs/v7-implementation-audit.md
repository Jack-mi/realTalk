# v7 Implementation Audit (offline, evidence-based)

Requirement-by-requirement check of the v7 general-human pipeline against the approved plan. Every row points at code, a test, or a run artifact. Rows marked `GAP` or `DEVIATION` are called out at the bottom.

## Phase 1 — Data foundation

| Requirement | Evidence | Status |
| --- | --- | --- |
| Corpus size and diversity | `~/realtalk-corpus/v7_corpus/manifest.json`: 1,968 posts, original 1,011 / quote 450 / reply 507, per-author caps enforced | PASS |
| Quote/reply context persisted | manifest `with_context` equals post counts for quote and reply | PASS |
| Author-disjoint splits | manifest `author_disjoint_verified`, `text_and_context_disjoint_verified`; independent recheck found 0 shared authors | PASS |
| No `codexwright` rows | corpus audit in `STATUS.md` | PASS |
| Blind split large enough | `blind_test.jsonl`: 394 posts, 202 / 90 / 102 by kind, 245 authors | PASS |

## Phase 2 — General-human distillation engine

| Requirement | Evidence | Status |
| --- | --- | --- |
| No v6.2 single-post patches | `packages/engine/test/shortpost-v7-general.test.ts` asserts the known v6.2 phrases are absent from prompts; repo-wide search finds them only in that test | PASS |
| No source-layout mirroring | no `paragraphs` / `stackedFeatureLines` / `endsWithPeriod` / `lowercaseStart` inputs in `packages/engine/src/shortpost/index.ts`; test "supports general_human mode without source-layout mirroring" | PASS |
| Single prompt source | `06_offline_prompt_audit.mjs`: 90 briefs, 27 writer/critic/span prompts, 0 violations, re-run after the last prompt edit | PASS |
| `general_human` profile mode | `packages/engine/src/profile/index.ts` (`signature` lexicon emptied in general_human); test "synthesizes general_human StyleProfile" | PASS |
| Style-cohesive exemplar retrieval | `packages/engine/src/retrieval/index.ts` (length bucket + cohesion bonus); test "retrieves length-bucket + style-cohesive exemplars across distinct authors" | PASS |
| No cross-author grounding | `buildShortPostGroundingPack` returns empty `author_posts` / `author_specifics` in general_human; test "prevents cross-author grounding leakage" | PASS |
| Deterministic checks incl. 0 `@`, overlap, restate, universal anti-AI | `packages/core/src/shortpost/index.ts`; tests for `@`-strip, source overlap, quote/reply rules, grounding, oxford3/buzzword/marketing | PASS |
| Ranking against writer target length | `rankShortPostVariants` receives `params.targetLengthRange?.target ?? sourceWords`; test "ranks variants against writer targetLengthRange.target" | PASS |
| Defaults 3 variants, 1 critic revision | `variantCount = params.maxVariants ?? 3`; `v7_config.json` `maxCriticRevisions: 1` | PASS |
| Generation model binding | `v7_config.json`: writer, critic, extractor, interviewer all `catpaw-cli/gemini-4-neon`, `reasoningEffort: high` | PASS |

## Phase 3 — Multi-judge blind evaluation

| Requirement | Evidence | Status |
| --- | --- | --- |
| 5-choose-1 lineups, four distinct authors, same split/kind/length bucket | `buildGeneralHumanLineups` + `pickLengthMatchedDistinctAuthorDistractors`; throws rather than degrading | PASS |
| Context visible per candidate | `formatContextVisibleLineupSlots` with per-slot `contextText`; `hasContext` passed into the judge system prompt | PASS |
| Judge prompt forbids same-author reasoning | `packages/engine/src/prompts/en.ts` `buildLineupJudgeSystem` (`evalMode === "general_human"`): "DIFFERENT real human individuals", explicit "do NOT use 'does not sound like the same author'" | PASS |
| Reason-first JSON, 3 deterministic shuffles, normalization | judge schema order `reason` → `tells` → `pickedIndex`; per-group seeded shuffles; `normalizeForLineup` | PASS |
| 15% human-in-AI-slot controls | `sanityControlRatio` default `0.15`; R0 macro catch `13.89%` inside `[12%, 28%]` | PASS |
| Four cross-family judges, low effort, served-model accounting | `V7_JUDGES` in `v7_runs/scripts/v7_shared.mjs`; trials record `servedModel`, tokens, latency, reason, tells | PASS |
| Adaptive judge concurrency 32 → 16 → 8 | runner supports `--concurrency-levels`; default ladder is `16,8,4` | DEVIATION |
| Report contents | `report.json`: judge × kind matrix, Wilson CI, macro, worst judge, majority vote, paired McNemar, safety, completeness and family gates | PASS |
| Native CLI | `rt eval multi-judge --groups --judges --shuffles --seed --log --baseline-log`; end-to-end smoke with a real Friday judge produced a logged trial | PASS |
| Same-author auxiliary | `05_run_same_author_aux.mjs` with `--preflight`; 30 targets validated, 0 overlap with Dev/Blind | PASS |

## Test plan gates

| Gate | Evidence | Status |
| --- | --- | --- |
| `pnpm build`, `pnpm typecheck`, `pnpm test` | `offline_validation_20261212_fp_calibration.log`: build 0, typecheck 0, 13 files / 94 tests | PASS |
| Biome on touched files | 17 touched TypeScript files, no findings | PASS |
| Human false-positive rate ≤ 2% | `human_fp_audit_20261212.json`: `checkShortPost` `1.78%`, `scanAntiSlop` `1.14%` | PASS (after calibration) |
| Offline dry-run of prompts | `06_offline_prompt_audit.mjs`: 0 violations | PASS |
| Dev acceptance | R0 complete, Dev gate not met (quote 1/4, reply 0/4 judges ≥ 0.65) | OPEN |
| Locked Blind Test acceptance | not started; requires CatPaw quota | OPEN |

## Deviations and open items

- **Judge concurrency ladder (DEVIATION).** The plan specifies `32 → 16 → 8`; the runner default is `16,8,4`. Evidence for the conservative default: the 32-wide Friday Kimi fill passes produced repeated upstream 502/429 (`dev/friday_kimi_completion_parallel32.log`). `--concurrency-levels 32,16,8` remains available if a run wants it.
- **Blind Test needs a paired baseline arm.** `evaluateV7Acceptance` checks `baselineSignificance` on the Blind report, so the blind split requires an undistilled baseline arm judged on the same lineups. Budget and playbook already reflect this.
- **Quote false-positive rate is `4.72%`** while the overall gate passes at `1.78%`. The drivers are quote-scoped rules (`restates_quoted_post`, `self_restatement`, `explaining_second_sentence`) and the plan-fixed restate threshold of `0.30`. Monitoring item, not a gate failure.
- **R2 arm rule version.** The 35 existing R2 drafts predate the hype/CTA calibration; both they and R1 show zero universal violations under the new rules, so no regeneration is needed, but the remaining 55 bases generate under the calibrated rules.
- **Critic-round ablation (1 vs 2) is not run.** It needs generation and judging, so it is part of the quota-gated work.
