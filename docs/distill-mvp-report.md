# realTalk 蒸馏 MVP 评估报告

> **已归档 / 历史快照**：生成于 2026-12-06 21:37，当时多数 style 评估尚未跑完，表中「未完成」已过时。现状以 `docs/distill-mvp-gemini4-neon-report.md` 与主库 `~/.realtalk/realtalk.db` 为准。

> 生成时间：2026-12-06 21:37（Asia/Shanghai）  
> 路由：writer = `catpaw-cli/MiniMax-M4`，fast = `catpaw-ide/deepseek-v4.1-flash-1017`，judge = `catpaw-cli/kimi-k3.1-pro`（跨族）  
> 验收线：`realTalkAvgFoolScore ≥ 0.5`（`docs/09-mvp-plan.md` 的 exit gate）

## 1. 汇总

| style | 作者 | 类型 | 语料（训练/留出） | confidence | foolScore | 基线 | slop/1k | 风格距离 | Rubric | 逐字重叠 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `simon-long` | Simon Willison | 长文 | 50 / 18 | high | **—** | — | — | — | — | — |
| `eugene-long` | Eugene Yan | 长文 | 38 / 20 | high | **—** | — | — | — | — | — |
| `karpathy-x` | Andrej Karpathy | X 原创帖 | 40 / 14 | high | **—** | — | — | — | — | — |
| `karpathy-xq` | Andrej Karpathy | X 引用帖 | 36 / 10 | high | **0** | 0 | 0 | 0.581 | 3.25 | 0 |
| `levelsio-xq` | Pieter Levels | X 引用帖 | 33 / 12 | high | **—** | — | — | — | — | — |

**达标（foolScore ≥ 0.5）：0 / 5**

## 2. 每个 style 明细

### `simon-long` — Simon Willison（长文）

- 语料：68 篇（训练 50 / 留出 18），profile v3，extractor `catpaw-cli/MiniMax-M4`
- 蒸馏产物：signature 词 22 个、hooks 8 条、zeroUsageAvoid 13 个、channelOverrides ['newsletter']、英文平均句长 15.3 词
- 评估：**未完成**

### `eugene-long` — Eugene Yan（长文）

- 语料：58 篇（训练 38 / 留出 20），profile v3，extractor `catpaw-cli/MiniMax-M4`
- 蒸馏产物：signature 词 35 个、hooks 9 条、zeroUsageAvoid 13 个、channelOverrides ['newsletter']、英文平均句长 18.7 词
- 评估：**未完成**

### `karpathy-x` — Andrej Karpathy（X 原创帖）

- 语料：54 篇（训练 40 / 留出 14），profile v1，extractor `catpaw-cli/MiniMax-M4`
- 蒸馏产物：signature 词 19 个、hooks 9 条、zeroUsageAvoid 13 个、channelOverrides ['x']、英文平均句长 18.5 词
- 评估：**未完成**

### `karpathy-xq` — Andrej Karpathy（X 引用帖）

- 语料：46 篇（训练 36 / 留出 10），profile v1，extractor `catpaw-cli/MiniMax-M4`
- 蒸馏产物：signature 词 29 个、hooks 13 条、zeroUsageAvoid 13 个、channelOverrides ['x']、英文平均句长 19.1 词
- 评估：`run_38a811f8-7cc`（1 条 item，模型 `catpaw-cli/MiniMax-M4`）
  - foolScore 0（基线 0）、slop 0/1k、风格距离 0.581、Rubric 3.25/5、逐字重叠 0 条
  - 逐条 foolScore：0
  - 逐条 Rubric：3.250

### `levelsio-xq` — Pieter Levels（X 引用帖）

- 语料：45 篇（训练 33 / 留出 12），profile v1，extractor `catpaw-cli/MiniMax-M4`
- 蒸馏产物：signature 词 17 个、hooks 10 条、zeroUsageAvoid 13 个、channelOverrides ['x']、英文平均句长 18.4 词
- 评估：**未完成**

## 3. 语料采集与筛选口径

- 长文：RSS / sitemap / 显式 URL 清单入库，`-c newsletter`。
- X：浏览器（kimi-webbridge，借登录态）滚动时间线发现 status ID，正文与互动数据一律以 FxTwitter（`api.fxtwitter.com`）为准。
- 过滤：排除回复与转推；**只保留纯文字帖**（剔除带图/视频的）；互动分（likes + replies + retweets）低于该作者 30 分位的丢弃。
- 拆分：原创帖与引用帖分成两个独立 style（`-x` / `-xq`），因为 stylometry 与 voice/lexicon 按整个 style 全语料合成，混在一起会互相稀释。

## 4. 已知缺口

- `levelsio-x`（Pieter Levels 原创纯文字帖）只有 6 条样本（他 193 条里 83 条带图），无法蒸馏，本轮放弃。
- MVP 未启用向量检索：CatPaw 路由没有 `/v1/embeddings`，检索走 FTS5 BM25。

