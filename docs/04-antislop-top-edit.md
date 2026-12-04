# 04 · Anti-slop 规则引擎与 Top-Edit 清洗流水线

本文档定义 `realTalk` 的 Anti-slop 规则 DSL、中英文 AI 圈内置规则包、基于作者真实基线的动态豁免策略，以及「确定性优先、保护区全覆盖」的 Top-Edit 执行顺序。

---

## 1. 设计原则：清洗与声线解耦

不在 `Writer` 的 System Prompt 中堆砌几十条“不要写 A/B/C”，而是通过两道关卡协同处理：

1. **中游审稿 (`EditorialCritic`)**：读取少量高权重规则提示，重点消灭空洞总结段、逻辑跳跃和通稿腔；
2. **下游外科手术 (`TopEditor`)**：先执行 100% 确定性正则与排版修复；仅将剩余 `severity: 'block'` 命中的**单句 ±1 句上下文**交给轻量模型局部替换，绝不重写整段。

---

## 2. 规则结构与作者基线动态豁免

每条内置规则遵循 `AntiSlopRule` 契约，支持**每千字/词频率阈值 (`maxPer1k`)** 与 **单篇次数阈值 (`maxPerDoc`)**（例如“允许出现 1 次但禁止重复”）：

```ts
// 规则判定逻辑（核心概念）
// 1. 若命中次数 <= rule.maxPerDoc（如 1），放行第 1 次，仅对第 2 次及以后产出 Finding
// 2. 若规则属于作者基线可校准项（如中文破折号 '——'、英文 em-dash '—'、感叹号）：
//    动态阈值 = max(defaultMaxPer1k, authorMean + 1.5 * authorStdev)
```

> **为什么需要作者基线动态豁免？**
> 许多优秀英文技术博主本身非常喜欢用 em-dash `—` 制造口语停顿（如每千词 10 次），盲目一刀切清除所有破折号反而会毁掉原作者的真实节奏。利用 `StyleProfile.measurements` 中保存的 `{ mean, stdev }`，只有当 AI 输出的密度超出原作者自身基线 $\mu + 1.5\sigma$ 时才触发清洗。

---

## 3. 中英文 AI 垂类内置规则包（MVP）

### 3.1 中文 AI 博主重灾区规则

| 规则 ID                | 类别             | 匹配模式                                                                                                       | 触发门槛                      | 修复策略                                                     |
| :--------------------- | :--------------- | :------------------------------------------------------------------------------------------------------------- | :---------------------------- | :----------------------------------------------------------- |
| `zh-slop-buzzwords`    | 公关大词         | `赋能`、`抓手`、`生态矩阵`、`范式转移`、`颠覆性创新`、`里程碑式突破`、`闭环`（仅非技术控制词组如`形成.*闭环`） | `maxPerDoc: 0`                | `llm` 替换为具体机制/动作                                    |
| `zh-slop-openers`      | AI 导语/总结腔   | `值得注意的是`、`不可否认的是`、`总而言之`、`综上所述`、`由此可见`、`毫无疑问`、`归根结底`                     | `maxPerDoc: 0`                | 句首安全 `delete` 或换口语过渡                               |
| `zh-slop-metaphors`    | 翻译腔通稿比喻   | `掀起了新一轮.*浪潮`、`揭开了.*序幕`、`重塑了.*格局`、`堪称一场.*革命`                                         | `maxPerDoc: 0`                | `llm` 删去空洞修辞，直述影响                                 |
| `zh-struct-not-but`    | 对称对比套话     | `不是.{1,20}，而是`、`不仅.{1,20}，更`                                                                         | `maxPerDoc: 1`（保留第 1 次） | `llm` 将超频处改为直陈句                                     |
| `zh-struct-emoji-card` | AI 清单卡片模板  | 连续 `≥ 3` 行 `^(✅\|🚀\|💡\|🔥)\s*\*\*[^*]+\*\*[：:]`                                                         | `wechat` / `newsletter` 禁止  | `llm` 改写为自然段或普通列表                                 |
| `zh-punct-cjk-width`   | 全半角与混排标点 | 中文字符紧邻半角 `,` `;` `:`（已遮罩代码/URL/数字比例外）；异常高密度 `——`                                     | 动态校准                      | `punct` 确定性修复（遵循作者 `panguSpacingRate` 与全角偏好） |

### 3.2 英文 AI 博主重灾区规则

| 规则 ID               | 类别         | 匹配模式                                                                                                           | 触发门槛       | 修复策略                           |
| :-------------------- | :----------- | :----------------------------------------------------------------------------------------------------------------- | :------------- | :--------------------------------- |
| `en-slop-vocab`       | 高频 AI 词   | `delve`, `tapestry`, `testament`, `underscore`, `paramount`, `pivotal`, `meticulous`, `intricate`                  | `maxPerDoc: 0` | `llm` 换具体动词/名词              |
| `en-slop-transitions` | 套路过渡     | `It's worth noting that`, `In today's fast-paced world`, `At the end of the day`, `In conclusion`, `Let's dive in` | `maxPerDoc: 0` | `delete` 或局部改写                |
| `en-struct-contrast`  | 对偶句式     | `It's not (just )?about .+?, it's about`, `Not only .+, but also`                                                  | `maxPerDoc: 1` | `llm` 改写超频句                   |
| `en-punct-emdash`     | Em-dash 超频 | `—` 频率超出 `max(3.0, authorMean + 1.5 * authorStdev)` per 1k words                                               | 动态校准       | `punct` 超额部分拆为逗号/括号/句号 |

### 技术词白名单（防误杀）

内置 AI 技术术语白名单（如 `closed-loop control`、`self-attention`、`landscape` 在 `RL loss landscape` 语境下不触发），并支持用户通过 `realtalk.config.json` 的 `antislop.whitelistTerms` 追加项目专有词。

---

## 4. Top-Edit 5 步执行顺序（全保护区遮罩）

```mermaid
flowchart LR
  IN["输入草稿"] --> M["1. 全量遮罩<br/>Fenced Code + 所有行内代码 `...` + 引用 + URL + 数字/比例(16:9, 1.024) + CLI Flags"]
  M --> S["2. 规则扫描<br/>产出带精确字符偏移的 Finding[]"]
  S --> F1["3. 确定性修复 (零 LLM)<br/>全半角标点 / 盘古之白 / em-dash 限额 / 句首冗余词删除 / 安全替换"]
  F1 --> F2{"仍有 severity='block' 命中?"}
  F2 -- "是" --> LLM["4. TopEditor 局部修复<br/>仅传命中句 ±1 句上下文 + 二次防回归扫描"]
  F2 -- "否" --> R["5. 还原全部 [[MASK_i]] → 渠道格式化"]
  LLM --> R
```

> **防误伤与防回归护栏**：
> 1. 所有行内代码 `` `a,b` ``、时间戳 `12:30`、比例 `16:9`、小数 `3.14` 与千分位 `1,024` 在步骤 1 全部遮罩，绝不会被步骤 3 的 `cjk-fullwidth` 改坏；
> 2. `TopEditor` 返回的局部改写句必须二次运行步骤 2 规则扫描，防止“按下葫芦浮起瓢”；若单句改写长度偏离原句超过 `±60%`，写入 `QualityReport.warnings`。

---

## 5. M5 扩展：独立推理期 Slop 挖掘工作流

在 M5 阶段提供离线分析命令 `rt antislop mine`：使用一组标准 AI 话题提示词让目标模型生成测试语料，与用户自备的公开高质量人类参考语料对比 1–3 元 n-gram 归一化频率比，结合白名单过滤输出候选 `AntiSlopRule` JSON 供审阅合入，全流程独立实现，不依赖任何第三方非商用或无许可源码。
