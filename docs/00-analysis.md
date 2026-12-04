# 00 · 核心判断、参考仓库拆解与 Spiral 对齐分析

本文档回答两个基础问题：
1. **怎么做好 AI 方向指定博主的文风模仿？**
2. **如何以 5 个参考项目与 Spiral 4.0 架构为基准，重构出高对齐度的开源框架 `realTalk`？**

---

## 1. 核心判断：怎么做好 AI 方向指定博主的文风模仿

### 1.1 文风的三层信号模型

大多数开源「风格模仿」工具效果平庸，本质原因是只处理了 L1 或浅层 L2，丢掉了真正决定「像不像某位博主」的 L3 信号：

| 信号层 | 包含内容 | 获取与复现方式 | 5 个参考仓库覆盖情况 |
| :--- | :--- | :--- | :--- |
| **L1 表层统计信号** | 句长均值/方差、段落节奏、标点频率、人称比例、混排习惯 | 纯确定性算法（零 LLM），按语言独立计算 | 5 个仓库均有涉及，但**全部不支持中文** |
| **L2 表达习惯与修辞** | 开头钩子套路、常用过渡表达、口头禅/签名短语、收尾方式、立场强度、论证推进 | 统计候选（高离散度 n-gram、段首/段尾句型）+ LLM 归纳成显式 `StyleProfile` | 仅少数方案做了系统化建模 |
| **L3 思维角度与取材偏好** | 遇到热点选什么切入点、举什么量级的一手案例、观点锐度边界、篇幅怎么分配 | **无法压缩进几条形容词规则**；必须靠 **动态 Few-shot 真迹召回 + 采访式补料** | **几乎空白**——这正是 Spiral 4.0 的核心护城河 |

> **关键结论**：`StyleProfile` 是**约束护栏**（防止写飘），而博主真实历史片段才是**声线锚点**。只喂 LLM 一份“句长 18 字、爱用反问、不要说总而言之”的 Profile，写不出指定博主的质感；每次生成都必须按「主题关键词 + 目标渠道」动态召回 3–5 段真迹片段，并确保写作前有充足的一手证据。

### 1.2 AI 方向博主的 4 个特殊难点

通用散文或文学风格迁移的方法直接搬到 **AI 垂直领域博主**上，会在四个地方集中失效：

1. **高密度中英混排与技术专有名词保护**
   AI 博主文本中高频夹杂 `Agent Harness`、`Context Window`、`SOTA`、`Eval`、`Benchmark`、`RLHF`、`RAG`、`vLLM` 等英文词与代码/版本号。
   - 普通分句器容易被版本号（`v0.2.1`）截断；
   - 中文句长按原始字符算，每夹杂一个英文长词（如 `Transformer` 11 字母）就会把句长虚增 3–5 倍；必须按词等价折算（1 个英文词 ≈ 2 个汉字当量）；
   - 中文博主对「中英文之间是否加空格（盘古之白）」有极强的个人排版指纹。
2. **证据密度决定「像不像」**
   优秀 AI 博主与普通营销号的分水岭不在形容词，而在**一手证据密度**（具体参数、真实报错、对比测试、架构权衡、反常识结论）。若调用方只给一句“写一篇评价某新模型的文章”，模型只能填满套话。因此 Spiral 的 **Interviewer 反向补料** 在 AI 垂类里不是锦上添花，而是及格线前置条件。
3. **AI 垂类是「AI Slop」重灾区**
   大模型写 AI 话题时，Post-training 形成的“安全公关腔”会成倍放大（如中文`赋能`、`范式转移`、`值得注意的(是)`、`不是 X，而是 Y`；英文 `delve`、`tapestry`、`paradigm shift`、`not X, but Y`、滥用 em-dash `—`）。必须将**声线生成（Writer）**、**编辑审稿（Critic）**与**机械去 AI 味（Top-Edit）**彻底拆开。
4. **多平台变体跨度极大**
   同一条技术洞察在四个主流渠道形态迥异：**X**（纯文本高锐度观点 / Thread）、**Newsletter**（深度推演通讯）、**小红书**（短句分段 + 痛点标题 + 标签）、**公众号**（二级小标题推进 + 适度加粗）。渠道规则必须与作者风格正交组合。

### 1.3 统计特征不能当裁判：主指标必须是 Blind Lineup

`writing-tools-mcp` 在 [docs/preference-foundation.md](https://github.com/wdm0006/writing-tools-mcp/blob/main/docs/preference-foundation.md) 中用 13 组真实历史版本修改对检验了 `stylometric_delta`（修改后统计特征是否移向参考基线）与实际改稿方向的一致性：
- **Pair-level 一致率：45.5%（5/11，95% CI [16.8%, 76.6%]）**
- **Verdict-level 一致率：47.6%（98/206，95% CI [41%, 55%]）**
- 作者结论：**No-go** —— 统计距离只适合做「漂移监测」，不能直接作为写作质量的优化目标函数。

因此 `realTalk` 确立双层评估原则：
- **主指标：Blind Lineup（盲测阵容）** —— 将 1 篇 AI 生成稿与 $N$ 篇同语言（优先同渠道）、自然段落对齐（±15%）的博主留出真迹混洗，由**异族模型**（防自偏好偏差）挑出最像 AI 的那篇。归一化骗过率 `foolScore` 为主优化目标，且裁判必须给出被识破的具体原因。
- **辅指标：Stylometric z-score 距离 + Slop 命中数 + 逐字重叠率 + 原意保真度** —— 用于约束护栏与漂移监控。

---

## 2. 5 个参考仓库评估与 Clean-Room 边界

### 2.1 仓库能力与定位评估

| 仓库 | 实际许可 | 对应 Spiral 层 | 核心可借鉴思想 | 局限与边界 |
| :--- | :--- | :--- | :--- | :--- |
| **[writing-tools-mcp](https://github.com/wdm0006/writing-tools-mcp)** | **MIT** | 评估与诊断层 | • 统一 `findings` 诊断结构（偏移量、严重级、修复提示）<br>• 基线 z-score 与改稿前后 delta 跟踪<br>• **证实 stylometric delta 不能直接当质量裁判** | • 依赖 spaCy `en_core_web_sm` 与 GPT-2，不适配中文<br>• 纯检查器，无生成与检索链路 |
| **[write-like-me-mcp](https://github.com/gwicho38/write-like-me-mcp)** | **MIT** | Style Engine（语料与检索） | • 语料卫生过滤（二进制/非散文/过短）+ 内容哈希去重<br>• 按检测语言分别聚合指标，互不污染<br>• SQLite FTS5 段落级真迹检索与仅返 basename 的去路径泄密设计 | • 停用词识别仅覆盖欧洲语言，无中文<br>• 刻意不含 LLM 路径，不做 L2/L3 |
| **[writing-style-skill](https://github.com/jzOcb/writing-style-skill)** | **MIT** *(README 声明)* | 品味学习闭环 | • `original` vs `final` 极简双点采集（忽略中间多次修改）<br>• 基于 diff 提炼规则并按 `P0/P1/P2` 分级，支持备份回滚<br>• 5 维 1–10 分 Voice Dimensions + 中文规则实践 | • 规则扁平写进单个 Markdown，无结构化存储与盲测验证 |
| **[auto-antislop](https://github.com/sam-paech/auto-antislop)** | **无单独 LICENSE 文件** *(arXiv:2510.15061)* | Anti-slop 思路 | • 论文方法：用固定 prompt 集生成基线文本，对比人类参考语料计算 n-gram 过度出现率，结合白名单迭代维护禁用词表 | • 仓库无开源许可文件；且核心依赖 vLLM + GPU 做 FTPO 权重微调。**不引入代码或权重，仅 M5 提供标准开放格式 Preference JSONL 导出** |
| **[stylometric-transfer](https://github.com/ngpepin/stylometric-transfer)** | ⚠️ **PolyForm Noncommercial 1.0.0** | 概念启发（非代码参考） | • 仅借鉴高层学术思想：将量化测量与定性改写目标解耦、保护区（代码块/引用）遮罩、合规反馈与结构化偏差说明 | • **禁止商用！严禁任何实现者查看、复制或改编其源码、词表、JSON Schema 或 Prompt** |

### 2.2 双墙 Clean-Room 合规流程

为确保 `realTalk` 保持 100% 干净的 **Apache-2.0** 知识产权链：
1. **规范墙（设计阶段）**：仅吸收公开论文与架构层概念（如语料清洗、分语言统计、保护区遮罩），所有 TypeScript 接口、SQLite 表结构、中英 Anti-slop 词表与 Prompt 均由 `realTalk` 独立原创编写。
2. **实现墙（编码阶段）**：负责编写 `core`、`antislop`、`engine` 模块的开发者**不得参照或复制** `stylometric-transfer` 或 `auto-antislop` 的源码、词表与 Prompt 文件；仓库 CI 检查不得出现第三方非商用文件的派生词表或注释片段。

---

## 3. 对齐 Spiral 4.0 四层架构的差距与补齐矩阵

| Spiral 能力模块 | 理论开源对齐度 | 真实差距在哪里 | `realTalk` 的工程补齐方案 | 目标对齐度 |
| :--- | :---: | :--- | :--- | :---: |
| **1. 文体指纹提取 (Stylometry & Retrieval)** | **95%** | 缺少中文分词与混排折算、语料噪声大、没有评估集隔离 | `Intl.Segmenter` 双语引擎 + Prose 闸门 + 保护区遮罩 + SQLite FTS5 `unicode61` 预分词检索 + SimHash 近重聚类与 `is_held_out` 物理隔离 | **95%+**（中文场景反超原版 Spiral） |
| **2. 去 AI 味 (Anti-slop & Top-Edit)** | **90%** | 仅靠 Prompt 禁止词容易复发；中文公关腔与标点规律缺失 | 全局 AI 圈规则包 + 标点/句式正则（按作者基线动态豁免）+ `EditorialCritic` 审稿 + `TopEditor` 确定性优先清洗 | **92%+** |
| **3. 采访式引导 (Editorial Interview)** | **80%** | 容易问出泛泛问题；在 Coding Agent 场景下不应打断人类 | 对齐 Spiral `needs_input` 协议，区分 `target: 'agent'`（自动调工具取证）与 `target: 'user'`（追问观点/实测）；内置 AI 垂类采访 Rubric | **85%** |
| **4. 持续迭代的「编辑品味」与省心度** | **60%** | 手写长 Prompt 不可维护；换基座模型就风格漂移；没有自监督评测集 | ① 回译自监督评估集 + Blind Lineup `foolScore`；② M4 `@ax-llm/ax` 编译优化独立核心子程序；③ M4 `original → final` diff 自动沉淀 P0 规则与回滚 | **80%+** |

---

## 4. 第三方博主模仿的产品边界

按已确认决策：
- **不做「AI 生成」强制标注**：输出纯净的渠道可直接发布文本。
- **不做硬性拦截**：`StyleProfile.author.isSelf` 仅记录元数据（本人 vs 外部参考博主）。
- **保留逐字重叠检测（防抄袭护栏）**：每次输出与全量语料计算标准化最长公共连续 n-gram（排除 `MasterBrief`/输入草稿中本身带有的专有名词与数字），超过阈值（中文 15 字符当量 / 英文 8 词）在 `QualityReport.verbatim` 标红提示，必要时重写。
