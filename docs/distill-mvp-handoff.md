# realTalk 蒸馏 MVP — 交接说明（给 AntiGravity）

> **已归档 / 历史快照**：写于 2026-12-06 22:31，文中「换 Gemini 4 重跑」的交接目标已被 2026-12-07 的实际实验取代，进度表已过时。现状以 `docs/distill-mvp-gemini4-neon-report.md` 为准。

> 目的：把 5 个 style 的评估换成 **Gemini 4**（CatPaw IDE 渠道）再跑一遍，对比不同 writer 模型的效果。
> 本文档只讲"现在在做什么、怎么跑、别踩什么坑"。

## 1. 任务是什么

用 realTalk（`rt` CLI）把 AI/科技博主的写作风格"蒸馏"成 StyleProfile，再用留出集做盲测评估。
MVP 范围是 **5 个 style**（全部英文）：

| style | 作者 | 类型 | 语料（训练/留出） | confidence |
| :--- | :--- | :--- | :--- | :--- |
| `simon-long` | Simon Willison | 长文（newsletter） | 50 / 18 | high |
| `eugene-long` | Eugene Yan | 长文（newsletter） | 38 / 20 | high |
| `karpathy-x` | Andrej Karpathy | X 原创帖 | 40 / 14 | high |
| `karpathy-xq` | Andrej Karpathy | X 引用帖 | 36 / 10 | high |
| `levelsio-xq` | Pieter Levels | X 引用帖 | 33 / 12 | high |

5 个 style 的语料入库 + profile 合成**都已完成**，评估集（每 style 8 条）也已建好。
**你要做的只是换 writer 模型重跑评估，不用重新采集、不用重建 profile。**

## 2. 当前进度

已完成（writer = `catpaw-cli/MiniMax-M4`，judge = `catpaw-cli/kimi-k3.1-pro`）：

| style | foolScore | Rubric | slop/1k |
| :--- | :--- | :--- | :--- |
| `simon-long` | 0.052 | 3.38 | 0 |
| `karpathy-x` | 0.000 | 3.44 | 0 |
| `levelsio-xq` | 0.000 | 3.13 | 0 |
| `karpathy-xq` | 跑中 | — | — |
| `eugene-long` | 跑中 | — | — |

验收线是 `realTalkAvgFoolScore ≥ 0.5`（`docs/09-mvp-plan.md`），目前全部远低于它。

## 3. 环境

- 仓库：`/Users/miller/Projects/realTalk`（pnpm + turbo monorepo，已 build）
- CLI：`rt`（全局已链接，`rt --version` = 0.1.0）
- 模型路由：本地 OpenAI 兼容网关 `http://127.0.0.1:8790/v1`（免鉴权，但 realTalk 要求 `apiKeyEnv` 存在，所以要 `export CATPAW_API_KEY=local`）
- 配置：`~/realtalk-corpus/config.json`（**不在仓库里**）
- 语料：`~/realtalk-corpus/<styleId>/*.md`（不在仓库里）
- 数据库：`~/.realtalk/realtalk.db`（SQLite，WAL 模式）
- 报告生成器：`/tmp/make-report.py` → 输出 `docs/distill-mvp-report.md`

## 4. 怎么跑

```bash
cd /Users/miller/Projects/realTalk
export CATPAW_API_KEY=local
export REALTALK_LLM_TIMEOUT_MS=600000        # 长文草稿很慢，别用默认 60s
rt --config ~/realtalk-corpus/config.json eval run <styleId> --baseline --rubric --json
```

5 个 style 可以并行跑（DB 是 WAL + busy_timeout 5s，实测 5 个并发没问题）。
每个 style 约 40–60 分钟（8 条 item × writer/critic/baseline/3 次盲测洗牌/rubric）。

**换 Gemini 4 只需要改 `~/realtalk-corpus/config.json` 里的 `roles.writer.model`**，其余（`fast`、`judge`）保持不变：

```json
{
  "providers": {
    "catpaw": { "type": "openai", "apiKeyEnv": "CATPAW_API_KEY", "baseUrl": "http://127.0.0.1:8790/v1" }
  },
  "roles": {
    "writer": { "provider": "catpaw", "model": "<换成 gemini 4 的模型 id>", "maxTokens": 8192 },
    "fast":   { "provider": "catpaw", "model": "catpaw-ide/deepseek-v4.1-flash-1017", "maxTokens": 8192 },
    "judge":  { "provider": "catpaw", "model": "catpaw-cli/kimi-k3.1-pro", "maxTokens": 4096 }
  }
}
```

改完先自检：`rt --config ~/realtalk-corpus/config.json doctor --json`，确认 `judgeCrossFamily: true`（writer 和 judge 必须不同家族，否则盲测失效）。

跑完用 `python3 /tmp/make-report.py` 重新生成汇总表。

## 5. ⚠️ 前置阻塞：Gemini 4 目前调不通

`catpaw-ide/gemini-4-argon` 和 `catpaw-ide/gemini-4-carbon` 在路由的 `/v1/models` 里能看到，但**实际请求返回 400**：

```
CatPaw IDE: 当前账号目录中没有该模型，请刷新模型列表
```

原因：请求最终转发到本地 catboss 网关（`127.0.0.1:3425`，即"猫老大"托盘应用），它当前的账号目录只有 49 个模型，里面**没有**这两个 Gemini 4（只有 `catpaw-cli/gemini-3.5-flash`）。网关没有暴露刷新接口，需要在猫老大应用里手动刷新模型列表。**刷新后再跑，否则一定失败。**

## 6. 别踩的坑

- **不要重建 profile**：`rt style build` 会生成新版本并覆盖 active。评估只需 `eval run`，它会复用现有 active profile。
- **不要重建评估集**：`rt eval build` 会新建 dataset 并成为 latest，导致和已有结果不可比。保持现有 8 条数据集。
- **必须带 `--config`**：代码实际读的是 `~/.realtalk/config.json`，README 里写的 `~/.realtalk/realtalk.config.json` 是错的。
- **入库不可逆**：realTalk 没有删除已入库文档的命令，误灌语料只能换 style id。
- **X 语料必须带 `-c x`**：`eval build` 的 item channel 取 `doc.channel ?? "newsletter"`，不贴标签会被当成长文评估。
- **本机还有 2 个 MiniMax 评估在跑**（`eugene-long`、`karpathy-xq`）。同 DB 并发写是安全的，但如果你想完全隔离，用 `rt --data-dir <新目录>` 另开一套（注意那样报告要单独取数）。

## 7. 本仓库未提交的改动（4 个 bug 修复，测试全绿）

- `packages/engine/src/llm/index.ts`
  - `extractJsonFromText`：只在整段回复被 ``` 包裹时才剥离围栏。**这是关键修复**——草稿正文里的 ```bash 代码块会被误当成 JSON 信封，导致所有模型都报 "did not contain valid JSON"。
  - `generateObject`：schema/JSON 校验失败时带错误信息重试（最多 3 次）。
  - 请求超时支持 `REALTALK_LLM_TIMEOUT_MS` 覆盖（默认 60s）。
  - 错误详情补充 `parseError` / `tail` / `length` / `raw`。
- `packages/core/src/schema/index.ts`：`ModelBinding` 增加 `maxTokens`。
- `packages/engine/test/llm-and-network.test.ts`：新增 2 个回归测试（围栏 bug）。

## 8. 指标怎么读

- **foolScore**：AI 草稿和 4 篇作者真实留出样本打乱，跨族裁判找"哪篇是 AI"。0 = 每次都被抓出，1 = 完全分不出。验收线 0.5。
- **Rubric**：裁判按 4 维（voiceAuthenticity / argumentDepth / antiSlopCleanliness / channelFit）打 1–5 取均值。
- **avgSlopPer1k**：命中内置 AI 套话正则（severity=block）的次数 / 千词。0 = 最好。
