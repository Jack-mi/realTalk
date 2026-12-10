import { describe, expect, it } from "vitest";
import {
  calibrateStyleFromCorpus,
  checkConfigHealth,
  checkVerbatimOverlap,
  computeSimHash64,
  detectLang,
  evaluateProseGate,
  extractCleanProse,
  findThirdPersonAttributions,
  getDefaultConfig,
  hammingDistance64,
  inferModelFamily,
  isHeldOutCluster,
  loadConfig,
  maskProtectedZones,
  measureTextUnits,
  resolveEffectiveRoles,
  restoreProtectedZones,
  segmentSentences,
  tokenizeForFts,
  validateCrossFamilyRoles,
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

  it("infers kimi/glm/minimax/llama families, auto-wires dual-family env keys, and enforces cross-family policy", () => {
    expect(inferModelFamily("catpaw-cli/kimi-k3.1-pro")).toBe("moonshot");
    expect(inferModelFamily("catpaw-cli/glm-5.4")).toBe("zhipu");
    expect(inferModelFamily("catpaw-cli/MiniMax-M4")).toBe("minimax");
    expect(inferModelFamily("meta/llama-4-maverick")).toBe("meta");
    expect(inferModelFamily("friday/gemini-4-neon")).toBe("google");

    // Dual-family env auto-wiring: GEMINI_API_KEY + OPENAI_API_KEY simultaneously
    const dualCfg = loadConfig({
      cwd: "/tmp",
      homeDir: "/tmp/nonexistent-realtalk-home",
      env: {
        GEMINI_API_KEY: "gm-key",
        OPENAI_API_KEY: "oa-key",
      },
    });
    const dualRoles = resolveEffectiveRoles(dualCfg);
    expect(dualRoles.writer.resolvedFamily).toBe("google");
    expect(dualRoles.critic.resolvedFamily).toBe("openai");
    expect(dualRoles.judge.resolvedFamily).toBe("openai");
    expect(dualRoles.criticSameFamily).toBe(false);
    expect(dualRoles.judgeSameFamily).toBe(false);

    // Role-level env overrides (provider:model)
    const overrideCfg = loadConfig({
      cwd: "/tmp",
      homeDir: "/tmp/nonexistent-realtalk-home",
      env: {
        GEMINI_API_KEY: "gm-key",
        OPENAI_API_KEY: "oa-key",
        REALTALK_WRITER: "openai:gpt-4.1",
        REALTALK_CRITIC: "google:gemini-2.5-pro",
      },
    });
    const overrideRoles = resolveEffectiveRoles(overrideCfg);
    expect(overrideRoles.writer.provider).toBe("openai");
    expect(overrideRoles.critic.provider).toBe("google");
    expect(overrideRoles.criticSameFamily).toBe(false);

    // Fail-closed cross-family validation when critic/judge share family with writer
    const sameCfg = loadConfig({
      cwd: "/tmp",
      homeDir: "/tmp/nonexistent-realtalk-home",
      env: { OPENAI_API_KEY: "oa-key" },
    });
    expect(() =>
      validateCrossFamilyRoles(sameCfg, { checkCritic: true, checkJudge: true, failClosed: true }),
    ).toThrow(/Cross-family/);
    expect(
      validateCrossFamilyRoles(sameCfg, {
        checkCritic: true,
        checkJudge: true,
        failClosed: true,
        allowSameFamily: true,
      }).ok,
    ).toBe(true);
  });
});

describe("findThirdPersonAttributions", () => {
  it("flags third-person self-reference that gives the draft away", () => {
    const bad =
      "The author presents a workflow. The author says the tool is Cursor. The stated premise is that attention shifts.";
    const found = findThirdPersonAttributions(bad);
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(found.join(" ")).toContain("the author");
  });

  it("does not flag a first-person draft", () => {
    const good = "I barely touch the keyboard now. I hit Accept All and move on.";
    expect(findThirdPersonAttributions(good)).toEqual([]);
  });

  it("flags Chinese third-person attributions and respects allowBimao exemption", () => {
    const badZh =
      "作者认为异步调度更稳定。本文指出延迟从 120ms 降到了 18ms，该观点表明不能只靠堆卡。";
    const found = findThirdPersonAttributions(badZh, { lang: "zh" });
    expect(found.length).toBeGreaterThanOrEqual(3);

    const bimaoText = "笔者认为这次调度重构非常彻底，实测延迟降到了 18ms。";
    expect(findThirdPersonAttributions(bimaoText, { lang: "zh" }).length).toBeGreaterThan(0);
    expect(findThirdPersonAttributions(bimaoText, { lang: "zh", allowBimao: true })).toEqual([]);

    const goodZh = "我昨晚把调度器重写了一遍，P95 延迟从 120ms 直接降到了 18ms。";
    expect(findThirdPersonAttributions(goodZh, { lang: "zh" })).toEqual([]);
  });

  it("enforces two-tier third-person attribution guard for formal institutional documents", () => {
    const defenseDraft =
      "辩护人认为，本案事实不清。本文指出涉案金额计算方式存在错误。";
    // Editorial default blocks 本文指出; institutional perspective allows it!
    expect(
      findThirdPersonAttributions(defenseDraft, { lang: "zh", perspective: "first_person" }),
    ).toHaveLength(1);
    expect(
      findThirdPersonAttributions(defenseDraft, {
        lang: "zh",
        perspective: "institutional",
        allowedSelfReferences: ["辩护人", "本文"],
      }),
    ).toEqual([]);

    // Layer 1 meta-attribution ("作者认为") is ALWAYS blocked even in institutional register
    const leakedDraft = "作者认为被告人不构成自首，辩护人请求从轻处罚。";
    expect(
      findThirdPersonAttributions(leakedDraft, {
        lang: "zh",
        perspective: "institutional",
        allowedSelfReferences: ["辩护人"],
      }),
    ).not.toEqual([]);
  });

  it("extractCleanProse preserves blockquotes and tables only when requested", () => {
    const legalAndFinancial = [
      "> 根据《刑法》第六十七条规定，犯罪以后自动投案，如实供述自己的罪行的，是自首。",
      "",
      "| 报告期 | 营业收入（亿元） | 同比 |",
      "| --- | --- | --- |",
      "| 2026Q3 | 12.5 | +18.2% |",
      "",
      "报告期内本公司主营业务保持稳健增长。",
    ].join("\n");

    const defaultClean = extractCleanProse(legalAndFinancial);
    expect(defaultClean).not.toContain("刑法");
    expect(defaultClean).not.toContain("2026Q3");
    expect(defaultClean).toContain("报告期内本公司主营业务保持稳健增长");

    const preserved = extractCleanProse(legalAndFinancial, [], {
      preserveBlockquotes: true,
      preserveTables: true,
    });
    expect(preserved).toContain("根据《刑法》第六十七条规定");
    expect(preserved).not.toMatch(/^>\s+/m);
    expect(preserved).toContain("| 2026Q3 | 12.5 | +18.2% |");
  });

  it("calibrates formal_doc register, institutional perspective, and fine-grained term exemptions from corpus", () => {
    const docs = [
      {
        channel: "doc",
        cleanText:
          "一、关于案件事实认定\n\n辩护人认为本案关键证据不足，公诉机关指控缺乏直接依据。首先，涉案合同未加盖公章；其次，资金流向存在合理商业解释；最后，鉴定意见程序违法。综上所述，辩护人建议依法予以从轻处罚。",
      },
      {
        channel: "doc",
        cleanText:
          "一、关于量刑情节\n\n辩护人经查阅全部卷宗材料，事实与理由如下：被告人系初犯且已全额退赔。由此可见，被告人主观恶性较小。综上所述，恳请合议庭采纳本辩护意见，此致人民法院。",
      },
      {
        channel: "doc",
        cleanText:
          "二、关于法律适用\n\n辩护人指出依据《刑法》第二百六十四条及涉案司法解释，涉案数额认定偏高。首先，评估基准日的选取存在明显错误；其次，资产折旧扣减金额尚未依法计算；最后，重复计价部分应当依法予以剔除。综上所述，本案应当重新核定数额。",
      },
    ];
    const cal = calibrateStyleFromCorpus({ docs });
    expect(cal.register).toBe("formal_doc");
    expect(cal.perspective).toBe("institutional");
    expect(cal.calibration.allowedSelfReferences).toContain("辩护人");
    expect(cal.calibration.exemptTerms).toContain("综上所述");
    expect(cal.calibration.exemptTerms).not.toContain("值得注意的是");
    expect(cal.calibration.exemptRuleIds).toContain("zh-struct-sequential-scaffolding");

    // Casual tech blog should remain editorial
    const blogDocs = [
      {
        channel: "wechat",
        cleanText:
          "今天我们把推理服务延迟压到了 18ms，说白了就是把多余内存拷贝干掉了！其实很多人忽视了这一点，大家遇到过类似情况吗？",
      },
      {
        channel: "wechat",
        cleanText:
          "昨天我测了一整天批处理队列，不过高并发下效果确实稳，所以别急着加机器，先把调度理顺吧！",
      },
      {
        channel: "wechat",
        cleanText:
          "上周我们把缓存改完以后吞吐翻倍，其实底层优化往往很朴素，你们在生产上怎么监控 P99 呢？",
      },
    ];
    const blogCal = calibrateStyleFromCorpus({ docs: blogDocs });
    expect(blogCal.register).toBe("editorial");
    expect(blogCal.perspective).toBe("first_person");

    // Arbitrary unseen domain (technical RFC / policy spec) calibrates identically without domain-specific wordlists
    const rfcDocs = [
      {
        channel: "doc",
        cleanText:
          "1.1 接口幂等性要求\n\n本规范定义了跨区域异步回调的重试上限。架构组认为所有写接口必须校验唯一请求标识。综上所述，本规范建议在网关层统一拦截。",
      },
      {
        channel: "doc",
        cleanText:
          "2.1 降级熔断阈值\n\n本规范要求核心链路维持至少百分之五十容量冗余。架构组指出超时阈值不得高于三百毫秒。综上所述，各接入方须完成压测验收。",
      },
    ];
    const rfcCal = calibrateStyleFromCorpus({ docs: rfcDocs });
    expect(rfcCal.register).toBe("formal_doc");
    expect(rfcCal.perspective).toBe("institutional");
    expect(rfcCal.calibration.allowedSelfReferences).toContain("本规范");
    expect(rfcCal.calibration.allowedSelfReferences).toContain("架构组");
  });
});
