# 01 · 系统架构、包边界、数据模型与配置体系

本文档定义 `realTalk` 的四层总体架构、精简的 Monorepo 包边界（彻底消除循环依赖与过度拆包负担）、SQLite 持久化模型、防泄漏不变量以及配置路由体系。

---

## 1. 四层架构全景（对齐 Spiral 4.0）

```mermaid
flowchart TB
  subgraph L4["L4 Agent-Native 暴露层 (apps/cli)"]
    CLI["CLI: rt (commander, --json / stdin)"]
  end

  subgraph L2["L2 多 Agent 协作层 (engine/agents)"]
    INT["Interviewer<br/>反向问询 (needs_input)"] --> WRI["Writer / VoiceRewriter<br/>执笔与保义改写"]
    WRI --> CRI["EditorialCritic<br/>编辑审稿与局部重写"]
    CRI --> TOP["TopEditor<br/>确定性优先清洗"]
    TOP --> FMT["ChannelFormatter<br/>四渠道排版与校验"]
  end

  subgraph L1["L1 Style Engine (core + engine/corpus, retrieval, profile)"]
    ING["语料入库 (md/txt/html/URL/RSS)<br/>+ Prose Gate + SimHash 近重聚类"] --> STY["双语 Stylometry<br/>(zh / en 分语言统计)"]
    ING --> IDX["FTS5 分词检索索引<br/>(is_held_out = 0)"]
    STY --> PRF["StyleProfile 单轮合成与版本化"]
  end

  subgraph L3["L3 评估与品味层 (engine/eval + M4 optimizer)"]
    EVL["回译自监督评估集"] --> JDG["BlindLineupJudge<br/>(异族裁判 foolScore)"]
    JDG -. "可选 --verify 重试 / M4 编译" .-> WRI
  end

  L4 --> L2
  WRI --> IDX
  WRI --> PRF
  FMT --> EVL
```

---

## 2. 精简 Monorepo 包结构（严控零循环依赖）

为了兼顾「逻辑四层清晰」与扩展能力演进，物理工程已落地 **4 个包 + 1 个 CLI 应用**（`packages/core`、`packages/engine`、`packages/optimizer`、`packages/preference-export` + `apps/cli`；MCP 与公共 REST API 当前仍已挂起，除非明确要求否则不引入）：

```mermaid
flowchart LR
  core["@realtalk/core<br/>(Types, Zod, Config, Text, Stylometry, AntiSlop, Channels)"] --> engine["@realtalk/engine<br/>(Store, Corpus, Retrieval, LLM, Profile, Eval/Judge, Agents)"]
  engine --> cli["apps/cli (rt)"]
```

### 包与内部模块边界

| 物理包                                            | 内部模块划分                                                                    | 职责边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| :------------------------------------------------ | :------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`packages/core`**<br/>_(纯计算、零 DB/LLM I/O)_ | `schema/`、`config/`、`text/`、`stylometry/`、`antislop/`、`channels/`          | • 所有 Zod Schema、TS 接口、`RealTalkConfig`、`RealTalkError`<br>• 语言检测、`Intl.Segmenter` 分词分句、保护区遮罩/还原、逐字重叠<br>• 中英双语确定性特征与 z-score 距离计算<br>• 三层 Anti-slop 规则扫描与确定性修复<br>• `x` (`twitter-text`)、`newsletter`、`xiaohongshu`、`wechat` 规格与格式化                                                                                                                                                                                                                                                                                                                |
| **`packages/engine`**<br/>_(单向内部 DAG)_        | `store/` → `corpus/` / `retrieval/` → `llm/` → `profile/` → `eval/` → `agents/` | • `store/`：`better-sqlite3` + `drizzle-orm` + FTS5（`external` 原生模块配置）<br>• `corpus/`：入库解析、Prose Gate、SimHash 聚类、20% 留出切分<br>• `retrieval/`：预分词 FTS5 BM25 召回（强制 `is_held_out = 0`）<br>• `llm/`：薄 Provider 封装 + Mock 适配器 + Token 统计（预留 Ax 接口）<br>• `profile/`：`ProfileSynthesizer` 单轮合成与版本存储<br>• `eval/`：`BlindLineupJudge`、`FidelityChecker`、`BriefExtractor`、回译评估跑分<br>• `agents/`：`Interviewer`、`Writer`、`VoiceRewriter`、`EditorialCritic`、`TopEditor` 与状态机编排（可单向调用 `eval/` 的 `Judge` 与 `FidelityChecker`，**彻底无环**） |
| **`apps/cli`**                                    | `commands/`                                                                     | `rt` 命令行入口（支持 `--json` 机器输出、`stdin` 管道与人类可读输出）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

> **关键设计**：把 `eval/` 放在 `engine` 内部 `agents/` 的上游依赖层（`store → retrieval/llm/profile → eval → agents`），使 `agents` 可以干净地按需调用 `--verify` 在线盲测和 `FidelityChecker`，彻底消除之前 `agents <-> eval` 的循环依赖。

---

## 3. SQLite 数据模型（MVP 精简版 + M3/M4 迁移预留）

单文件数据库默认位于 `~/.realtalk/realtalk.db`（WAL 模式），包含核心业务表与 M3–M5 增量演进表（`workspaces`、`saved_prompts`、`usage_logs`、`chunk_embeddings` / `chunks_vec`、`observations`、`compiled_artifacts`）：

```mermaid
erDiagram
  styles ||--o{ documents : contains
  styles ||--o{ profile_versions : snapshots
  styles ||--o{ eval_datasets : tests
  documents ||--o{ chunks : splits_into
  styles ||--o{ sessions : drives
  sessions ||--o{ drafts : produces
  styles ||--o{ drafts : owns_personalize
  eval_datasets ||--o{ eval_runs : executes

  styles {
    text id PK
    text name
    integer is_self
    text active_profile_id
    integer created_at
  }
  documents {
    text id PK
    text style_id FK
    text source_type
    text source_ref
    text source_label
    text title
    text content_hash
    text cluster_id
    text lang
    text channel
    integer is_held_out
    text clean_text
    integer unit_count
    integer created_at
  }
  chunks {
    text id PK
    text document_id FK
    text style_id FK
    text channel
    text lang
    integer is_held_out
    integer chunk_index
    text text
    text seg_tokens
  }
  profile_versions {
    text id PK
    text style_id FK
    integer version
    text profile_json
    text extractor_model
    integer created_at
  }
  sessions {
    text id PK
    text style_id FK
    text mode
    text state
    integer interview_round
    text request_json
    text master_brief_json
    text questions_json
    text answers_json
    integer created_at
    integer updated_at
  }
  drafts {
    text id PK
    text style_id FK
    text session_id FK
    text kind
    text channel
    integer attempt
    text formatted_json
    text report_json
    text token_usage_json
    integer created_at
  }
  eval_datasets {
    text id PK
    text style_id FK
    text items_json
    integer created_at
  }
  eval_runs {
    text id PK
    text dataset_id FK
    text model_id
    real avg_fool_score
    real avg_slop_rate
    text details_json
    integer created_at
  }
```

### FTS5 预分词索引 DDL（解决中文双字词失效问题）

SQLite 内置 FTS5 `trigram` 要求查询词 `>= 3` 字符，会导致中文常见 AI 关键词（`模型`、`推理`、`微调`、`算力`、`评测`）和英文缩写（`AI`、`RL`、`KV`、`o1`）全部失配。因此 MVP 采用 **预分词 + `unicode61`** 方案：

```sql
-- chunks.seg_tokens 由 Intl.Segmenter 预切词并以空格拼接存储（例如: "模型 推理 latency 优化"）
CREATE VIRTUAL TABLE chunks_fts USING fts5(
  seg_tokens,
  chunk_id UNINDEXED,
  style_id UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 0'
);
```

### 核心数据不变量

1. **`styles.id` 规则**：由 `name` 生成唯一 URL-safe slug（如 `karpathy-zh`），创建时校验唯一性。
2. **SimHash 聚类 + 确定性留出隔离（防跨平台转帖泄漏）**：
   - 入库时先对规范化正文计算 `64-bit SimHash`，并与该 `style_id` 已有文档计算汉明距离（或 3-gram Jaccard `>= 0.65`）；命中近重则共享同一个 `cluster_id`（例如同一个博主把公众号文章微调后发到 Newsletter），防止一篇进训练集、另一篇近重进留出集造成评估失真。
   - 留出判定作用于 `cluster_id`：`parseInt(sha256(cluster_id).slice(0, 8), 16) % 5 === 0`（精确 20%，有效 JS 无符号整数取模）。
   - **所有特征统计、Profile 合成与检索查询强制 `WHERE is_held_out = 0`**；**所有回译评估与盲测干扰项强制 `WHERE is_held_out = 1`**。
3. **`drafts` 通用持久化**：`drafts.session_id` 可为空（`kind = 'personalize'` 时直接关联 `style_id`），统一保存 `formatted_json` 与 `report_json`。

---

## 4. 配置体系与跨家族 Model-Family 路由

配置加载优先级（高覆盖低）：CLI Flag → 环境变量（`REALTALK_HOME`、`REALTALK_CONFIG`、各家 API Key Env）→ `./realtalk.config.json` → `~/.realtalk/config.json`。

### 精简 3 角色路由（降低首次配置门槛）

MVP 收敛为 **3 个配置角色**（未配置 `fast` / `judge` 时按规则回退，开箱仅需 1 个 API Key 即可跑通写稿，配 2 个 Key 即可开启严格异族盲测）：

```json
{
  "dataDir": "~/.realtalk",
  "providers": {
    "openrouter": { "type": "openrouter", "apiKeyEnv": "OPENROUTER_API_KEY" },
    "openai": { "type": "openai", "apiKeyEnv": "OPENAI_API_KEY" },
    "google": { "type": "google-gemini", "apiKeyEnv": "GEMINI_API_KEY" }
  },
  "roles": {
    "writer": { "provider": "openrouter", "model": "anthropic/claude-sonnet-4-5" },
    "fast": { "provider": "openrouter", "model": "openai/gpt-4.1-mini" },
    "judge": { "provider": "google", "model": "gemini-2.5-pro" }
  },
  "eval": {
    "requireCrossFamilyJudge": true,
    "passThreshold": 0.5,
    "lineupDistractors": 4,
    "lineupShuffles": 3,
    "verbatimThresholdZhUnits": 15,
    "verbatimThresholdEnWords": 8
  },
  "limits": {
    "maxInterviewRounds": 1,
    "maxRewriteAttempts": 2,
    "channelConcurrency": 2
  }
}
```

### 按模型 ID 识别家族（防止 OpenRouter/聚合网关绕过检查）

仅比较 `judge.provider === writer.provider` 会在使用 OpenRouter / LiteLLM 时失效。`core` 内置规范化模型家族推断（`ModelBinding.family` 可显式覆盖，否则按 `model` 前缀/子串匹配：`claude-*` → `anthropic`，`gpt-*|o1|o3|o4` → `openai`，`gemini-*` → `google`，`deepseek-*` → `deepseek`，`qwen-*` → `qwen`）：

- 严格校检 **`family(judge) !== family(writer) && family(judge) !== family(fast)`**；
- 若用户只配置了单一模型家族，配置校验打印显著警告并将 `QualityReport.judgeSameFamily` 标为 `true`（`requireCrossFamilyJudge` 仅在 `eval` 严格模式下报错提醒）。
