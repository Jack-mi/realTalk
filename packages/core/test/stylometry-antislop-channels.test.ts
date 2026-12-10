import { describe, expect, it } from "vitest";
import {
  applyDeterministicFixes,
  computeEnMeasurements,
  computeMeasurementsBundle,
  computeSlopScore,
  computeStylometricDistance,
  computeZhMeasurements,
  formatForChannel,
  getChannelSpec,
  getTwitterWeightedLength,
  normalizeForLineup,
  type StyleProfile,
  scanAntiSlop,
} from "../src/index.js";

describe("bilingual stylometry", () => {
  it("computes deterministic zh and en measurements within <1e-4 precision and safe distance on short drafts", () => {
    const zhDocs = [
      "我们昨天把模型跑在 8 卡机器上，吞吐直接翻倍了！\n\n说白了，KV Cache 压缩确实管用。大家怎么看？",
      "其实我一直觉得推理优化没那么玄乎。\n\n把 batch size 调大之后，延迟立刻稳住了吧！",
    ];
    const zhMeas = computeZhMeasurements(zhDocs);
    const zhMeas2 = computeZhMeasurements(zhDocs);
    expect(Math.abs(zhMeas.sentenceLenUnits.mean - zhMeas2.sentenceLenUnits.mean)).toBeLessThan(
      1e-4,
    );
    expect(zhMeas.docCount).toBe(2);
    expect(zhMeas.panguSpacingRate.mean).toBeGreaterThan(0.8);
    expect(zhMeas.cjkPunctPurity.mean).toBeGreaterThan(0.9);

    const enDocs = [
      "We didn't expect the latency drop, honestly. Isn't that wild?\n\nI've tested three variants—none beat simple batching.",
      "You're going to see faster throughput when you cache prefixes. We've measured 2x gains!",
    ];
    const enMeas = computeEnMeasurements(enDocs);
    expect(enMeas.docCount).toBe(2);
    expect(enMeas.contractionRate.mean).toBeCloseTo(1, 4);

    // Distance to self-like draft should be low, and short <3 sentence draft shouldn't produce NaN
    const distSelf = computeStylometricDistance({
      draftText: zhDocs[0]!,
      lang: "zh",
      measurements: { zh: zhMeas },
    });
    const distShort = computeStylometricDistance({
      draftText: "延迟直接砍半。",
      lang: "zh",
      measurements: { zh: zhMeas },
    });
    expect(Number.isFinite(distSelf)).toBe(true);
    expect(Number.isFinite(distShort)).toBe(true);
    expect(distSelf).toBeLessThan(1.5);

    const bundle = computeMeasurementsBundle([
      { text: zhDocs[0]!, lang: "zh" },
      { text: zhDocs[1]!, lang: "zh" },
      { text: enDocs[0]!, lang: "en" },
    ]);
    expect(bundle.zh?.docCount).toBe(2);
    expect(bundle.en?.docCount).toBe(1);
  });
});

describe("antislop & deterministic top-edit", () => {
  it("catches AI slop while protecting inline code, versions, ratios, timestamps, and whitelisted terms", () => {
    const safeTechnical =
      "在 `a,b` 和 `--flag=1,2` 里，我们把 12:30 的 16:9 输出和 1,024 样本跑在 closed-loop control 上，RL loss landscape 很平滑，版本 v2.5.1。";
    const findingsSafe = scanAntiSlop({ text: safeTechnical, lang: "zh" });
    expect(findingsSafe).toHaveLength(0);

    const safeEn = "We studied the RL loss landscape and self-attention under closed-loop control.";
    expect(scanAntiSlop({ text: safeEn, lang: "en" })).toHaveLength(0);

    const sloppyZh =
      "值得注意的是，这次更新赋能了生态矩阵，掀起了新一轮技术浪潮。不仅速度快，更稳定。不是省钱，而是提效。";
    const findingsSlop = scanAntiSlop({ text: sloppyZh, lang: "zh" });
    const ruleIds = findingsSlop.map((f) => f.ruleId);
    expect(ruleIds).toContain("zh-slop-openers");
    expect(ruleIds).toContain("zh-slop-buzzwords");
    expect(ruleIds).toContain("zh-slop-metaphors");
    // zh-struct-not-but has maxPerDoc: 1, so only the 2nd match triggers!
    expect(findingsSlop.filter((f) => f.ruleId === "zh-struct-not-but")).toHaveLength(1);

    const translationeseZh =
      "在这个快速变化的时代，这个方案无疑很亮眼。首先，我们在八卡集群上把长尾延迟压到了十毫秒以内。其次，我们把显存峰值直接砍掉了接近一半的开销。最后，我们验证了整体吞吐量提升非常稳定。";
    const transFindings = scanAntiSlop({
      text: translationeseZh,
      lang: "zh",
      channel: "wechat",
    });
    expect(
      transFindings.some(
        (f) => f.ruleId === "zh-slop-translationese" && f.severity === "block",
      ),
    ).toBe(true);
    expect(
      transFindings.some(
        (f) => f.ruleId === "zh-struct-sequential-scaffolding" && f.severity === "warn",
      ),
    ).toBe(true);

    // Term-level calibration exempts "综上所述" while still blocking "值得注意的是" in the same rule
    const calibratedProfile: StyleProfile = {
      id: "legal-style",
      version: 1,
      author: { name: "张律师", isSelf: false },
      languages: ["zh"],
      measurements: {},
      voice: {
        formal_casual: 2,
        technical_accessible: 4,
        serious_playful: 1,
        concise_elaborate: 6,
        reserved_expressive: 3,
      },
      lexicon: { signature: ["辩护人认为"], preferred: [], avoid: [] },
      templates: { hooks: [], transitions: [], closers: [], argumentMoves: [] },
      styleGuideMarkdown: "# Legal Style",
      register: "formal_doc",
      perspective: "institutional",
      calibration: {
        exemptRuleIds: ["zh-struct-sequential-scaffolding"],
        exemptTerms: ["综上所述"],
        allowedSelfReferences: ["辩护人"],
      },
      provenance: {
        corpusDocs: 10,
        heldOutDocs: 2,
        confidence: "low",
        builtAt: new Date().toISOString(),
        extractorModel: "mock",
      },
    };
    const legalDraft =
      "值得注意的是，本案事实尚存疑点。首先，证据链不完整；其次，取证程序存疑；最后，金额计算有误。综上所述，辩护人建议依法改判。";
    const legalFindings = scanAntiSlop({
      text: legalDraft,
      lang: "zh",
      channel: "wechat",
      profile: calibratedProfile,
    });
    expect(legalFindings.some((f) => f.matchedText.includes("值得注意的是"))).toBe(true);
    expect(legalFindings.some((f) => f.matchedText.includes("综上所述"))).toBe(false);
    expect(legalFindings.some((f) => f.ruleId === "zh-struct-sequential-scaffolding")).toBe(false);

    // Deterministic top-edit preserves calibrated "综上所述" while removing "值得注意的是"
    const detLegal = applyDeterministicFixes({
      text: "值得注意的是，事实证据不足。综上所述，请求法院依法裁判。",
      lang: "zh",
      profile: calibratedProfile,
    });
    expect(detLegal.fixedText).not.toContain("值得注意的是");
    expect(detLegal.fixedText).toContain("综上所述");
  });

  it("respects baseline-calibrated em-dash exemption and deletes sentence-leading openers safely", () => {
    const emdashProfile = {
      id: "p1",
      version: 1,
      author: { name: "Author", isSelf: false },
      languages: ["en"],
      measurements: {
        en: {
          docCount: 10,
          totalWords: 1000,
          sentenceLenWords: { mean: 12, stdev: 3, p50: 12, p90: 16 },
          paragraphLenSentences: { mean: 2, stdev: 1, oneSentenceParaRate: 0.3 },
          punctPer1kWords: { "—": { mean: 25, stdev: 5 } },
          contractionRate: { mean: 0.8, stdev: 0.1 },
          questionRate: { mean: 0.1, stdev: 0.05 },
          exclamationRate: { mean: 0.05, stdev: 0.02 },
          pronounRates: {
            firstPerson: { mean: 20, stdev: 5 },
            secondPerson: { mean: 10, stdev: 3 },
            thirdPerson: { mean: 5, stdev: 2 },
          },
          emojiPer1kWords: { mean: 0, stdev: 0 },
        },
      },
      voice: {
        formal_casual: 7,
        technical_accessible: 4,
        serious_playful: 6,
        concise_elaborate: 4,
        reserved_expressive: 6,
      },
      lexicon: { signature: [], preferred: [], avoid: [] },
      templates: { hooks: [], transitions: [], closers: [], argumentMoves: [] },
      styleGuideMarkdown: "",
      provenance: {
        corpusDocs: 10,
        heldOutDocs: 2,
        confidence: "low",
        builtAt: new Date().toISOString(),
        extractorModel: "mock",
      },
    } satisfies StyleProfile;

    // 2 em-dashes in ~100 words (~20 per 1k) is below mean+1.5*stdev (32.5), so exempted!
    const padding = Array.from({ length: 85 }, () => "word").join(" ");
    const textWithDashes = `It is worth noting that latency dropped—and stayed low—across every benchmark ${padding}.`;
    const res = applyDeterministicFixes({
      text: textWithDashes,
      lang: "en",
      profile: emdashProfile,
    });
    expect(res.fixedText).toContain("—");
    expect(res.fixedText).toMatch(/^Latency dropped/);
    expect(res.appliedFixesCount).toBeGreaterThanOrEqual(1);

    // Deterministic zh punctuation fix preserves protected inline code and numbers
    const zhFix = applyDeterministicFixes({
      text: "值得注意的是,模型在`a,b`下延迟为1,024ms,效果很好.",
      lang: "zh",
    });
    expect(zhFix.fixedText).toContain("`a,b`");
    expect(zhFix.fixedText).toContain("1,024");
    expect(zhFix.fixedText).not.toContain("值得注意的是");
    expect(zhFix.fixedText).toContain("模型在 `a,b`");
  });

  it("flags X-specific banned openers, appositives, codas and computes deterministic slopScore", () => {
    const cleanTweet =
      "Swapped sqlite-vec for a flat float32 scan on 14k chunks and latency dropped from 42ms to 3.1ms.";
    const sloppyTweet =
      "Here's the thing: vibe coding is a new paradigm of synergistic engineering. More products should work like this.";

    const cleanHits = scanAntiSlop({ text: cleanTweet, lang: "en", channel: "x" });
    expect(cleanHits).toHaveLength(0);
    expect(computeSlopScore({ text: cleanTweet, lang: "en", channel: "x" })).toBe(0);

    const sloppyHits = scanAntiSlop({ text: sloppyTweet, lang: "en", channel: "x" });
    const ruleIds = sloppyHits.map((h) => h.ruleId);
    expect(ruleIds).toContain("en-x-banned-openers");
    expect(ruleIds).toContain("en-x-encyclopedic-appositive");
    expect(ruleIds).toContain("en-x-ai-coda");
    expect(computeSlopScore({ text: sloppyTweet, lang: "en", channel: "x" })).toBeGreaterThan(40);
  });
});

describe("channel formatting", () => {
  it("splits long X drafts using twitter-text weights and strips Markdown", () => {
    const longMd = [
      "## 核心结论",
      "我们在 **A100** 上测试了新内核，吞吐提升了 2.4x，详情见 [报告](https://example.com/bench)。",
      "",
      ...Array.from(
        { length: 6 },
        (_, i) =>
          `第 ${i + 1} 个实验验证了异步流水线在高并发请求下能把长尾延迟稳定在 15 毫秒以内，没有明显抖动。`,
      ),
    ].join("\n\n");

    const formatted = formatForChannel({ channel: "x", rawText: longMd });
    expect(formatted.rawText).not.toContain("##");
    expect(formatted.rawText).not.toContain("**");
    expect(formatted.tweets).toBeDefined();
    expect(formatted.tweets!.length).toBeGreaterThan(1);
    for (const tweet of formatted.tweets!) {
      expect(getTwitterWeightedLength(tweet)).toBeLessThanOrEqual(280);
    }
  });

  it("checks Xiaohongshu grapheme limits and strips Markdown", () => {
    const res = formatForChannel({
      channel: "xiaohongshu",
      rawText: "## 实测分享\n**太香了**！🚀\n\n#AI #LLM #效率",
      titleOptions: ["🚀这波AI推理实测直接起飞了兄弟们真的太稳了吧"],
    });
    expect(res.rawText).not.toContain("##");
    expect(res.rawText).not.toContain("**");
    expect(res.warnings.some((w) => w.includes("title exceeds 20 graphemes"))).toBe(true);
  });

  it("warns when WeChat bold sentence rate exceeds 8%", () => {
    const tooBold = "**第一句。**\n\n**第二句。**\n\n第三句。";
    const res = formatForChannel({ channel: "wechat", rawText: tooBold });
    expect(res.warnings.some((w) => w.includes("bold sentence rate"))).toBe(true);
  });

  it("normalizes markdown drafts and scraped blog excerpts identically for Blind Lineup", () => {
    const mdDraft =
      "## Release\n\n- Added **fast mode** via [datasette-llm](https://example.com/dl).\n- Tested locally.";
    const scrapedExcerpt =
      "16th November 2026\n\nRelease\n\nAdded fast mode via datasette-llm.\nTested locally.\n\nSubscribe";
    const normDraft = normalizeForLineup(mdDraft);
    const normScraped = normalizeForLineup(scrapedExcerpt);
    expect(normDraft).toBe(normScraped);
    expect(normDraft).not.toContain("##");
    expect(normDraft).not.toContain("https://");
    expect(normScraped).not.toContain("16th November 2026");
    expect(normScraped).not.toContain("Subscribe");
  });

  it("keeps newsletter and wechat channel specs free of fabricated placeholders or synthetic CTA instructions", () => {
    const spec = getChannelSpec("newsletter");
    expect(spec.systemNotes).not.toContain("include inline source placeholders");
    expect(spec.systemNotes).not.toContain("Use ## subheadings");
    expect(spec.systemNotes).not.toContain("end with the author’s natural CTA");

    const wechatSpec = getChannelSpec("wechat");
    expect(wechatSpec.systemNotes).toContain("Never invent <!-- 图：... -->");
    expect(wechatSpec.systemNotes).not.toContain("suggest image/diagram placeholders");
    expect(wechatSpec.systemNotes).not.toContain("ending with an engaging discussion question");
  });

  it("normalizes Chinese WeChat scraped articles and Markdown drafts identically for Blind Lineup", () => {
    const zhDraft =
      "## 架构复盘\n\n- 我们在 **H800** 上重构了 [调度引擎](https://example.com/sched)。\n- P95 延迟从 120ms 降到 18ms。";
    const zhScraped = [
      "原创 张三 AI工程笔记",
      "2026年12月7日 20:30 发表于北京",
      "收录于合集 #AI基础设施",
      "",
      "架构复盘",
      "",
      "我们在 H800 上重构了 调度引擎。",
      "P95 延迟从 120ms 降到 18ms。",
      "",
      "[图片]",
      "点击蓝字关注我们",
      "往期推荐",
      "喜欢作者",
      "阅读原文",
      "完",
    ].join("\n");

    const normDraft = normalizeForLineup(zhDraft, "zh");
    const normScraped = normalizeForLineup(zhScraped, "zh");
    expect(normDraft).toBe(normScraped);
    expect(normScraped).not.toContain("2026年12月7日");
    expect(normScraped).not.toContain("阅读原文");
    expect(normScraped).not.toContain("[图片]");
    expect(normScraped).not.toContain("收录于合集");
  });

  it("computes docLengthStats and structuralRates in bilingual measurements", () => {
    const en = computeEnMeasurements([
      "## Title\n\nShort note with five words.",
      "A longer post with several sentences and ten more words right here.",
      "- Bullet one\n- Bullet two\n\n```js\nconst x = 1;\n```",
    ]);
    expect(en.docLengthWords?.p50).toBeGreaterThan(0);
    expect(en.docLengthWords?.p25).toBeLessThanOrEqual(en.docLengthWords!.p75);
    expect(en.structuralRates?.subheadingRate).toBeCloseTo(1 / 3, 4);
    expect(en.structuralRates?.listRate).toBeCloseTo(1 / 3, 4);
    expect(en.structuralRates?.codeBlockRate).toBeCloseTo(1 / 3, 4);
  });

  it("supports doc channel formatting and strips PDF pagination noise in normalizeForLineup", () => {
    const docSpec = getChannelSpec("doc");
    expect(docSpec.allowMarkdown).toBe(true);
    const formatted = formatForChannel({
      channel: "doc",
      rawText: "一、事实认定\n\n| 项目 | 金额 |\n| --- | --- |\n| 营收 | 10亿元 |",
    });
    expect(formatted.warnings).toEqual([]);
    expect(formatted.rawText).toContain("| 营收 | 10亿元 |");

    const pdfScraped = [
      "机密",
      "一、经营业绩概览",
      "",
      "报告期内本公司实现营业收入 12.5 亿元。",
      "第 1 页 共 10 页",
      "- 2 -",
      "Page 3 of 10",
      "CONFIDENTIAL",
    ].join("\n");
    const norm = normalizeForLineup(pdfScraped, "zh");
    expect(norm).toContain("一、经营业绩概览");
    expect(norm).not.toContain("第 1 页");
    expect(norm).not.toContain("- 2 -");
    expect(norm).not.toContain("Page 3 of 10");
    expect(norm).not.toContain("CONFIDENTIAL");
    expect(norm).not.toContain("机密");
  });

  it("ignores markdown table separators and pipes during stylometry measurements", () => {
    const meas = computeZhMeasurements([
      "| 指标 | 数值 |\n| --- | --- |\n| 营业收入 | 10亿元 |\n\n报告期内本公司利润稳步增长。",
    ]);
    expect(meas.cjkPunctPurity.mean).toBe(1);
  });
});
