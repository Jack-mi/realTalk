# realTalk

**Open-source, agent-native writing harness for imitating a specific author's voice (Chinese & English), aligned with Spiral 4.0's four-layer architecture.**

> ⚠️ **Current Status**: Architecture & Specification Phase (`v0.1.0-design`). This repository currently holds the complete technical architecture, TypeScript interfaces, and a 4-week MVP plan prior to code implementation.

---

## Why realTalk?

Prompting an LLM with *"write like Karpathy"* or *"模仿某某的口吻"* fails in two predictable ways:

1. **Post-training convergence ("AI Slop")**: Models collapse to generic polite cadence, cliché transitions (`delve`, `not X, but Y`, `值得注意的是`, `总而言之`), and mechanical punctuation.
2. **Missing L3 signal**: Style descriptors alone (*"concise, witty, short sentences"*) cannot teach *what angles an author picks, what evidence they demand, or how they structure an argument*.

**realTalk** follows Spiral 4.0's architectural insight — treating AI-assisted voice imitation as a **Writing Harness** with four clean logical layers implemented over a pragmatic 2-package monorepo (`@realtalk/core` + `@realtalk/engine`) and two apps (`apps/cli`, `apps/mcp`):

| Layer | Responsibility | Key Mechanism |
| :--- | :--- | :--- |
| **L1 Style Engine** | Corpus hygiene, bilingual stylometry, excerpt retrieval | 4-gate Prose Filter, SimHash clustering + held-out isolation, `Intl.Segmenter` (`zh`/`en`), FTS5 `unicode61` segmented BM25 retrieval |
| **L2 Multi-Agent Pipeline** | Evidence gathering, drafting, editing, and cleaning | `Interviewer` (`needs_input` protocol) → `Writer` → `EditorialCritic` → `TopEditor` → `ChannelFormatter` |
| **L3 Eval & Taste Layer** | Measure & compile "taste" across base models | Self-supervised back-translation eval, cross-family Blind Lineup (`foolScore`), M4 `@ax-llm/ax` compilation & `original → final` diff learning |
| **L4 Agent-Native Surface** | Seamless invocation by humans and Coding Agents | CLI (`rt`), MCP Server (`stdio` / M5 Streamable HTTP), and M5 REST `/api/v1` |

### First-Class Bilingual & Multi-Channel Support

- **Languages**: Equal-footing **Chinese (`zh`)** and **English (`en`)** stylometry, including code-switched AI practitioner prose (mixed English technical terms normalized for sentence length, CJK punctuation rules protecting inline code/numbers, Pangu spacing).
- **Initial Channels**:
  - Global: **X (`x`)**, **Newsletter (`newsletter`)**
  - China: **Xiaohongshu (`xiaohongshu`)**, **WeChat Official Account (`wechat`)**

---

## Documentation Map

| Document | Topic |
| :--- | :--- |
| [docs/00-analysis.md](docs/00-analysis.md) | Core judgment on author voice imitation, 5-repo teardown, clean-room boundary, Spiral alignment gap analysis |
| [docs/01-architecture.md](docs/01-architecture.md) | Four logical layers, acyclic 2-package monorepo, SQLite ER schema & FTS5 DDL, held-out isolation, 3-role cross-family routing |
| [docs/02-style-engine.md](docs/02-style-engine.md) | Corpus adapters (`file`/`url`/`rss` with SSRF guard), 4-gate prose filter, full-masking, bilingual stylometry, FTS5 retrieval |
| [docs/03-agents-state-machine.md](docs/03-agents-state-machine.md) | Agent contracts, linear-default + optional `--verify` state machine, `needs_input` agent-to-agent dispatch, multi-channel campaigns |
| [docs/04-antislop-top-edit.md](docs/04-antislop-top-edit.md) | Anti-slop rule DSL, built-in `zh`/`en` AI-domain blocklists, baseline-calibrated exemptions, deterministic-first Top-Edit |
| [docs/05-eval-and-optimization.md](docs/05-eval-and-optimization.md) | Blind Lineup (`foolScore`) with fallback tiers, verbatim overlap guard, back-translation eval, M4 Ax compiler & diff learning |
| [docs/06-api-mcp-cli.md](docs/06-api-mcp-cli.md) | Spiral 4.0 parity matrix, 8 MVP MCP tool contracts, CLI (`rt`) & M5 REST mapping, error model |
| [docs/07-interfaces.md](docs/07-interfaces.md) | Authoritative TypeScript interfaces across `@realtalk/core` and `@realtalk/engine` |
| [docs/08-channels.md](docs/08-channels.md) | Channel specifications for `x` (`twitter-text`), `newsletter`, `xiaohongshu` (grapheme counting), and `wechat` |
| [docs/09-mvp-plan.md](docs/09-mvp-plan.md) | 4-week MVP execution plan: strict scope cuts, weekly DoDs, quantitative acceptance bars, 4-layer test strategy |
| [docs/10-roadmap.md](docs/10-roadmap.md) | Post-MVP roadmap: M3 (Angle Canvas, Saved Prompts, `sqlite-vec`), M4 (Ax taste compiler & diff learning), M5 (REST, Web UI, preference export) |

---

## License & Acknowledgments

- **License**: [Apache License 2.0](LICENSE)
- **Clean-room & Attribution**: See [NOTICE](NOTICE) for full attributions and clean-room boundaries across all referenced projects and Spiral 4.0 public specifications.
