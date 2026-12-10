# realTalk (`rt`)

An agent-native writing engine and evaluation harness that learns an author's authentic voice across **X**, **Newsletter**, **Xiaohongshu (小红书)**, and **WeChat (微信公众号)** — keeping drafts grounded, bilingual (`zh`/`en`), free of AI slop, and verifiably distinct from generic LLM prose.

> **Current Status**: Full **M0–M5** capabilities implemented across 4 workspace packages (`@realtalk/core`, `@realtalk/engine`, `@realtalk/optimizer`, `@realtalk/preference-export`) + `apps/cli` (`rt`) + Coding Agent skill (`skills/realtalk/SKILL.md`). Direct LLM providers are converged to `openai`, `google-gemini`, and `openrouter`. _(MCP Server and public REST API remain On Hold.)_

---

## Architecture Overview

| Layer                         | Responsibility                                                                | Key Implementation                                                                                                                                                                                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L0 Foundation & Config**    | Schemas, config loading, workspace scoping, model family routing              | `realtalk.config.json` + env auto-wiring (`OPENAI_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `OPENROUTER_API_KEY`), 3 direct providers (`openai` / `google-gemini` / `openrouter`)                                                                          |
| **L1 Style Engine**           | Corpus ingestion, bilingual stylometry, hybrid retrieval, profile synthesis   | `.md/.txt/.html/.docx/.pdf`, `--url`, `--rss`, incremental `--site`, 4-gate Prose Filter, SimHash clustering, 20% held-out isolation, Map-Reduce synthesis + `channelOverrides` + `zeroUsageAvoid`, FTS5 BM25 + `sqlite-vec` vector + RRF + MMR               |
| **L2 Writing & Editing**      | Channel-aware ideation, drafting, voice rewriting, deterministic de-slop      | `AngleCanvas` (`needs_angle`), `Interviewer` (`needs_input`), multi-draft (`--drafts 1..3`), `refineSession`, `VoiceRewriter` + `FidelityChecker`, `EditorialCritic` + `TopEditor`                                                                            |
| **L3 Eval & Taste Layer**     | Cross-family verification, self-supervised eval, diff learning & optimization | Cross-family Blind Lineup (`foolScore`) + 4-dim Rubric + Verbatim Overlap guard, back-translation eval (`eval history`), `rt learn record/improve/approve`, `@ax-llm/ax` `AxGEPA` / `AxBootstrapFewShot` optimizer, `rt antislop mine`, DPO/ORPO JSONL export |
| **L4 Agent & Studio Surface** | Human + Coding Agent CLI and local editorial dashboard                        | CLI (`rt --json` + `stdin`), workspaces, saved prompt templates, token/cost tracking (`rt usage`), local loopback editorial dashboard (`rt ui` on `127.0.0.1`) _(MCP & public REST API remain On Hold)_                                                       |

---

## Quick Start

```bash
pnpm install
pnpm build
pnpm test
```

Check environment and provider readiness (auto-wires `OPENAI_API_KEY` + `GEMINI_API_KEY`/`GOOGLE_API_KEY` simultaneously for dual-family `writer` + `critic`/`judge`, or reads `~/.realtalk/config.json` / `./realtalk.config.json`):

```bash
# Recommended dual-family env setup (e.g. Gemini writer + OpenAI critic/judge, or custom bindings):
export GEMINI_API_KEY="..."
export OPENAI_API_KEY="..."
# Optional explicit role bindings (provider:model):
# export REALTALK_WRITER="google:gemini-2.5-pro"
# export REALTALK_CRITIC="openai:gpt-4.1"
# export REALTALK_JUDGE="openai:gpt-4.1"
rt doctor --json
```

### Typical Workflow

```bash
# 1. Create a style and ingest writing samples (local files/dirs/docx/pdf, URLs, RSS, or sitemap)
rt style create "Simon Willison" --id simon
rt style add simon --rss https://simonwillison.net/atom/everything/ --limit 42
rt style build simon

# 2. Generate drafts in a chosen channel (supports --angles, --drafts 1..3, --verify, interactive agent loop)
rt write "Why local SQLite vector search beats hosted DBs" -s simon -c x --mode instant --verify

# 3. Rewrite an existing draft or strip AI slop deterministically
rt rewrite draft.md -s simon -c wechat --verify
cat draft.md | rt clean --lang zh

# 4. Run back-translation held-out eval, short-post benchmark, record edits, evolve style rules, or optimize prompts
rt eval build simon --max 10
rt eval run simon --baseline --rubric
rt eval short-post --seed 42 --rubric
rt reply --post "KV cache quantization cut VRAM 3x..." --author @builder -s simon --verify
rt learn record edited.md --draft <draftId>
rt learn improve simon
rt optimize simon --optimizer gepa

# 5. Workspaces, saved prompts, usage ledger, anti-slop mining, DPO export & local UI
rt workspace list
rt prompt list
rt usage --days 30
rt antislop mine simon --lang en
rt export preferences simon --out prefs.jsonl
rt ui --port 4173
```

---

## Design Documentation & Coding Agent Skill

- [docs/00-analysis.md](docs/00-analysis.md) — First-principles analysis, why voice imitation fails, design tenets
- [docs/01-architecture.md](docs/01-architecture.md) — Four-layer architecture, package layout, SQLite schema, cross-family routing
- [docs/02-style-engine.md](docs/02-style-engine.md) — Corpus hygiene, bilingual stylometry, hybrid retrieval (BM25 + Vector + RRF + MMR)
- [docs/03-agents-state-machine.md](docs/03-agents-state-machine.md) — Angle Canvas, Interviewer, Writer, VoiceRewriter, EditorialCritic, state machine
- [docs/04-antislop-top-edit.md](docs/04-antislop-top-edit.md) — Bilingual anti-slop rules & deterministic Top-Edit pipeline
- [docs/05-eval-and-optimization.md](docs/05-eval-and-optimization.md) — Blind Lineup (`foolScore`), 4-dim rubric, back-translation eval, `@ax-llm/ax` compiler & diff learning
- [docs/06-api-mcp-cli.md](docs/06-api-mcp-cli.md) — Spiral 4.0 parity matrix, CLI (`rt`) contract & `--json` payloads _(MCP & public REST on hold)_
- [docs/07-interfaces.md](docs/07-interfaces.md) — End-to-end TypeScript schemas & interfaces
- [docs/08-channels.md](docs/08-channels.md) — Channel specifications (X, Newsletter, Xiaohongshu, WeChat)
- [docs/09-mvp-plan.md](docs/09-mvp-plan.md) — Original MVP execution spec & milestone baseline
- [docs/10-roadmap.md](docs/10-roadmap.md) — M3–M5 feature specifications & implementation status
- [docs/eval-results.md](docs/eval-results.md) — Live OpenRouter benchmark results against `simonwillison.net`
- [skills/realtalk/SKILL.md](skills/realtalk/SKILL.md) — Integration guide for Claude Code / Codex / OpenCode / Antigravity
