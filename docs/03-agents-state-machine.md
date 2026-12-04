# 03 · 多 Agent 状态机与反向派单协议

本文档定义 `realTalk` 的 L2 编排层（`engine/agents/`）：声明式 Agent 契约、线性默认与可选闭环状态机、`needs_input` 反向派单协议，以及多渠道并行机制。

---

## 1. 设计原则：职责隔离与在线/离线解耦

Spiral 4.0 的核心工程判断是**反对单次 Prompt 吐全文**：当模型同时承担“搜证据 + 搭结构 + 模声线 + 避套话”时，注意力会迅速滑回默认公关腔。`realTalk` 将生成拆为职责隔离的流水线：

| Agent 模块           | 角色模型                      | 核心职责                                                                       | 允许操作                                | 禁止行为                               |
| :------------------- | :---------------------------- | :----------------------------------------------------------------------------- | :-------------------------------------- | :------------------------------------- |
| `Interviewer`        | `writer`                      | 检查输入是否足以支撑该博主风格的成稿                                           | 输出 `MasterBrief` 或返回 `needs_input` | 不得自行编造测试数据、版本号或主观经历 |
| `AngleCanvas` _(M3)_ | `writer`                      | 结合博主思路给出 2–3 个差异化切入视角                                          | 产出角度画布供挑拣                      | 不得直接写正文                         |
| `Writer`             | `writer`                      | 基于 `MasterBrief` + `StyleProfile` + `<exemplar>` 真迹 + `ChannelSpec` 写初稿 | 聚焦声线、论证推进与观点锐度            | 不在初稿阶段过度纠结微调标点           |
| `VoiceRewriter`      | `writer`                      | 用于 `personalize`：严守原意迁移至目标博主声线                                 | 调整节奏、句长、人称、用词与修辞        | 不得丢弃原文核心数字、结论或增造事实   |
| `EditorialCritic`    | `critic`（默认复用 `writer`） | 对照 `StyleProfile` 与 `slopHints` 审稿，抓空话与论证跳跃并局部重写            | 输出诊断 + 修订正文                     | 不得偏离 `MasterBrief` 事实边界        |
| `TopEditor`          | `fast`（可回退 `writer`）     | 仅接收确定性规则无法直接修复的 `block` 命中句做局部改写                        | **只改命中单句**（附前后各 1 句语境）   | 严禁重写未命中的段落                   |

> **Ax 兼容性声明**：所有 Agent 在 MVP 阶段通过薄接口 `LlmClient` 驱动并绑定严格的 Zod 输入输出结构；M4 阶段可直接将其中的 `Writer` 与 `EditorialCritic` 独立子程序接入 `@ax-llm/ax` 的 MiPRO / GEPA 优化器，无需推翻编排逻辑。

---

## 2. 会话状态机（默认线性快响应 + 可选 `--verify` 盲测重写）

为避免默认生成每次触发多次盲测导致耗时过长且消耗过多 Token，MVP 采用 **“默认线性生成 + `--verify` 可选在线盲测”** 架构：

```mermaid
stateDiagram-v2
  [*] --> Intake
  Intake --> Interviewing: mode == 'interactive'
  Intake --> Drafting: mode == 'instant'

  Interviewing --> NeedsInput: 信息不足 且 round < maxInterviewRounds
  Interviewing --> Drafting: 证据充分 或 round >= maxInterviewRounds
  NeedsInput --> Interviewing: session_respond (携带 answers)
  NeedsInput --> Drafting: session_respond (force == true)

  Drafting --> Critiquing: Writer 输出初稿
  Critiquing --> TopEdit: Critic 输出审稿修订稿
  TopEdit --> Formatting: 确定性修复 + TopEditor + 还原遮罩
  Formatting --> Judging: verify == true
  Formatting --> Complete: verify == false (MVP 默认)

  Judging --> Drafting: foolScore < passThreshold 且 attempt < maxRewriteAttempts
  Judging --> Complete: 通过盲测 或 达到重试上限 (返回最佳 foolScore 版本)

  Complete --> [*]
```

### MVP 默认参数与收敛保证

- **`maxInterviewRounds = 1`**：`interactive` 最多反向追问 1 轮；回填后（或传 `force: true`）必进入 `Drafting`，永不死循环。
- **`verify` 默认 `false`**：日常写作走 `Writer → Critic → TopEditor → ChannelFormatter`（约 3–4 次 LLM 调用，10–20s 内返回，附带确定性的 `stylometricDistance`、`slopHits` 与 `verbatim` 检查）。
- **开启 `--verify` 时**：在线运行快速盲测（`k = 1` 或配置值），若 `foolScore < passThreshold (0.50)` 且 `attempt < maxRewriteAttempts (2)`，携 `caughtReasons[]` 回炉重写 1 次；若第 2 稿 `foolScore` 反而不如第 1 稿，**返回 `foolScore` 最高的那一版**。

---

## 3. Agent-to-Agent 反向派单协议（`needs_input`）

对齐 Spiral `mode: "interactive"`：当调用方是 Coding Agent（Claude Code / Cursor / Codex）时，区分机器可自主获取的事实与只有人类才知道的观点：

| `target`    | 适用场景                                                             | 问题示例（AI 垂类）                                                | 期望调用方行为                                                                |
| :---------- | :------------------------------------------------------------------- | :----------------------------------------------------------------- | :---------------------------------------------------------------------------- |
| **`agent`** | 可从本地代码、Git diff、日志、Benchmark 文件或网页检索取回的客观证据 | `"提取当前仓库 benchmark 目录中本次优化的 P95 延迟与吞吐对比数字"` | Coding Agent **静默调用本地工具取证**后直接调用 `session_respond`，不打断人类 |
| **`user`**  | 只有博主本人知道的独家体感、吐槽角度、站队判断                       | `"这次踩坑最让你意外的局限是什么？是否推荐生产环境上？"`           | 转呈人类作者回答后合并进 `session_respond`                                    |

```mermaid
sequenceDiagram
  participant H as 人类作者
  participant CA as Coding Agent
  participant RT as realTalk CLI (`rt --json`)

  H->>CA: 按某 AI 博主口吻写篇 X Thread 介绍刚合并的 PR
  CA->>RT: rt write "<prompt>" -s <styleId> -c x --mode interactive --json
  RT-->>CA: status='needs_input', sessionId='sess_1', questions=[<br/>  {id:'q1', target:'agent', text:'读取最近 PR diff 与实测前后耗时'},<br/>  {id:'q2', target:'user', text:'这次改完之后，你自己最想吐槽或强调什么？'}<br/>]
  CA->>CA: 本地 git show / 读测试报告（静默解 q1）
  CA->>H: 只向人类追问 q2
  H-->>CA: 回答 q2
  CA->>RT: rt respond sess_1 --answers '<json>' --json
  RT-->>CA: status='complete', drafts=[...]
```

---

## 4. Multi-channel Campaign 与 `personalize` / `humanize`

### Multi-channel Campaign

一次传入多个渠道（如 `channels: ['x', 'wechat', 'xiaohongshu']`）：

1. `Intake + Interviewing` **只运行一次**，产出共享 `MasterBrief`（核心论点 + 证据列表 + 立场边界）；
2. 按 `channelConcurrency = 2` 并发执行各渠道的 `Retrieval → Writer → Critic → TopEditor → ChannelFormatter`（CLI 模式下可向 `stderr` 输出阶段进度，避免污染 `--json` 标准输出）。

### 三条入口流对比

| 入口              | 完整流水线                                                                                                   | 遮罩与还原顺序                                                                                                                                       | 说明                                                                                      |
| :---------------- | :----------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| **`generate`**    | `Interviewer → Retrieval → Writer → Critic → TopEditor → Restore → ChannelFormatter → [Verify Judge]`        | Writer/Critic 仅见真实上下文或保护占位；TopEdit 前全量遮罩、之后还原                                                                                 | `verbatim.flagged == true` 时在 `QualityReport` 标红；开启 `--verify` 时亦可触发 1 次改写 |
| **`personalize`** | `Mask → Retrieval → VoiceRewriter → TopEdit → Restore → ChannelFormatter → FidelityChecker → [Verify Judge]` | **务必先 `Restore` 再运行 `FidelityChecker`**（否则代码块/引用数字缺失会误报丢事实）；若 `fidelity.passed == false`，带 `missingFacts` 自动重试 1 次 | 保留原意前提下迁移到指定博主声线                                                          |
| **`humanize`**    | `Mask → TopEdit (确定性规则 + 命中句 TopEditor) → Restore → ChannelFormatter`                                | 纯清洗与格式化，不改声线与核心结构                                                                                                                   | 秒级返回                                                                                  |
