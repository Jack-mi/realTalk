# realTalk · todo.md

> 创建于 2026-12-09（Asia/Shanghai）。此前项目里**没有** todo.md（已在 `~/` 下搜索确认），所以这是新建的，没有旧文件可备份。
> 项目历史文档在 `docs/`（架构 `00–10`、`distill-mvp-*.md`、`update-plan.md`）；其中 `docs/distill-mvp-handoff.md` 是 2026-12-06 的**已归档历史快照**，不要按它操作。
> **完整的任务背景、硬性规定、环境、结果历史、风险、下一步、协作习惯、记忆和给新 bot 的第一条消息都在 [`HANDOFF.md`](./HANDOFF.md)。新 bot 先读它。**

## 当前状态：V7_R2_COMPLETE（2026-12-13：R2 全量完成并冻结；Dev 门禁仍未过，reply 0/4 是唯一阻塞项）

- 工作分支：`v7-general-human`，底座 `v6.1-merge @ 08cc6b0`；不合入 `v6.2` 单帖补丁。
- Phase 1 已完成：`~/realtalk-corpus/v7_corpus/` 共 1,968 条，original/quote/reply 分别 1,011/450/507；作者与上下文隔离断言通过，Locked Blind Test 未读取单帖。
- Phase 2/3 主体代码已写入 core/engine/CLI：通用 Profile、内聚检索、无跨作者 grounding、通用检查、目标长度排序、上下文可见 lineup、多裁判统计与完整性门禁。
- 离线验证已通过（最新记录 2026-12-12 11:35）：build/typecheck、13 个测试文件 **92 tests**（core 46 / engine 42 / cli 2 / optimizer 1 / preference-export 1）、17 个改动 TS 文件 Biome 全通过；`06_offline_prompt_audit.mjs` 另对 90 个 Dev brief、27 次 writer/critic/span 提示词做 0 模型调用审计，0 违规。最终冻结后仍需重跑全门禁。
- 纯 CatPaw Neon（high）生成已完成 `dev/v7_r1_catpaw_full` 90/90 与 route-matched 未蒸馏 `dev/baseline_catpaw` 90/90；所有 v7 草稿的 writer/critic/span 均为 `catpaw-cli/gemini-4-neon`。
- **R0（Dev 首轮）已全量完成**：v7 与 baseline 均 `1260/1260` trials，4 裁判 × 4 家族各 `315/315`，0 报错；两组用同一 105 组 lineup（90 正式 + 15 校准）与同一人类干扰项，可直接配对。报告：`~/realtalk-corpus/v7_runs/final_report_dev_complete.md`、`dev/v7_r1_catpaw_full/report.json`、`dev/baseline_catpaw/report.json`。
- **R0 最终指标**：v7 macro foolScore **60.37%** vs 未蒸馏 baseline **24.26%**（+36.11pp）；最严裁判 GPT **44.44%**；多数投票（≥3/4 裁判抓出）foolScore **67.78%**；四个裁判配对 McNemar 全部显著。按 kind 达到 foolScore ≥ 0.65 的裁判数：**original 3/4、quote 1/4、reply 0/4 → Dev 门禁未通过，reply 最弱**；最严裁判 44.44% 也低于 60% 下界。
- R0 安全项全过：4-gram 重合均值 0.0263（线 <0.08）、高重合 0 条、`@`-mention 0、anti-slop 0%、终检 0%（baseline 反而 1 条高重合 + 16.7% slop）。
- 校准组（真人放进 AI 槽）宏平均误抓 **13.89%**，落在 12%–28% 区间；Kimi 单独仅 **4.44%**，偏松，其 65.6% 需打折看。
- 失败聚类（`dev/v7_r1_catpaw_full/failure_clusters_complete.json`）：48/90 base 被 ≥2 裁判抓出，9 个跨作者系统性主题——语法标点过于工整、起承转合+总结收尾、对称排比、空泛抽象、复述原帖、缺具体锚定、客服礼貌口吻、人设语气不自然、过长（仅 14 条）。第一轮通用 v7.1 提示词迭代（非单帖黑名单）已据此完成。
- `dev/v7_r2_catpaw`（v7.1 第一轮迭代）已生成 35/90，剩余 55 个 base；草稿保留。续跑脚本自动跳过已有草稿（`cached=35`），该目录没有 `quota_blocks.jsonl`，无需 `--retry-quota-blocked`。
- **预算审计已完成（离线只读）**：`~/realtalk-corpus/v7_runs/budget_audit_20261212.md` / `.json`，脚本 `scripts/10_budget_audit.mjs`（只读 `catboss-safe usage --csv`，不调用 quota）。要点：今日 CatPaw 成功调用合计 **$122.84**（node 脚本 $94.51 + 其他 agent $28.33）；R1 单条 v7 草稿 **$0.1441**；R2 窗口实花 $17.42，其中 **$12.37 是中断时 55 条在途 base 的沉没成本**；含盲测配对 baseline 后，剩余全部工作外推约 **$126.55 CatPaw ≈ 90 万 credits（假设 7.1 RMB/USD）/ 103 万 credits（隐含 8.14 RMB/USD）**——隐含汇率下已略超单日 100 万额度，**盲测应单独排一天**，不要和 R2/辅轨串跑。
- **盲测必须跑配对 baseline**：`evaluateV7Acceptance` 的 `baselineSignificance` 是在 Blind 报告上判定的（每个裁判 McNemar p < 0.01 且 foolScore 高于 baseline），所以盲测要 v7 120 条 + 未蒸馏 baseline 120 条、每裁判 360 + 360 trial，且两者用同一 lineups。
- **Lineup 预检与配对陷阱**：`03_generate_and_eval.mjs --lineups-only` 只构造/重绑 lineups 并写 `lineups.json`，在任何裁判调用前退出（已在完成的 Dev arm 上验证：105 组 = 90 评测 + 15 校准，0 模型调用）。`buildGeneralHumanLineups` 对固定 items/pool/seed 是确定性的，但**重新构建不会复现冻结的 Dev 模板**（该模板来自另一 arm 的草稿再重绑），所以 R2 配对评测必须带 `--fixed-lineups-file dev/v7_r1_catpaw_full/lineups.json`，否则与 baseline 的配对 McNemar 会失效。`scripts/11_blind_lineup_feasibility.mjs`（0 模型调用，只输出聚合计数）已验证盲测 40/类 可行：120 评测组 + 18 校准组，每组 4 个不同作者干扰项。
- **盲测操作手册已写好**（`docs/v7-general-human-pipeline.md` 的「Locked Blind Test playbook」）：arm 命名必须对齐 `07_final_report.mjs` 默认值——盲测 v7 叫 `v7_final`、盲测 baseline 叫 `baseline_final`、Dev 治疗臂 `v7_r2_catpaw`、同作者 `v7_final` / `v61_ref`。顺序要点：先 v7 生成 + `--lineups-only` 预检 → baseline 用 `--fixed-lineups-file` 复用 v7 lineups → v7 评测带 `--baseline-trials`（若 v7 先评测完，可用 `08_rebuild_report.mjs` 离线补配对，0 模型调用）。`MultiJudgeRunner` 按 `judgeId::groupId::shuffleIndex` 断点续跑，重跑只补缺失 key。
- **验收门禁单测已补齐**：`packages/engine/test/shortpost-v7-general.test.ts` 新增逐条门禁测试（盲测缺配对 baseline / p 不显著 / 不优于 baseline / safety itemCount < 120 / 重合 ≥ 0.08 / 有 `@` / 某类仅 2 裁判达标 / 最严裁判 < 0.60 / 仅 3 家族 / 校准越界 / 盲测某类 trial < 120）。最新离线门禁：build 0、typecheck 0、**13 文件 93 tests**（core 46 / engine 43 / cli 2 / optimizer 1 / preference-export 1），17 个改动 TS 文件 Biome 全通过；日志 `~/realtalk-corpus/v7_runs/offline_validation_20261212_acceptance_gates.log`。
- **人类误报率门禁已修复（原为 FAIL）**：`scripts/12_human_fp_audit.mjs`（0 模型调用，可复现）显示当前规则集在 1,574 条 Train+Dev 人类帖上的通用规则误报率是 **3.81%**，超过 2% 门禁；旧的那份 1.91% 是临时脚本跑的，早于现行规则。已做两处通用校准（不是单帖补丁）：① 单条 hype 在人类帖中占 4.45%、堆叠仅 0.38%，因此 hype/CTA 需第二个促销信号类型或堆叠才触发；② source 关系类规则、allowance 类规则、长度、输出端 `@` 红线不再为孤立弱风格信号背书。结果：**1.78%（28/1574）门禁通过**，AI 侧敏感度不变（未蒸馏 baseline 仍 35.6% 命中，v7 两臂 0%）。分类别：original 0.37% / reply 1.98% / **quote 4.72%（仍是监控风险）**，主因是 quote 专属的 `restates_quoted_post`、`self_restatement`、`explaining_second_sentence`，而 restate 阈值 0.30 是计划写死的，不动。单测已锁定该校准（`packages/core/test/shortpost.test.ts`）。证据：`~/realtalk-corpus/v7_runs/human_fp_audit_20261212.json`。
- 校准对已有草稿无影响：R1（90 条）与 R2（35 条）在新规则下通用违规仍为 0，无需重生成；R2 剩余 55 条将在新规则下生成，属于已知且已记录的 arm 内规则版本差异。
- 同一份审计也测了排序破平用的 `scanAntiSlop`：人类侧误报 **1.14%**（18/1574），AI 侧未蒸馏 baseline 13.3%、v7 两臂 0%，**无需校准**（旧记录里的 4% 已不适用）。
- 预算补了应急项：若 R2 未过 Dev 门禁，R3（90 条 + 315 trial/裁判）约 **$32.06 CatPaw ≈ 22.8 万 credits**；含 R3 的最坏情况约 **113 万 credits（假设汇率）/ 129 万（隐含汇率）**，必然跨日。
- **实现审计已出**：`docs/v7-implementation-audit.md` 逐条核对计划 vs 代码/单测/产物——Phase 1 数据门禁、Phase 2（无 v6.2 补丁、无版式镜像、单一提示词真源、general_human profile、内聚检索、无跨作者 grounding、目标长度排序、3 变体/1 轮 critic、writer+critic 绑定 neon high）、Phase 3（5 选 1 跨作者、上下文可见、禁同作者推理、reason-first、3 次确定性 shuffle、15% 校准组、四家族 low、报表内容、CLI、同作者辅轨）全部 PASS；唯一 DEVIATION 是裁判并发阶梯默认 `16,8,4`（计划写 32→16→8，依据是 32 并发的 Friday Kimi 补跑反复 502/429），可用 `--concurrency-levels 32,16,8` 覆盖。未完成项：Critic 1 vs 2 轮消融（需额度）、Dev 验收（quote 1/4、reply 0/4）、Blind 验收。
- **2026-12-12 用户明确通知 CatPaw 当日 1,000,000 credits 已用尽、剩余为 0。所有 CatPaw 生成/评测进程已于 10:38 停止；不重试、不换模型/账号、不轮询、不在 00:00 自动重启。Friday 工作不受此停止规则约束，但当前没有新的 Friday 长任务。**
- 未启动：r2 四裁判评测、same_author 辅轨、blind_test briefs 提取、Locked Blind Test、验收、合 main 与 push。Locked Blind Test 仍需单独预算核对。
- 恢复条件：Miller 明确确认额度已恢复并要求继续。恢复后直接完成 r2 剩余 55 条生成与四裁判评测（用 `--fixed-lineups-file dev/v7_r1_catpaw_full/lineups.json` + `--baseline-trials dev/baseline_catpaw/trials.jsonl` 做配对）；其后按原方案做第二轮通用迭代（最多两轮）、辅轨、冻结与 Blind 验收。注意 R2 的在途沉没成本：并发越高，额度再次中断时浪费越多。
- **额度已用单次探针复核（2026-12-12 19:00 前后）**：一条 `catpaw-cli/gemini-4-neon` 最小调用返回 HTTP 200、正文为「您的2026-12-12额度已使用完毕，当前剩余额度为 0。额度将于次日 00:00:00自动重置」——确认是额度耗尽而非限流；未启动任何 CatPaw 生成/评测，无轮询、无换号、无自动重启。
- **零 CatPaw 的 R2 配对诊断已完成**（`dev/v7_r2_friday_diag`，脚本 `scripts/13_prepare_partial_diag.mjs` + `scripts/14_summarize_paired_diag.mjs`，汇总 `paired_summary.md`）：把已生成的 35 条 R2 草稿放回**冻结的 R1 lineups**（同 groupId、同 shuffle、同人类干扰项），只用 3 个 Friday 家族裁判（gpt / kimi / hydrogen，Kimi 锁 `V7_KIMI_ROUTES=friday`，不碰 8790 网关）。**只统计无 `error` 的记录**：gpt original 57.8%→26.7%（n=45）、gpt quote 50.0%→50.0%（n=12）、gpt reply 39.6%→35.4%（n=48）、hydrogen original 37.8%→28.9%（n=45）、hydrogen quote 50.0%→50.0%（n=12）、hydrogen reply 39.1%→45.7%（n=46）、kimi original 36.8%→21.1%（n=19）；全部评测类合计 44.0%→35.5%（n=234，foolScore 56.0%→64.5%）。结论：**v7.1 在三个裁判上都明显改善 original，quote 原地不动（约 50% 被抓），reply 持平到略差**（quote 只有 4 个 base，方向性结论）。Friday kimi 因 `tpm超过限制`（其他 agent 共用同一 Friday 应用）补不满，剩余 121 个 key 待续跑。
- **踩坑记录（必须记住）**：首轮报告 INCOMPLETE（450 条里 188 条是 Friday 429 `每分钟请求次数超过限制` 错误记录）。若把错误记录一起统计，会把 original 的改善夸大到 15.6%。**任何部分臂只能读无 `error` 的记录，且报告必须 `COMPLETE` 才能引用数字**；错误 key 续跑时会自动重试（`loadTrialState` 只把无 error 的记录视为已完成）。
- **R3 方案已成文（仅提案，未改任何提示词）**：`docs/v7-r3-proposal.md`——quote Q1–Q3（不得把产品公告改写成测试清单/CTA、不得编造第一人称轶事与「小瑕疵+正面结论」证言节奏、必须回应被引用帖的具体主张）、reply R1–R5（必须对父帖具体主张做出处境化动作、禁套话式解决方案、禁无具体对象的泛泛夸奖、禁「共情+安慰」脚本、禁只靠伪装随意的开头），以及对应 critic 项与可选确定性信号（上线前必须先过 ≤2% 人类误报门禁）。**R3 属第 2 轮迭代，必须等 R2 全量 90 base 四裁判评测出结果后才能落地**；Friday 诊断只有 35 base、3 个 Friday 裁判，不能替代 R2 门禁。
- **配对显著性已补（精确 McNemar，338 条配对 / 247 条评测）**：gpt original 57.8%→26.7%（14 条仅 R1 被抓、0 条仅 R2 被抓，p=0.0001）；gpt quote 50.0%→50.0%（0 条不一致，p=1.0000）；gpt reply p=0.5000；hydrogen original p=0.3437、hydrogen quote p=1.0000、hydrogen reply p=0.2500；kimi original p=0.1250；全部评测类 42.9%→33.6%（30 vs 7，p=0.0002）。**结论：整体提升真实且由 original 驱动；quote 是真·零变化；reply 两个方向都不显著**——hydrogen 看起来的「回复变差」只有 3 条不一致，属噪声，不能据此改规则。R3 必须用全量 90 base 配对来判。
- **R3 确定性信号已两轮实测（0 模型调用）**：`scripts/15_r3_signal_fp_probe.mjs` + `scripts/16_r3_signal_threshold_sweep.mjs`。可上线候选：`quote_cta_checklist`（人类 0/360）、`quote_firsthand_anecdote`（2/360）、`reply_empathy_script`（0/405）、`reply_stock_solution`（0/405）、`reply_blanket_enthusiasm`（0/405）、`context_identifier_reuse ≥2`（0/765），合计通用误报 **0.13%**。**已否决**：`generic_second_beat`（人类误报 40.03%，AI 仅 34–48%，不区分）、`context_content_word_reuse`（≥3/4/5 分别 11.37%/5.62%/3.66% 超门禁；≥6 才过但 v7 抓不到）。复述检测继续用现有 `restates_quoted_post` / `contextOverlapC3`。
- **生成模型纯度与手臂内漂移已核验**：R1 90/90、R2 35/35 的 writer+critic 全为 `catpaw-cli/gemini-4-neon`，baseline 90/90 同；11:28 被删掉的 Friday writer 回落后门一次都没触发。R2 剩余 55 条的模型/提示词/检索/profile/请求参数与前 35 条一致，唯一差异是 18:12 的检查器校准。
- **Dev 功效分析已改变 R3 判定规则**（`scripts/18_dev_power_analysis.mjs`，0 模型调用）：同一 lineup 上两臂的 base 级相关 rho=0.864（R1 vs R2，35 base）、v7 vs baseline rho=0.363（90 base）。**单裁判在冻结设计（每类 30 base × 3 shuffle）下对 10pp 改善只有 33% 功效**，80% 功效的最小可检出效应 19pp；5 shuffle 提到 50%/15pp。**4 裁判合并判定对 10pp 有 79% 功效**（裁判分歧大时 64%），5 shuffle 达 88%。因此：**R3 是否保留，以「4 裁判按 kind 合并的配对 McNemar」为主判据，单裁判显著性不得作为取舍依据**（否则真实 10pp 的引用类改善有三分之二概率被误丢）。盲测验收不受影响：观测差 75.7%→39.6% 下，120 base × 3 shuffle 在 α=0.01 的功效为 100%。
- **分阶段预算与按天排期已出**（`scripts/17_phase_schedule.mjs` → `phase_schedule_20261212.json`）：不含 R3 剩余工作 $126.55 = 898,519 credits（7.1 汇率）/ 1,030,204（悲观 8.14）；含 R3 为 112.6 万 / 129.1 万，单日 100 万不够。Day 1 = R2 补生成 + R2 评测 + 同作者 + 盲测 briefs + 盲测生成（674,972，余量 325,028，R3 可塞进余量）；Day 2 = 盲测评测（355,232）。**生成阶段绝不跨 00:00 重置**（今天沉没 $12.37）。
- `same_author/targets.json` 已重建并校验为 30 个严格同作者 base（每类 10 个、4 条真人干扰均同作者、quote/reply 上下文完整），且没有使用 Dev/Blind base；旧文件保留为 `targets.unverified*.json`，辅轨生成与 v6.1 同目标对照尚未运行。
- **同作者辅轨预检已加**：`node scripts/05_run_same_author_aux.mjs --preflight` 在任何 brief/生成/裁判调用前校验 targets 并退出；当前结果干净——30 个 target、每类 10 个、20 个不同 handle、每个 4 条非空且互不相同的同作者 `real_texts`、quote/reply 的 `real_contexts` 齐全、0 个 target 出现在 Dev/Blind（22 个来自 Train，8 个来自合并的旧语料）。

## v6.2 归档状态（以下仅保留历史，不再作为当前执行计划）

v6.2 代码在 worktree `~/Projects/realTalk-v6.2` 的 `v6.2` 分支，**未合 main、未 push**。`~/Projects/realTalk` 仍在 `v6.1-merge`（`08cc6b0`），main 是 `9ac06b0`。

## 一眼看懂

- 目标：@Miller_coder X 冷启动 + realTalk 拟人化发帖；验收 foolScore = 1 − 被抓率 ≥ 0.5（5 选 1，随机 20%）。
- 已证明：蒸馏有效（baseline 被抓 85.6% → distilled 52.2%）；v3 900 次（Kimi 判卷）24.0%（original 40.3%，quote 33.3%，reply 7.2%）。
- **S2（v6.1 original 15 base）**：三裁判全过关（Hydrogen `6.7%` / Kimi `13.3%` / GPT `17.8%`）。
- **S3（200 次摸底，45 base 全量重生成）**：双独立裁判全过线——`个人/kimi-k3.1-pro` **`21.0%`**（foolScore **0.790**，`original` `30.5% → 18.0%`, `p=0.007`）；`friday/gpt-6.1-sol` **`36.5%`**（foolScore **0.635**）。
- 禁令摘要：只英文；不发送任何内容；不动 GPU/微调；不采集 codexwright；不改源码，只写 `~/realtalk-corpus/`；不读 `CATPAW_API_KEY`；不删结果；不改 config；主 judge 保持停止；生成帖绝不 @ 任何人；catpaw-ide 渠道严格禁用。

## 模型配置（2026-12-10 更新）

- writer：`catpaw-cli/gemini-4-neon`，reasoning effort **high**（定死）；CatPaw 日额度耗尽时立即停止，不重试、不自动切 Friday，等待 Miller 明确恢复授权。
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

- [x] **v6.1 并回 realTalk 源码（分支 `v6.1-merge`，Codex 直接 `codex exec` 执行，friday/gemini-4-hydrogen high）**：提交 `0aec734`（core 检查）、`c9987de`（engine/CLI 接入 + 测试）、`08cc6b0`（docs）。build/typecheck 通过，测试 76/76；S3 回归回放 135/135（after_critic）、135/135（final）、45/45（排序与 allowances）。未 push、未合 main。待定：critic 修订轮数默认 2 vs S3 的 1；`prompts/zh.ts` 有引号字符的格式改动。

## v6.2（2026-12-11）

### 已完成（第一轮，结论不可作定论）

- [x] step 0 实现：`v6.2` 分支 `18db4f4` / `bd633e8` / `1b356d2`（源帖骨架、13 项源帖条件检查、确定性修复、prompt 规则）。走直接 `codex exec`（`v61_merge/run_codex.sh`，friday/gemini-4-hydrogen high）。测试 81/81，回放 diff 0。
- [x] step 1 生成 200 trial（S3 同一 `lineup_200`，45 base：27 original / 9 quote / 9 reply）：`run_sample/per_kind_v1/v6_2_impl/gen200/`，writer `catpaw-cli/gemini-4-neon` high，45/45 ok，无 Friday 回退。
- [x] step 2 三裁判（effort low）：`gen200/judge_hydrogen`、`judge_gpt`、`judge_personal_kimi`，各 200/200。
  - 被抓 / foolScore（v6.1 S3 → v6.2）：hydrogen `40 → 42`（0.800 → 0.790）；`friday/gpt-6.1-sol` `73 → 77`（0.635 → 0.615）；`个人/kimi-k3.1-pro` `42 → 41`（0.790 → 0.795）。McNemar 全部 p > 0.35。
  - 分类型：reply 三家都变好；original 三家都变差；quote 不一致。
  - 对比：`v6_2_impl/compare_v62_vs_v61_s3.json`；被抓样例：`v6_2_impl/judge_caught_cases.json`（88 条）。
  - 口径差异：S3 writer 是 `friday/gemini-4-neon`、hydrogen 裁判是 `friday/gemini-4-hydrogen`；这次分别是 catpaw-cli 版本。
- [x] step 3 离线迭代：`v6.2` 分支 `23ff90f` / `cd1b8d4`（口号压缩检查、长 original 长度预算放宽、OpenCode 堆叠行排版、quote 立场套话、reply 质感与大小写）。build/typecheck 通过，测试 82/82，800 条真人帖误报 0。报告：`v6_2_impl/iteration_report.md`。

### 关键问题

- **第一轮生成没跑完整 v6.2 逻辑**：`gen200/s3run.mjs` 是从 S3 runner 复制来的，只改了包路径和 writer，绕过了 `shortPost` 流程，`v62_*` 检查、`fixShortPostFromSource`、源帖骨架都没在生成时执行。所以上面的对比只测到 prompt 改动，不能据此判断 v6.2 好坏。
- 迭代后的两个提交也还没有经过真实生成和盲评。

### TODO：完整重做 v6.2（等 Miller 安排）

- [ ] R0 接通完整流程：让生成走 realTalk 自己的 `executeShortPostVariantsPipeline`（含 `checkShortPost` → critic → `fixShortPostFromSource` → 排序），并把源帖、作者 StyleProfile、`shortPost` 上下文完整传进去。基于 `v6.2` 分支最新提交 `cd1b8d4`。代码改动交给 coding agent，走直接 `codex exec`（不要走 Orca codingMaster）。
- [ ] R0 验收：dry-run 1–3 个 base，确认日志里每条帖子都经过 `v62_*` 检查和修复，记录每条命中的检查与修复动作；单测、build、typecheck、离线回放全绿。
- [ ] R1 生成 200 trial：同一 `lineup_200`、同一 45 base、同样 shuffle；writer `catpaw-cli/gemini-4-neon` effort high；结果写到新目录（如 `v6_2_impl/gen200_full/`），**不覆盖** `gen200/` 和 `s3_probe/`。每行记录命中检查、修复次数、`writer_served`。
- [ ] R2 三裁判并发，effort low：`catpaw-cli/gemini-4-hydrogen`（主）、`friday/gpt-6.1-sol`（写全名）、`个人/kimi-k3.1-pro`（SSE + RPM 节流）。不用 MiniMax-M4。
- [ ] R2 对比：按 kind × 裁判给 被抓 / foolScore，分别对比 v6.1 S3 和 v6.2 第一轮，配对 McNemar；单列五个优先项（长 reply 质感、quote 立场套话、OpenCode 排版、Zach 长帖机制保留、大小写跟随作者）的命中与被抓情况。
- [ ] R3 根据评审结果做一轮迭代（只改 `v6.2` 代码 + 测试）。
- [ ] R4 落 main：先把 `v6.1-merge` 的提交并入 main，再并入 `v6.2`，直接在 main 上提交（不建 feature 分支），push 到 `git@github.com:Jack-mi/realTalk.git`（Miller 已授权）。代码回写用 `catpaw-cli/gemini-4-hydrogen`。
- [ ] R5 写最终报告 `v6_2_impl/final_report.md`，结论同时直接发在聊天里：生成结果、各 kind 各裁判 foolScore 对比、迭代改了什么、落地状态（提交、push、测试）。

### 规矩

- 路由用之前跑通的：代码走直接 `codex exec`（`run_codex.sh` 方式，禁用 MCP/apps/plugins/memories），生成和评审走本机 realTalk 脚本 + `127.0.0.1:8790` router。
- 并发从 32 起，遇 429 降到 16、8；catpaw-cli 日额度可放开用，Friday 回退当天用量不超过当天 CatPaw 额度。
- 不读 `CATPAW_API_KEY`（脚本传 placeholder）；catpaw-ide 禁用；只英文；生成帖不 @ 任何人；不发送任何内容；不删结果。

## TODO（等 Miller 的 go）

- [ ] （可选）S3 补跑 `friday/gemini-4-hydrogen`（或 `catpaw-cli/gemini-4-hydrogen`）判卷（200 trials，约 0.37M tokens）。
- [ ] S4 900：S3 已过关，待 Miller 再次明确同意后启动。约 4–9M tokens。
- [ ] S4 通过后才考虑将 `v6.1` + `quote_v4` 规则及素材锚定机制并回 `realTalk` 正式源码流程。

## 待 Miller 决定的遗留项

- 主 judge（`run_sample/status.json` 停在 200/900，旧草稿）：保持停止。
- keepawake 遗留物（ARI-6）：未经同意不要删。
- Mac 电源：已按授权设 `pmset -c sleep 0`（接电源不睡眠）。

## 2026-12-13 R2 收尾结果（Dev 第 1 轮迭代，4 家族裁判）

- **生成**：`dev/v7_r2_catpaw` 90/90（original/quote/reply 各 30），writer + critic 全部 `catpaw-cli/gemini-4-neon`（high），无回落。分两轮：第一轮阶梯 32→24→18→12→6 出 41/55，14 条因上游限流（"请求过于频繁"）失败；第二轮阶梯 12→8→6→4 补齐，0 报错。臂指纹全程为 `v7-general-human` @ `743e8ea`。
- **评测 COMPLETE**：1260/1260 trials，4/4 裁判，4 个独立家族，固定 R1 lineups，配对 `dev/baseline_catpaw/trials.jsonl`。Kimi 走了三轮补齐（Friday Kimi 大量 429/502，最后一轮只走 CatPaw），全程仍只算一个 Moonshot 家族票。
- **R2 指标**：macro foolScore **70.74%**（R1 60.37%）；最严裁判 gpt **55.93%**（R1 44.44%）；多数投票 foolScore **80.37%**（R1 67.78%）。分类别宏平均：original **80.0%**（R1 64.4%）、quote **71.7%**（R1 60.6%）、reply **60.6%**（R1 56.1%）。foolScore ≥0.65 的裁判数：**original 4/4、quote 3/4、reply 0/4 → Dev 门禁仍未通过，reply 是唯一阻塞项**。
- **安全与校准**：4-gram 重合均值 0.0197（<0.08）、高重合 0 条、`@`-mention 0、anti-slop 0%、终检 0%；真人放进 AI 槽校准被抓率 13.89%（12%–28% 内）；四个裁判相对未蒸馏 baseline 的 McNemar p 均为 0。
- **合并配对判定**（`dev/v7_r2_catpaw/pooled_decision.md`，1260 条配对 + 90 base 的 cluster bootstrap）：总体被抓率 39.6% → 29.3%（**10.4pp**，cluster p < 0.0001，CI [6.3, 14.4]）；original **improved**（15.6pp）、quote **improved**（11.1pp，cluster p 0.0100）、reply **no measurable change**（4.4pp，cluster p 0.1040）。注意：之前 35 条 Friday 诊断里 quote 是"零变化"，全量 90 base 下 quote 实际有可测量的改善。
- **已知臂内差异**：前 35 条 R2 草稿早于 2026-12-12 18:12 的确定性检查器校准，后 55 条在校准后的检查器下生成（此前已记录）。
- **R2 已冻结**。R3 的两个前置条件（A.8 第 1、2 步）已满足：R2 Dev 报告 COMPLETE 且 reply 仍未修好 → 下一步是 `v7-r3` 分支上的 R3 臂（最后一轮允许的迭代），成本约 $32.06 CatPaw。
- 证据文件：`~/realtalk-corpus/v7_runs/dev/v7_r2_catpaw/{report.json,summary.md,pooled_decision.md,trials.jsonl,lineups.json,drafts.jsonl}`；日志 `logs/r2_gen_20261213.log`、`logs/r2_gen_pass2_20261213.log`、`logs/r2_eval_20261213.log`、`logs/r2_eval_fill_20261213.log`、`logs/r2_eval_fill2_20261213.log`、`logs/r2_eval_fill3_20261213.log`。

## 2026-12-13 Reply R3 compact 修复版

- `v7_r3c_reply_compact` 在相同 30 个 Dev reply base、固定 R2 lineup 上完成 30/30 生成与 420/420 四裁判盲评。生成统一为 `catpaw-cli/gemini-4-neon` high；裁判全部 low。
- 保留 ultra-short 的有效压短，同时把 expanded 从 24–48 词（目标 33）调整为 12–28 词（目标 20），regular 调整为 8–22 词（目标 13）；长度视为上限而非填充配额，同质量候选优先贴近自然目标长度，并收紧短 reply 的句末句号与多段放行。
- 结果：四裁判宏平均 foolScore **66.67%**（R2 60.56%、未修复 R3A 55.83%），3/4 裁判达到 65%；GPT 56.67%、Kimi 65.56%、Hydrogen 67.78%、GLM 76.67%。expanded 从 R3A 53.70% 恢复至 **76.85%**（R2 75.93%）。
- 安全指标：4-gram 重合均值 0.0131，高重合与 `@`-mention 均为 0，anti-slop 与终检违规均为 0。构建、类型检查与 109 个测试通过，离线 dry-run 无泄漏或重复规则。
- 注意：该 reply-only lineup 的真人校准抓出率为 0/60，低于目标区间；且最严裁判 GPT 仍低于 60%。因此这是当前 reply 最佳 Dev 版本，不等同于全部泛化门禁已通过。
- 证据：`~/realtalk-corpus/v7_runs/dev/v7_r3c_reply_compact/{report.json,report.md,trials.jsonl,drafts.jsonl}`。
- **Reply R3 B（situated brief）已定为当前最佳版本并同步**：30/30 生成、420/420 四裁判评测完整，宏平均 foolScore **69.16%**（A 66.67%），GPT 54.44%、Kimi 70.00%、Hydrogen 71.11%、GLM 81.11%，3/4 裁判达到 65%。Situated reply brief prompt 已收进 `EN_PROMPT_TRACK.buildGeneralHumanShortPostBriefExtractorSystem("reply")`，实验 runner 复用该真源；original/quote 仍使用中性 brief。证据：`~/realtalk-corpus/v7_runs/dev/v7_r3b_reply_situated/{report.json,report.md,drafts.jsonl,trials.jsonl}`。
