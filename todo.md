# realTalk · todo.md

> 创建于 2026-12-09（Asia/Shanghai）。此前项目里**没有** todo.md（已在 `~/` 下搜索确认），所以这是新建的，没有旧文件可备份。
> 项目历史文档在 `docs/`（架构 `00–10`、`distill-mvp-*.md`、`update-plan.md`）；其中 `docs/distill-mvp-handoff.md` 是 2026-12-06 的**已归档历史快照**，不要按它操作。
> **完整的任务背景、硬性规定、环境、结果历史、风险、下一步、协作习惯、记忆和给新 bot 的第一条消息都在 [`HANDOFF.md`](./HANDOFF.md)。新 bot 先读它。**

## 当前状态：S3_DONE_WAITING_GO（2026-12-10 15:23，S3 200 次摸底双裁判已过线，等 Miller 决定是否进 S4 900）

没有 Miller 的明确同意，不要启动 S4 900 或修改 realTalk 源码。

## 一眼看懂

- 目标：@Miller_coder X 冷启动 + realTalk 拟人化发帖；验收 foolScore = 1 − 被抓率 ≥ 0.5（5 选 1，随机 20%）。
- 已证明：蒸馏有效（baseline 被抓 85.6% → distilled 52.2%）；v3 900 次（Kimi 判卷）24.0%（original 40.3%，quote 33.3%，reply 7.2%）。
- **S2（v6.1 original 15 base）**：三裁判全过关（Hydrogen `6.7%` / Kimi `13.3%` / GPT `17.8%`）。
- **S3（200 次摸底，45 base 全量重生成）**：双独立裁判全过线——`个人/kimi-k3.1-pro` **`21.0%`**（foolScore **0.790**，`original` `30.5% → 18.0%`, `p=0.007`）；`friday/gpt-6.1-sol` **`36.5%`**（foolScore **0.635**）。
- 禁令摘要：只英文；不发送任何内容；不动 GPU/微调；不采集 codexwright；不改源码，只写 `~/realtalk-corpus/`；不读 `CATPAW_API_KEY`；不删结果；不改 config；主 judge 保持停止；生成帖绝不 @ 任何人；catpaw-ide 渠道严格禁用。

## 模型配置（2026-12-10 更新）

- writer：`catpaw-cli/gemini-4-neon`，reasoning effort **high**（定死）；CatPaw 日额度耗尽时经 Miller 同意可走 `friday/gemini-4-neon`（`127.0.0.1:7878/v1/responses`）。
- judge：并行、effort **low**。
  - `catpaw-cli/gemini-4-hydrogen`（主裁判）
  - `catpaw-cli/kimi-k3.1-pro`；首位 backup 为 **`个人/kimi-k3.1-pro`**（`127.0.0.1:8790/v1/responses`，需 `Accept: text/event-stream` + `stream: true`，有个人 appid 每分钟 RPM 限制需节流，带 `512` 粒度 prefix cache），次位 backup 为 `friday/kimi-k3.1-pro`（`127.0.0.1:7878`）。
  - `friday/gpt-6.1-sol`（Friday `127.0.0.1:7878`，必须用全名，裸名 `gpt-6.1-sol` 会被映射成 glm-5.3-flash，每次核对返回模型）。
- MiniMax-M4 **不再作为 judge**；DeepSeek V4.1 Flash 只在禁用的 catpaw-ide 上，不用。

## 2026-12-10 已完成

- [x] stage-1 r6 quote 小批量（5 base / 15 trial，`run_sample/per_kind_v1/stage1_r6/`）：MiniMax 0/15，Hydrogen 2/10，GPT 3/15；quote train 池已耗尽（后查明 `corpus/` 尚有 21 条未用非 heldout quote）。
- [x] 900 次 v3 lineup 判卷完成：`run_sample/v3q_full/v3q_results.jsonl`（每条含 reason + tells）。
- [x] Kimi 反馈系统梳理（Hydrogen high）：`run_sample/per_kind_v1/feedback_synth_v3q/final_notes_zh.md`。14 类破绽，前四：多段起承转合模板（99 被抓行）、抽象黑话（79）、营销话术（74）、短帖句末句号（73）。
- [x] v6 三层 A/B vs v5：`run_sample/per_kind_v1/v6/`（9 base / 27 trial/裁判）。方向对但不显著，检查只命中 4/54。
- [x] **S0 v6.1 离线回放与规则升级**：修短帖句末句号漏检（放开多段与 120 字符限制）、禁单段原帖拆两段、禁三项牛津逗号排比、禁抽象黑话与空洞共识、清洗素材包 specifics 并强制实体锚定 + 禁同一实体短帖重复 ≥3 次。
- [x] **S1 + S2（`v6_1` vs `v5`，15 个独立个人号 `original` base × 3 shuffle = 45 trial/臂/裁判）**：`run_sample/per_kind_v1/v6_1/`（`metrics_v61.json`）：
  - Hydrogen：`8/45 (17.8%)` → **`3/45 (6.7%)`**，foolScore **0.933**（配对 3 好 0 差 12 平）
  - Kimi：`14/45 (31.1%)` → **`6/45 (13.3%)`**，foolScore **0.867**（配对 7 好 1 差 7 平，`sign_p=0.0703`）
  - GPT-6.1-sol：`18/45 (40.0%)` → **`8/45 (17.8%)`**，foolScore **0.822**（配对 6 好 0 差 9 平，`sign_p=0.0312`）
  - 4-gram 重合均值 0.056（低于 v5 的 0.061），0 违规 / 0 `@`。
- [x] **S3 200 次摸底（45 个唯一 base 全量重生成：`27 original + 9 quote + 9 reply`）**：`run_sample/per_kind_v1/s3_probe/`（`metrics_s3.json`）：
  - 生成：`friday/gemini-4-neon (high)`（前置 `StyleProfile` 静态前缀），45/45 全部 `ok`，0 违规 / 0 `@`。
  - `个人/kimi-k3.1-pro`：**`42/200 = 21.0%`** `[0.159, 0.272]`，foolScore **0.790**（`original` `18.0%`, `quote` `27.8%`, `reply` `25.0%`；缓存命中 `59,646 / 126,658 = 47.1%`）；同批对比 v3 基线 `57/200 (28.5%)`，McNemar `p=0.0489`（`original` `30.5% → 18.0%`, `p=0.0070`）。
  - `friday/gpt-6.1-sol`：**`73/200 = 36.5%`** `[0.301, 0.434]`，foolScore **0.635**（`original` `35.9%`, `quote` `33.3%`, `reply` `41.7%`）。

## TODO（等 Miller 的 go）

- [ ] （可选）S3 补跑 `friday/gemini-4-hydrogen`（或 `catpaw-cli/gemini-4-hydrogen`）判卷（200 trials，约 0.37M tokens）。
- [ ] S4 900：S3 已过关，待 Miller 再次明确同意后启动。约 4–9M tokens。
- [ ] S4 通过后才考虑将 `v6.1` + `quote_v4` 规则及素材锚定机制并回 `realTalk` 正式源码流程。

## 待 Miller 决定的遗留项

- 主 judge（`run_sample/status.json` 停在 200/900，旧草稿）：保持停止。
- keepawake 遗留物（ARI-6）：未经同意不要删。
- Mac 电源：已按授权设 `pmset -c sleep 0`（接电源不睡眠）。
