# Live OpenRouter Evaluation Results

> Recorded from real OpenRouter API execution against `simonwillison.net` Atom corpus (`42` entries total: `32` training docs / `15,409` words, `10` held-out docs).

## 1. Environment & Model Routing

- **Provider**: `openrouter` (`https://openrouter.ai/api/v1`)
- **Writer model**: `deepseek/deepseek-chat`
- **Fast extractor model**: `deepseek/deepseek-v4.1-flash`
- **Cross-family Judge**: `qwen/qwen3.8-omni-flash` (batch `eval run`), `qwen/qwen4-max` (single `write --verify`)
- **Corpus ingestion**: `rt corpus add --rss https://simonwillison.net/atom/everything/ --max 42`
  - Auto-split: `32` train docs (`newsletter`), `10` held-out docs
  - `channelOverrides.newsletter` built automatically (`docCount: 32`, `sentenceLenMean: 15.44`, stdev `11.50`)
  - `zeroUsageAvoid`: `13` terms mined cleanly (`"delve"`, `"tapestry"`, `"testament"`, `"underscore"`, `"paramount"`, `"pivotal"`, `"meticulous"`, `"intricate"`, `"game-changer"`, `"paradigm shift"`, `"in conclusion"`, `"it's worth noting"`, `"at the end of the day"`)

> Note on model availability: direct OpenAI/Google OpenRouter endpoints returned HTTP 403 (`Terms Of Service`) in this network region, so cross-family evaluation was run with DeepSeek (`writer`) vs. Qwen (`judge`).

---

## 2. Batch Held-Out Evaluation (`eval run simon --baseline --rubric`)

- **Run ID**: `run_747c4848-5bd`
- **Dataset ID**: `ds_d2a0e9c1-b3f` (`3` sampled held-out prompts)
- **Profile Version**: `1` (`confidence: "high"`)

| Metric                   | Value        | Notes                                                                                    |
| ------------------------ | ------------ | ---------------------------------------------------------------------------------------- |
| `baselineAvgFoolScore`   | `0`          | Raw LLM without style profile/exemplars                                                  |
| `realTalkAvgFoolScore`   | `0`          | 1-vs-4 blind lineup vs. genuine Simon Willison held-out entries                          |
| `avgSlopPer1k`           | `0`          | Zero banned slop phrases triggered                                                       |
| `avgStylometricDistance` | `0.5018`     | Normalized distance across punctuation, pronoun, contraction, sentence length            |
| `avgRubricScore`         | `2.75 / 5.0` | 4-dim rubric (`voiceAuthenticity`, `argumentDepth`, `antiSlopCleanliness`, `channelFit`) |
| `verbatimFlaggedCount`   | `1 / 3`      | One draft overlapped `>= 8` contiguous 3-gram sequences with a retrieved excerpt         |

---

## 3. Single Verified Short-Form Generation (`write ... -s simon -c x --mode instant --verify`)

- **Session ID**: `sess_e570852b-a9c`
- **Draft ID**: `dr_ae40464d-1de` (`channel: x`, `attempt: 1`)
- **Topic**: `"Why local SQLite vector search beats hosted vector DBs for personal AI CLIs"`

| Check                      | Result                         | Detail                                                                                    |
| -------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------- |
| Blind Lineup (`foolScore`) | `0` (`judgeSameFamily: false`) | Widened lineup (`Held-out samples for (en, x) < 4`) against Simon blog entries            |
| 4-Dim Rubric (`overall`)   | `2.5 / 5.0`                    | Voice `3`, Argument Depth `2`, Anti-Slop `3`, Channel Fit `2`                             |
| Anti-Slop (`slopHits`)     | `[]` (`0` hits)                | Clean of boilerplate slop phrases                                                         |
| Stylometric Distance       | `0.6469`                       | `~355` chars across 2 X paragraphs (channel warning free, slightly long for single tweet) |
| Verbatim Check             | `flagged: false`               | `maxNgram: 3`, `threshold: 8`                                                             |
| Draft Token Usage          | `2,643` in / `260` out         | Measured for final draft generation call                                                  |

---

## 4. Cumulative API Token Usage (`rt usage`)

Measured across corpus profile synthesis, channel overrides, batch held-out evaluation (`3` items), and verified `write`:

| Model                    | Calls    | Input Tokens | Output Tokens |
| ------------------------ | -------- | ------------ | ------------- |
| `deepseek/deepseek-chat` | `31`     | `48,665`     | `10,864`      |
| `qwen/qwen4-max`         | `25`     | `39,856`     | `11,288`      |
| **Total**                | **`56`** | **`88,521`** | **`22,152`**  |

---

## 5. Key Diagnostic Findings & Takeaways

1. **Why Blind Lineup `foolScore` Was `0` on Simon Willison**:
   - The Judge (`qwen/qwen4-max`) accurately identified four genuine texture markers missing from a pure topic prompt in `--mode instant`: exact software/issue numbers (`#97`, `GraphiQL 1.5.1→4.1.2`), dated blog openings (`Today, November 24th 2026...`), logged self-deprecating asides, and concrete URLs/demos.
   - Without user-supplied raw observations or benchmark logs (the Interviewer brief in `interactive` / `auto` mode), the writer has to invent generic numbers (`10ms on my M2 MacBook`), which a cross-family judge flags immediately as synthetic plausibility.
2. **Anti-Slop & Rubric Signal Quality**:
   - Deterministic slop filtering + `zeroUsageAvoid` kept `avgSlopPer1k = 0` on both batch eval and single-shot `x` generation.
   - Cross-family 4-dim rubric scoring (`2.5–2.75 / 5.0`) produced concrete, actionable critiques (e.g., naming `sqlite-vec` / corpus size / recall trade-off instead of `"the latest SQLite extensions"`), directly feeding M4 `rt learn improve` and `rt optimize`.
3. **Cross-Channel Mismatch Penalty**:
   - The Simon corpus consisted exclusively of `newsletter` blog entries; testing `-c x` triggered the expected cross-channel fallback warning (`Held-out samples for (en, x) < 4`) and lowered `channelFit` (`2/5`). Supplying >=10 native X posts unlocks dedicated `channelOverrides.x` rules and matched held-out lineups.
