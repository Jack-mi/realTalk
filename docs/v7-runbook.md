# v7 runbook — resume after the 2026-12-12 CatPaw quota exhaustion

Everything below is blocked until the daily CatPaw allowance resets (the gateway reports
`额度已使用完毕 / 剩余额度为 0 / 次日 00:00:00自动重置`). A single probe confirms it:

```bash
curl -s -X POST http://127.0.0.1:8790/v1/chat/completions \
  -H "Content-Type: application/json" -H "Authorization: Bearer placeholder" \
  -d '{"model":"catpaw-cli/gemini-4-neon","max_tokens":16,"messages":[{"role":"user","content":"Reply with the single word: ok"}]}'
```

## Hard rules

- Generation is `catpaw-cli/gemini-4-neon` at `reasoningEffort: "high"` only. The Friday writer
  fallback was removed and must not be reintroduced.
- Any non-Friday quota notice stops that task immediately: no retry, no polling, no provider or
  account switch, no automatic restart.
- Never schedule a generation phase across the 00:00 reset. Judge phases resume per
  `judgeId::groupId::shuffleIndex` and lose nothing; an interrupted generation burned $12.37 of
  in-flight work on 2026-12-12.
- Judges stay at `reasoningEffort: "low"`; `catpaw-ide/*` and MiniMax-M4 are excluded.
- Blind items are never inspected individually.
- Branch discipline: the R2 resume (step 1) runs from `v7-general-human` @ `159d997`, the prompt
  version the first 35 R2 drafts were written with. The R3 changes live on branch `v7-r3`
  (implemented and offline-validated, not merged) and must not be checked out for any R2 command.
  Switch to `v7-r3` only for the R3 arm in step 3.
- The runners import the repo's built `dist`, so `pnpm build` is mandatory after every branch
  switch and before any generation. Each arm records the `dist` hashes it was created with in
  `arm_fingerprint.json`, and a resume on a different build exits 3 instead of silently mixing two
  prompt or checker versions. `--fingerprint-only` records or verifies that fingerprint with zero
  model calls; `--adopt-fingerprint` continues an arm on a new build on purpose and is never the
  default. `dev/v7_r2_catpaw` is already fingerprinted to `v7-general-human` @ `159d997`.

## Day 1

1. **R2 remaining 55 drafts** (CatPaw $7.93, 56-65k credits). Skips the 35 cached drafts.

   ```bash
   cd ~/realtalk-corpus/v7_runs/scripts
   node 03_generate_and_eval.mjs --split dev --arm v7_r2_catpaw --mode v7 \
     --concurrency 90 --gen-concurrency-levels 32,24,18,12,6 --skip-eval
   ```

2. **R2 four-family Dev evaluation** (CatPaw $19.09). Must end `COMPLETE` with 4 families.

   ```bash
   node 03_generate_and_eval.mjs --split dev --arm v7_r2_catpaw --mode v7 --eval-only \
     --judge-set all \
     --fixed-lineups-file ~/realtalk-corpus/v7_runs/dev/v7_r1_catpaw_full/lineups.json \
     --baseline-trials ~/realtalk-corpus/v7_runs/dev/baseline_catpaw/trials.jsonl
   ```

3. **Iteration decision** (zero model calls). Per-judge significance is never the criterion.

   ```bash
   node 19_pooled_decision.mjs --treatment-arm v7_r2_catpaw --reference-arm v7_r1_catpaw_full
   # or, from the repo: rt eval paired-decision --treatment <trials.jsonl> --reference <trials.jsonl>
   ```

   If quote or reply is still `no measurable change`, apply Appendix A of
   `docs/v7-r3-proposal.md` to `packages/engine/src/prompts/en.ts`, regenerate the same 90 Dev
   bases as arm `v7_r3_catpaw`, evaluate with `--fixed-lineups-file dev/v7_r2_catpaw/lineups.json
   --baseline-trials dev/v7_r1_catpaw_full/trials.jsonl`, and decide with
   `19_pooled_decision.mjs --treatment-arm v7_r3_catpaw --reference-arm v7_r2_catpaw`. R3 costs
   $32.06 CatPaw and is the last allowed iteration.

4. **Same-author auxiliary** (CatPaw $19.56).

   ```bash
   node 05_run_same_author_aux.mjs --preflight
   node 05_run_same_author_aux.mjs --mode v7 --arm v7_final --concurrency 8 --brief-concurrency 8
   node 05_run_same_author_aux.mjs --mode v61_ref --arm v61_ref --concurrency 8 --brief-concurrency 8
   ```

5. **Blind briefs** (CatPaw $1.75): `node 02_extract_briefs.mjs --split blind_test`.

6. **Blind v7 generation, then freeze the lineups** (CatPaw $17.29).

   ```bash
   node 03_generate_and_eval.mjs --split blind_test --arm v7_final --mode v7 --skip-eval
   node 03_generate_and_eval.mjs --split blind_test --arm v7_final --mode v7 --eval-only --lineups-only
   ```

7. **Blind paired baseline** (CatPaw $17.29). Reuses the frozen v7 lineups.

   ```bash
   node 03_generate_and_eval.mjs --split blind_test --arm baseline_final --mode baseline --skip-eval
   node 03_generate_and_eval.mjs --split blind_test --arm baseline_final --mode baseline --eval-only \
     --judge-set all --fixed-lineups-file ~/realtalk-corpus/v7_runs/blind_test/v7_final/lineups.json
   ```

## Day 2

8. **Blind v7 evaluation** (CatPaw $43.64 for both arms' CatPaw judges).

   ```bash
   node 03_generate_and_eval.mjs --split blind_test --arm v7_final --mode v7 --eval-only \
     --judge-set all --fixed-lineups-file ~/realtalk-corpus/v7_runs/blind_test/v7_final/lineups.json \
     --baseline-trials ~/realtalk-corpus/v7_runs/blind_test/baseline_final/trials.jsonl
   ```

9. **Acceptance**: `node 07_final_report.mjs --dev-arm v7_r2_catpaw --baseline-arm baseline_catpaw`.

   `07_final_report.mjs` defaults are `--dev-arm v7_r2_catpaw`, `--baseline-arm baseline_catpaw`,
   `--blind-arm v7_final`, `--same-author-arm v7_final`, and the same-author reference arm
   `v61_ref`. If R3 is kept, the frozen Dev candidate is `v7_r3_catpaw`, so pass
   `--dev-arm v7_r3_catpaw`; the blind arms do not change. The blind baseline arm
   (`baseline_final`) is not read directly: the blind v7 evaluation pairs against its
   `trials.jsonl` through `--baseline-trials`, which is what fills the acceptance
   `baselineSignificance` check.

## Budget (measured, `scripts/17_phase_schedule.mjs`)

| Phase | CatPaw USD | Credits @7.1 | Credits @8.14 |
| --- | --- | --- | --- |
| R2 remaining generation | $7.93 | 56,281 | 64,529 |
| R2 evaluation | $19.09 | 135,548 | 155,414 |
| R3 iteration | $32.06 | 227,644 | 261,007 |
| Same-author auxiliary | $19.56 | 138,853 | 159,203 |
| Blind briefs | $1.75 | 12,423 | 14,244 |
| Blind generation (v7 + baseline) | $34.59 | 245,588 | 281,581 |
| Blind evaluation | $43.64 | 309,825 | 355,232 |

Without R3 the remaining work is $126.55 = 898,519 credits at 7.1 RMB/USD or 1,030,204 at the
pessimistic 8.14; with R3 it is 1,126,163 / 1,291,211. Day 1 above is about 675k credits at the
pessimistic rate, so R3 fits in the day-1 headroom only if the blind evaluation moves to day 2.

## Before merge

- `pnpm build`, `pnpm typecheck`, `pnpm test` all exit 0, and Biome is clean on touched files.
- `node 06_offline_prompt_audit.mjs` passes: single prompt source, no v6.2 single-post patches, no
  other-author posts in the grounding pack.
- `node 12_human_fp_audit.mjs`: universal human false-positive rate <= 2%, hard redlines 0%.
- Blind acceptance from `07_final_report.mjs`: at least 3 of 4 judges at foolScore >= 0.65 in every
  kind, worst judge >= 0.60 overall, blind-vs-Dev decay <= 5pp, every judge beats the undistilled
  baseline at McNemar p < 0.01, overlap mean < 0.08 with zero copies, zero @-mentions, sanity
  control inside 12%-28%.
- Only then commit, merge `v6.1-merge` and `v7-general-human` into `main`, re-run the gates, and
  push to `git@github.com:Jack-mi/realTalk.git`.
