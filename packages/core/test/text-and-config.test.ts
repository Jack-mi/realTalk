import { describe, expect, it } from "vitest";
import {
  checkConfigHealth,
  checkVerbatimOverlap,
  computeSimHash64,
  detectLang,
  evaluateProseGate,
  extractCleanProse,
  getDefaultConfig,
  hammingDistance64,
  inferModelFamily,
  isHeldOutCluster,
  maskProtectedZones,
  measureTextUnits,
  resolveEffectiveRoles,
  restoreProtectedZones,
  segmentSentences,
  tokenizeForFts,
} from "../src/index.js";

describe("text & protection zones", () => {
  it("masks and restores fenced code, inline code, URLs, flags, and numeric literals exactly", () => {
    const input = [
      "# Title",
      "我们在 `a,b` 里跑 `--max-steps=10`，延迟从 12:30 的 1,024ms 降到 3.14ms，比例 16:9。",
      "参考 https://example.com/path?a=1&b=2 与 v2.5.1。",
      "",
      "```ts",
      'const x = "a,b"; // 16:9',
      "```",
      "",
      "> 引用内容不应该被改写: hello, world!",
    ].join("\n");

    const masked = maskProtectedZones(input);
    expect(masked.proseText).not.toContain("`a,b`");
    expect(masked.proseText).not.toContain("--max-steps=10");
    expect(masked.proseText).not.toContain("1,024");
    expect(masked.proseText).not.toContain("3.14");
    expect(masked.proseText).not.toContain("16:9");
    expect(masked.proseText).not.toContain("https://example.com");
    expect(masked.proseText).not.toContain('const x = "a,b"');
    expect(masked.proseText).toContain("[[MASK_001]]");

    const restored = restoreProtectedZones(masked.proseText, masked.placeholders);
    expect(restored).toBe(input);
  });

  it("extractCleanProse removes frontmatter, code blocks, quotes, tables, and references", () => {
    const raw = `---
title: Test
---
这是正文第一段，讲模型推理延迟。

> 这是引用段落。

| A | B |
| --- | --- |
| 1 | 2 |

\`\`\`python
print("hi")
\`\`\`

这是正文第二段，保留 3.14 和 95% 数据。

## References
1. Some paper
`;
    const clean = extractCleanProse(raw);
    expect(clean).toContain("这是正文第一段");
    expect(clean).toContain("保留 3.14 和 95% 数据");
    expect(clean).not.toContain("title: Test");
    expect(clean).not.toContain("引用段落");
    expect(clean).not.toContain('print("hi")');
    expect(clean).not.toContain("Some paper");
  });

  it("routes zh/en using 2:1 mixed-language unit conversion", () => {
    const zhMixed = "我们在 Transformer 的 KV Cache 上做了量化优化，latency 下降了 40%。";
    expect(detectLang(zhMixed)).toBe("zh");
    const m = measureTextUnits(zhMixed);
    expect(m.hanChars).toBeGreaterThan(10);
    expect(m.latinWords).toBe(4);
    expect(m.zhEquivalentUnits).toBe(m.hanChars + 8);

    const enText =
      "We benchmarked the KV cache quantization pipeline on v2.5 and cut latency by 40%.";
    expect(detectLang(enText)).toBe("en");
  });

  it("enforces all 4 Prose Gates including X short-post exception and newline-only segmentation", () => {
    expect(evaluateProseGate("bad\x00binary").reason).toBe("binary");
    expect(evaluateProseGate("--- === ### *** !!! ??? @@@ ### $$$ %%%").reason).toBe("not-prose");
    expect(evaluateProseGate("太短了").reason).toBe("too-short");

    // X exception allows short zh (>= 15 units) and short en (>= 6 words)
    const shortX = "今天把模型推理延迟压到了 18ms，真的太香了。";
    expect(evaluateProseGate(shortX).accepted).toBe(false);
    expect(evaluateProseGate(shortX, { channel: "x" }).accepted).toBe(true);

    // Newline-only小红书 style without periods shouldn't fail unsegmented gate
    const newlineZh = Array.from({ length: 10 }, (_, i) => `第${i + 1}条实测结论很稳`).join("\n");
    expect(evaluateProseGate(newlineZh).accepted).toBe(true);

    // Truly unsegmented wall of text > 80 words in 1 sentence
    const wallEn = `${Array.from({ length: 90 }, () => "word").join(" ")}.`;
    expect(evaluateProseGate(wallEn).reason).toBe("unsegmented");
  });

  it("protects abbreviations and version numbers during sentence segmentation and tokenizes 2-char Chinese words for FTS", () => {
    const sents = segmentSentences(
      "We tested v2.5.1 (e.g. Llama) yesterday. Latency dropped 3.14x.",
      "en",
    );
    expect(sents).toHaveLength(2);

    const ftsTokens = tokenizeForFts("大模型推理与微调的算法架构", "zh");
    expect(ftsTokens).toContain("模型");
    expect(ftsTokens).toContain("推理");
    expect(ftsTokens).toContain("微调");
    expect(ftsTokens).toContain("架构");
  });

  it("computes deterministic SimHash clustering and 20% held-out ratio", () => {
    const a = "今天我们把 KV Cache 压缩到了原来的四分之一，整体推理吞吐翻倍，延迟明显下降。";
    const b = "今天我们把 KV Cache 压缩到了原来的四分之一，整体推理吞吐翻倍，延迟显著下降。";
    const c = "Completely unrelated topic about gardening tomatoes in rainy spring weather.";
    const ha = computeSimHash64(a, "zh");
    const hb = computeSimHash64(b, "zh");
    const hc = computeSimHash64(c, "en");
    expect(hammingDistance64(ha, hb)).toBeLessThan(hammingDistance64(ha, hc));

    let heldOut = 0;
    for (let i = 0; i < 500; i++) {
      if (isHeldOutCluster(`cluster_${i}`)) heldOut += 1;
    }
    expect(heldOut).toBeGreaterThan(75);
    expect(heldOut).toBeLessThan(125);
  });

  it("detects verbatim overlap while excluding brief-provided terms", () => {
    const corpusDocs = [
      {
        sourceLabel: "post-1.md",
        cleanText: "这套全新的异步调度引擎在实际生产环境下把长尾延迟压到了十毫秒以内。",
      },
    ];
    const copied = checkVerbatimOverlap({
      draftText:
        "说实话，这套全新的异步调度引擎在实际生产环境下把长尾延迟压到了十毫秒以内，非常稳定。",
      corpusDocs,
      lang: "zh",
    });
    expect(copied.flagged).toBe(true);
    expect(copied.matchedSource).toBe("post-1.md");

    // Same phrase present in MasterBrief should be excluded
    const fromBrief = checkVerbatimOverlap({
      draftText: "这套全新的异步调度引擎在实际生产环境下把长尾延迟压到了十毫秒以内。",
      corpusDocs,
      lang: "zh",
      excludeContextText:
        "核心事实：这套全新的异步调度引擎在实际生产环境下把长尾延迟压到了十毫秒以内。",
    });
    expect(fromBrief.flagged).toBe(false);
  });
});

describe("config & cross-family inference", () => {
  it("infers model families including OpenRouter slugs", () => {
    expect(inferModelFamily("anthropic/claude-sonnet-4-5")).toBe("anthropic");
    expect(inferModelFamily("openai/gpt-4.1")).toBe("openai");
    expect(inferModelFamily("o3-mini")).toBe("openai");
    expect(inferModelFamily("google/gemini-2.5-pro")).toBe("google");
    expect(inferModelFamily("deepseek-chat")).toBe("deepseek");
    expect(inferModelFamily("qwen-max")).toBe("qwen");
  });

  it("flags judgeSameFamily when writer and judge share family through gateway", () => {
    const cfg = getDefaultConfig("/tmp/rt");
    cfg.providers = {
      openrouter: {
        type: "openrouter",
        apiKeyEnv: "OPENROUTER_API_KEY",
        baseUrl: "https://openrouter.ai/api/v1",
      },
    };
    cfg.roles = {
      writer: { provider: "openrouter", model: "anthropic/claude-sonnet-4-5" },
      judge: { provider: "openrouter", model: "anthropic/claude-haiku-4-5" },
    };
    const roles = resolveEffectiveRoles(cfg);
    expect(roles.judgeSameFamily).toBe(true);

    cfg.roles.judge = { provider: "openrouter", model: "google/gemini-2.5-pro" };
    cfg.roles.judgeSecondary = { provider: "openrouter", model: "openai/gpt-4.1" };
    const crossRoles = resolveEffectiveRoles(cfg);
    expect(crossRoles.judgeSameFamily).toBe(false);

    const health = checkConfigHealth(cfg, { OPENROUTER_API_KEY: "sk-test" });
    expect(health.ok).toBe(true);
    expect(health.judgeCrossFamily).toBe(true);
  });
});
