# 06 · 接口对齐矩阵：CLI (`rt`)

本文档建立 Spiral 4.0 公开能力与 `realTalk` CLI (`rt`) 的完整映射，定义 `--json` 输出契约与错误码模型，并明确开源版对商业化计费端点的取舍。

> **范围锁定说明**：当前以 **CLI（`rt` + `--json` + `stdin`）** 与纯本地只读面板 **`rt ui`（仅 `127.0.0.1` loopback）** 作为对外交互入口；**MCP Server 与公共 REST API（`/api/v1/*`）仍处于挂起状态（On Hold）**，除非后续明确要求，否则不纳入当前实现。

---

## 1. Spiral 4.0 端点 ↔ realTalk CLI (`rt`) 对照表

| Spiral 4.0 端点 / 能力                      | realTalk CLI (`rt`)                                                                                                                                                     | 阶段与差异说明                                                               |
| :------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------- |
| `POST /api/v1/generate`                     | `rt write <prompt> -s <style> -c <ch...> [--angles] [--drafts 1..3] [--prompt-template <name>] [--attach <files...>] [--mode interactive\|instant] [--verify] [--json]` | **已落地 (M0–M3)**；Angle Canvas、多版本起草与在线盲测                       |
| `POST /api/v1/generate` (回填 `session_id`) | `rt respond <sessionId> [--angle <id>] [--answers <json>] [--force] [--json]`                                                                                           | **已落地 (M0–M3)**；支持 `--angle` 与 `--force` 跳过补充直接起草             |
| `POST /api/v1/personalize`                  | `rt rewrite <file> -s <style> -c <ch> [--verify] [--json]`                                                                                                              | **已落地 (MVP)**；保义声线改写 + Top-Edit + 原意校验                         |
| `POST /api/v1/humanize`                     | `rt clean <file> [--lang zh\|en] [-c <ch>] [--json]`                                                                                                                    | **已落地 (MVP)**；仅走 Top-Edit 清洗（支持 stdin）                           |
| `/api/v1/writing-styles/`                   | `rt style create / list / show / reindex / versions / rollback --to <n>`                                                                                                | **已落地 (M0–M4)**；管理、向量索引与版本回滚统一由 CLI 提供                  |
| `/api/v1/setup/add-samples`                 | `rt style add <id> --file/--url/--rss/--site`                                                                                                                           | **已落地 (M0–M3)**；支持 `.md/.txt/.html/.docx/.pdf`、URL/RSS 与站点增量抓取 |
| `/api/v1/examples/by-style/{id}`            | `rt examples <id> -q <query> [-c <ch>]`                                                                                                                                 | **已落地 (M0–M3)**；混合检索（BM25 + 向量 + RRF + MMR）返回脱敏真迹段落      |
| `/api/v1/sessions/{id}/drafts`              | `rt session show <id> [--json]` / `rt refine <id> <instruction>`                                                                                                        | **已落地 (M0–M3)**；查看会话状态、问题与局部精修历史                         |
| `/api/v1/workspaces/`                       | `rt workspace list / create / use`                                                                                                                                      | **已落地 (M3)**                                                              |
| `/api/v1/saved-prompts/`                    | `rt prompt list / add / remove`                                                                                                                                         | **已落地 (M3)**                                                              |
| `/api/v1/auth/device/code` & `/token`       | **不做**（本地读 `~/.realtalk/` + 3 Provider 自动接线）                                                                                                                 | 支持 `openai` / `google-gemini` / `openrouter`                               |
| `/api/v1/billing/session-quota`             | **不做**                                                                                                                                                                | 开源自托管不做配额付费拦截                                                   |
| `/api/v1/billing/usage-summary`             | `rt usage [--days 30]`                                                                                                                                                  | **已落地 (M3)**；本地 Token 与估算花费统计                                   |
| `/api/v1/prime`                             | `rt doctor` / `rt --help`                                                                                                                                               | **已落地 (MVP)**；本地环境自检与能力自描述                                   |
| _（Spiral 内部闭环外部化）_                 | `rt rate <file> -s <style> -c <ch> [--rubric] [--json]`                                                                                                                 | **已落地 (M0–M4)**；盲测 + 4 维 Rubric + 统计距离 + slop 报告                |
| _（自监督评估）_                            | `rt eval build / run [--baseline] [--rubric] / history <styleId> [--json]`                                                                                              | **已落地 (M0–M4)**；留出集回译构建、裸 Prompt 对照与版本历史趋势             |
| _（双点学习闭环）_                          | `rt learn record` / `rt learn improve` / `rt learn approve`                                                                                                             | **已落地 (M4)**                                                              |
| _（DSPy/Ax 编译优化）_                      | `rt optimize <styleId> [--optimizer gepa\|mipro]`                                                                                                                       | **已落地 (M4)**                                                              |
| _（Anti-Slop 挖掘 / 偏好导出 / 本地 UI）_   | `rt antislop mine` / `rt export preferences` / `rt ui`                                                                                                                  | **已落地 (M5)**；本地 `127.0.0.1` loopback 面板                              |

---

## 2. `--json` 输出契约示例（Coding Agent 集成）

所有写稿/改稿/评估命令在传入 `--json` 时，均在 `stdout` 输出严格对齐 [07-interfaces.md](07-interfaces.md) 的 JSON 载荷（阶段进度日志仅输出到 `stderr`）。

### 2.1 `rt write --json` 响应体示例（严格匹配 `DraftOutput`）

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

> 注：多渠道 `generate` 且开启 `--verify` 时耗时较长，进度信息仅通过 `stderr` 输出，确保 `--json` 模式下 `stdout` 始终为合法单段 JSON。

---

## 3. 错误码模型

所有 CLI 退出码（非零 + `--json` 错误载荷）统一返回 `RealTalkErrorPayload`：

| Error Code                            | 含义与恢复建议                                                          |
| :------------------------------------ | :---------------------------------------------------------------------- |
| `CONFIG_MISSING_PROVIDER`             | 未配置可用的 LLM API Key 或 `roles.writer`                              |
| `STYLE_NOT_FOUND`                     | 指定的 `styleId` 不存在                                                 |
| `CORPUS_INSUFFICIENT`                 | 有效样本 `< 3` 篇，无法合成基础 Profile（`3–14` 篇仅发 warning 不报错） |
| `PROSE_GATE_REJECTED`                 | 全部导入文档均被 Prose Gate 拒绝，附 `skippedReasons`                   |
| `SESSION_NOT_FOUND` / `INVALID_STATE` | 会话不存在或当前状态不接受 `rt respond`                                 |
| `SSRF_BLOCKED`                        | URL 指向内网/回环地址或非 HTTP(S) 协议                                  |
| `LLM_RATE_LIMITED`                    | 上游 Provider 限流，内置指数退避重试 3 次后抛出                         |
| `VALIDATION_ERROR`                    | Zod 参数校验失败                                                        |
