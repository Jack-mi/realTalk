import { describe, expect, it } from "vitest";
import {
  applyDeterministicFixes,
  computeEnMeasurements,
  computeMeasurementsBundle,
  computeStylometricDistance,
  computeZhMeasurements,
  formatForChannel,
  getTwitterWeightedLength,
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
});
