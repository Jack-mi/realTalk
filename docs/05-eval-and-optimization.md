# 05 · 评估体系、Ax 编译优化与持续学习闭环

本文档定义 `realTalk` 的 L3（评估与品味层）：Blind Lineup 盲测协议及降级策略、逐字重叠防抄袭检测、自监督回译评估集，以及 M4 `@ax-llm/ax` 品味编译与人工 diff 学习闭环。

---

## 1. Blind Lineup（盲测阵容）协议与边缘降级

### 1.1 严防泄密与偏差的四条硬约束

1. **样本隔离**：真迹干扰项严格来自**留出集 (`is_held_out = 1`)**，且在自监督回译评估中**必须排除当前测试题自身的 `sourceDocumentId`**，杜绝“主题配对泄密”。
2. **自然边界对齐（禁止半句截断）**：干扰项长度需与待测 AI 稿保持在 **±15%** 范围内。截取长文章时，必须按**完整自然段或小节边界**组合（使总长落入窗口内），**绝不在句子中间截断**，避免因真迹残缺导致裁判一眼挑出完整收尾的 AI 稿。
3. **跨家族异族裁判**：推断写手与裁判模型真实家族（`claude-*` / `gpt-*` / `gemini-*` 等），要求 `family(judge) !== family(writer) && family(judge) !== family(fast)`；单 Key 环境降级运行并在报告标明 `judgeSameFamily: true`。
4. **位置去偏（洗牌）**：$N$ 篇真迹 + 1 篇 AI 稿混洗后由裁判盲选；`rt eval run` 与 `rt rate` 默认 $N=4, k=3$ 次随机洗牌；在线 `--verify` 可选 `k=1` 降延迟。

### 1.2 样本不足时的有序降级策略

当博主语料较少或某 `(lang, channel)` 分桶留出不足 $N=4$ 篇时，按以下顺序确定性降级并记录到 `QualityReport.lineup`：

1. **优先**：同 `lang` + 同 `channel`、长度 ±15% 内留出段落；
2. **放宽渠道**：扩大至同 `lang` 跨渠道留出段落；
3. **放宽长度窗口**：长度容差放宽至 ±35%（仍保持完整自然段）；
4. **动态缩减干扰项数量**：将 `nDistractors` 下调至实际可用数量（最低 `2`）；
5. **跳过**：若同语言有效留出文档 `< 2` 篇，跳过盲测（`lineup: undefined`），并在 `QualityReport.warnings` 写入明确原因，不阻断主流程。

### 1.3 归一化骗过率 (`foolScore`)

设洗牌 $k$ 次中裁判挑出 AI 稿的次数为 $c$，命中率 $\text{pickRate} = c / k$：

$$\text{foolScore} = \text{clamp}\left(\frac{1 - \text{pickRate}}{1 - \frac{1}{N + 1}},\ 0,\ 1\right)$$

- $\text{foolScore} = 1.0$：表现等于或优于随机瞎猜（$1/(N+1)$）；
- $\text{foolScore} = 0.0$：每一次洗牌均被裁判识别；
- 被识别时记录 `caughtReasons[]`，作为重写提示与后续优化原料。

---

## 2. 辅助指标与逐字重叠护栏

| 指标                             | 计算口径                                                                                                                                       | 用途与处理                                                                                                               |
| :------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------- |
| **Stylometric z-score 距离**     | 见 [02-style-engine.md §2.3](02-style-engine.md)，对 scalar `{mean, stdev}` 维度算截断均值 `                                                   | z                                                                                                                        | `   | 漂移监控；短文本自动略过段落方差维度防 NaN |
| **Slop 命中率**                  | `packages/core/antislop` 扫描结果                                                                                                              | 统计每千字当量/千词严重级命中，目标 `≤ 1.0`                                                                              |
| **逐字重叠率 (`verbatim`)**      | 规范化后（去 Markdown/标点、折叠空白、小写），**排除 `MasterBrief` 或输入草稿中本身已有的实体词/版本号/数字**，与全量语料算最长公共连续 n-gram | 中文阈值 **15 汉字当量**，英文 **8 词**；超标即 `flagged: true` 并在 `QualityReport.warnings` 提示（**不附加 AI 标注**） |
| **原意保真 (`FidelityChecker`)** | `personalize` 流程在 `Restore` 还原后运行                                                                                                      | 检查核心论点、数字、事实边界是否丢失或幻觉篡改                                                                           |

---

## 3. 自监督回译评估集（Back-Translation Eval Set）

```mermaid
flowchart LR
  HO["留出集文章 (is_held_out = 1)"] --> BE["BriefExtractor<br/>剥离风格与签名词，还原为中立要点"]
  BE --> DS["EvalDatasetItem<br/>{sourceDocumentId, brief, realText, channel, lang}"]
  DS -->|"对照组"| RAW["裸 Prompt: 请模仿 X 写"]
  DS -->|"实验组"| RT["realTalk 全链路<br/>(仅检索 is_held_out=0)"]
  RAW --> J["Blind Lineup (排除 sourceDocumentId) + Stylometric + Slop"]
  RT --> J
  J --> CMP["对比基准报告"]
```

- **防风格泄漏约束**：`BriefExtractor` 提示词强制要求将博主标志性修辞、感叹词、口头禅全部改写为客观中立的第三人称事实要点（例如把“这玩意儿延迟直接砍半，真离谱”改写为“该架构使 P95 延迟降低约 50%”），避免“答案藏在题目里”。
- CLI 入口：`rt eval build <styleId>`（抽 10–20 篇构建）与 `rt eval run <styleId> --baseline`（输出对照组 vs realTalk 量化表）。

---

## 4. M4 扩展：Ax 品味编译器与人工 Diff 学习闭环

### 4.1 为什么将编译范围限定在独立子程序（可控成本）

如果把“检索 + 多智能体 + TopEdit + $k=3$ 盲测”整条流水线直接丢进 MiPRO/GEPA，单次编译会触发数千次 LLM 调用。因此 M4 的 `@ax-llm/ax` 编译优化采用**局部代理加速策略**：

1. 预先缓存每条评估样本的检索 `<exemplar>` 列表（不重复检索）；
2. 编译目标锁定独立的 `Writer` 与 `EditorialCritic` 两个核心子程序；
3. 编译搜索过程中使用 `k=1` 快速裁判代理打分 + 确定性 `antiSlop` 分数；仅在编译前/后各跑 1 次完整 `k=3` 终审对比；
4. 编译产物按 `(style_id, agent_name, model_id)` 存进 `compiled_artifacts`（M4 迁移建表），换基座模型时执行 `rt optimize <styleId> --model <new>` 重编译对齐。

### 4.2 双点学习闭环（M4）

M4 启用 `observations` 表与双点命令 `rt learn record` / `rt learn improve`：

- 仅采集「AI 初稿」与「人类最终发布稿」两个点（忽略中间修改轮次）；
- 结合 diff 与裁判 `caughtReasons` 提炼规则并分 `P0 / P1 / P2` 写入新版本 `StyleProfile`，配合 `rt style rollback` 一键回滚。

### 4.3 M5 可选偏好数据导出（标准开放格式）

M5 可选扩展包 `@realtalk/preference-export` 从用户确认的拦截/修改记录导出标准 JSONL（`{ prompt, chosen, rejected }`），**直接兼容主流开源 DPO / ORPO / TRL 训练管线**，不绑定或集成任何无开源许可的第三方仓库。
