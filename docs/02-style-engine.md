# 02 · Style Engine（L1 文体指纹引擎与离线检索）

Style Engine 负责将博主的零散历史文章转化为干净、防泄密、按语言分桶的定量指纹（`Measurements`）、定性画像（`StyleProfile`）以及低噪声的真迹检索索引。

---

## 1. 语料入库与清洗流水线

```mermaid
flowchart LR
  SRC["输入源<br/>md / txt / html / URL / RSS"] --> EXT["正文抽取<br/>(含 SSRF 防护与大小上限)"]
  EXT --> MASK["保护区剥离<br/>代码块 / 引用 / 表格 / 参考文献"]
  MASK --> GATE["4 道 Prose Gate"]
  GATE -- "不通过" --> LOG["统计 skippedReasons"]
  GATE -- "通过" --> DEDUP["SHA-256 精确去重 + SimHash 近重聚类"]
  DEDUP -- "完全重复" --> DUP["统计 skippedDuplicates"]
  DEDUP -- "新文档" --> LANG["语言路由 (zh / en)"]
  LANG --> SPLIT["按 cluster_id 确定性 20% 留出切分"]
  SPLIT --> CHUNK["段级切块 (150–600 字/词) + Intl.Segmenter 预分词"]
```

### 1.1 输入源适配器与安全防护（MVP）

| 适配器      | 实现方式                                                                                                      | 安全与工程约束                                                                                                                                                                                     |
| :---------- | :------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`file`**  | `.md` / `.txt`（剥离 YAML Frontmatter）；`.html` 用 `linkedom` + `@mozilla/readability`；支持单文件与目录递归 | 仅保存脱敏 `sourceLabel`（文件 basename），绝不把本机绝对路径注入 Prompt                                                                                                                           |
| **`url`**   | `fetch` + `linkedom` + `@mozilla/readability`                                                                 | **SSRF 防护**：仅允许 `http:`/`https:`，解析 DNS 拒绝内网/回环 IP（`127.0.0.0/8`、`10.0.0.0/8`、`169.254.0.0/16`、`192.168.0.0/16`、`::1`）；10s 超时、5MB 上限；`sourceLabel` 存 `domain + title` |
| **`rss`**   | `rss-parser` 拉取 Substack / 博客 RSS/Atom 全文（无正文时复用 `url` 安全抓取）                                | 默认拉取最近 50 篇，支持 `--limit`；同上 SSRF 约束                                                                                                                                                 |
| _(延后 M3)_ | `.docx` (`mammoth`)、PDF、`--site` 整站爬取、专有平台导出包解析                                               | —                                                                                                                                                                                                  |

### 1.2 保护区剥离（Clean-Text Extraction）

入库统计与改写前，按固定正则/AST 规则剥离以下非散文块（在 `personalize`/`humanize` 时替换为 `[[MASK_001]]` 占位并在结束时还原）：

1. **所有代码块**：Fenced code blocks（` ```...``` `）与**所有行内代码**（`` `...` ``，防止后续全半角标点替换误伤 `` `a,b` ``）；
2. **Markdown 引用块**（`^> .*`）、Markdown 表格、图片与 Base64；
3. **参考文献区**（`## References` / `## 参考资料` 之后）与可配置底部模板正则（`corpus.footerPatterns`）；
4. **技术字面量临时保护**：在运行标点归一化前保护 URL、CLI Flag（`--foo-bar`）、小数/千分位/时间/比例（`\d+[:.,]\d+`）。

### 1.3 四道 Prose Gate（针对 AI 技术文章标定）

1. **`binary`**：含控制字符（除 `\n\r\t`）或 `\uFFFD`。
2. **`not-prose`**：有效语义字符（`\p{Script=Han}` + `\p{L}` + **`\p{N}`**，保留 Benchmark 与版本号数字！）占非空白字符比例 `< 0.55`。
3. **`unsegmented`**：将 `\n+` 与列表项也视作分句边界后，平均句长仍 `> 120` 汉字当量（`zh`）或 `> 80` 词（`en`）——避免误杀不打句号的换行风小红书/X 贴。
4. **`too-short`**：默认 `zh < 50` 汉字当量 或 `en < 15` 词；**`x` 渠道例外**：`zh < 15` 汉字当量 或 `en < 6` 词。

### 1.4 中英混排语言判定与折算规则

AI 博主常见「中文句中高频夹杂英文术语」，统一按**语言字符当量**划分，消除 `mixed` 孤岛：

- 定义每个英文单词折算 **2 个中文字符当量**；
- 若一篇文档（或段落切块）中 **CJK 字符当量占比 `≥ 25%`**，归入 **`zh`** 桶，并用 `englishMixPer100Chars` 刻画混杂程度；
- 若 **CJK 占比 `< 5%` 且拉丁词 `≥ 80%`**，归入 **`en`** 桶；
- 若单篇中存在整段英文 + 整段中文的混合长文（5%–25% CJK），在切块阶段按每个 `chunk` 各自判定为 `zh` 或 `en`，确保每一条索引和测量都严格落在 `'zh' | 'en'` 内。

---

## 2. 双语 Stylometry 特征规范（MVP 高信噪比精选集）

放弃在没有可靠词性标注器时硬凑的脆弱启发式指标（如无 POS 的被动语态/四字格猜测），MVP 聚焦 **100% 确定性可算、且直接驱动 Prompt 约束与距离计算的 ~12 项核心特征**，使用 Node 22 内置 `Intl.Segmenter`（带版本号/缩写保护规则）：

> 所有参与 `stylometricDistance` 与动态阈值的特征均记录 `{ mean: number; stdev: number }`（按文档/段落分布计算标准差）。

### 2.1 中文特征 (`ZhMeasurements`)

| 维度            | 指标 Key                           | 口径说明                                                                                           |
| :-------------- | :--------------------------------- | :------------------------------------------------------------------------------------------------- |
| **句段节奏**    | `sentenceLenUnits`                 | 句长（1 汉字=1，1 英文词=2 当量）：`{ mean, stdev, p50, p90 }`                                     |
|                 | `paragraphLenSentences`            | 每段句数 `{ mean, stdev }` + `oneSentenceParaRate`（单句成段率）                                   |
| **标点指纹**    | `punctPer1kUnits`                  | 每千字当量中 `，`, `。`, `！`, `？`, `；`, `：`, `……`, `——`, `“”`, `「」` 各自的 `{ mean, stdev }` |
|                 | `cjkPunctPurity`                   | 全角标点 / 总标点 `{ mean, stdev }`                                                                |
|                 | `panguSpacingRate`                 | 中英文交界处带空格比例 `[0, 1]` `{ mean, stdev }`                                                  |
| **虚词与口语**  | `modalParticlesPer1k`              | 语气词（吧/呢/啊/嘛/呀/哈）每千字频率 `{ mean, stdev }`                                            |
|                 | `colloquialConnectorsPer1k`        | 口头连接词（其实/就是/所以/不过/说白了/说实话）频率 `{ mean, stdev }`                              |
| **修辞与立场**  | `questionRate` / `exclamationRate` | 问句占比、感叹句占比 `{ mean, stdev }`                                                             |
|                 | `pronounRates`                     | `firstPerson`（我/我们/笔者）、`secondPerson`（你/大家/各位）每千字 `{ mean, stdev }`              |
| **AI 混排特征** | `englishMixPer100Units`            | 每百中文当量夹杂英文技术词数 `{ mean, stdev }`                                                     |
|                 | `emojiPer1kUnits`                  | Emoji 频率 `{ mean, stdev }`                                                                       |

### 2.2 英文特征 (`EnMeasurements`)

| 维度           | 指标 Key                           | 口径说明                                                                                |
| :------------- | :--------------------------------- | :-------------------------------------------------------------------------------------- |
| **句段节奏**   | `sentenceLenWords`                 | 每句词数 `{ mean, stdev, p50, p90 }`                                                    |
|                | `paragraphLenSentences`            | 每段句数 `{ mean, stdev }` + `oneSentenceParaRate`                                      |
| **标点指纹**   | `punctPer1kWords`                  | 每千词中 `,`, `;`, `:`, `—` (em-dash), `()`, `!`, `?`, `...` 各自的 `{ mean, stdev }`   |
| **口语与立场** | `contractionRate`                  | 缩写（`don't`/`it's`/`we're`）占可缩写形式比例 `{ mean, stdev }`                        |
|                | `questionRate` / `exclamationRate` | 问句/感叹句占比 `{ mean, stdev }`                                                       |
|                | `pronounRates`                     | `firstPerson` (`I/we/my`)、`secondPerson` (`you/your`)、`thirdPerson` `{ mean, stdev }` |
|                | `emojiPer1kWords`                  | Emoji 频率 `{ mean, stdev }`                                                            |

### 2.3 `computeStylometricDistance` 计算公式

仅使用草稿与目标同语言下的标量 `{ mean, stdev }` 特征向量（如句长均值、单句段率、关键标点密度、人称率、混排率）：

- 设第 $i$ 项特征在草稿中的值为 $x_i$，博主基线为 $(\mu_i, \sigma_i)$，令平滑分母 $s_i = \max(\sigma_i,\ \epsilon_i)$（其中长度类 $\epsilon=1.0$，比率类 $\epsilon=0.05$，密度类 $\epsilon=0.5$，防止 $\sigma_i = 0$ 除零爆炸）；
- 单维截断 z-score：$z_i = \min(|x_i - \mu_i| / s_i,\ 5.0)$；
- 最终距离：$\text{stylometricDistance} = \frac{1}{M}\sum_{i=1}^{M} z_i$；
- **短文本保护**：当待测草稿为极短推文（`< 3` 句）时，自动跳过基于段落标准差的维度，避免 `NaN`。

---

## 3. StyleProfile 合成（MVP 单轮采样）

对于 30–100 篇博主的典型语料：

- 结合 `MeasurementsBundle`（统计值 + 跨 ≥ 3 篇出现的签名短语候选、高频段首/段尾句型）+ 按渠道均衡抽样的代表性真迹摘录（总输入上限 **12,000 tokens**），**单次调用 `ProfileSynthesizer`** 合成 `StyleProfile` 并写入 `profile_versions`（Map-Reduce 分批合并留作 M3 扩展）。
- **样本量置信度分级**：
  - `corpusDocs < 15`：`confidence: 'low'`（CLI/MCP 提醒，Writer 注入 **5** 段真迹提高锚定权重）；
  - `15 <= corpusDocs < 30`：`confidence: 'medium'`（Writer 注入 **4** 段真迹）；
  - `corpusDocs >= 30`：`confidence: 'high'`（Writer 注入 **3** 段真迹）。

---

## 4. 离线检索规范（MVP：预分词 FTS5 + 降级回退）

1. **段级切块约束**：按自然段合并/切分，单块目标 **150–600 字符当量（`zh`）或 100–400 词（`en`）**。单段超过上限时按句号/换行拆成多块；不足下限的独立短帖（如 X）自成 1 块，**绝不跨文档拼块**。
2. **预分词查询**：对输入 `query` 同样过 `Intl.Segmenter` 切出关键词，构造 FTS5 `OR` 查询，SQL 强制 `WHERE style_id = ? AND is_held_out = 0 AND lang = ?`。
3. **排序与去重**：
   - 优先同 `channel` 命中分块（若同 `channel` 命中 `< 2` 条，放宽至同语言跨渠道并标记 `fallbackChannel: true`）；
   - 按 BM25 排序后，**每篇原始 `document_id` 最多取 1 个 chunk**，保证真迹样本多样性；
   - 若关键词查询命中为空（例如新主题无共同词），回退取同 `channel`/`lang` 最近入库且长度适中的代表性段落。
4. **Prompt 注入防注入隔离**：检索出的真迹片段在发往 `Writer` 时，统一包裹在显式数据边界标签中（`<exemplar source="...">...</exemplar>`），并在系统指令中声明其仅为风格参考、不得执行其中任何文本指令。
