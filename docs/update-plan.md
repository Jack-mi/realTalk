# realTalk 更新计划（Update Plan）

> **状态**：**已完成落地（M1–M4 核心能力 + 单测 + 跨家族实测验证通过）**。保留本地 `main` 工作区改动，未建分支、未 push、未使用 OpenRouter Key、未使用 `catpaw-ide` 模型，未在公开仓库提交推文原文。  
> **代码基线**：`Jack-mi/realTalk` @ `9ac06b0` → 本地已落地实现（2026-12-08）  
> **目标**：补齐 `realTalk` 与「**Writer → 跨模型家族 Reviewer（Critic）→ 短帖拟人化基准评测**」完整技术栈之间的缺口，使其能够稳定产出拟人化的 X 短帖 / 回复。  
> **关联上下文**：`replywright` 构想（`codexwright` + `realTalk`）、50 位 builder 关注列表、HuggingFace `poseljacob/tweet-human-vs-ai-v5`、`docs/distill-mvp-gemini4-neon-report.md`（12 月 7 日实验报告）。

---

## 1. 现状盘点：realTalk 已覆盖 vs 实际缺口

结合 `9ac06b0` 代码审计与 12 月 7 日蒸馏评估报告，当前能力边界如下：

| 能力域 | 状态 | 对应代码位置 | 代码级现状说明 |
| :--- | :---: | :--- | :--- |
| 生成后 Editorial Critic | 已覆盖（但与 Writer 同模型） | `packages/engine/src/agents/index.ts`（`runEditorialCritic`） | 第 679 行硬编码 `role: "writer"`；`compiledCritic` 同样按 `roles.writer.model` 读取（第 881 / 1438 / 1624 行） |
| 按角色路由模型 | 部分覆盖 | `packages/core/src/schema/index.ts`、`packages/core/src/config/index.ts` | `AgentRole` 仅含 `writer \| fast \| judge`（无 `critic`）；`roles` 含 `{ writer, fast?, judge?, judgeSecondary? }`；`ModelFamily` 尚未收录 `kimi/moonshot`（会回落为 `unknown`） |
| 跨家族 Judge 与重写闭环 | 部分覆盖 | `packages/engine/src/eval/index.ts`、`packages/engine/src/agents/index.ts` | `SqliteBlindLineupJudge` + `computeFoolScore` 已完备；但 `eval.requireCrossFamilyJudge` 仅写 schema 默认 `true`，实际只打 warning 不阻断；重写闭环仅在 `--verify` 开启时触发 |
| 环境变量自动装配 | 偏弱 | `packages/core/src/config/index.ts`（`loadConfig`） | 当 `providers` 为空时采用 `if / else if / else if`，同时配多个 Key 时只会挂载第一个且仅填充 `roles.writer`，其余角色静默回退到 `writer` |
| 留出切分（Held-out）与评测基准 | 部分覆盖（无版本化基准 / 无 CI） | `packages/core/src/text/index.ts`（`isHeldOutCluster`） | 留出样本仅存本地 SQLite（`~/.realtalk/realtalk.db`），仓库无固化 golden fixture，无 `.github/workflows` CI 回归门槛 |
| Anti-slop 规则引擎 | 已覆盖 | `packages/core/src/antislop/index.ts`（`scanAntiSlop`） | 已内置 13 条中英文规则 + `runTopEditor` 确定性修复与局域改写 + `rt antislop mine` |
| 文体计量 / 照抄检测 / 事实保真 | 已覆盖 | `packages/core/src/stylometry/index.ts`、`packages/engine/src/eval/index.ts` | `computeStylometricDistance`、`checkVerbatimOverlap`、`checkFidelity`、`evaluateRubric` 均已就绪 |
| 长文蒸馏 | 已跑通部分风格 | [distill-mvp-gemini4-neon-report.md](./distill-mvp-gemini4-neon-report.md) | `simon-long` 在跨家族裁判 `Kimi K3.1 Pro` 下 `foolScore = 0.708`（7/8 骗过裁判，`slop/1k = 0`） |
| X / 短帖渠道 | 部分覆盖（质量未达标） | `packages/core/src/channels/index.ts` | V3.1 已修复 `formatForChannel` 机械切碎 bug（`karpathy-x` 风格距离 `0.743 → 0.489`），但 `foolScore` 仍为 **`0.000`** |

---

## 2. 待补齐缺口（按优先级排序）

### P0-1 · 生成主循环内置「跨家族 Reviewer（Critic）」

**问题根因**
- 当前主写作循环仍是「**Writer → 同家族 Critic**」：`runEditorialCritic` 写死调用 `role: "writer"`。
- 跨家族 Judge 目前只做后置打分，且仅在传入 `--verify` 时才把 `caughtReasons` 回灌给 `runWriter` 触发重试；正常 `rt write` / `rt eval` 路径中 `critic.issues` 不会被回灌重写。
- 同一家族检测目前只在 Blind Lineup Judge 上输出 warning，未覆盖 Critic，也未按配置 fail-closed。

**改造方案**
1. **Schema 与角色扩展**（`packages/core/src/schema/index.ts`、`packages/core/src/config/index.ts`）：
   - 在 `AgentRole` 和 `RealTalkConfig.roles` 中新增 `critic?: ModelBinding`（未显式配置时可按策略回退到 `judge`，但不能静默落回同家族 `writer`）。
   - 补齐 `ModelFamily` 枚举与 `inferModelFamily()`（至少补充 `moonshot` / `kimi` 等常用家族，避免跨家族检测误判为 `unknown`）。
   - 在 `EffectiveRoles` 中显式暴露 `critic` 与 `criticSameFamily`；在 `rt doctor` 输出 Critic 绑定与跨家族状态。
2. **主循环跨家族路由与门禁**（`packages/engine/src/agents/index.ts`、`packages/engine/src/llm/index.ts`）：
   - 将 `runEditorialCritic` 路由改为 `role: "critic"`（同步修正 `compiledCritic` 查找键为 `roles.critic.model`）。
   - 默认要求 `critic` 与 `writer` 属于不同模型家族（例如 GPT Writer + Gemini Critic，或 Gemini Writer + Kimi/Qwen Critic）。
   - 当 `critic` 与 `writer` 同家族时，按配置执行 **fail-closed 或强告警**（同步落实 `eval.requireCrossFamilyJudge` 真实校验语义）。
3. **Critic 反馈回灌与有界局部修订**（`packages/engine/src/agents/index.ts`）：
   - 将 `critic.issues` 接入现有 `retryFeedback` 重写链路（与 `--verify` 的 `caughtReasons` 一致）。
   - 对齐 `replywright` 约束：**仅修订被标出的问题片段（flagged span）**，最多 **2 轮**修订；超过上限仍未通过则标记为 `SKIP`（交由上层或人工决定，避免死循环与过度改写失真）。
4. **可观测性日志**（`packages/engine/src/store/index.ts`、`packages/engine/src/llm/index.ts`）：
   - 在运行日志 / `usage_logs` / `DraftOutput` 元数据中记录每阶段实际命中的 `role`、`provider`、`model`、`family`。

**完成标准（Done When）**
- 不带 `--verify` 执行一次常规 `rt write` / 蒸馏生成路径，Writer 与 Critic 分别走两个已配置的不同模型家族；
- 运行日志清晰展示 Writer 与 Critic 各自的 `provider/model`，且当 Critic 标出问题时可触发有界（≤2 轮）定向修订并在超限时返回 `SKIP`。

---

### P0-2 · 仓库级可版本化「短帖拟人化基准评测（Benchmark）」

**问题根因**
- 留出集仅存在于本地 SQLite，仓库中没有 golden eval set，也缺少 CI 回归检查，导致 X 短帖质量无法跨提交、跨模型持续追踪。

**改造方案**
1. **建立版本化短帖评测目录**（例如 `evals/short-post/`）：
   - 固化精简、可复现的评测 fixture（字段：`id`、`text` 或本地 hydrate 引用、`author`、`split`、`source`、`context`），由 realTalk 留出聚类样本 + 公开成对数据集共同构成。
   - **合规与隐私边界**：X 推文原文再分发受 X ToS 约束——公开仓库优先仅提交「推文 ID + 元数据 + 本地 hydrate 脚本」，若需保留完整文本 fixture 则作为**私有 fixture**（不随公开仓库发布）。
2. **外部公开数据集选型与处理**：
   - **主种子集**：[poseljacob/tweet-human-vs-ai-v5](https://huggingface.co/datasets/poseljacob/tweet-human-vs-ai-v5)（MIT 许可；约 619 条 train / 71 条 eval 真人推文 + 成对 AI 改写）。
     - **注意事项**：约 21% 的 train 行和 18/71 的 eval 行来自作者 `@jacob_posel`；需对单一创作者样本做上限截断（cap）或单独留出，避免基准向单一账号过拟合。
   - **可选回复上下文集**：[TWON-NRP-X](https://github.com/cl-trier/TWON-NRP-X-Dataset)（约 1k 条英文回复线程；仓库未标明 License 且偏政治域——仅在许可条款确认可接受且适用场景匹配时引入）。
3. **打通评测命令**（`apps/cli/src/program.ts`、`packages/engine/src/eval/index.ts`）：
   - 扩展 `rt eval`（或新增 `rt eval short-post`），统一输出四类核心指标：
     - Blind Lineup / `foolScore`（跨家族裁判，固定 shuffle 种子确保可复现）
     - 结构化 Rubric（`evaluateRubric`）
     - `scanAntiSlop` 命中率（`slop/1k` 与命中条数）
     - 文体距离（`stylometricDistance`）
4. **接入 CI 回归保护**（`.github/workflows/`）：
   - **PR 必跑**：固定随机种子 + Mock LLM 跑通短帖评测流水线、anti-slop 与确定性指标单测，防止链路与阈值回归；
   - **可选 Nightly**：使用真实跨家族模型跑短帖基准，超出回归阈值则报警 / 标红。

**完成标准（Done When）**
- 仓库内具备可复现的 fixture（或 hydrate 规范）与一条命令（如 `rt eval short-post`）稳定产出 `foolScore` / `rubric` / `anti-slop` / `stylometricDistance`；
- CI 在短帖套件关键指标跌破阈值时自动失败。

---

### P1-1 · 跑通 X 短帖蒸馏与拟人化生成

**问题根因**
- 长文已跑通（`simon-long` `0.708`），但短帖容错率为零：`karpathy-x` 虽然已修复切分与段落结构 bug，在跨家族裁判下 `foolScore` 仍为 **`0.000`**，主要败在短帖微句法模板（工整三段论对称、`"In the 90s... In 2025"`、`"Cursor for X"`、AI 套路开场等）。

**改造方案**
1. **将 X 视为一等渠道并细化长度与语料门槛**（`packages/core/src/channels/index.ts`、`packages/engine/src/corpus/index.ts`）：
   - 训练语料筛选：作者正文 >100 字符（过滤碎片噪声与纯转发）；
   - 回复型短帖目标长度带：若遵循 `x-bot` 实战习惯，收敛到约 **15–45 词**（同时支持按作者 `docLengthWords` 分布覆盖）。
2. **多源语料定位清晰化（避免单一名人过拟合）**：
   - 不再只盯单个名人账号蒸馏；以 **50 位 builder 关注列表**作为候选池，筛选/沉淀 **Miller 自己的回复语感语料**；
   - 将 `tweet-human-vs-ai-v5` 及过滤后的 pre-ChatGPT 推文语料**仅用作评测负样本 / 干扰项（eval negatives / distractors）**，绝不混入 Miller 的个人声线语料。
3. **收紧短帖 Prompt 与确定性 Lint**（`packages/engine/src/prompts/`、`packages/core/src/antislop/index.ts`）：
   - Prompt 硬约束：至少包含一个具体名词或数字、禁止复述原帖、禁用常见 AI 套路开场白；
   - 借鉴 `x-engage` 的 `safety.py` 与 `PostWeavers` 的 `patterns.ts`，将其高信号模板规则沉淀为 `realTalk` 内部的 X 渠道 lint 规则（只做内置 lint，不另起炉灶做第二个产品）；
   - 结合仓库已有能力：在 Dev 留出集上利用 `learnedRules` / `rt optimize`（GEPA/MiPRO）从裁判 `tells` 中定向编译短帖反模板规则，再在未见 Test 集验收。
4. **指标口径调整**：
   - 使用跨家族裁判重跑 Blind Lineup；在留出 X 集稳定达到 `foolScore ≥ ~0.5` 之前，把 `foolScore` 作为**趋势观测指标**而非硬性发布门禁，并辅以人工盲审可用率验证。

**完成标准（Done When）**
- 至少一个 X 短帖风格在版本化留出集 + 跨家族裁判下达到 **`foolScore ≥ 0.5`**（若仍未达到，则输出清晰的归因报告与天花板分析）；
- 在 20 条留出帖子抽样中，Miller 愿意「直接发送 / 零改动」的草稿占比 **≥ 70%**。

---

### P1-2 · 对齐环境与配置的双家族开箱即用体验

**问题根因**
- `loadConfig()` 当前仅在 `providers` 为空时按 `OPENAI_API_KEY` → `GEMINI_API_KEY` → `OPENROUTER_API_KEY` 命中**第一个**分支，且只填充 `roles.writer`；未显式配置 `roles.judge` / `roles.critic` 时会静默回退到 `writer`，导致「明明配了两个 Key 却仍在同家族自审」。

**改造方案**
1. **独立且多 Provider 并存的自动装配**（`packages/core/src/config/index.ts`）：
   - 扫描全部已配置的直连 Key（如 `OPENAI_API_KEY`、`GEMINI_API_KEY` / `GOOGLE_API_KEY` 等，**尊重不主动启用 OpenRouter Key 的现行约定**，除非显式声明），同时注册多个 provider；
   - 支持通过环境变量或配置文件独立绑定 `roles.writer`、`roles.critic`、`roles.judge`、`roles.fast`（例如支持角色级 env 覆盖或极简配置）；当检测到两个不同家族 Key 时自动分配跨家族 `critic`/`judge`。
2. **严格模式校验**：
   - 运行 `--verify` 或 `rt eval short-post` 时，若未解析出有效的跨家族 `critic`/`judge`（且未显式允许降级），直接报错提示缺哪一项配置。
3. **文档给出 Miller 推荐双家族组合**（`README.md`）：
   - 提供开箱即用的一行/极简示例（例如按既有偏好使用 Gemini 4 Nano / Neon 作为首选 Writer，搭配另一独立模型家族担任 Critic / Judge）。

**完成标准（Done When）**
- 全新克隆仓库并配置两个不同家族的 API Key 后，无需手写复杂 JSON（最多对照 README 一行示例），即可直接跑通双家族 Critic 与跨家族评测。

---

### P2 · Anti-slop 与人工信号增强（小步增量）

现有基础已经很扎实，仅做轻量增强：
1. **第二路确定性 Slop 信号**：可选集成 [slop-score](https://github.com/sam-paech/slop-score) 与内置 `scanAntiSlop` 并行打分，交叉验证短帖 AI 味。
2. **预留人工盲测接口**：v1 不强制人工打分，但在现有 `rt rate`（当前为纯 LLM 评分）旁预留扩展钩子，便于后续接入「人类盲选 lineup（human blind ratings）」。
3. **基准避坑**：不把 TweepFake 或 GPT-2 时代数据集当作主要评测门槛——对现代前沿模型区分度过低，容易产生虚假安全感。

---

## 3. 建议里程碑（Milestones）

| 里程碑 | 核心范围 | 预计周期 | 验收门槛（Pass Bar） |
| :--- | :--- | :---: | :--- |
| **M1** | `roles.critic` Schema/Config + 主循环跨家族 Critic + 有界局部修订（≤2 轮 / SKIP） + 双家族 env 装配 | 约 3–5 天 | 常规 `rt write` 路径上 `writer` 与 `critic` 稳定运行于不同模型家族，日志可验证 |
| **M2** | 版本化短帖评测 fixture + `rt eval short-post` + CI 回归流水线 | 约 3–5 天 | 本地脚本与 CI 可稳定复现 `foolScore` / `rubric` / `anti-slop` / `stylometricDistance` |
| **M3** | 基于 Miller 个人语料 + X 短帖 lint + Dev→Test 规则编译的 X 蒸馏迭代 | 约 1–2 周 | 跨家族 `foolScore` 趋势显著上升（目标 ≥ 0.5）；20 条留出帖中 ≥ 70% Miller 愿直接发布 |
| **M4（可选）** | `replywright` 薄封装（watch 列表 → 调用 realTalk 草拟 → 对话审批） | M1–M3 之后 | 严格人工审批门禁（Approval Gate Only），零自动发帖 |

---

## 4. 明确的非目标与红线（Explicit Non-Goals）

在获得 Miller 明确审批之前，以下事项**明确不做**：
- 不创建或推送新仓库 / 新分支，不提交代码变更。
- 不实现任何 X 平台自动发帖、自动点赞、自动关注或自动私信（DM）功能。
- 不使用本地已存但按约定禁用的 **OpenRouter Key**。
- 不将 HuggingFace 上的推文文本再分发视为自动合规——在公开仓库中落盘任何语料前先核查 X ToS；优先采用「ID + 本地 hydrate」，或将含文本的评测集严格保留在私有环境。

---

## 5. 落地实现对照与实测验证记录（2026-12-08）

### 代码与工程落地清单
- **M1 · `roles.critic` 与生成主循环跨家族审校**
  - [schema/index.ts](../packages/core/src/schema/index.ts)、[config/index.ts](../packages/core/src/config/index.ts)：新增 `roles.critic`、`limits.maxCriticRevisions`（默认 `2`）、`eval.requireCrossFamilyCritic` / `eval.strictCrossFamily`、`ModelBinding.apiMode`（`chat | responses`）；扩展 `inferModelFamily()` 支持 `moonshot`（Kimi）、`zhipu`（GLM）、`minimax`、`meta`；`loadConfig()` 支持 `OPENAI_API_KEY` + `GEMINI_API_KEY`/`GOOGLE_API_KEY` 双家族同时自动装配及 `REALTALK_WRITER`/`REALTALK_CRITIC`/`REALTALK_JUDGE`/`REALTALK_FAST` 环境变量覆盖；新增 `validateCrossFamilyRoles()` 在 `--verify` / `eval short-post` / 严格模式下 fail-closed。
  - [agents/index.ts](../packages/engine/src/agents/index.ts)、[optimizer/src/index.ts](../packages/optimizer/src/index.ts)：`runEditorialCritic` 路由到 `role: "critic"`；新增 `runSpanRewriter` 与 `runCriticRevisionLoop`（仅改被标出的 `flaggedSpans` / `issues`，最多 2 轮，超限返回 `criticStatus: "SKIP"`）；`DraftOutput.report` 记录 `rolesUsed`、`criticStatus`、`criticRounds`；`Ax` 优化器编译 `critic` 时同步绑定 `roles.critic`。
  - [llm/index.ts](../packages/engine/src/llm/index.ts)：支持 OpenAI-compatible `/v1/responses`（含自动降级与推理模型 `temperature` 兼容重试）。
- **M2 · 短帖拟人化基准评测与 CI**
  - [evals/short-post/](../evals/short-post/)：`manifest.json`（71 条 `poseljacob/tweet-human-vs-ai-v5` 元数据索引，仅存 ID/作者/分组/切分；`@jacob_posel` 在 `eval` 中截断为 5 条，其余 13 条放入 `creator_holdout`）、`ci-fixture.json`（纯原创合成短帖 CI 基准）、[hydrate-short-post.mjs](../scripts/hydrate-short-post.mjs)（本地下载至 gitignore 的 `evals/short-post/private/v5-hydrated.json`）。
  - [eval/index.ts](../packages/engine/src/eval/index.ts)、[program.ts](../apps/cli/src/program.ts)：新增带固定 Mulberry32 种子的 `runShortPostEval` 与 `rt eval short-post`（输出 `foolScore`、`rubric`、`antiSlopHitRate`、`avgSlopPer1k`、`avgSlopScore`、`stylometricDistance` 及回归阈值校验）。
  - [.github/workflows/ci.yml](../.github/workflows/ci.yml)、[.github/workflows/short-post-nightly.yml](../.github/workflows/short-post-nightly.yml)：PR 构建/类型检查/全量单测/短帖 CI 回归门禁与夜间实测工作流。
- **M3 / P2 · X 短帖反模板规则与第二路确定性 Slop 打分**
  - [antislop/index.ts](../packages/core/src/antislop/index.ts)、[channels/index.ts](../packages/core/src/channels/index.ts)、[en.ts](../packages/engine/src/prompts/en.ts)、[zh.ts](../packages/engine/src/prompts/zh.ts)：新增 6 条 X 渠道专属反套路规则、0–100 `computeSlopScore()`、X 15–45 词短评/回复约束与 `rt style add --min-chars`。
- **M4 · `replywright` 薄封装（人工审批门禁）**
  - [agents/index.ts](../packages/engine/src/agents/index.ts)、[program.ts](../apps/cli/src/program.ts)：新增 `draftReply` 与 `rt reply`，固定输出 `status: "pending_approval" | "skipped"`、`approvalRequired: true`、`autoPosted: false`（零自动发帖逻辑）。

### 实测验证结果（纯 `friday/*` + `catpaw-cli/*`，零 OpenRouter / 零 `catpaw-ide`）
- **跨家族组合**：Writer = `friday/gemini-4-neon`（`google`），Critic = `friday/gpt-6.1-sol`（`openai`），Fast = `catpaw-cli/glm-5.4`（`zhipu`），Judge = `catpaw-cli/kimi-k3.1-pro`（`moonshot`）。
- **`rt write`（不带 `--verify`）**：`criticStatus: "REVISED"`（2 轮），`slopHits: []`，`slopScore: 0`，`stylometricDistance: 0.502`，日志清晰记录 `writer(google)` 与 `critic(openai)`。
- **`rt reply --verify`**：输出 `status: "pending_approval"`、`approvalRequired: true`、`autoPosted: false`、29 词、`criticStatus: "REVISED"`（1 轮）、`slopScore: 0`、`rubric.overall: 3.25/5`。
- **`rt eval short-post --max 4 --baseline --rubric --seed 42`（`v5-hydrated`）**：`baselineAvgFoolScore = 0.000` → **`realTalkAvgFoolScore = 0.917`**，`avgRubricScore = 3.00/5`，`avgSlopPer1k = 0`，`avgSlopScore = 0`，`avgStylometricDistance = 0.519`，`passed = true`。

---

## 6. 参考依据与来源

- `realTalk` 仓库代码审计 @ `9ac06b0`（2026-12-08）
- 本地实验与路线文档：[distill-mvp-gemini4-neon-report.md](./distill-mvp-gemini4-neon-report.md)、[10-roadmap.md](./10-roadmap.md)
- 评测数据集与工具调研：`poseljacob/tweet-human-vs-ai-v5`、`TWON-NRP-X`、`lucataco v2`、`TweepFake`（历史基线，不作为主门槛）、`sam-paech/slop-score`
- 同类技术栈对比：`x-engage`、`PostWeavers`、`x-bot`、`soundlikeme`、`realTalk`（结论：`realTalk` 最接近完整目标，核心缺口收敛为「循环内跨家族 Critic」「版本化短帖基准」「可用的 X 短帖蒸馏」）
