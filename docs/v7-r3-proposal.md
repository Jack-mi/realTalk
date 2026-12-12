# v7 R3 proposal — second Dev iteration (generic, evidence-backed)

Status: **implemented and offline-validated on branch `v7-r3`; NOT merged and NOT run.** The
changes in Appendix A and A.7 are applied in that branch only. They must not be merged into
`v7-general-human`, and no R3 arm may be generated, until the full R2 Dev evaluation
(`dev/v7_r2_catpaw`, 90 bases, 4 cross-family judges) is complete and reported. R2 is Dev
iteration 1; R3 is iteration 2 and is the last iteration allowed by the plan. Every item below is
domain-agnostic and cross-author; nothing targets a single post, sentence, or account.

## 0. Implementation status (2026-12-12, zero model calls)

Branch `v7-r3` (from `v7-general-human` @ `159d997`), uncommitted-free and pushed, contains:

- `packages/engine/src/prompts/en.ts`: A.1-A.6 applied verbatim to the quote and reply
  `SHORT_POST_GENERAL_HUMAN_RULES` entries (writer rules, critic items (g)-(j) / (f)-(j), span
  sentence). Quote and reply headers now read `(v7.2`; `original` is untouched at v7.1.
- `packages/core/src/shortpost/index.ts`: the six measured signals as
  `r3_quote_cta_checklist`, `r3_quote_firsthand_anecdote`, `r3_reply_empathy_script`,
  `r3_reply_stock_solution`, `r3_reply_blanket_enthusiasm`, `r3_context_identifier_reuse` (>=2),
  added to `SHORT_POST_GENERAL_HUMAN_EXTRA_RULES` for quote/reply. Patterns are identical to
  `scripts/15_r3_signal_fp_probe.mjs`. `generic_second_beat` and `context_content_word_reuse`
  are NOT implemented, as decided.
- Tests: 6 new core cases and 1 new engine prompt case.

Offline validation on this branch:

- `pnpm build`, `pnpm typecheck`, `pnpm test` all exit 0.
- `scripts/12_human_fp_audit.mjs`: universal human false-positive rate **1.906%** (30/1574,
  gate <= 2%), hard redlines unchanged at 118 output-only `@`-mention rows. R3 itself accounts
  for +2 rows (`r3_quote_firsthand_anecdote`, as measured). One extra `hype` row appears because
  an R3 style signal now corroborates a lone weak signal; adding the R3 ids to
  `NON_CORROBORATING_RULES` would restore 1.78% if headroom is ever needed.
- `scripts/06_offline_prompt_audit.mjs`: 90 briefs, 27 prompt calls, **0 violations**.
- AI-side sensitivity (same audit): on the 35 R2 drafts the new rules fire
  `r3_quote_cta_checklist` 1, `r3_quote_firsthand_anecdote` 2, `r3_context_identifier_reuse` 1,
  `r3_reply_stock_solution` 1, `r3_reply_blanket_enthusiasm` 1, `r3_reply_empathy_script` 1,
  matching the probe's R2 column.

Branch discipline while R2 is unfinished: R2 generation and evaluation must run from
`v7-general-human` @ `159d997` (the prompts the first 35 R2 drafts were written with). Checking
out `v7-r3` for the R2 resume would silently mix two prompt versions into one arm.

## 1. Evidence base

### 1.1 R1 full Dev run (4 families, 1260/1260 trials, complete)

- v7 macro foolScore 60.37% vs undistilled baseline 24.26%; per-kind judges at or above 0.65:
  original 3/4, quote 1/4, reply 0/4.
- Nine systemic clusters, each spanning 47-48 distinct authors and all three kinds
  (`dev/v7_r1_catpaw_full/failure_clusters_complete.json`): polished clean grammar, essay arc or
  wrap-up closer, parallelism or rhetorical cadence, vague or generic abstraction, restates or
  summarizes context, specificity or grounding issue, assistant or polite support tone, unnatural
  voice or persona mismatch, too long or over-explained.

### 1.2 R2 paired diagnostic on the 35 R2 drafts that exist (quota-free, Friday-only)

Same frozen R1 lineups, same group ids, same shuffles, so every R2 trial pairs with an R1 trial.
Only records without an `error` field are counted; 429-limited records are excluded, and a partial
arm is never cited as a result. Source: `dev/v7_r2_friday_diag/paired_summary.md`
(`scripts/14_summarize_paired_diag.mjs`).

| Judge | Kind | Paired n | R1 catch | R2 catch |
| --- | --- | --- | --- | --- |
| gpt | original | 45 | 57.8% | 26.7% |
| gpt | quote | 12 | 50.0% | 50.0% |
| gpt | reply | 48 | 39.6% | 35.4% |
| hydrogen | original | 45 | 37.8% | 28.9% |
| hydrogen | quote | 12 | 50.0% | 50.0% |
| hydrogen | reply | 46 | 39.1% | 45.7% |
| kimi | original | 19 | 36.8% | 21.1% |
| kimi | quote | 1 | 100.0% | 100.0% |
| kimi | reply | 6 | 50.0% | 50.0% |
| all judges | all eval kinds | 234 | 44.0% | 35.5% |

Overall foolScore on the paired set: 56.0% -> 64.5%. Kimi's quote and reply cells are too small to
read, and quote has only 4 R2 bases, so quote conclusions stay directional.

Reading: v7.1 (the current general-human rule set) clearly improved **original** on all three
judges, left **quote** unchanged at roughly 50% catch, and left **reply** flat to slightly worse
(hydrogen 39.1% -> 45.7%). Quote is the first priority for R3 and reply the second.

**Paired significance (exact McNemar on discordant trials, same paired set plus the kimi trials
filled since):**

| Judge | Kind | Paired n | R1 catch | R2 catch | Discordant (ref-only / trt-only) | p |
| --- | --- | --- | --- | --- | --- | --- |
| gpt | original | 45 | 57.8% | 26.7% | 14 (14 / 0) | 0.0001 |
| gpt | quote | 12 | 50.0% | 50.0% | 0 | 1.0000 |
| gpt | reply | 48 | 39.6% | 35.4% | 2 (2 / 0) | 0.5000 |
| hydrogen | original | 45 | 37.8% | 28.9% | 10 (7 / 3) | 0.3437 |
| hydrogen | quote | 12 | 50.0% | 50.0% | 0 | 1.0000 |
| hydrogen | reply | 46 | 39.1% | 45.7% | 3 (0 / 3) | 0.2500 |
| kimi | original | 27 | 33.3% | 14.8% | 7 (6 / 1) | 0.1250 |
| all | all eval kinds | 247 | 42.9% | 33.6% | 37 (30 / 7) | 0.0002 |

What the significance test changes:

- The overall paired gain is real (p = 0.0002, 30 reference-only versus 7 treatment-only catches)
  and it is driven by **original**, where gpt alone shows 14 reference-only and 0 treatment-only
  catches (p = 0.0001).
- **Quote is unchanged** on both judges with usable samples (identical 50% catch, zero discordant
  trials). That is a genuine null at this sample size, not a measurement failure.
- **Reply is not measurably different**: gpt p = 0.50, hydrogen p = 0.25. Hydrogen's apparent
  39.1% -> 45.7% regression rests on 3 discordant trials and must not be read as a real regression,
  just as the gpt improvement on 2 discordant trials must not be read as a real improvement.
- Consequence for R3: the quote and reply rules proposed below are aimed at failure modes the
  judges demonstrably name, but at 35 of 90 bases the arm cannot prove a reply effect either way.
  R3 must be judged on the full 90-base paired run, not on this diagnostic.

### 1.3 Why the first read of this diagnostic was wrong

The first pass counted every appended record, including 429 error records, which inflated the
improvement (original appeared to drop to 15.6%). After excluding error records the paired
movement is 44.0% -> 35.5% catch. Any future partial arm must be read from valid records only, and
the runner report must be `COMPLETE` before a number is quoted as a result.

## 2. Quote failure modes (R3 priority)

Observed on R2 quote drafts, each pattern recurring across distinct authors and matching R1
clusters `restates_or_summarizes_context`, `specificity_or_grounding_issue`, and
`assistant_or_polite_support_tone`:

1. **Quoted announcement turned into a test checklist.** The quoted post lists product features;
   the draft becomes a tidy procedure that reuses both model identifiers and ends on a payoff
   clause ("give yourself 10 minutes ... drop X into Y ... to see how the two handle it").
   Judges: support-agent framing, mechanical feature restatement, procedural rather than
   experiential specificity, no personal stance.
2. **Fabricated first-hand anecdote with testimonial cadence.** The quoted post is a meme or
   identity joke; the draft invents a personal story that bridges both themes, names an unseen
   model version, and closes on "minor flaw, positive payoff". Judges: factual implausibility,
   unclear technical agency, balanced testimonial cadence.
3. **Topic-level reaction instead of claim-level reaction.** The draft reacts to the subject of
   the quoted post rather than to what it actually claims.

## 3. Reply failure modes that survived v7.1

v7.1 already bans restating or mirroring the parent, stock filler openers, concession-and-pivot,
support boilerplate, and generic second beats. The R2 replies that were still caught fail in ways
v7.1 does not name:

1. **Stock solution framing that closes the topic** ("That's what APIs are for. You can already
   wire up whatever custom workflow you want."). A confident, complete, reusable answer that does
   not engage the parent's specific claim. Judges: generic solution framing, overbroad assurance,
   clean symmetrical two-sentence structure.
2. **Blanket enthusiasm that fits any post** ("Yeah the soundtrack alone is reason enough to love
   it, every track still hits"). Praise with no named specific. Judges: generic endorsement,
   unsupported blanket enthusiasm, limited contextual engagement.
3. **Brand latch with a vague talking point** ("People still sleep on Kimi even though it's way
   cheaper than the other options") while the parent's actual premise is something else.
   Judges: pragmatic drift, vagueness.
4. **Performed casualness plus a frictionless truism** ("Yeah most people just switch up their
   whole routine the second they get bored") that only inverts the parent. Judges: performed
   casualness, passive agreement without friction, low informational specificity.
5. **Empathy-then-reassurance script** ("man that's rough, sorry you grew up like that. doesn't
   have to be that way though"). Judges: generic empathy opener, interpretive mismatch, canned
   reassurance, assistant tone.

Root cause shared by all five: the reply answers the *topic* of the parent post instead of making
a situated move on the parent's specific claim.

## 4. Proposed R3 changes

### 4.1 Writer rules (general_human)

Quote:

- Q1. Engage the quoted post's specific claim, not its topic. If the quoted post is a product or
  feature announcement, react with a verdict, a doubt, or one concrete observation; never turn it
  into a test procedure, a recommendation, or a checklist, and never enumerate its features or
  restate both of its identifiers to prove you read it.
- Q2. Do not invent a first-hand anecdote to bridge the quoted post's themes. First-hand framing
  ("I usually...", "I ran X through Y") is allowed only when MASTER BRIEF or GROUNDED SPECIFICS
  contain first-hand material, and it must not introduce an unseen model, version, or metric.
- Q3. Do not close on a "minor flaw, then positive payoff" testimonial cadence.

Reply:

- R1. Make one situated conversational move on the parent's specific claim: dispute it, qualify
  it, ask a specific question about it, or add a concrete detail about the exact thing named. A
  reply that would read correctly under a different parent post on the same subject is a failure.
- R2. No stock solution framing that closes the topic ("that's what X is for", "you can just build
  it") unless the parent asked how.
- R3. No blanket enthusiasm; praise must name the specific thing ("every track still hits" fails).
- R4. No empathy-then-reassurance script (condolence plus "it doesn't have to be that way",
  "you've got this", "hope things get better").
- R5. A casual opener ("yeah", "man") is allowed only when the exemplars use it and the reply
  still carries a concrete move; performed casualness alone is a failure.

### 4.2 Critic checks (general_human)

Mirror Q1-Q3 and R1-R5 as critic items that must quote the offending span and fix it in
`revisedDraft`, keeping the existing rule that a draft with any issue cannot be returned with an
empty issue list.

### 4.3 Deterministic checks (optional, must be measured before enabling)

- Quote: imperative call-to-action opener combined with two or more identifiers reused from the
  quoted post.
- Reply: empathy-script phrase pairs.

Both are style signals, so they must be measured on the Train+Dev human posts first and may only
ship if the universal human false-positive rate stays at or below 2% and hard redlines stay at 0%.
If a signal cannot meet that bar, it stays a writer/critic instruction and is not added to the
checker.

**Measured (2026-12-12, zero model calls, `scripts/15_r3_signal_fp_probe.mjs`, 1,574 human posts):**

| Signal | Kind | Human FP | v7 R1 | v7 R2 | Baseline |
| --- | --- | --- | --- | --- | --- |
| quote_cta_checklist | quote | 0/360 (0.00%) | 0/30 | 1/4 | 0/30 |
| quote_firsthand_anecdote | quote | 2/360 (0.56%) | 1/30 | 2/4 | 0/30 |
| reply_empathy_script | reply | 0/405 (0.00%) | 0/30 | 1/16 | 1/30 |
| reply_stock_solution | reply | 0/405 (0.00%) | 1/30 | 1/16 | 1/30 |
| reply_blanket_enthusiasm | reply | 0/405 (0.00%) | 1/30 | 1/16 | 1/30 |

Combined universal human false-positive rate if all five shipped: **2/1574 = 0.13%**, far below the
2% gate, with hard redlines untouched. Every signal clears the gate, but each one only catches the
narrow pattern it names (1-2 drafts per arm), so the deterministic layer can confirm these failure
modes rather than carry the fix; the writer and critic rules in 4.1 and 4.2 do the real work.
Implementation is still blocked on the full R2 Dev evaluation, exactly like the rest of R3.

**Second measurement round (2026-12-12, `scripts/15_r3_signal_fp_probe.mjs` v2 and
`scripts/16_r3_signal_threshold_sweep.mjs`):**

| Signal | Kind | Human FP | v7 R1 | v7 R2 | Baseline | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| context_identifier_reuse (>=2) | quote+reply | 0/765 (0.00%) | 1/60 | 1/20 | 1/60 | ship-worthy |
| context_identifier_reuse (>=1) | quote+reply | 10/765 (1.31%) | 2/60 | 1/20 | 1/60 | passes, but no recall gain over >=2 |
| context_content_word_reuse (>=3) | quote+reply | 87/765 (11.37%) | 4/60 | 0/20 | 12/60 | fails the gate |
| context_content_word_reuse (>=6) | quote+reply | 14/765 (1.83%) | 0/60 | 0/20 | 2/60 | passes but catches nothing in v7 |
| generic_second_beat | any | 630/1574 (40.03%) | 42/90 | 12/35 | 43/90 | rejected |

Two negative results worth keeping:

- `generic_second_beat` (a second sentence with no number, proper noun, or context word) fires on
  40% of real human posts and on only 34-48% of AI drafts, so it does not discriminate at all. It
  must never become a checker rule; "one beat, no generic second sentence" stays a writer and
  critic instruction.
- `context_content_word_reuse` only clears the 2% gate at >=6 reused content words, and at that
  threshold it flags zero v7 drafts and only 2 of 60 undistilled baseline drafts. Restatement
  detection therefore stays with the existing `restates_quoted_post` / `contextOverlapC3` rule
  plus the prompt rules, not with a new lexical rule. The same table also shows the v7 arms
  restate context far less than the undistilled baseline (0/20 and 4/60 versus 12/60 at >=3).

## 5. Validation design for R3

- Generate R3 on the same Dev bases, then evaluate with the frozen R2 lineups
  (`--fixed-lineups-file`) so R1, R2, and R3 are all paired on identical groups and shuffles.
- Require the report to be `COMPLETE` with at least three independent families before reading it.
- Report per judge x kind catch rates, paired McNemar p-values against R2, and the human-in-AI-slot
  sanity catch rate inside 12%-28%.
- R3 is only worth keeping if it improves quote without regressing original or reply on the paired
  comparison; otherwise the frozen candidate stays R2.

## 6. What still blocks R3

- The remaining 55 R2 drafts need `catpaw-cli/gemini-4-neon` generation, and the R2 Dev evaluation
  needs the CatPaw judges. The 2026-12-12 CatPaw allocation is exhausted (verified by a single
  probe that returned the credit-hub exhaustion notice), so R2 cannot be completed today.

## Appendix A — exact R3 prompt text (applied on branch `v7-r3`, not merged)

These strings are drafted against the current `SHORT_POST_GENERAL_HUMAN_RULES` shape in
`packages/engine/src/prompts/en.ts` so the iteration is a review-and-apply step rather than a
rewrite. Nothing here is in the shipped prompt. No post-specific sentence, handle, or product name
appears in any line: every rule is a category, with at most one generic pattern as an illustration.

### A.1 Quote — writerRules (append after the v7.1 quote rules)

```
- React to the quoted post's specific CLAIM, not to its topic. A reaction that would read correctly
  under a different quoted post about the same subject is a failure.
- If the quoted post is a product or feature announcement, react with a verdict, a doubt, or one
  concrete observation. Never turn it into a test procedure, a recommendation, a checklist, or a
  call to action, and never enumerate its features or restate its identifiers to prove you read it.
- Do not invent a first-hand anecdote to bridge the quoted post's themes. First-hand framing
  ("I usually...", "I ran X through Y") is allowed only when MASTER BRIEF or GROUNDED SPECIFICS
  contain first-hand material, and it must not introduce an unseen model, version, or metric.
- Do not close on a "minor flaw, then positive payoff" testimonial cadence.
```

### A.2 Quote — criticCheck (append as items (g)-(j); keep "must NOT be returned with empty issues")

```
   (g) reacting to the quoted post's topic instead of its specific claim -> rewrite against the claim;
   (h) a test procedure, recommendation, checklist, or call to action derived from a quoted product
       announcement, or the quoted post's features/identifiers enumerated back -> replace with a verdict or doubt;
   (i) an invented first-hand anecdote, or an unseen model/version/metric inside one -> delete or ground it;
   (j) a "minor flaw, then positive payoff" testimonial cadence -> cut the payoff clause.
```

### A.3 Quote — spanRule (append sentence)

```
Also (R3): react to the quoted post's specific claim, never convert a quoted announcement into a
test procedure, checklist, or call to action, never invent a first-hand anecdote or an unseen
model/version/metric, and never close on a "minor flaw, then positive payoff" cadence.
```

### A.4 Reply — writerRules (append after the v7.1 reply rules)

```
- Make one situated conversational move on the parent's specific claim: dispute it, qualify it, ask
  a specific question about it, or add a concrete detail about the exact thing named. A reply that
  would read correctly under a different parent post on the same subject is a failure.
- No stock solution framing that closes the topic (for example "that's what X is for" or "you can
  just build it") unless the parent asked how.
- No blanket enthusiasm: praise must name the specific thing. "every track still hits" and
  "reason enough to love it" are failures.
- No empathy-then-reassurance script (a condolence followed by "it doesn't have to be that way",
  "you've got this", or "hope things get better").
- A casual opener ("yeah", "man") is allowed only when the EXEMPLARS use it and the reply still
  carries a concrete move; performed casualness alone is a failure.
```

### A.5 Reply — criticCheck (append as items (f)-(j))

```
   (f) a reply that answers the parent's topic rather than its specific claim, or that would fit a
       different parent post on the same subject -> rewrite against the specific claim;
   (g) stock solution framing that closes the topic -> replace with a situated move;
   (h) blanket enthusiasm with no named specific -> name the specific or cut the praise;
   (i) an empathy-then-reassurance script -> cut the reassurance and respond to what the parent said;
   (j) performed casualness with no concrete move -> remove the opener or add the concrete move.
```

### A.6 Reply — spanRule (append sentence)

```
Also (R3): make one situated move on the parent's specific claim, no stock solution framing, no
blanket enthusiasm without a named specific, no empathy-then-reassurance script, and no performed
casualness without a concrete move.
```

### A.7 Deterministic layer (only if it clears the gate, which section 4.3 already measured)

- `quote_cta_checklist`, `quote_firsthand_anecdote`, `reply_empathy_script`, `reply_stock_solution`,
  `reply_blanket_enthusiasm`, `context_identifier_reuse` (>=2) each measured at 0.00%-0.56% human
  false positives and 0.13% combined.
- Each shipped rule needs a unit test in `packages/core/test/shortpost.test.ts`, a re-run of
  `scripts/12_human_fp_audit.mjs` (universal rate <= 2%, hard redlines 0%), and a re-run of the
  offline prompt audit so the single-source rule check still passes.
- `generic_second_beat` and `context_content_word_reuse` are rejected and must not be implemented.

### A.8 Application checklist (tomorrow, after the full R2 Dev report)

1. Read `dev/v7_r2_catpaw/report.json`; it must be `COMPLETE` with 4 families.
2. Confirm the paired R2-vs-R1 numbers still justify the quote and reply changes (the 35-base
   diagnostic showed quote unchanged and reply not measurably different in either direction).
3. Apply A.1-A.6 to `packages/engine/src/prompts/en.ts` as one edit; do not touch retrieval, the
   profile synthesis, or the ranking target.
4. Regenerate the same 90 Dev bases as arm `v7_r3_catpaw`, then evaluate with
   `--fixed-lineups-file dev/v7_r2_catpaw/lineups.json --baseline-trials dev/v7_r1_catpaw_full/trials.jsonl`
   so R1, R2 and R3 pair on identical groups.
5. Keep R3 only if it improves quote without regressing original or reply on the paired comparison.

The decision in step 5 is computed by `scripts/19_pooled_decision.mjs`
(`--treatment-arm v7_r3_catpaw --reference-arm v7_r2_catpaw`): it pairs trials on
`judgeId::groupId::shuffleIndex`, reports the pooled per-kind McNemar p-value, and adds a
base-level cluster bootstrap (2,000 resamples) so judge and shuffle correlation inside a base does
not inflate significance. It writes `pooled_decision.json` and `pooled_decision.md`, including the
per-judge table for transparency and an explicit per-kind verdict
(`improved` / `regressed` / `no measurable change`).

Verified on the existing diagnostic (`--treatment-arm v7_r2_friday_diag --reference-arm
v7_r1_catpaw_full`, 345 paired trials): original 44.4% -> 24.8% (cluster p 0.0030, verdict
improved), quote 50.0% -> 46.4% (cluster p 0.6080, no measurable change), reply 39.8% -> 39.8%
(cluster p 1.0000, no measurable change), overall 43.1% -> 33.6% (cluster p 0.0040). The pooled
verdict matches the per-judge story while refusing to call the small quote and reply movements
real, which is exactly the failure mode the power analysis predicted.

## 7. Decision rule and power (measured before R3 runs)

`scripts/18_dev_power_analysis.mjs` (zero model calls, artifact `dev_power_analysis_20261212.json`)
estimates the base-level correlation between two arms evaluated on the same lineups and simulates
paired McNemar power. The base-level correlation on the R1-vs-R2 diagnostic is **rho = 0.864** over
35 paired bases, and the v7-vs-baseline correlation on the Dev arms is **rho = 0.363** over 90
bases.

| Design | 10pp improvement | 15pp improvement | Smallest delta at 80% power |
| --- | --- | --- | --- |
| 15 bases x 3 shuffles, one judge | 17% | 34% | - |
| 30 bases x 3 shuffles, one judge | 33% | 64% | 19pp |
| 30 bases x 5 shuffles, one judge | 50% | 84% | 15pp |
| 40 bases x 3 shuffles, one judge | 41% | 74% | 16pp |
| 30 bases x 3 shuffles, 4 judges pooled (tau 0.5) | 79% | 97% | - |
| 30 bases x 3 shuffles, 4 judges pooled (tau 1.0) | 64% | - | - |
| 30 bases x 5 shuffles, 4 judges pooled (tau 0.5) | 88% | - | - |

Consequences that must be fixed before R3 runs:

- **Per-judge significance must not decide whether R3 is kept.** At the frozen Dev design a single
  judge has only 33% power for a 10pp improvement, so a real 10pp quote gain would be discarded
  two times out of three, and a noise swing would be kept just as often.
- **The primary R3 decision is the pooled paired McNemar across all 4 judges per kind** (79% power
  at 10pp with moderate judge disagreement, 64% with heavy disagreement), reported next to the
  per-judge table for transparency.
- **A 10pp effect is the realistic target for quote**, because the R2 diagnostic showed quote stuck
  at about 50% catch; if R3 cannot move quote by roughly 10pp pooled, it is not worth its cost.
- **Extra shuffles are the cheap lever**: 5 shuffles lifts the pooled power to 88% and costs about
  +$12.7 CatPaw for one Dev arm (3 shuffles cost $19.09). Shuffles 0-2 stay paired with R2; the
  extra two only tighten R3's own estimate.
- **The acceptance gate itself is not at risk**: the blind gate needs every judge to beat the
  undistilled baseline at p < 0.01, and with the observed 75.7% -> 39.6% catch gap the simulated
  power at 120 bases x 3 shuffles is 100% even at a 20pp gap.
