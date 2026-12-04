# realTalk

**Open-source, agent-native writing harness for imitating a specific author's voice (Chinese & English), aligned with Spiral 4.0's four-layer architecture.**

> **Current Status**: `v0.1.0` MVP implemented (`@realtalk/core`, `@realtalk/engine`, `apps/cli` + Coding Agent `skills/realtalk/SKILL.md`). _(MCP & REST API are on hold.)_

---

## Why realTalk?

Prompting an LLM with _"write like Karpathy"_ or _"模仿某某的口吻"_ fails in two predictable ways:

1. **Post-training convergence ("AI Slop")**: Models collapse to generic polite cadence, cliché transitions (`delve`, `not X, but Y`, `值得注意的是`, `总而言之`), and mechanical punctuation.
2. **Missing L3 signal**: Style descriptors alone (_"concise, witty, short sentences"_) cannot teach _what angles an author picks, what evidence they demand, or how they structure an argument_.

**realTalk** follows Spiral 4.0's architectural insight — treating AI-assisted voice imitation as a **Writing Harness** with four clean logical layers implemented over a pragmatic 2-package monorepo (`@realtalk/core` + `@realtalk/engine`) and CLI app (`apps/cli`):

| Layer                       | Responsibility                                          | Key Mechanism                                                                                                                                  |
| :-------------------------- | :------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1 Style Engine**         | Corpus hygiene, bilingual stylometry, excerpt retrieval | 4-gate Prose Filter, SimHash clustering + held-out isolation, `Intl.Segmenter` (`zh`/`en`), FTS5 `unicode61` segmented BM25 retrieval          |
| **L2 Multi-Agent Pipeline** | Evidence gathering, drafting, editing, and cleaning     | `Interviewer` (`needs_input` protocol) → `Writer` → `EditorialCritic` → `TopEditor` → `ChannelFormatter`                                       |
| **L3 Eval & Taste Layer**   | Measure & compile "taste" across base models            | Self-supervised back-translation eval, cross-family Blind Lineup (`foolScore`), M4 `@ax-llm/ax` compilation & `original → final` diff learning |
| **L4 Agent-Native Surface** | Seamless invocation by humans and Coding Agents         | CLI (`rt --json` + `stdin`); _(MCP & REST API are on hold)_                                                                                    |

### First-Class Bilingual & Multi-Channel Support

- **Languages**: Equal-footing **Chinese (`zh`)** and **English (`en`)** stylometry, including code-switched AI practitioner prose (mixed English technical terms normalized for sentence length, CJK punctuation rules protecting inline code/numbers, Pangu spacing).
- **Initial Channels**:
  - Global: **X (`x`)**, **Newsletter (`newsletter`)**
  - China: **Xiaohongshu (`xiaohongshu`)**, **WeChat Official Account (`wechat`)**

---

## Quickstart (`v0.1.0` CLI)

```bash
pnpm install
pnpm build
pnpm test

# Check local config & model-family routing
node apps/cli/dist/index.js doctor --json

# Create a style, ingest corpus, and synthesize profile
node apps/cli/dist/index.js style create "Author Name" --id author
node apps/cli/dist/index.js style add author --file ./samples -c wechat
node apps/cli/dist/index.js style build author

# Write, rewrite, clean, and evaluate
node apps/cli/dist/index.js write "Your topic" -s author -c x wechat --mode interactive --json
cat draft.md | node apps/cli/dist/index.js clean --lang zh --json
node apps/cli/dist/index.js eval build author && node apps/cli/dist/index.js eval run author --baseline
```

For Coding Agent usage (`Claude Code`, `Cursor`, etc.), see [skills/realtalk/SKILL.md](skills/realtalk/SKILL.md).

---

## Documentation Map

| Document                                                             | Topic                                                                                                                                                 |
| :------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/00-analysis.md](docs/00-analysis.md)                           | Core judgment on author voice imitation, 5-repo teardown, clean-room boundary, Spiral alignment gap analysis                                          |
| [docs/01-architecture.md](docs/01-architecture.md)                   | Four logical layers, acyclic 2-package monorepo, SQLite ER schema & FTS5 DDL, held-out isolation, 3-role cross-family routing                         |
| [docs/02-style-engine.md](docs/02-style-engine.md)                   | Corpus adapters (`file`/`url`/`rss` with SSRF guard), 4-gate prose filter, full-masking, bilingual stylometry, FTS5 retrieval                         |
| [docs/03-agents-state-machine.md](docs/03-agents-state-machine.md)   | Agent contracts, linear-default + optional `--verify` state machine, `needs_input` agent-to-agent dispatch, multi-channel campaigns                   |
| [docs/04-antislop-top-edit.md](docs/04-antislop-top-edit.md)         | Anti-slop rule DSL, built-in `zh`/`en` AI-domain blocklists, baseline-calibrated exemptions, deterministic-first Top-Edit                             |
| [docs/05-eval-and-optimization.md](docs/05-eval-and-optimization.md) | Blind Lineup (`foolScore`) with fallback tiers, verbatim overlap guard, back-translation eval, M4 Ax compiler & diff learning                         |
| [docs/06-api-mcp-cli.md](docs/06-api-mcp-cli.md)                     | Spiral 4.0 parity matrix, CLI (`rt`) contract & `--json` payloads, error model _(MCP & REST on hold)_                                                 |
| [docs/07-interfaces.md](docs/07-interfaces.md)                       | Authoritative TypeScript interfaces across `@realtalk/core` and `@realtalk/engine`                                                                    |
| [docs/08-channels.md](docs/08-channels.md)                           | Channel specifications for `x` (`twitter-text`), `newsletter`, `xiaohongshu` (grapheme counting), and `wechat`                                        |
| [docs/09-mvp-plan.md](docs/09-mvp-plan.md)                           | 4-week MVP execution plan: strict scope cuts, weekly DoDs, quantitative acceptance bars, 4-layer test strategy                                        |
| [docs/10-roadmap.md](docs/10-roadmap.md)                             | Post-MVP roadmap: M3 (Angle Canvas, Saved Prompts, `sqlite-vec`), M4 (Ax taste compiler & diff learning), M5 (slop mining, Web UI, preference export) |

---

## License & Acknowledgments

- **License**: [Apache License 2.0](LICENSE)
- **Clean-room & Attribution**: See [NOTICE](NOTICE) for full attributions and clean-room boundaries across all referenced projects and Spiral 4.0 public specifications.
