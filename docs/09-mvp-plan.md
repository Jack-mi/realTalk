# 09 · MVP 实现方案（4 周施工手册）

本文档作为 `realTalk` v0.1.0 开发阶段的直接施工依据，严格锁定 MVP 范围、精简包结构、每周完成标志（DoD）、量化验收基线与四层测试策略。

---

## 1. MVP 一句话目标

> **工程交付基线（已完整落地至 M5）**：`realTalk` 现已通过 **4 个工作区包 + 1 个 CLI 应用**（`@realtalk/core`、`@realtalk/engine`、`@realtalk/optimizer`、`@realtalk/preference-export` + `apps/cli`）完整交付 M0–M5 全部能力，直连模型路由收敛为 **`openai` / `google-gemini` / `openrouter`**，并提供纯本地只读编辑面板 `rt ui`。_(MCP 与公共 REST API 仍保持挂起状态。)_

---

## 2. MVP 范围边界

| 能力域           | MVP (`v0.1.0`) 必须交付                                                                                                                                                                                               | 延后至 M3 / M4 / M5                                                                                                                                                      |
| :--------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **工程架构**     | **2 包 + 1 应用**：`@realtalk/core` + `@realtalk/engine` + `apps/cli`；8 张 SQLite 表；3 角色路由（`writer` / `fast` / `judge`）                                                                                      | **已落地**：扩展包（`@realtalk/optimizer`、`@realtalk/preference-export`）_(MCP 与公共 REST 已挂起)_                                                                     |
| **语料入库**     | `.md` / `.txt` / `.html` 文件（含目录递归）、安全 `URL`（含 SSRF 防护 + Readability）、`RSS`；4 道 Prose Gate、SHA-256 + SimHash 近重聚类、全遮罩保护区、20% 留出集锁定                                               | `.docx`、PDF、整站 `--site` 爬取、专有平台导出包                                                                                                                         |
| **Style Engine** | 中英双语精选高信噪比特征（~12 项，带 `{mean, stdev}`）、单轮 `StyleProfile` 合成、**预分词 FTS5 `unicode61`** BM25 检索（`is_held_out = 0`）                                                                          | **已落地**：`sqlite-vec` 向量检索 + RRF + MMR、Map-Reduce 分批合成、渠道级 `channelOverrides`、`zeroUsageAvoid` 零频词挖掘                                               |
| **清洗与改写**   | `humanize`（Top-Edit）、`personalize`（Mask → VoiceRewriter → TopEdit → Restore → ChannelFormat → FidelityChecker）、中英 AI 圈规则包 + 基线动态豁免                                                                  | 离线 `slop-forensics` 挖掘器                                                                                                                                             |
| **生成与交互**   | 默认线性 `generate`（Interviewer → Retrieval → Writer → Critic → TopEdit → ChannelFormat）；`--verify` 可选在线盲测（最多 2 次尝试取最佳 `foolScore`）；`interactive` 最多 1 轮 `needs_input`；Multi-channel Campaign | 多轮采访、AngleCanvas、Session 多轮精修、Saved Prompts、`numDrafts > 1`                                                                                                  |
| **评估与接入**   | Blind Lineup（异族裁判、段落对齐降级策略、排除原文档）、逐字重叠检测、回译评估集 `rt eval build/run`；CLI (`rt --json` + `stdin`)                                                                                     | **已落地**：双裁判与 4 维 Rubric、**`@ax-llm/ax` MiPRO/GEPA 编译**、`rt learn record/improve/approve`、`rt style rollback --to`、本地 `rt ui` _(MCP 与公共 REST 已挂起)_ |

---

## 3. Monorepo 物理目录树

```text
realTalk/
├── package.json
├── pnpm-workspace.yaml          # 显式允许 better-sqlite3 构建脚本 (onlyBuiltDependencies)
├── turbo.json
├── tsconfig.base.json
├── biome.json
├── LICENSE / NOTICE / README.md
├── docs/
├── packages/
│   ├── core/                    # 零 DB/LLM I/O：schema / config / text / stylometry / antislop / channels
│   └── engine/                  # 单向分层：store -> corpus / retrieval / llm -> profile -> eval -> agents
└── apps/
    └── cli/                     # `rt` 命令（支持 --json 与 stdin）
```

> **构建关键点**：`packages/engine` 的 `tsup.config.ts` 必须将 `better-sqlite3` 标记为 `external`，避免打包原生 `.node` 二进制失败；`pnpm-workspace.yaml` 显式放行 `better-sqlite3` 的编译脚本。

---

## 4. 4 周排期与每周 DoD（单人全职估算）

| 周次                               | 重点模块与功能                                                                                                                                                                                                                                                                        | 验收标志（Definition of Done）                                                                                                                                                                                                                                  |
| :--------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **W1：地基、入库与双语特征**       | • Monorepo 脚手架 + Turborepo + Biome + Vitest CI<br>• `core`：`schema` / `config` / `text`（语言路由、全遮罩、分词重叠）/ `stylometry`<br>• `engine`：`store`（8 表 + FTS5 `unicode61`）+ `corpus`（SimHash 聚类 + 20% 留出）<br>• CLI：`rt style create/list/add/show`、`rt doctor` | 1. 导入中英各 30 篇样本，正确产出双语 `Measurements` 并自动锁定 20% `is_held_out = 1`；<br>2. Prose Gate、全保护区遮罩/还原、中文混排折算与特征计算均有 golden 单测全绿；<br>3. 检索查询强制排除留出集且能召回 2 字中文词（如“模型”“推理”）。                   |
| **W2：画像、检索、清洗与渠道**     | • `engine/llm`（薄 `LlmClient` + 跨家族模型推断 + Mock）+ `profile`（单轮合成）+ `retrieval`<br>• `core/antislop`（zh/en AI 圈规则包 + 基线动态阈值 + 确定性修复）+ `core/channels`（集成 `twitter-text`）<br>• `humanize` & `personalize` 全链路（`rt clean` / `rt rewrite`）        | 1. `rt clean` 与 `rt rewrite --channel` 在 4 个渠道可用，`personalize` 先 `Restore` 后校验 `FidelityChecker`；<br>2. 每条内置 `AntiSlopRule` 均有正反例与数字/行内代码免误伤单测；<br>3. X `twitter-text` 拆 Thread、小红书字素簇计数与 Markdown 剥离单测全绿。 |
| **W3：生成状态机与回译评估**       | • `engine/agents`（Writer/Critic/TopEditor 线性主路 + `--verify` 盲测重取最佳版本）<br>• `engine/eval`（BlindLineup 降级策略、逐字重叠、回译集 `rt eval build/run`、`rt rate`）                                                                                                       | 1. `rt write --mode instant -c x wechat` 一次输出多渠道稿件并附 `QualityReport`；<br>2. `rt eval build` 与 `rt eval run --baseline` 跑通，能输出「裸 Prompt 基线 vs realTalk」量化对照表。                                                                      |
| **W4：反向派单、Agent 集成与发布** | • `Interviewer` + `needs_input` 状态机（`--force` 跳过）与 `rt respond --json`<br>• Coding Agent 集成文档 / `SKILL.md` 范式（通过 `rt --json` + `stdin` 调用）<br>• 示例脚本、真实博主验收报告（`docs/eval-results.md`）与 `v0.1.0`                                                   | 1. 在 Claude Code 中通过 `rt --json` 完成端到端演示：触发 `needs_input(target='agent')` → Coding Agent 自动取证并调用 `rt respond --json` → 出稿；<br>2. 达到第 5 节量化验收指标或产出明确的定量差距分析报告。                                                  |

---

## 5. 量化验收基线（MVP Exit Gate）

选取 **1 位中文 AI 博主 + 1 位英文 AI 博主**（各 ≥ 30 篇公开文章，自动切分 20% 留出集生成回译评估集），以**裸 Prompt**（`"请用 [博主名] 的风格，根据以下要点写一篇 [渠道] 文章：..."`）作为对照组：

| 验收指标                                       | 对照组（裸 Prompt）      | `realTalk` MVP 及格线                          |
| :--------------------------------------------- | :----------------------- | :--------------------------------------------- |
| 回译集平均 `foolScore`                         | 基线（预期约 0.15–0.25） | **≥ 基线 × 2 且 ≥ 0.50**                       |
| Anti-slop 严重命中率                           | 基线                     | **中文 ≤ 1.0 次/千字当量；英文 ≤ 1.0 次/千词** |
| Stylometric z-score 距离                       | 基线                     | **低于基线**                                   |
| 逐字重叠超阈值稿件（zh ≥ 15 单位 / en ≥ 8 词） | —                        | **0 篇**                                       |
| `personalize` 原意保真通过率                   | —                        | **≥ 90%**                                      |

---

## 6. 四层测试策略

1. **确定性单元测试（`vitest`，每次 PR 必跑）**
   - `text` & `stylometry`：固定中英混排语料（含版本号/代码/数字比例/破折号），断言特征数值误差 `< 1e-4`；
   - `corpus` & `retrieval`：Prose Gate 4 闸门、SimHash 近重聚类隔离、2 字中文 AI 词 FTS5 召回；
   - `antislop`：每条内置规则正反例 + 行内代码/时间/比例防误伤测试；
   - `channels`：`twitter-text` 加权与拆 Thread、小红书字素簇计数与 Markdown 剥离。
2. **状态机与降级分支测试（Mock `LlmClient`）**
   - 覆盖 `instant`、`interactive → needs_input → session_respond → complete`、`--force` 跳过、`--verify` 盲测重取高分版本、`personalize` 保真失败重试、`BlindLineup` 样本不足逐级降级。
3. **CLI 离线端到端测试（CI 内运行）**
   - Mock `LlmClient` + 临时 SQLite，通过 `--json` 与 `stdin` 验证全部 CLI 子命令输出协议。
4. **真实模型基准测试（手动触发，不进 CI）**
   - 在 W3/W4 结束时对中英两位 AI 博主运行 `rt eval run --baseline`，将真实 `foolScore`、Token 成本与典型失败案例归档到 `docs/eval-results.md`。
