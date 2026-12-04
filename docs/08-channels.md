# 08 · 渠道规格书（X / Newsletter / 小红书 / 公众号）

`realTalk` 首批支持国外 **X、Newsletter** 与国内 **小红书、公众号** 四个渠道。渠道规格在 `packages/core/src/channels/` 以不可变数据与纯格式化函数实现，保证确定性输出。

---

## 1. 组合优先序（MVP vs M4）

- **MVP 阶段**：`最终写作约束 = BaseStyleProfile ⊕ ChannelSpec（平台硬规则与格式）`
- **M4 扩展**：当某渠道累积满 10 篇样本后，叠加 `StyleProfile.channelOverrides[channel]`，刻画同一博主在不同平台的细微语气差异。

---

## 2. 四渠道详细规格（对齐 `ChannelSpec` 与 `FormattedChannelDraft`）

### 2.1 `x`（Twitter / X）

| 字段 / 维度                             | 规格约束                                                                                                                                    |
| :-------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| **`allowMarkdown`**                     | `false`（纯文本，自动剥离 Markdown `#` 标题、`**` 加粗、围栏与 `[text](url)` 链接语法）                                                     |
| **`maxBodyWeight`**                     | **280 加权字符** —— 直接使用 **`twitter-text`** 官方加权算法校验（CJK 与 Emoji 计 `2`，ASCII 计 `1`，任意 URL 统一计 `23`）                 |
| **`splitThread` / `threadTargetRange`** | `true`；超长按语义段落切分为 `formatted.tweets: string[]`，每条目标控制在 **220–270** 加权字符（留余量；是否附加 `1/N` 编号由作者习惯决定） |
| **结构偏好 (`systemNotes`)**            | 首句即核心暴论、反直觉数字或尖锐问题；Thread 每条保持独立可转发性；Hashtag 控制在 0–2 个；保留模型名与 Benchmark 数字                       |

### 2.2 `newsletter`（Substack / Beehiiv / 独立长文通讯）

| 字段 / 维度                  | 规格约束                                                                                                                                              |
| :--------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`allowMarkdown`**          | `true`（标准 Markdown）                                                                                                                               |
| **`recommendedRange`**       | 英文 **800–2,500 词**；中文 **1,500–5,000 字当量**                                                                                                    |
| **元数据映射**               | `formatted.titleOptions`（主标题候选） + `formatted.subtitleOrDigest`（Preview 副标题，`maxDigestChars: 100`） + `formatted.rawText`（正文 Markdown） |
| **结构偏好 (`systemNotes`)** | 开篇用具体事件/个人实验引入问题而非百科式定义；使用 `##` 二级小标题推进；内嵌出处链接占位符；结尾延续作者真实 CTA 风格                                |

### 2.3 `xiaohongshu`（小红书图文文案）

| 字段 / 维度                  | 规格约束                                                                                                                                                |
| :--------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`allowMarkdown`**          | `false`（平台不渲染，格式化器自动剥离 `#` / `**` / 链接语法为纯文本）                                                                                   |
| **`maxTitleChars`**          | **20**（按 Unicode 字素簇 `Intl.Segmenter({ granularity: 'grapheme' })` 计数，含 Emoji 与 ASCII 均计 1 单位）                                           |
| **`maxBodyWeight`**          | **1,000** 字素簇（推荐 **300–750** 单位；超长在 `formatted.warnings` 告警）                                                                             |
| **`hashtagRange`**           | `[3, 6]`（文末附 3–6 个 `#话题` 标签）                                                                                                                  |
| **结构偏好 (`systemNotes`)** | `formatted.titleOptions` 产出 3 个强钩子/痛点备选标题；极短分段（每段 1–3 句、空行分隔）；Emoji 锚点密度对齐博主 `emojiPer1kUnits` 基线，禁止 AI 卡片体 |

### 2.4 `wechat`（微信公众号）

| 字段 / 维度                            | 规格约束                                                                                                                                               |
| :------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`allowMarkdown`**                    | `true`（标准干净 Markdown，直接兼容 md2wechat 等外部排版器）                                                                                           |
| **`maxTitleChars` / `maxDigestChars`** | 标题建议 `≤ 30` 字（`titleOptions` 给 3 个备选）；摘要 `subtitleOrDigest ≤ 120` 字                                                                     |
| **`recommendedRange`**                 | **1,500–4,500 字当量**                                                                                                                                 |
| **`maxBoldSentenceRate`**              | `0.08`（关键判断句允许 `**加粗**`，但单篇加粗句占比不超过 8%，防止满屏加粗）                                                                           |
| **结构偏好 (`systemNotes`)**           | 导语 3–5 句内直接进入争议或实测结果；二级标题 `##` 推进扫读节奏；配图位用 `<!-- 图：... -->` 注释标出；结尾以思考/提问收口，不加“点赞在看转发”模板套话 |

---

## 3. `ChannelFormatter` 输出契约

所有渠道的格式化函数统一返回 `FormattedChannelDraft`（见 [07-interfaces.md §4](07-interfaces.md)）：

- 对 `x` 校验每条推文经 `twitter-text` 测算的权重，若单句本身超过 280 权重，记录到 `warnings` 并提示局部切句；
- 对 `xiaohongshu` 剥离残留 Markdown 标记并统计字素簇长度；
- 对所有渠道**严禁追加任何“AI 生成”标注或水印后缀**。
