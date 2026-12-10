# realTalk 蒸馏框架迭代与 Gemini 4 Neon 对比评估报告

> 更新时间：2026-12-07 20:06（Asia/Shanghai）  
> 核心结论：**`simon-long` 经 V0 → V1 → V2 → V3 系统化框架与蒸馏升级后，在严格跨族裁判 `catpaw-cli/kimi-k3.1-pro`（3 洗牌 × 4 干扰项）下 `realTalkAvgFoolScore` 从 `0.052`（MiniMax-M4）跃升至 `0.708`（13.6×，远超 `0.50` 验收线，7/8 条成功骗过裁判）**；同时定位并修复了 X 渠道 `formatForChannel` 机械切碎长帖的结构性 bug（`karpathy-x` 风格距离从 `0.743` 降至 `0.489`）。

---

> **数据来源（复核入口）**：本报告的 Gemini 4 Neon 实验全部在隔离 `--data-dir` 下进行，不在主库 `~/.realtalk/realtalk.db`。
> - 隔离实验库：`/Users/miller/.gemini/antigravity/brain/0e99d652-dd6e-4f36-b9db-7884ce409cfa/scratch/gemini4-neon-data/realtalk.db`，含 5 条 Gemini `eval_runs`：`run_86df2730-bea` 0.2813、`run_d4083fd9-dcf` 0.375、`run_89eca46b-be0` 0.6563，`karpathy-x` 的 `run_601ce827-175` 与 `run_bdbdf0e8-825` 均为 0.0。
> - 跨族终验 `0.708`：同目录 `v3-simon-kimi-final.json`（`realTalkAvgFoolScore 0.7083`、`avgRubric4 3.375`、7/8），脚本 `verify-simon-v3-kimi.mjs`（judge `catpaw-cli/kimi-k3.1-pro`，4 干扰项 × 3 洗牌）。
> - 注意：`0.708` 是对已生成 V3 草稿的换裁判复验，结果只落 JSON，未写入任何 DB 的 `eval_runs`；主库只有 `MiniMax-M4` 的 run。该 scratch 目录属会话临时目录，可能被清理。

## 1. `simon-long` 全程单变量迭代曲线（8 条同留出文档）

| 版本 | 关键变量 | Writer / Critic | Judge | **`foolScore`** | 骗过条数 | 逐条 `foolScore` | `Rubric4` | `slop/1k` |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- | :---: | :---: |
| **MiniMax 基线** | 旧框架 + 旧 Profile v3 | `MiniMax-M4` | Kimi K3.1 Pro | 0.052 | 1 / 8 | `0, 0, 0, 0, 0, 0.42, 0, 0` | 3.38 | 0 |
| **V0** | 仅换 Writer 模型 | Gemini 4 Neon | Kimi K3.1 Pro | 0.281 | 3 / 8 | `1.00, 0, 0.42, 0, 0, 0.83, 0, 0` | 3.41 | 0 |
| **V1** | + 盲测格式归一化 `normalizeForLineup()` | Gemini 4 Neon (复用 V0 稿) | Gemini 4 Pro | 0.250 | 2 / 8 | `1.00, 0, 0, 0, 0, 1.00, 0, 0` | — | 0 |
| **V2** | + 去 AI 渠道提示 + 接地 Brief（`concreteFacts`/`primaryQuotes`/`artifacts`）+ 瘦身 Writer / 外科 Critic + 非泄题篇幅区间 | Gemini 4 Neon | Gemini 4 Pro | 0.375 | 3 / 8 | `1.00, 0, 1.00, 0, 0, 1.00, 0, 0` | 2.22 | 0 |
| **V3（Pro 验）** | + **Stage 2 蒸馏升级**（头尾采样 + `structuralFingerprint` + `paragraphsPerDoc` + 5 范文检索 + 引文克制） | Gemini 4 Neon | Gemini 4 Pro | **0.656** | **6 / 8** | `1.00, 1.00, 0.63, 0, 0, 1.00, 0.63, 1.00` | 2.25 | 0 |
| **V3（Kimi 跨族终验）** | **同 V3 草稿，严格跨族 3 洗牌终验** | Gemini 4 Neon | **Kimi K3.1 Pro** | **0.708** | **7 / 8** | `1.00, 1.00, 0.42, 0.42, 0.83, 1.00, 0, 1.00` | **3.38**（#5 达 4.75） | **0** |

### 关键校验：V1 A/A 真文盲测体检（确认尺子公平）
- `simon-long` 真文 A/A 均分：**`0.800`**（`[1.0, 1.0, 1.0, 0.0, 1.0]`，4/5 篇真文满分，唯一 0 分为超出知识截止的 2026 年 11 月新模型名样本 #4）。
- `karpathy-x` 正常篇幅真文 A/A 均分：**`0.854`**（4 篇正常长度真文 `[1.0, 1.0, 0.417, 1.0]`；离群 322 词长帖 #1 仅 2 个干扰项）。

---

## 2. `karpathy-x` 迭代与根因诊断（8 条同留出文档）

| 版本 | 关键变量 | Judge | `foolScore` | `stylometricDistance` | 段落数分布（真文 p25/p50/p75 = 1/3/4） | 核心发现 |
| :--- | :--- | :--- | :---: | :---: | :--- | :--- |
| **V2** | 接地 Brief + 瘦身 Writer + Critic | Gemini 4 Pro | 0.000 | 0.743 | `[6, 6, 3, 7, 8, 2, 10, 4]` | 长度完全对齐，但被 6–10 个散碎微段落一秒识破 |
| **V3** | + 蒸馏升级 v2 Profile | Gemini 4 Pro | 0.000 | 0.728 | `[7, 4, 2, 6, 6, 2, 9, 3]` | 段落仍超标，因 `p50=3` 未触发 `<=2` 告警 |
| **V3.1（修 X bug 后）** | + **修复 `formatForChannel` 用 `split.tweets.join("\n\n")` 覆盖 `rawText` 的 bug** + 动态段落告警 | Gemini 4 Pro | 0.000 | **0.489** | **`[3, 1, 1, 3, 3, 1, 3, 1]`** | 段落结构与风格距离大幅改善；剩余破绽纯粹收敛到 X 随性短评微句法（如三段论对称、`"In the 90s... In 2025"` / `"Cursor for X"` 模板） |

---

## 3. 长文 vs X 短帖的本质差异与后续建议

1. **长文/技术博客（已跑通，`0.708` 远超 `0.50`）**：
   - `simon-long` 证明 **“干净尺子（格式+引号归一化）+ 接地 Brief（事实/引文/产物）+ 蒸馏结构指纹 + 瘦身 Writer / 外科 Critic + Gemini 4 Neon”** 已经是一套高可靠通关配方。
   - **可直接推广**：同套 V3 配方下一步可直接铺到另一长文场景 `eugene-long`。
2. **X 随性短帖（`karpathy-x` / `karpathy-xq` / `levelsio-xq`）**：
   - 已经彻底修掉了长度泄题与 `formatForChannel` 机械切碎两个框架级 bug，风格距离降至 `0.489`。
   - 剩余门槛在于短帖零容错 + LLM 容易滑向工整三段论/套路开场；下一步针对 X 场景建议激活仓库内已有的 **Dev→Test `learnedRules` / `rt optimize`（GEPA/MiPRO）**，从留出开发集的裁判 `tells` 中定向编译短帖反模板规则与 few-shot 示例，再在未见测试集验收。
