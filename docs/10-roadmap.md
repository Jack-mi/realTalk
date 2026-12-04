# 10 · 演进路线图（M3 – M5）

在 MVP（W1–W4，`v0.1.0`）验证完核心读写检索、双语 Stylometry、Anti-slop 与离线回译盲测闭环后，按以下三个里程碑向 Spiral 4.0 完全体演进。

---

## M3 · 深度编辑流与扩展检索（预计 +2 周）

- **Angle Canvas（视角画布）**：在 `Interviewer` 收集齐素材后，先生成 2–3 个差异化切入角度与大纲结构供拍板，并支持单渠道多候选草稿（`numDrafts: 1..3`）。
- **Session 多轮精修**：支持传入已有 `sessionId` 附加局部指令复用历史上下文精修。
- **Saved Prompts & Workspaces**：增加 `workspaces` 与 `saved_prompts` 表，内置 AI 垂类模板（论文解读、新模型横评、周报通讯、PR 转 Thread）并支持个人同名覆盖；新增本地 `rt usage` 统计。
- **混合向量检索**：按需引入 `sqlite-vec`（绑定显式 `embedding_model` 与维度元信息）+ RRF 融合 + MMR 去重，以及 Profile 的 Map-Reduce 分批合并。
- **扩展导入器**：支持 `.docx`（`mammoth`）、PDF 解析、整站 `--site` Sitemap 增量爬取。

---

## M4 · 「品味层」自动进化（预计 +2 周）

M4 是从“能用的模仿工具”进化到“越用越像且不随基座模型失效”的关键分水岭：

- **双点自动学习闭环（`rt learn record` / `rt learn improve`）**：
  - 新增 `observations` 表采集 AI 初稿与人类最终发布稿两个点（忽略中间修改轮次），并支持 `personalize` 改写样本记录；
  - 结合 diff 与裁判 `caughtReasons` 自动提炼规则并分 `P0 / P1 / P2` 写入新版本 `profile_versions`，支持一键 `rt style rollback`。
- **Ax Taste Compiler（`rt optimize`）**：
  - 接入 `@ax-llm/ax` 的 **MiPRO / GEPA** 优化器，采用局部代理加速策略（预缓存检索结果，仅优化 `Writer` 与 `EditorialCritic` 子程序，编译期用 `k=1` 快速盲测代理 + 确定性 `antiSlop` 打分）；
  - 编译产物按 `(style_id, agent_name, model_id)` 存入 `compiled_artifacts` 表，切换基座模型时一键重编译对齐。
- **渠道级 Override & 作者专属禁区**：单渠道满 10 篇自动分离 `channelOverrides`；结合通用词频表挖掘作者零使用词汇；接入双裁判与结构化 Rubric 评分。
- **风格漂移看板**：`rt eval history` 追踪不同模型版本与规则版本的 `foolScore` 和 `stylometricDistance` 趋势。

---

## M5 · 开放生态、自托管服务与可选微调导出

- **Hono REST + Streamable HTTP MCP**：暴露 `/api/v1/*` 与 `/mcp/`，配备面向无头 Agent 的 **OAuth Device Flow**（`/api/v1/auth/device/code` & `/token`）、`/api/v1/prime` 自描述端点与令牌桶限流。
- **Slop 自动挖掘器（`rt antislop mine`）**：独立实现对比 LLM 基线输出与高质量人类专栏的 1–3 元 n-gram 过度出现率分析，持续更新内置 AI 圈套话词库。
- **Web 编辑台（可选）**：可视化展示 `StyleProfile` 雷达图、Blind Lineup 盲测回放与 `P1` 规则审批流。
- **标准开源偏好数据导出（可选 `@realtalk/preference-export`）**：从用户确认的拦截与修改日志导出标准 `{ prompt, chosen, rejected }` JSONL 数据集，直接兼容主流开源 DPO / ORPO / TRL 微调框架，微调后的 OpenAI-compatible 端点通过配置挂回 `realTalk`。
