# realTalk 蒸馏项目 · 交接文档（HANDOFF）

> 写于 2026-12-09（Asia/Shanghai），由 Ari（Miller 的 bot）整理。
> 读者：另一个账号下的 bot。它**没有**我们的记忆和聊天记录，只有这份文件、`todo.md`，以及 Miller 机器上的 `~/realtalk-corpus/`。
> **请先读完这份文件再动手。** 里面的数字都从 `~/realtalk-corpus/run_sample/` 下的真实文件核对过；路径都相对于 `~/realtalk-corpus/run_sample/`，除非另写。
> 本文件只含环境变量**名字**，没有任何密钥值。

---

## 0. 一句话现状

- 蒸馏相对"未蒸馏 baseline"效果明确有效（被抓率 85.6% → 52.2%）。
- v3 原创帖流水线在 200 次抽查里 **foolScore 0.69**，已过验收线 0.5；弱项是**引用帖（quote）**（被抓 47.2%）。
- 正在做的是 **quote 专属规则集的小批量迭代**（`per_kind_v1/` r1 → r4）。r1 53% → r2 40% → r3 20%（被抓率，越低越好）；r4 在判卷途中被 Miller 喊停（**hold**），**还没有可用结论**。
- **当前状态：HOLD（2026-12-09 14:44 Miller 说"先hold任务吧"）。** 没有进程在跑。恢复前必须先问 Miller。

---

## 1. 目标与验收

**为什么做：**
- 给 X 账号 **@Miller_coder**（Miller Liu | FDE，做生产级 Coding Agent workflow，作者之一做了 codexwright）做**冷启动增长**。
- 用 realTalk 的"蒸馏"做出**拟人化 X 发帖能力**：把一个真实帖子压成 MasterBrief，再用对应风格重写，让 judge 认不出是 AI。
- 评测数据来自 HF 数据集 **`poseljacob/tweet-human-vs-ai-v5`**（v5 池，只含 original 帖）和我们自己的 niche 语料。

**验收标准：**
- **foolScore = 1 − catch rate ≥ 0.5**。
- 每个 lineup 组有 **5 个候选：1 个 AI + 4 个真人**，judge 要挑出 AI；挑中 = caught。
- **随机水平的被抓率是 20%**（1/5），所以被抓率 ≤ 50% 才算过线；被抓率越接近 20% 越好。
- 每组 **3 次 shuffle**（同一条 AI 文本放不同位置）。完整规模 = 100 个 base × 3 个池（`__heldout` / `__v5` / `__initial`）= 300 组 = **900 次 trial**。
- 对 quote 的内部目标：被抓率 ≤ 40%（在 20 个 heldout quote base 上，配对 sign test 看 13 个配对 base）。

---

## 2. 硬性规定（Miller 的原话优先，必须遵守）

> 原话：**"所有帖子只处理英文。不要发送任何内容，不要动 GPU 或微调，不要采集 codexwright 进展。"**

1. **只处理英文帖。**
2. **绝不发送、发布任何内容**（X、Slack、邮件、微信等一律不发）。
3. **不碰 GPU，不做微调。**
4. **不采集 codexwright 的进展。**
5. **只读采集（Read-only collection）。**
6. **不改 realTalk 源码**（`~/Projects/realTalk/` 下的 `.ts` 等一律不动）；**只写 `~/realtalk-corpus/` 下面**。文档（本文件、`todo.md`）是 Miller 明确要求写进项目目录的例外。
7. **绝不读取或打印 `CATPAW_API_KEY` 的值**，任何其他密钥也不读。脚本里用的是 `CATPAW_API_KEY=placeholder`（路由自己注入鉴权），文档里只写变量名。
8. **不删除任何已有结果；所有 `.bak-*` 备份保留。** 改文件前先备份成 `<name>.bak-YYYYMMDD[-tag]`。
9. **"Do not modify the config again."** 不再改 `~/realtalk-corpus/config.json`（已有 `.bak-20261208`、`.bak-20261208-judgecfg`）。
10. **主 judge（`lineup_*` / `status.json`，停在 200/900）保持停止，留给 Miller 复核。** 原话："Do not restart it afterward — leave it stopped for Miller's review."（详情见 §5.8）
11. **所有类型的生成帖（original / quote / reply）一律不许 @ 任何人。** Miller 原话："这种都属于基本原则啊，我们发帖肯定不会去 at 别人了。" 做法是两道：prompt 里明确禁止 + 生成后用代码过滤（带 @ 的先重写一次，仍有则删 @ 并记日志）。
12. **花大批量调用预算之前先问 Miller**；跑完整 900 之前先跑 200 次摸底。
13. **当前 hold：** 没有 Miller 的明确 go，不要启动任何新一轮。

---

## 3. 运行环境

**在 Miller 的 Mac 上跑**（用户 `miller`，家目录 `/Users/miller`）。不要把语料拷到别的机器上跑：模型路由和账号都在这台 Mac 上。模型调用走 API，不是在 bot 自己的机器上起模型。

| 项目 | 值 |
|---|---|
| 项目仓库 | `~/Projects/realTalk`（pnpm + turbo monorepo，`rt` CLI；有未提交改动，别 reset/clean） |
| 语料/产出目录 | `~/realtalk-corpus/`（**不是项目**，是写入区） |
| 本轮工作区 | `~/realtalk-corpus/run_sample/`（含 `db/realtalk.db` 的 niche 语料库副本，`corpus/`，`briefs_input.json`，`drafts.jsonl`，三份 `profile_niche-*.json`） |
| 模型路由 | `http://127.0.0.1:8790/v1`（本地 OpenAI 兼容网关，catpaw 为主；上游是 catboss `:3425`）。进程在监听；若不在，让 Miller 开 |
| Friday 备援 | `http://127.0.0.1:7878/v1`（mccodex proxy，仅 responses API），路由在 catpaw 不可用时回落。每行结果里记录了 `served_channel / served_model / friday_fallback` |
| 备援映射 | `~/realtalk-corpus/fallback_models.json` |
| writer | `catpaw-cli/gemini-4-neon`，`reasoningEffort: high`，maxTokens 8192 |
| fast（抽 MasterBrief） | `catpaw-ide/deepseek-v4.1-flash-1017` |
| judge | `catpaw-cli/kimi-k3.1-pro`，**effort low，temperature 0.2，reason-first v2 schema，`json_object`**（`judge_config` 标记为 `effort_low_reason_first_v2`） |
| 鉴权 | 路由自带；脚本里 `export CATPAW_API_KEY=placeholder`。**别读真实值** |
| 额度 | Miller 的每日 CatPaw 额度约 100 万 credits；路由还会遇到按小时额度的 429 |

**并发：自适应，从高往低。** 起步 **32**，每 60 秒内 ≥6 次错误（429/5xx/fetch failed）就降一级：**32 → 16 → 8**，降级后暂停 20 秒。Miller 原话："不是说了从高往低来吗"，不要从 8 往上爬。基础设施代码见 `per_kind_v1/_infra_head.mjs.txt`（复制自 `v3_full/v3gen.mjs` 前 95 行），含 Friday 回落和 served 记录。

**每一行都要记录实际服务的模型**（`served_channel`、`served_model`、`friday_fallback`），写在 `results.jsonl` / `texts.jsonl` 里。

**注意：**
- 请求超时要大（脚本里 `requestTimeoutMs: 600000`）。
- 单行 `fetch failed` 是瞬时错误，会自动重试，不一定是 429。
- 调 `rt` CLI 必须带 `--config ~/realtalk-corpus/config.json`（代码实际读 `~/.realtalk/config.json`，README 里写的路径不对）。但我们这批实验大多不走 `rt`，走自己的 `.mjs` 脚本直接 import `@realtalk/engine`。

---

## 4. 流水线（distillation pipeline）

对每个 base（一条真人帖，作者 A、类型 kind）：

1. **fast 模型**从这条真帖抽出 **MasterBrief**（thesis、targetAudience、keyEvidence、stance、constraints、concreteFacts、primaryQuotes…）。
2. **writer** 生成 **3 个 variant**（temp 0.7 / 0.8 / 0.9）。输入：MasterBrief + 按类型区分的 **StyleProfile**（`profile_niche-original.json` / `profile_niche-quote.json` / `profile_niche-reply.json`）+ **4 条同类型 exemplar**（不会是目标作者自己的）+ X 渠道规则（纯文本，280 字符，hashtag 0–2，一长串反 AI 套话规则）+ **长度 0.7–1.3× 原帖词数**。
3. **一轮 critic / revise**（`runCriticRevisionLoop`，maxRevisions 1，用 writer 模型）。状态 PASS / REVISED / SKIP。
4. 纯代码检查 → 不过就针对性 **span rewrite**；然后确定性选 variant（违规最少 → critic PASS<REVISED<SKIP → 词数最贴近 → 序号小）。
5. **judge**：5 个候选（1 AI + 4 真人）打乱，`buildLineupJudgeSystem({slotCount:5, register:'editorial'})`，schema 重排为 reason 在前、pickedIndex 在后。候选先过 `normalizeForLineup`。

**三类帖子已经是各自独立蒸馏**（不要再说"还没分"）：`niche-original`、`niche-quote`、`niche-reply` 三个 style，各有 profile 和同类 exemplar（800/800 个 exemplar 槽都是同类）。"xq" 指 X quote 帖。

**数据供给（niche 语料，不与 lineup 人类泄漏）：** original **476** / quote **59** / reply **34** 篇（另有 11 条 ≤6 词的短 reply 只能当 exemplar）。**HF v5 池只含 original。** quote/reply 供给很薄，所以对 quote/reply 的杠杆是**规则集**，不是重新蒸馏 profile（见 `per_kind_plan/plan.md`）。

---

## 5. 结果历史（全部由文件核对）

被抓率 = judge 挑中 AI 的比例；越低越好；随机 20%。

### 5.1 baseline_sample —— 蒸馏 vs 未蒸馏（ARI-10，30 组 / 90 trial）
- 路径：`baseline_sample/`（`bl.mjs`、`sample_groups.json`、`baseline_texts.jsonl`、`baseline_results.jsonl`、`analysis.json`、`summary.md`）。
- **baseline 85.6%（77/90）被抓，distilled 52.2%（47/90），差 −33.3pp，McNemar exact p = 1.4e-6。** 蒸馏有效，但仍有约一半被抓。
- 分类型（baseline vs distilled）：original 88.9 vs 69.4（p=0.119，不显著），quote 86.1 vs 61.1（p=0.012），reply 77.8 vs 0（只有 6 组，n 很小）。group-level sign test：30 组里蒸馏更低 15、更高 3、持平 12，p=0.0075。

### 5.2 original_v2 —— 看似大胜，其实是照抄原帖（假胜利）
- 路径：`original_v2/`（`ov2.mjs`、`v2_prompt_copies.json`、`ov2_results.jsonl` 270 行、`summary.md`）。
- 总体被抓率：baseline 73.3% / old 53.3% / **v2 32.2%**。
- **但收益全来自 opencode 一个作者（v2 被抓 1/39 = 2.6%）**，原因是 v2 有 **4 条文本与原帖逐字相同**，即直接抄了原帖。同时 zachlloydtweets 变差：27.8% → 58.3%（v2 让文本变成长段大写的说明文，盖过了 profile 里的小写压缩口吻）。
- 结论：v2 的胜利不可信，不能当成果。

### 5.3 original_v3 —— 修掉抄袭和 zach 退步
- 路径：`original_v3/`（`ov3.mjs`、`v3_prompt_copies.json`、`v3_results.jsonl`、`summary.md`、`run_all.sh`）。
- **v3 被抓 38.9%**（baseline 73.3 / old 53.3 / v2 32.2）。
- group-level sign test：v3 vs baseline p=0.012（显著好）；v3 vs old 11:4（p=0.12，不显著）；v3 vs v2 无差别。
- 修好了：zachlloyd 58.3% → 36.1%；原帖逐字抄袭 4 条 → 0 条（4-gram overlap 均值 0.42 → 0.025）。代价：opencode 回到 38.5%（旧 79.5%）。

### 5.4 v3_full —— 200 次抽查（v3 lineup，100 base）
- 路径：`v3_full/`（`v3gen.mjs`、`lineup_input_v3.json`（300 组/900 trial）、`plan_200.json`、`judge200.mjs`、`run_judge.sh`、`v3full_results.jsonl`、`analysis.json`、`summary.md`）。
- **200 trial：被抓 31.0% [25.0, 37.7]，foolScore 0.690 [0.623, 0.750]**（对比旧 lineup 主跑 200 行：0.520 [0.451, 0.588]）。按 900 组成重加权：0.744。
- **按类型被抓率：original 30.5%（n=128）、reply 16.7%（n=36）、quote 47.2%（n=36，foolScore 0.528，CI 跨 0.5）。**
- 全部由 catpaw 服务，0 次 Friday 回落；并发 32 → 16（11:40 因 6 次瞬时 fetch failed）。
- 注意：该 lineup 里 reply/quote 还是旧文本（仍有 @），只有 original 用了 v3。

### 5.5 per_kind_plan —— 只读分析（0 次调用）
- 路径：`per_kind_plan/plan.md`（22 KB，脚本 `01_inventory.py … 08_rule_check.py`）。
- 要点：
  - quote 被抓的原因：AI 引用帖写成"自成一体的小公告"，太长（>1.5× 原评论 → 22/24 被抓）、复述被引帖（3-gram containment ≥0.3 → 17/18 被抓）、85% 以句号结尾、87.5% 两段。**用代码算违规数能预测被抓：0 违规 20%、1 → 36%、2 → 75%、3+ → 100%。**
  - reply 14% 被抓低于随机，但只有 9 个 base 被判过、judge 看不到 thread；16/90 条 AI reply 凭空带 @handle。
  - 建议：quote 写专属规则集（类似 v3 原创）；reply 基本不改生成，只加代码检查并限制 exemplar 复用（上限 8，原有一条被 28 个 brief 共用）；修测量方法。预计共约 580 次调用，分 phase 0–3。

### 5.6 per_kind_v1 —— quote 规则小批量迭代（本阶段重点）
- 路径：`per_kind_v1/`。每轮目录 `rN/`，含 `round.json`、`rules.json`、`prompt_copies.json`、`texts.jsonl`、`lineup.json`、`results.jsonl`、`raw.jsonl`、`metrics.json`、`summary.md`、日志。
- **train 集上的 quote base**，judge 用 peer lineup（4 个真人来自 niche-quote 的 profile-heldout 13 篇，排除 base 本身及其 exemplar，种子 20261209+轮次），3 次 shuffle。

| 轮次 | 规则 | base | 被抓 | 备注 |
|---|---|---|---|---|
| r1 | quote_v1 | cognition（品牌）、claudeai（品牌）、thsottiaux、theo、badlogicgames | **8/15 = 53%** [30,75] | 个人号 badlogicgames、theo 0/3；claudeai 3/3、cognition 2/3 被说像官方公告；thsottiaux 3/3（编造亲身经验、两段、口号式预测） |
| r2 | quote_v2 | code（品牌）、antigravity（品牌）、svpino、adhidesign、thorstenball | **6/15 = 40%** [20,64] | code 3/3、antigravity 2/3；**品牌对照**（真人原帖放进 AI 位）：code 3/3、antigravity 0/3，合计 3/6。r1+r2 合并 14/30 = 47% |
| r3 | quote_v3 | thsottiaux、thdxr、theo、svpino、thorstenball（无品牌号） | **3/15 = 20%** [7,45] | 只有 svpino 3/3（写成一句抽象卖点，像 SaaS 文案）；其余 0/3 |
| r4 | quote_v4 | thsottiaux、thdxr、mitchellh、rauchg | **未完成（见下）** | 被 hold 中断 |

- **合并 r1+r2+r3 新规则：17/45 = 38% [25,52]；去掉品牌号（post-hoc）：7/33 = 21% [11,38]。**（`r3/pooled.json` 只记录了 `{"r1":"8/15","r2":"6/15","r3":"3/15"}`。）
- **规则演进（`rN/rules.json`）：**
  - **quote_v1**：评论放在被引帖上方，不要总结/复述/解释被引帖；被引帖独有事实最多提一次；长度上限 ≤1.25× 原评论（+3 词 slack）；默认一段；句号/小写按 exemplar 的 allowance；不许品牌腔（无 hype、CTA、收尾口号）；**无 @**；用自己的话改写不抄句子。
  - **quote_v2**：+ 不编造亲身经验/内部人口吻（"From what I've seen"、"I've tested"）；不许结尾预测/口号/payoff；最多 2 个事实；一段（除非原评论本身两段）；critic 增加 (h)。
  - **quote_v3**：+ 第二句不许重复解释第一句；不用泛泛的 "you"；优先写原帖里一个具体细节；新增代码检查 `generic_you`、`explaining_second_sentence`、`self_restatement`；critic 增加 (i)。
  - **quote_v4**：+ `benefit` 检查：产品类原帖不许只写一句抽象卖点（正则见 `benefit_regex.txt`）。
- **reply 轨道（r3/reply）**：规则 reply_v1，exemplar 复用上限 8（10 个 slot 被替换，见 `r3/reply/exemplars_override.json`、`exemplar_cap_log.json`）。base：svpino、thdxr、mitchellh。**代码检查 3/3 全过**（旧流程同 base 3/9 干净，6/9 带 @），@ 过滤器 0 次触发；**没有 judge**（预算裁到 0）。
- **@ 审计（改动前）**：任何 writer/critic/span prompt 都没有 @ 禁令，而且 niche-original/quote 的 profile 还在教模型 @；lineup 终稿 @ 数 original 4/70、quote 7/40、reply 16/90。新规则下 r1–r3 的 AI 稿 @ 数为 0。
- **调用量：** r1 ≈ 64；r2 ≈ 74；r3 = 90（quote 71 + reply 19，**超出预算约 60**）。全部 catpaw，0 次 Friday，无并发降级（r1–r3）。

### 5.7 r4 —— 被 Miller 的 hold 中断（2026-12-09 14:44）
- 路径：`per_kind_v1/r4/quote/`（`round.json`、`rules.json`（quote_v4）、`prompt_copies.json`、`texts.jsonl` 4 行、`lineup.json`、`metrics.json`、`results.jsonl` **2 行**、`raw.jsonl` 48 行、`gen.log`、`judge.log`）。
- **生成已完成**：4 个 base 全部 `gen ok`，代码违规 0，ratio 分别：thsottiaux 1.07、thdxr 0.66、mitchellh 0.50、rauchg 0.43。
- **判卷只完成 12 次中的 2 次，且两次都被抓（caught=true），served by catpaw/kimi-k3.1-pro，0 次 Friday：**
  - thdxr（`2129595477108940925`）shuffle 0 被抓：judge 说"通用、工整的对营销人员的判词，setup+punchline，其他真人更突兀、有口语"。
  - thsottiaux（`2128180097371021400`）shuffle 2 被抓：judge 说"hedged 评价、低信息量（'a pretty interesting shift'、'under a real stress test'），不像此作者的断言式口吻"。
- **2 次样本不足以下结论。** 只能说：已判的 2 个 base 都有明确的 tell。mitchellh、rauchg 两个 base 一次都没判。本次整理没有重跑任何东西。
- 中止方式：停止后后台没有在跑的进程，Mac 上残留的判卷进程已被手动结束；生成的文本和部分判卷结果一个没删。

### 5.8 主 judge（main run，保持停止）
- `lineup_results.jsonl` 216 行（200 行是新配置 `effort_low_reason_first_v2`，另 16 行旧 high/v1 配置，保留但忽略）；`lineup_raw.jsonl` 53 行；`calls.jsonl` 4506 行；`status.json`：`state: stopped`，200/900，`stop_reason: stopped manually at 200/900 (stop_at_200.sh, 08:36 CST)`。
- 这 200 行是用**旧草稿**判的，被抓 48.0%，foolScore 0.520；Ari 建议**不要继续这个 run**。它留给 Miller 复核，别重启（`run_lineup_v2.sh` 看到 status stopped 不会复活，但别手动启动 `drive.mjs lineup`）。
- 与之相关的例行任务已暂停，别恢复。

---

## 6. 每一轮怎么跑（脚本对照表）

所有脚本在 `per_kind_v1/`，先 `cd ~/realtalk-corpus/run_sample/per_kind_v1`，环境变量 `CATPAW_API_KEY=placeholder`（脚本里已经写了，不要换成真实值）。

| 轮次 | 生成/判卷脚本 | 包装脚本 | 代码指标（0 次模型调用） |
|---|---|---|---|
| r1 | `qround.mjs` | `./run_round.sh r1 gen` / `./run_round.sh r1 judge` | `python3 metrics.py r1`（`--old` 看旧流程） |
| r2 | `qround2.mjs` | `./run_round2.sh r2 gen\|judge` | `python3 metrics.py r2` |
| r3 | `qround3.mjs` | `./run_round3.sh r3/quote gen\|judge\|dryprompt`；`./run_round3.sh r3/reply gen\|dryprompt` | `python3 metrics3.py r3/quote`；`python3 metrics3.py r3/reply` |
| r4 | `qround4.mjs` | `./run_round4.sh r4/quote gen\|judge\|dryprompt` | `python3 metrics4.py r4/quote` |

- 每个脚本由环境变量 `ROUND=rN`（或 `r3/quote`）指定轮次目录，**只写入该目录**；读 `rN/round.json`（bases、max_judge_trials）和 `rN/rules.json`。
- 子命令：`dryprompt`（只拼 prompt 存到 `prompt_copies.json`，**0 次调用**，先跑这个检查）、`gen`（生成+critic+span+代码选稿，写 `texts.jsonl`）、`judge`（读 `lineup.json` 判卷，写 `results.jsonl` / `raw.jsonl`；**可断点续跑**，按 `group_id#shuffle` 跳过已完成；**超过 `max_judge_trials` 会直接报错**）。
- `build_lineup.py rN`：为一轮的 bases 生成 `lineup.json`（4 个同类型真人 + 3 个 shuffle，确定性种子）。
- `reply_audit.py`：回复的零调用审计；`overlap.py`：和原帖的重合度表（`overlap_table.json`）。
- 日志：`rN/gen.log`、`rN/judge.log`，末尾 `ALL_DONE gen|judge`。`concurrency.jsonl` 记录降级事件。
- 其他早期流水线：`original_v3/run_all.sh`（原创 v3：`ov3.mjs gen_v3` 然后 `ov3.mjs judge`）、`v3_full/run_judge.sh`（`judge200.mjs judge`）。
- **新一轮的做法：** 新建 `rN+1/` 目录写 `round.json`（bases、`max_judge_trials`、`split: train`）和 `rules.json`；用**新的、没用过的 train base**；先 `dryprompt` 与 `metrics` 再 `gen`，最后 `judge`。用之前先拷一份新脚本 `qroundN+1.mjs`，不要直接改旧脚本（旧轮次要可复现）。

---

## 7. 已知风险与解释口径

1. **对单一 judge 过拟合**：规则是对着 kimi-k3.1-pro 一路调的，被抓率下降可能只是摸透了 kimi 的偏好，不等于更像人。需要第二个 judge 交叉验证（§8）。
2. **样本很小**：每轮只有 15 次 trial（5 个 base × 3 shuffle），而 shuffle 共享同一条文本，有效样本约是 base 数。r1→r3 的 53% → 20% 含大量噪声，Wilson CI 很宽（r3：[7,45]）。**主统计用 group-level sign test，不要把 trial 当独立。**
3. **作者重复**：同一作者在多轮出现（post id 都不同，但作者相同）：thsottiaux（r1、r3、r4）、theo（r1、r3）、svpino（r2、r3）、thorstenball（r2、r3）、thdxr（r3、r4）。train 集作者多样性不足。
4. **品牌号剔除是看过结果之后才决定的（post-hoc）**：38% → 21% 的合并数字对此敏感，只能当参考，不能当验收数。
5. **paraphrase-of-source 混杂**：有几条过关稿子与原帖贴得很近，分数里可能掺着"改写原帖"的成分（`overlap.py` / `overlap_table.json` 在量这个）。v2 的教训是抄原帖会虚高。
6. **品牌号即便"真人原帖当 AI"也会被抓**：r2 品牌对照 code 3/3（真人写的 code 原帖放进 AI 位置也 3/3 被抓），因为 lineup 的 4 个真人是个人号，品牌腔本身突出。所以品牌 base 的被抓率不完全反映稿子质量，要单独看或单独做对照。
7. **train base 不是盲的**：规则是看过这些 base 的失败样本后写的，所以 train 结果偏乐观；只有 20 个 heldout quote base 是没参与调规则的。
8. **reply 判卷缺位**：只有 9 个 base 被判过、judge 看不到 thread；reply 的 "14% 被抓" 一半是测量假象。
9. **其他**：OpenAIDevs 的品牌口吻是长期弱点；reply exemplar 复用度高（上限 8 已加）。

---

## 8. 下一步（**都要等 Miller 点头，当前 hold**）

按建议顺序：

1. **收尾或重做 r4**：先问 Miller 要续跑判卷（剩 10 次 trial，调用很少）还是用 quote_v4 换新 base 重跑。不要用已判的那 2 次当结论。
2. **冻结规则**：选定一版 quote 规则（目前是 quote_v3/v4），写入一个固定文件，之后不再改。
3. **在 20 个 heldout quote base 上只跑一次**（约 330 次调用），跑完不再改规则，结果是多少报多少。目标被抓率 ≤40%，用 13 个配对 base 的 sign test 与旧流程比。
4. **第二个 judge 交叉判卷**（约 100 次调用）：换一个不同家族的 judge 模型再判，两个都降才算数。
5. **真人误报测试**：把代码检查跑在**真人帖**上，看会不会把真人也判成违规。如果真人也大面积违规，说明规则太宽。（约 0 次模型调用。）
6. **reply 补充判卷**：更多 reply base（约 160 次调用，不需要生成）；只用同类型真人；加"真人放 AI 位"的对照。
7. **只有在 quote 修好之后**，才跑**完整 900 次 v3 lineup**（`v3_full/lineup_input_v3.json` 已建好、不需要再生成），而且**先跑 200 次摸底**。可复用主 run 中 reply/quote 的旧判卷里文本没变的那部分。
8. 可选：把 quote 规则并回完整流水线；若 phase 2 不达标，再把重建 quote profile 当消融实验（约 5 次 profile 调用 + 约 300 次）。

---

## 9. 与 Miller 的协作习惯

- **用简体中文回复**，技术名词保留英文。
- **小批量测、持续迭代**：每轮只跑几个 base，看指标和被抓样本，改规则再跑下一轮，稳定了才上 heldout。每轮跑完**简短汇报**。
- **并发从高往低**（32 → 16 → 8）。
- **结论直接写在聊天消息里，不要附 report `.md` 文件**（Miller 原话："以后不用发这个"）。可以在 Mac 上落盘 `summary.md`，但不要把文件当附件发给他。
- **任何完整规模运行之前先跑 200 次摸底。**
- **大调用预算之前先问**（r3 用了 90 次，超过 ~60 的预算，Miller 对"预算"在意，下次要守住）。
- Miller 会纠正过时的状态判断，例如机器"离线"。看到 "Sent from machine daa36cfd-156c-410b-959d-896aab155475" 就说明 Mac 在线。
- Miller 关注过拟合问题（他问过"当前的迭代思路不会过拟合是吧"）：回答要诚实，不打包票，并提出防线。
- 不要给两个语音通话（`voice:call-4f6066fb…`、`voice:call-848cf5b7…`，都已结束）发任何东西。通话期间的偏好：除非被要求，不要往聊天里发消息。

---

## 10. 记忆（建议新 bot 保存的持久事实）

1. **用户**：Miller Sina，X 账号 Miller Liu | FDE（@Miller_coder），做生产级 Coding Agent workflow，做过 codexwright（Codex SDK 的 workflow builder）。用**简体中文**沟通，时区 **Asia/Shanghai（UTC+8）**。
2. **他的本地环境**：Mac 上装有 Orca 和 T3 Code，希望 bot 连上它们去控制 Codex、dsh、OpenCode、Antigravity。Mac 的 machineId 是 `daa36cfd-156c-410b-959d-896aab155475`（新账号下的 id 可能不同，需要重新注册；"系统偶尔误报离线"不可信，看消息头）。
3. **项目**：X 冷启动增长 + realTalk 拟人化发帖蒸馏；项目目录 `~/Projects/realTalk`，产出目录 `~/realtalk-corpus/`。验收 foolScore ≥ 0.5。
4. **行为偏好**：不要附 report `.md`，结论放消息里；小批量迭代；并发 32→16→8 从高往低；先 200 次摸底再全量；大预算前先问。
5. **绝对禁令**：不发送任何内容、不动 GPU/微调、不采集 codexwright 进展、只处理英文帖、不改 realTalk 源码、不读 `CATPAW_API_KEY`、生成的帖子绝不 @ 任何人、不删旧结果、不改 config、主 judge 保持停止。
6. **项目状态**：见本文件 §0 和 §5；当前处于 Miller 的 hold，r4 判卷被中断。

---

## 11. 给新 bot 的第一条消息（可直接粘贴）

> 你好。你要接手 Miller Sina（X @Miller_coder）的 realTalk 蒸馏项目。你没有我们之前的记忆和聊天记录，**请先完整读 `~/Projects/realTalk/HANDOFF.md`，再读同目录的 `todo.md`**，不要凭印象动手。所有产出和实验文件都在 Miller 的 Mac 上的 `~/realtalk-corpus/run_sample/`，请连接这台 Mac 去读写（不要把语料拷到别处运行）。
> 严格遵守 HANDOFF §2 的硬性规定：只处理英文帖；不发送任何内容；不动 GPU/微调；不采集 codexwright 进展；不改 realTalk 源码，只写 `~/realtalk-corpus/`；不读或打印 `CATPAW_API_KEY`；不删旧结果；不改 config；主 judge 保持停止；生成的帖子绝不 @ 任何人。用简体中文回复，结论放消息里，不要附 `.md`。
> 当前状态是 **HOLD**（Miller 在 2026-12-09 14:44 说"先 hold 任务吧"），`per_kind_v1/r4/quote/` 里有被中断的 r4（生成已完成，判卷只完成 2/12）。**先用中文向 Miller 汇报你读完了、并问他：是否续跑 r4，还是按 HANDOFF §8 冻结规则、跑 20 个 heldout quote base；等他明确同意再启动任何调用。** 从 HANDOFF §8 的第 1 条开始，每次只跑小批量，并发从 32 往下降，每行记录实际服务的模型。

---

## 12. 文件地图（速查）

```
~/Projects/realTalk/            项目（别改源码）；HANDOFF.md、todo.md 在这里
~/realtalk-corpus/
  config.json (+ .bak-*)       writer/fast/judge 配置（不要再改）
  fallback_models.json         Friday 备援映射
  status.json                  主 judge 状态（stopped 200/900）
  run_sample/
    briefs_input.json          200 条真实帖 brief（train/heldout，含 4 个 exemplar）
    drafts.jsonl               旧流程的草稿
    profile_niche-{original,quote,reply}.json
    lineup_input.json          旧 lineup（100 base × 3 池 × 3 shuffle）
    lineup_results.jsonl / lineup_raw.jsonl / calls.jsonl / drive.mjs  主 judge（停止）
    baseline_sample/ original_v2/ original_v3/ v3_full/   各阶段实验
    per_kind_plan/plan.md      只读分析与分 phase 计划
    per_kind_v1/               quote/reply 小批量迭代 r1–r4（本阶段）
```
