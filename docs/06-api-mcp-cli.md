# 06 · 接口对齐矩阵：CLI (`rt`) / MCP / REST

本文档建立 Spiral 4.0 公开能力与 `realTalk` 三端暴露层（CLI、MCP、M5 REST）的完整映射，给出 MVP 全部 MCP 工具的入参/出参契约，并明确开源版对商业化计费端点的取舍。

---

## 1. Spiral 4.0 端点 ↔ realTalk 完整对照表

| Spiral 4.0 端点 / 能力 | realTalk CLI (`rt`) | realTalk MCP 工具 | realTalk REST *(M5)* | 阶段与差异说明 |
| :--- | :--- | :--- | :--- | :--- |
| `POST /api/v1/generate` | `rt write <prompt> -s <style> -c <ch...> [--mode interactive\|instant] [--verify] [--json]` | `generate` | `POST /api/v1/generate` | **MVP**；默认线性出稿，`--verify` 开在线盲测 |
| `POST /api/v1/generate` (回填 `session_id`) | `rt respond <sessionId> --answers <json> [--force] [--json]` | `session_respond` | `POST /api/v1/sessions/:id/respond` | **MVP**；支持 `--force` 跳过补充直接起草 |
| `POST /api/v1/personalize` | `rt rewrite <file> -s <style> -c <ch> [--verify] [--json]` | `personalize` | `POST /api/v1/personalize` | **MVP**；保义声线改写 + Top-Edit + 原意校验 |
| `POST /api/v1/humanize` | `rt clean <file> [--lang zh\|en] [-c <ch>] [--json]` | `humanize` | `POST /api/v1/humanize` | **MVP**；仅走 Top-Edit 清洗（支持 stdin） |
| `/api/v1/writing-styles/` | `rt style create / list / show` *(M4 加 `rollback`)* | `style_list` / `style_get` | `/api/v1/styles` | **MVP**；管理操作优先 CLI，MCP 暴露只读查询 |
| `/api/v1/setup/add-samples` | `rt style add <id> --file/--url/--rss` | *(CLI-only MVP)* | `POST /api/v1/styles/:id/samples` | **MVP**；支持单文件/目录递归/URL/RSS；M3 加 `--site`/PDF |
| `/api/v1/examples/by-style/{id}` | `rt examples <id> -q <query> [-c <ch>]` | `find_examples` | `GET /api/v1/styles/:id/examples` | **MVP**；返回脱敏 `sourceLabel` 与真迹段落 |
| `/api/v1/sessions/{id}/drafts` | `rt session show <id> [--json]` | *(CLI-only MVP)* | `GET /api/v1/sessions/:id/drafts` | **MVP**；查看会话状态、问题与草稿历史 |
| `/api/v1/workspaces/` | `rt workspace list / use` | `workspace_list` | `/api/v1/workspaces` | **M3** |
| `/api/v1/saved-prompts/` | `rt prompt list / add` | `prompt_list` | `/api/v1/saved-prompts` | **M3** |
| `/api/v1/auth/device/code` & `/token` | —（本地读 `~/.realtalk/`） | — | `POST /api/v1/auth/device/code` & `/token` | **M5**（仅自托管多人服务启用） |
| `/api/v1/billing/session-quota` | **不做** | **不做** | **不做** | 开源自托管不做配额付费拦截 |
| `/api/v1/billing/usage-summary` | `rt usage [--days 30]` | — | `GET /api/v1/usage` | **M3**；替换为本地 Token 与估算花费统计 |
| `/api/v1/prime` | `rt doctor` | Resource `realtalk://prime` | `GET /api/v1/prime` | **MVP**；向外部 Agent 自描述支持渠道与工具约定 |
| *（Spiral 内部闭环外部化）* | `rt rate <file> -s <style> -c <ch> [--json]` | `rate` | `POST /api/v1/eval/lineup` | **MVP**；对任意草稿出盲测 + 统计距离 + slop 报告 |
| *（自监督评估）* | `rt eval build/run <styleId> [--baseline] [--json]` | — | `POST /api/v1/eval/runs` | **MVP**；留出集回译构建 + 裸 Prompt 对照跑分 |
| *（双点学习闭环）* | `rt learn record` / `rt learn improve` | `record_final` | `POST /api/v1/observations` | **M4** |

---

## 2. MVP MCP 工具契约全集（`apps/mcp`）

MVP MCP Server 通过 `stdio` 运行，共暴露 **8 个聚焦工具 + 1 个自描述 Resource (`realtalk://prime`)**。所有工具均返回 `content[0].text` 与严格对齐 [07-interfaces.md](07-interfaces.md) 的 `structuredContent`。

| MCP 工具 | 入参 Zod 概要 | 出参 `structuredContent` 类型 |
| :--- | :--- | :--- |
| `generate` | `GenerateRequest`（`prompt`, `styleId`, `channels`, `mode`, `verify?`, `fast?`, `attachments?`, `force?`） | `GenerateResponse` |
| `session_respond` | `SessionRespondRequest`（`sessionId`, `answers`, `force?`） | `GenerateResponse` |
| `personalize` | `PersonalizeRequest`（`text`, `styleId`, `channel`, `verify?`） | `PersonalizeResponse` |
| `humanize` | `HumanizeRequest`（`text`, `lang?`, `channel?`, `styleId?`） | `HumanizeResponse` |
| `style_list` | `{}` | `{ styles: Array<{ id, name, isSelf, languages, corpusDocs, confidence }> }` |
| `style_get` | `{ styleId: string }` | `StyleProfile` |
| `find_examples` | `{ styleId: string, query: string, lang?: Lang, channel?: Channel, limit?: number }` | `{ exemplars: RetrievedExemplar[] }` |
| `rate` | `{ text: string, styleId: string, channel: Channel }` | `QualityReport` |

### 2.1 `generate` 响应体示例（严格匹配 `DraftOutput`）

```json
// Tool: generate — Response (needs_input)
{
  "status": "needs_input",
  "sessionId": "sess_01JXYZ",
  "questions": [
    {
      "id": "q1",
      "target": "agent",
      "text": "请提取当前工作区 benchmark 目录下新架构的 P95 延迟与吞吐数字",
      "suggestedAction": "读取本地 benchmark/*.json"
    },
    {
      "id": "q2",
      "target": "user",
      "text": "你最想反驳社区里哪种主流吹捧说法？"
    }
  ]
}
```

```json
// Tool: generate — Response (complete)
{
  "status": "complete",
  "sessionId": "sess_01JXYZ",
  "drafts": [
    {
      "id": "dr_01",
      "channel": "x",
      "attempt": 1,
      "formatted": {
        "channel": "x",
        "rawText": "1/3 ...\n\n2/3 ...\n\n3/3 ...",
        "tweets": ["1/3 ...", "2/3 ...", "3/3 ..."],
        "warnings": []
      },
      "report": {
        "lineup": {
          "foolScore": 0.833,
          "nDistractors": 4,
          "shuffles": 3,
          "caughtReasons": []
        },
        "stylometricDistance": 0.42,
        "slopHits": [],
        "verbatim": {
          "maxNgram": 6,
          "unit": "char",
          "threshold": 15,
          "flagged": false
        },
        "warnings": [],
        "judgeSameFamily": false
      },
      "tokenUsage": { "input": 3420, "output": 860 }
    }
  ]
}
```

> 多渠道 `generate` 且开启 `--verify` 时耗时可能较长，MCP Server 会在每个渠道完成阶段主动发送 `notifications/progress`，防止客户端因空闲超过 60s 断连。

---

## 3. 错误码模型

所有 CLI 退出码（非零 + `--json` 错误载荷）、MCP `isError: true` 载荷与 M5 REST 响应统一返回 `RealTalkErrorPayload`：

| Error Code | HTTP (M5) | 含义与恢复建议 |
| :--- | :---: | :--- |
| `CONFIG_MISSING_PROVIDER` | 400 | 未配置可用的 LLM API Key 或 `roles.writer` |
| `STYLE_NOT_FOUND` | 404 | 指定的 `styleId` 不存在 |
| `CORPUS_INSUFFICIENT` | 422 | 有效样本 `< 3` 篇，无法合成基础 Profile（`3–14` 篇仅发 warning 不报错） |
| `PROSE_GATE_REJECTED` | 422 | 全部导入文档均被 Prose Gate 拒绝，附 `skippedReasons` |
| `SESSION_NOT_FOUND` / `INVALID_STATE` | 409 | 会话不存在或当前状态不接受 `session_respond` |
| `SSRF_BLOCKED` | 400 | URL 指向内网/回环地址或非 HTTP(S) 协议 |
| `LLM_RATE_LIMITED` | 429 | 上游 Provider 限流，内置指数退避重试 3 次后抛出 |
| `VALIDATION_ERROR` | 400 | Zod 参数校验失败 |
