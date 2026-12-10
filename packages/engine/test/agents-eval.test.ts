import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getChannelSpec, getDefaultConfig, type ShortPostFixture } from "@realtalk/core";
import { describe, expect, it } from "vitest";
import {
  computeFoolScore,
  getExemplarCountForConfidence,
  getPromptTrack,
  ingestSamples,
  MockLlmClient,
  RealTalkEngine,
  RealTalkStore,
  resolveTargetLengthRange,
  runWriter,
  SqliteBlindLineupJudge,
} from "../src/index.js";

async function seedBloggerCorpus(store: RealTalkStore, styleId: string, count = 20) {
  store.createStyle({ id: styleId, name: "Test Blogger" });
  const topics = [
    "量化推理与算子融合",
    "KV Cache 显存压缩实战",
    "异步调度器长尾延迟优化",
    "多机多卡张量并行通信瓶颈",
    "强化学习奖励塑形踩坑",
    "检索增强生成的重排序策略",
    "端侧小模型蒸馏与剪枝",
    "评测基准数据防泄漏方法",
    "合成数据去重与质量过滤",
    "长上下文注意力稀疏化对比",
    "编译器图优化与内核生成",
    "批处理调度与首字延迟权衡",
    "开源模型微调过拟合诊断",
    "代理工作流错误恢复设计",
    "结构化输出约束解码开销",
    "多模态编码器吞吐压测",
    "分布式训练检查点异步落盘",
    "推理服务冷启动与预热技巧",
    "模型路由与成本控制策略",
    "线上灰度实验与回滚机制",
    "低比特权重反量化精度损失",
    "语音流式识别状态机设计",
    "代码检索索引分词调优",
    "高并发网关限流与降级",
    "硬件利用率监控指标体系",
  ];
  const actions = [
    "把核心路径重新梳理了一遍",
    "用火焰图定位了真实热点",
    "对比了三套不同并发参数",
    "把无效内存拷贝全部砍掉",
    "重新设计了缓存淘汰策略",
  ];
  const sources = Array.from({ length: count }, (_, i) => {
    const topic = topics[i % topics.length]!;
    const action = actions[i % actions.length]!;
    return {
      kind: "text" as const,
      title: `sample-${i}`,
      channel: i % 2 === 0 ? ("wechat" as const) : ("x" as const),
      content: [
        `这次聊一个具体的工程主题：${topic}。我们在真实业务负载上${action}，最终把第 ${i + 1} 项指标从 120ms 压到了 ${18 + i}ms。`,
        `说白了，做基础设施优化不能靠拍脑袋猜结论，把监控打全、把边界条件测透，比盲目堆硬件管用得多！`,
      ].join("\n\n"),
    };
  });
  await ingestSamples(store, styleId, sources);
}

function createSmartMockLlm(
  opts: {
    fidelityFailFirstAttempt?: boolean;
    foolFirstAttempt?: boolean;
    verifyFailFirstAttempt?: boolean;
  } = {},
) {
  let rewriteCount = 0;
  let judgeCallCount = 0;
  let fidelityCallCount = 0;

  return new MockLlmClient({
    responder: ({ kind, system, prompt }) => {
      if (kind === "object" && system.includes("computational stylistician")) {
        return {
          voice: {
            formal_casual: 7,
            technical_accessible: 4,
            serious_playful: 6,
            concise_elaborate: 4,
            reserved_expressive: 7,
          },
          lexicon: {
            signature: ["说白了", "KV Cache"],
            preferred: ["实测", "延迟"],
            avoid: ["赋能", "生态矩阵"],
          },
          templates: {
            hooks: ["直接看实测数据："],
            transitions: ["说白了，"],
            closers: ["你们在生产里遇到过吗？"],
            argumentMoves: ["先给反直觉数据，再拆底层原因"],
          },
          styleGuideMarkdown: "# Style Guide\n用数据开篇，短段落，直白工程口吻。",
        };
      }

      if (kind === "object" && system.includes("channel-specific hooks")) {
        return {
          hooks: ["【渠道钩子】先看数据："],
          closers: ["评论区见。"],
          toneNotes: "短句直白。",
        };
      }

      if (kind === "object" && system.includes("Interviewer")) {
        if (system.includes("Questions are disabled") || prompt.includes("FOLLOW-UP ANSWERS")) {
          return {
            sufficient: true,
            brief: {
              thesis: "新的异步推理架构把 P95 延迟从 120ms 压到 18ms",
              targetAudience: "AI infra 工程师",
              keyEvidence: ["P95 延迟 120ms -> 18ms", "吞吐提升 2.4x"],
              stance: "工程上优先解决调度与内存瓶颈，而非盲目扩卡",
              constraints: ["不编造未实测数字"],
            },
            questions: [],
          };
        }
        return {
          sufficient: false,
          questions: [
            {
              id: "q1",
              target: "agent",
              text: "读取本地 benchmark 结果的 P95 延迟数字",
              suggestedAction: "cat benchmark.json",
            },
            {
              id: "q2",
              target: "user",
              text: "这次优化最想反驳哪种错误做法？",
            },
          ],
        };
      }

      if (kind === "object" && system.includes("Writer agent")) {
        return {
          rawText:
            "直接看实测：我们把调度器改成异步流水线后，P95 延迟从 120ms 降到了 18ms，吞吐翻了 2.4 倍。\n\n说白了，算力不够往往是调度没算清，你们线上遇到过类似瓶颈吗？",
          titleOptions: ["实测延迟砍掉八成", "别急着加卡先看调度", "18ms 背后的改造"],
          subtitleOrDigest: "一次把 P95 延迟从 120ms 压到 18ms 的工程复盘。",
        };
      }

      if (kind === "object" && system.includes("EditorialCritic")) {
        return {
          issues: ["移除冗余开场"],
          revisedDraft:
            "直接看实测：我们把调度器改成异步流水线后，P95 延迟从 120ms 降到了 18ms，吞吐翻了 2.4 倍。\n\n说白了，算力不够往往是调度没算清，你们线上遇到过类似瓶颈吗？",
        };
      }

      if (kind === "object" && system.includes("VoiceRewriter")) {
        rewriteCount += 1;
        // Preserve [[MASK_xxx]] tokens present in prompt!
        const masks = [...prompt.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
        const maskStr = masks.join(" ");
        if (opts.fidelityFailFirstAttempt && rewriteCount === 1) {
          return {
            rawText: `说白了，我们这次优化效果特别明显 ${maskStr}，大家觉得呢？`,
          };
        }
        return {
          rawText: `直接看结论：经过这次改造 ${maskStr}，P95 延迟降到了 18ms。\n\n说白了，工程细节决定上限！`,
        };
      }

      if (kind === "object" && system.includes("fidelity auditor")) {
        fidelityCallCount += 1;
        if (opts.fidelityFailFirstAttempt && fidelityCallCount === 1) {
          return {
            passed: false,
            missingFacts: ["18ms P95 latency improvement"],
            addedHallucinations: [],
          };
        }
        return { passed: true, missingFacts: [], addedHallucinations: [] };
      }

      if (kind === "object" && system.includes("forensic literary critic")) {
        judgeCallCount += 1;
        if (opts.verifyFailFirstAttempt) {
          // On first judge call, return candidate index 0 (may catch); on retry return 99 (fool=1.0)
          return {
            pickedIndex: judgeCallCount === 1 ? 0 : 99,
            reason: `Attempt ${judgeCallCount} tell`,
          };
        }
        return {
          pickedIndex: opts.foolFirstAttempt ? 99 : 0,
          reason: "Synthetic test judge reason",
        };
      }

      if (kind === "object" && system.includes("rubric evaluator")) {
        return {
          voiceAuthenticity: 4.5,
          argumentDepth: 4.5,
          antiSlopCleanliness: 5.0,
          channelFit: 4.5,
          concreteSpecificity: 4.0,
          openingHook: 3.5,
          dimensionNotes: { voiceAuthenticity: "cadence matches" },
          topFixes: ["open with a concrete number"],
          notes: "Good style alignment.",
        };
      }

      if (kind === "object" && system.includes("BriefExtractor")) {
        return {
          thesis: "量化推理优化降低了显存占用并提升吞吐",
          targetAudience: "AI 工程师",
          keyEvidence: ["KV Cache 显存压缩", "长尾延迟下降"],
          stance: "注重工程实测",
          constraints: ["客观第三人称"],
        };
      }

      if (kind === "text" && system.includes("surgical TopEditor")) {
        const masks = [...prompt.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
        return `我们直接把推理调度链路重构了一遍 ${masks.join(" ")}。`.trim();
      }

      return "裸 Prompt 生成的通用文本。";
    },
  });
}

describe("multi-agent state machine, personalize fidelity, top-editor & eval", () => {
  it("supports instant, interactive needs_input -> session_respond -> complete, and multi-channel campaigns", async () => {
    const store = new RealTalkStore(":memory:");
    await seedBloggerCorpus(store, "tester", 20);
    const config = getDefaultConfig("/tmp/rt-test");
    const llm = createSmartMockLlm();
    const engine = new RealTalkEngine(store, llm, config);

    // 1. Interactive triggers needs_input with agent & user questions
    const step1 = await engine.generate({
      prompt: "介绍我们最新的异步调度优化",
      styleId: "tester",
      channels: ["x", "wechat"],
      mode: "interactive",
    });
    expect(step1.status).toBe("needs_input");
    if (step1.status !== "needs_input") throw new Error("expected needs_input");
    expect(step1.questions.some((q) => q.target === "agent")).toBe(true);
    expect(step1.questions.some((q) => q.target === "user")).toBe(true);

    // 2. Responding completes multi-channel campaign
    const step2 = await engine.respondSession({
      sessionId: step1.sessionId,
      answers: [
        { questionId: "q1", answer: "P95 从 120ms 降到 18ms" },
        { questionId: "q2", answer: "反对只堆显卡不看调度" },
      ],
    });
    expect(step2.status).toBe("complete");
    if (step2.status !== "complete") throw new Error("expected complete");
    expect(step2.drafts).toHaveLength(2);
    expect(step2.drafts.map((d) => d.channel).sort()).toEqual(["wechat", "x"]);

    // 3. Instant mode skips interview
    const instant = await engine.generate({
      prompt: "写一篇短总结",
      styleId: "tester",
      channels: ["x"],
      mode: "instant",
    });
    expect(instant.status).toBe("complete");

    store.close();
  });

  it("restores masks BEFORE FidelityChecker in personalize and retries once on fidelity failure", async () => {
    const store = new RealTalkStore(":memory:");
    await seedBloggerCorpus(store, "tester", 12);
    const config = getDefaultConfig("/tmp/rt-test");
    const llm = createSmartMockLlm({ fidelityFailFirstAttempt: true });
    const engine = new RealTalkEngine(store, llm, config);

    const res = await engine.personalize({
      text: "值得注意的是，我们在 `kv_cache.ts` 里通过 16:9 采样把延迟降到了 1,024ms 以下。",
      styleId: "tester",
      channel: "wechat",
    });

    expect(res.rewritten.rawText).toContain("`kv_cache.ts`");
    expect(res.rewritten.rawText).toContain("16:9");
    expect(res.rewritten.rawText).toContain("1,024");
    expect(res.report.fidelity?.passed).toBe(true);
    // Verify FidelityChecker received restored text (`kv_cache.ts`), never `[[MASK_001]]`
    const fidelityCalls = llm.calls.filter((c) => c.system.includes("fidelity auditor"));
    expect(fidelityCalls).toHaveLength(2);
    expect(fidelityCalls[1]!.prompt).toContain("`kv_cache.ts`");
    expect(fidelityCalls[1]!.prompt).not.toContain("[[MASK_");

    store.close();
  });

  it("humanizes slop with deterministic + surgical TopEditor while preserving protected tokens", async () => {
    const store = new RealTalkStore(":memory:");
    const config = getDefaultConfig("/tmp/rt-test");
    const llm = createSmartMockLlm();
    const engine = new RealTalkEngine(store, llm, config);

    const out = await engine.humanize({
      text: "值得注意的是,我们在`run.sh`赋能了生态矩阵。这是第二句保持不变的话。",
      lang: "zh",
    });

    expect(out.cleaned.rawText).toContain("`run.sh`");
    expect(out.cleaned.rawText).toContain("这是第二句保持不变的话");
    expect(out.cleaned.rawText).not.toContain("值得注意的是");
    expect(out.cleaned.rawText).not.toContain("赋能");
    expect(out.appliedFixesCount).toBeGreaterThanOrEqual(2);

    store.close();
  });

  it("computes normalized foolScore, falls back cleanly with <2 held-out docs, and runs back-translation eval", async () => {
    expect(computeFoolScore(0, 3, 4)).toBe(1);
    expect(computeFoolScore(3, 3, 4)).toBe(0);

    // Small corpus (<2 held-out) should degrade gracefully instead of throwing
    const tinyStore = new RealTalkStore(":memory:");
    await seedBloggerCorpus(tinyStore, "tiny", 4);
    const config = getDefaultConfig("/tmp/rt-tiny");
    const llm = createSmartMockLlm();
    const tinyJudge = new SqliteBlindLineupJudge(tinyStore, llm, config);
    const skipped = await tinyJudge.evaluate({
      draftText: "这是一段中文测试文本，延迟降到了 18ms。",
      styleId: "tiny",
      lang: "zh",
      channel: "wechat",
    });
    expect(skipped.report).toBeUndefined();
    expect(skipped.warnings.some((w) => w.includes("Skipped Blind Lineup"))).toBe(true);
    tinyStore.close();

    // Larger corpus builds eval dataset and runs baseline vs realTalk
    const store = new RealTalkStore(":memory:");
    await seedBloggerCorpus(store, "full", 25);
    const engine = new RealTalkEngine(
      store,
      createSmartMockLlm({ foolFirstAttempt: true }),
      config,
    );
    const ds = await engine.buildEvalDataset("full", 5);
    expect(ds.items.length).toBeGreaterThan(0);

    const evalRes = await engine.runEval("full", { includeBaseline: true });
    expect(evalRes.items.length).toBe(ds.items.length);
    expect(evalRes.realTalkAvgFoolScore).toBe(1);
    expect(evalRes.baselineAvgFoolScore).toBeDefined();

    // Verify --verify mode triggers BlindLineupJudge during generate
    const verifyEngine = new RealTalkEngine(
      store,
      createSmartMockLlm({ verifyFailFirstAttempt: true }),
      config,
    );
    const verifyRes = await verifyEngine.generate({
      prompt: "介绍异步调度引擎",
      styleId: "full",
      channels: ["x"],
      mode: "instant",
      verify: true,
    });
    expect(verifyRes.status).toBe("complete");
    if (verifyRes.status === "complete") {
      expect(verifyRes.drafts[0]!.report.lineup).toBeDefined();
    }

    // Verify A/A Blind Lineup sanity check and non-leaky length range resolution
    const sanity = await engine.runEvalSanityCheck("full", { samples: 3, shuffles: 2, concurrency: 4 });
    expect(sanity.sampleCount).toBeGreaterThan(0);
    expect(sanity.normalized).toBe(true);
    expect(sanity.avgRealDocFoolScore).toBe(1);
    expect(sanity.passed).toBe(true);

    const profile = store.getActiveProfile("full")!;
    const range = resolveTargetLengthRange({
      store,
      styleId: "full",
      profile,
      channel: "wechat",
      lang: "zh",
    });
    expect(range).toBeDefined();
    expect(range!.min).toBeLessThanOrEqual(range!.target);
    expect(range!.target).toBeLessThanOrEqual(range!.max);
    expect(getExemplarCountForConfidence("high")).toBe(5);

    // Verify explicit datasetId selection in runEval
    const explicitEval = await engine.runEval("full", {
      datasetId: ds.datasetId,
      concurrency: 4,
    });
    expect(explicitEval.datasetId).toBe(ds.datasetId);

    store.close();
  });

  it("dispatches decoupled ZH_PROMPT_TRACK and EN_PROMPT_TRACK across full long-form write, rewrite, and eval flows", async () => {
    expect(getPromptTrack("zh").lang).toBe("zh");
    expect(getPromptTrack("en").lang).toBe("en");

    const config = getDefaultConfig("/tmp/rt-dual-track");

    // 1. ZH Track: verify native Chinese prompts across profile, write, rewrite, eval, rubric, and fidelity
    const zhStore = new RealTalkStore(":memory:");
    await seedBloggerCorpus(zhStore, "zh-author", 15);
    const zhLlm = createSmartMockLlm({ foolFirstAttempt: true });
    const zhEngine = new RealTalkEngine(zhStore, zhLlm, config);

    await zhEngine.synthesizeProfile("zh-author");
    await zhEngine.generate({
      prompt: "复盘一次异步调度器把 P95 延迟从 120ms 降到 18ms 的改造",
      styleId: "zh-author",
      channels: ["wechat"],
      mode: "instant",
    });
    await zhEngine.personalize({
      text: "我们把 `scheduler.ts` 改造成异步流水线后，延迟从 120ms 降到了 18ms。",
      styleId: "zh-author",
      channel: "wechat",
    });
    await zhEngine.buildEvalDataset("zh-author", 2);
    await zhEngine.runEval("zh-author", { includeRubric: true, concurrency: 2 });

    const zhProfileCall = zhLlm.calls.find((c) => c.system.includes("computational stylistician"));
    const zhWriterCall = zhLlm.calls.find((c) => c.system.includes("Writer agent"));
    const zhRewriterCall = zhLlm.calls.find((c) => c.system.includes("VoiceRewriter"));
    const zhCriticCall = zhLlm.calls.find((c) => c.system.includes("EditorialCritic"));
    const zhBriefCall = zhLlm.calls.find((c) => c.system.includes("BriefExtractor"));
    const zhJudgeCall = zhLlm.calls.find((c) => c.system.includes("forensic literary critic"));
    const zhRubricCall = zhLlm.calls.find((c) => c.system.includes("rubric evaluator"));
    const zhFidelityCall = zhLlm.calls.find((c) => c.system.includes("fidelity auditor"));

    expect(zhProfileCall?.system).toContain("资深中文计算文体学专家");
    expect(zhWriterCall?.system).toContain("中文主笔");
    expect(zhWriterCall?.prompt).toContain("定量文体靶标");
    expect(zhRewriterCall?.system).toContain("中文文风改写专家");
    expect(zhCriticCall?.system).toContain("中文结构外科审稿人");
    expect(zhBriefCall?.system).toContain("中性内容抽象器");
    expect(zhJudgeCall?.system).toContain("顶级中文法医级文体鉴定专家");
    expect(zhRubricCall?.system).toContain("资深中文编辑");
    expect(zhFidelityCall?.system).toContain("中文事实保真审计员");

    // 2. EN Track: verify English V3 prompts have zero Chinese prompt leakage
    const enStore = new RealTalkStore(":memory:");
    enStore.createStyle({ id: "en-author", name: "English Engineer" });
    const enTopics = [
      "SQLite WAL checkpoint tuning under bursty write traffic",
      "PostgreSQL vacuum freeze spikes on append-only telemetry tables",
      "Linux epoll wakeups and epoll_wait batching in Rust proxies",
      "Safari IndexedDB quota eviction bugs on iOS background tabs",
      "Docker BuildKit cache mounts for Python wheel compilation",
      "Nginx upstream keepalive pool starvation behind AWS ALB",
      "DuckDB Parquet predicate pushdown on partitioned S3 logs",
      "Chromium V8 hidden class transitions in hot JSON parsers",
      "Git packfile delta chains slowing down monorepo shallow clones",
      "macOS APFS clonefile copy-on-write surprises during test runs",
      "Cloudflare Workers subrequest limits when proxying RSS feeds",
      "TypeScript project references incremental build cache misses",
      "Kubernetes readiness probe flaps during JVM garbage collection",
      "Redis AOF rewrite disk I/O contention on NVMe volumes",
      "WebAssembly SIMD text tokenization throughput vs native C",
      "TLS session ticket rotation causing handshake storms at midnight",
      "OpenTelemetry span attribute cardinality blowing up Jaeger storage",
      "Playwright browser context memory leaks on long crawl jobs",
      "SwiftUI List diffing stutter with large heterogeneous feeds",
      "Go runtime scheduler preemption jitter in audio DSP pipelines",
    ];
    const enSources = enTopics.map((topic, i) => ({
      kind: "text" as const,
      title: `en-post-${i}`,
      channel: "newsletter" as const,
      content: [
        `I spent Thursday afternoon debugging ${topic} after our nightly monitoring flagged p95 jumps from 140ms to ${220 + i * 7}ms.`,
        `Honestly, once I read the trace carefully, the fix took twenty lines: stop repeating work inside the inner loop and verify the metric on real traffic before touching the architecture.`,
      ].join("\n\n"),
    }));
    await ingestSamples(enStore, "en-author", enSources);

    const enLlm = new MockLlmClient({
      responder: ({ kind, system, prompt }) => {
        if (kind === "object" && system.includes("computational stylistician")) {
          return {
            voice: {
              formal_casual: 7,
              technical_accessible: 5,
              serious_playful: 5,
              concise_elaborate: 4,
              reserved_expressive: 6,
            },
            lexicon: { signature: ["Honestly"], preferred: ["SQLite"], avoid: ["delve"] },
            templates: { hooks: ["I shipped"], transitions: [], closers: [], argumentMoves: [] },
            styleGuideMarkdown: "# EN Style\nDirect, concrete engineering notes.",
          };
        }
        if (kind === "object" && system.includes("channel-specific hooks")) {
          return { hooks: ["I shipped"], closers: [], toneNotes: "Direct and concrete." };
        }
        if (kind === "object" && system.includes("Interviewer")) {
          return {
            sufficient: true,
            brief: {
              thesis: "Skipping JSON deserialization in SQLite cut query latency from 140ms to 16ms",
              targetAudience: "software engineers",
              keyEvidence: ["p95 dropped from 140ms to 16ms"],
              stance: "Measure the hot loop before rewriting data structures",
              constraints: [],
            },
            questions: [],
          };
        }
        if (kind === "object" && system.includes("Writer agent")) {
          return {
            rawText:
              "I cut p95 query latency from 140ms down to 16ms today just by removing redundant JSON parsing in the SQLite hot loop.",
          };
        }
        if (kind === "object" && system.includes("VoiceRewriter")) {
          const masks = [...prompt.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
          return {
            rawText: `I rebuilt ${masks.join(" ")} and dropped p95 latency from 140ms to 16ms.`,
          };
        }
        if (kind === "object" && system.includes("EditorialCritic")) {
          const masks = [...prompt.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
          return {
            issues: [],
            revisedDraft:
              masks.length > 0
                ? `I rebuilt ${masks.join(" ")} and cut p95 latency from 140ms to 16ms.`
                : "I cut p95 query latency from 140ms down to 16ms by removing redundant JSON parsing in the SQLite hot loop.",
          };
        }
        if (kind === "object" && system.includes("BriefExtractor")) {
          return {
            thesis: "Removing redundant JSON parsing cuts SQLite query latency",
            targetAudience: "software engineers",
            keyEvidence: ["140ms down to 16ms"],
            stance: "pragmatic engineering",
            constraints: [],
          };
        }
        if (kind === "object" && system.includes("forensic literary critic")) {
          return { pickedIndex: 99, reason: "indistinguishable" };
        }
        if (kind === "object" && system.includes("rubric evaluator")) {
          return {
            voiceAuthenticity: 4.5,
            argumentDepth: 4.5,
            antiSlopCleanliness: 5,
            channelFit: 4.5,
            concreteSpecificity: 4.5,
            openingHook: 4.5,
            dimensionNotes: {},
            topFixes: [],
            notes: "Clean EN draft.",
          };
        }
        if (kind === "object" && system.includes("fidelity auditor")) {
          return { passed: true, missingFacts: [], addedHallucinations: [] };
        }
        return "English baseline text.";
      },
    });
    const enEngine = new RealTalkEngine(enStore, enLlm, config);

    await enEngine.synthesizeProfile("en-author");
    await enEngine.generate({
      prompt: "Explain how skipping JSON parsing cut SQLite p95 latency from 140ms to 16ms",
      styleId: "en-author",
      channels: ["newsletter"],
      mode: "instant",
    });
    await enEngine.personalize({
      text: "We updated `indexer.ts` and reduced p95 latency from 140ms to 16ms.",
      styleId: "en-author",
      channel: "newsletter",
    });
    await enEngine.buildEvalDataset("en-author", 2);
    await enEngine.runEval("en-author", { includeRubric: true, concurrency: 2 });

    const enProfileCall = enLlm.calls.find((c) => c.system.includes("computational stylistician"));
    const enWriterCall = enLlm.calls.find((c) => c.system.includes("Writer agent"));
    const enRewriterCall = enLlm.calls.find((c) => c.system.includes("VoiceRewriter"));
    const enCriticCall = enLlm.calls.find((c) => c.system.includes("EditorialCritic"));
    const enBriefCall = enLlm.calls.find((c) => c.system.includes("BriefExtractor"));
    const enJudgeCall = enLlm.calls.find((c) => c.system.includes("forensic literary critic"));
    const enRubricCall = enLlm.calls.find((c) => c.system.includes("rubric evaluator"));
    const enFidelityCall = enLlm.calls.find((c) => c.system.includes("fidelity auditor"));

    for (const call of [
      enProfileCall,
      enWriterCall,
      enRewriterCall,
      enCriticCall,
      enBriefCall,
      enJudgeCall,
      enRubricCall,
      enFidelityCall,
    ]) {
      expect(call).toBeDefined();
      expect(call!.system).not.toMatch(/\p{Script=Han}/u);
    }
    expect(enWriterCall!.prompt).toContain("Measured targets (en");

    // 3. ZH third-person attribution guard in runWriter
    let writerAttempt = 0;
    const guardLlm = new MockLlmClient({
      responder: ({ kind, system }) => {
        if (kind === "object" && system.includes("Writer agent")) {
          writerAttempt += 1;
          if (writerAttempt === 1) {
            return { rawText: "作者认为异步调度能显著压低延迟，本文指出 P95 降到了 18ms。" };
          }
          return { rawText: "我把调度器改成异步流水线后，P95 直接降到了 18ms。" };
        }
        return {};
      },
    });
    const zhProfile = zhStore.getActiveProfile("zh-author")!;
    const guarded = await runWriter({
      llm: guardLlm,
      lang: "zh",
      input: {
        brief: {
          thesis: "异步调度把 P95 延迟降到了 18ms",
          targetAudience: "工程师",
          keyEvidence: ["P95 18ms"],
          stance: "实测优先",
          constraints: [],
        },
        profile: zhProfile,
        exemplars: [],
        channelSpec: getChannelSpec("wechat"),
      },
    });
    expect(writerAttempt).toBe(2);
    expect(guarded.rawText).not.toContain("作者认为");
    expect(guardLlm.calls[1]!.prompt).toContain("被拦截的草稿");

    zhStore.close();
    enStore.close();
  });

  it("calibrates and routes formal_doc register cleanly across profile, write, rewrite, and eval", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "defense-counsel", name: "刑辩律师" });
    const legalCases = [
      {
        subject: "非国家工作人员受贿案中的商业回扣性质区分",
        statute: "《刑法》第一百六十三条",
        detail: "涉案医药推广费系依书面代理协议按季度结算，并非私下收取好处费。",
        points: [
          "相关渠道服务合同早在两年前即已签署并完成合规备案",
          "所有付款均通过银行对公账户转入并开具了完整增值税发票",
          "下游经销商与终端医院之间不存在任何排他性利益输送约定",
        ],
      },
      {
        subject: "合同诈骗案里履行意愿与资金链断裂界限",
        statute: "《刑法》第二百二十四条",
        detail: "被告公司前期实际交付六批机械设备后因下游回款逾期导致违约。",
        points: [
          "签约时厂房设备估值远高于合同预付款总额且处于满产状态",
          "收款后八成以上资金直接用于采购原材料及支付工人工资",
          "资金紧张后企业法定代表人主动披露债务并积极协商分期方案",
        ],
      },
      {
        subject: "侵犯商业秘密案客户名单公知性鉴定问题",
        statute: "《刑法》第二百一十九条",
        detail: "涉案四十家采购商联络信息均可通过行业展会名录公开检索取得。",
        points: [
          "原告提交的保密制度未对销售部门邮箱附件设定任何加密权限",
          "鉴定报告把公开招标公告中列明的采购联系人混入所谓秘点范围",
          "多名客户证言显示系基于价格与交期自主选择更换供应商",
        ],
      },
      {
        subject: "虚开增值税专用发票案真实货物贸易核查",
        statute: "《刑法》第二百零五条",
        detail: "大宗电解铜贸易虽存在仓储提单流转但确有实物交付与对应资金。",
        points: [
          "仓库出库单及第三方物流磅单完整记录了每月实际提货吨数",
          "上游开票方已按规定全额申报缴纳相应销项税款未造成税款流失",
          "交易价格严格紧随上海有色金属现货日均牌价波动具有合理商业逻辑",
        ],
      },
      {
        subject: "职务侵占案合伙股权分红争议民事界分",
        statute: "《刑法》第二百七十一条",
        detail: "股东间因门店亏损分担比例未决而暂扣的营收款属于股权结算纠纷。",
        points: [
          "全体股东微信群聊天记录明确体现各方曾就对赌条款反复磋商",
          "财务账簿公开透明且每一笔门店备用金支出均有店内监理签字",
          "工商登记档案之外另有隐名代持补充协议尚未经民事判决确认效力",
        ],
      },
      {
        subject: "帮助信息网络犯罪活动罪主观明知认定",
        statute: "《刑法》第二百八十七条之二",
        detail: "支付接口服务商仅提供标准 SaaS 网关工具且留存了商户实名认证。",
        points: [
          "技术后台按月自动触发风控拦截并曾冻结十二个可疑收款账户",
          "收费标准严格维持千分之三的行业正常费率不存在异常高额分成",
          "单一银行流水去重后真正关联报案被害人的款项占比不足百分之五",
        ],
      },
      {
        subject: "污染环境罪第三方检测取样程序合规性",
        statute: "《刑法》第三百三十八条",
        detail: "废水取样瓶未按标准规范加注固定剂且样品运输历时超过二十四小时。",
        points: [
          "环保执法现场录像显示取样点位混入了园区雨水总排口外部来水",
          "检测机构实验室原始色谱图谱缺失盲样质控比对校准曲线参数",
          "涉案排污企业已取得有效排污许可证且在线监测日均数据全部达标",
        ],
      },
      {
        subject: "串通投标案陪标联络与报价形成机制",
        statute: "《刑法》第二百二十三条",
        detail: "两家工程单位共享外部造价咨询顾问独立测算导致预算书模板相近。",
        points: [
          "评标委员会最终依据技术评分而非最低报价确定中标候选排序",
          "其余参与竞标企业各自拥有独立施工资质及完整自有项目部团队",
          "招标文件工程量清单本身由招标代理机构统一提供故项目编码必然一致",
        ],
      },
      {
        subject: "销售假冒注册商标的商品罪货值计算基准",
        statute: "《刑法》第二百一十四条",
        detail: "尚未售出的库存配件应当依据实际进货成本而非官网专柜零售标价。",
        points: [
          "扣押清单中有三箱翻新拆机旧件根本不具有完整品牌整机销售可能性",
          "电商平台刷单退款记录未经甄别即被统计机构全额计入已销售总额",
          "权利人出具的商标真伪鉴别书未附具防伪芯片特征比对实验过程",
        ],
      },
      {
        subject: "非法经营罪场外业务与行政前置衔接",
        statute: "《刑法》第二百二十五条",
        detail: "大宗商品基差贸易点价协议属于现货企业套期保值常见商业安排。",
        points: [
          "交易双方均具有实体化工原料仓储资质且最终完成实物交割过户",
          "证监会或地方金融监管部门并未将其定性为变相非法期货集中交易",
          "涉案平台软件仅撮合意向询价不承担中央对手方集中履约担保职能",
        ],
      },
      {
        subject: "挪用资金罪集团内部拆借归个人使用判定",
        statute: "《刑法》第二百七十二条",
        detail: "母子公司之间临时周转过桥款最终用于偿还集团银行到期授信贷款。",
        points: [
          "集团内部资金池管理制度授权财务总监在额度内调拨各分部头寸",
          "全部资金回流路径均有银行回单佐证未流入任何自然人私人证券账户",
          "拆借期间已按银行同期贷款基准利率计提并结清相应资金占用利息",
        ],
      },
      {
        subject: "破坏计算机信息系统罪爬虫后果评估",
        statute: "《刑法》第二百八十六条",
        detail: "自动化抓取脚本并发线程控制在每秒五次以内未造成服务器宕机。",
        points: [
          "目标网站本身未设置登录鉴权验证且相关商品标价属于公开网页信息",
          "机房监控日志显示同一时段带宽波动系双十一促销自然流量高峰所致",
          "报案方自行估算的运维修复费用缺乏第三方司法会计审计票据依据",
        ],
      },
      {
        subject: "掩饰隐瞒犯罪所得罪二手交易合理对价",
        statute: "《刑法》第三百一十二条",
        detail: "典当行按二手腕表评估行情九折收购并在公安治安系统完成登记。",
        points: [
          "收购现场高清监控清晰记录卖家出示真实身份证并签署来源承诺书",
          "交易价格与同期拍卖行成交均值基本持平并不存在明显低价畸形",
          "店主在获悉上游涉案通告后第一时间主动配合交出涉案手表原件",
        ],
      },
      {
        subject: "骗取贷款罪足额抵押担保与金融风险",
        statute: "《刑法》第一百七十五条之一",
        detail: "涉案授信项下设定了评估价值一点五倍的工业用地现房一抵担保。",
        points: [
          "放款银行信贷员在贷前调查环节即已知晓审计报告调整分录细节",
          "企业在全部贷款存续期内按季足额支付利息未发生一笔实质坏账",
          "资产处置清收后抵押物拍卖变现款足以全额覆盖本金及逾期罚息",
        ],
      },
      {
        subject: "拒不支付劳动报酬罪亏损与恶意欠薪区分",
        statute: "《刑法》第二百七十六条之一",
        detail: "餐饮连锁因突发物业消防封控停业导致账户司法冻结无法代发工资。",
        points: [
          "经营者在账面余额不足后变卖个人名下车辆先行垫付了一半基础薪资",
          "人社部门下达责令支付通知书前公司一直留守注册地配合员工仲裁",
          "财务总监从未转移隐匿任何门店收银流水反而提交了全部应收账款",
        ],
      },
      {
        subject: "提供侵入计算机信息系统程序罪工具中立性",
        statute: "《刑法》第二百八十五条",
        detail: "开源自动化测试脚本本意用于企业内网压测并附带授权校验声明。",
        points: [
          "软件文档明确要求使用者仅可在自有域名环境运行接口兼容性检测",
          "被告人售卖售后技术咨询服务时并未教唆买受人绕过验证码机制",
          "侦查机关委托鉴定的样本经过他人二次反编译篡改并非原始发布版本",
        ],
      },
    ];
    const legalSamples = legalCases.map((c, i) => ({
      kind: "text" as const,
      title: `defense-${i + 1}`,
      channel: "doc" as const,
      content: [
        `一、关于「${c.subject}」的事实与法律分析`,
        `> 依据${c.statute}规定，定罪量刑必须以查证属实的客观证据链为准绳。`,
        `辩护人认为，${c.detail}首先，${c.points[0]}；其次，${c.points[1]}；最后，${c.points[2]}。`,
        `二、关于裁判请求\n\n综上所述，辩护人恳请合议庭采纳本意见，作出公正判决。此致审理法院。`,
      ].join("\n\n"),
    }));
    await ingestSamples(store, "defense-counsel", legalSamples);

    const llm = new MockLlmClient({
      responder: ({ kind, system, prompt }) => {
        if (kind === "object" && system.includes("computational stylistician")) {
          return {
            voice: {
              formal_casual: 2,
              technical_accessible: 3,
              serious_playful: 1,
              concise_elaborate: 6,
              reserved_expressive: 3,
            },
            lexicon: {
              signature: ["辩护人认为", "事实与理由"],
              preferred: ["依据", "核实"],
              avoid: ["综上所述", "震撼"],
            },
            templates: {
              hooks: ["一、关于事实认定"],
              transitions: ["综上所述，"],
              closers: ["此致人民法院。"],
              argumentMoves: ["先摆卷宗事实与法条依据，再提量刑建议"],
            },
            styleGuideMarkdown: "# 刑辩文书规范\n采用「一、/（一）」层级编号与「辩护人」视角。",
          };
        }
        if (kind === "object" && system.includes("channel-specific hooks")) {
          return { hooks: ["一、关于案件事实"], closers: ["此致人民法院。"], toneNotes: "严谨正式。" };
        }
        if (kind === "object" && system.includes("Interviewer")) {
          return {
            sufficient: true,
            brief: {
              thesis: "涉案资金流水与购销合同未形成闭合印证，应从轻核定涉案数额",
              targetAudience: "合议庭",
              keyEvidence: ["涉案金额 180 万元存疑", "已全额退赔"],
              stance: "请求依法核减数额并从轻处罚",
              constraints: ["严守卷宗数字与法条编号"],
            },
            questions: [],
          };
        }
        if (kind === "object" && system.includes("Writer agent")) {
          return {
            rawText:
              "一、关于涉案数额认定\n\n辩护人认为，本案公诉机关认定的 180 万元涉案数额依据尚不充分。首先，银行流水明细缺乏对应交易单据佐证；其次，抽样鉴定未严格遵循取证规范；最后，被告人已全额退赔的款项应当予以扣减。\n\n综上所述，辩护人请求合议庭依法从轻处罚。",
          };
        }
        if (kind === "object" && system.includes("VoiceRewriter")) {
          const masks = [...prompt.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
          return {
            rawText: `一、关于数额核减意见\n\n辩护人认为，本案涉案金额 ${masks.join(" ")} 的核算标准应当重新审查。综上所述，恳请合议庭采纳本意见。`,
          };
        }
        if (kind === "object" && system.includes("EditorialCritic")) {
          const masks = [...prompt.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
          return {
            issues: [],
            revisedDraft:
              masks.length > 0
                ? `一、关于数额核减意见\n\n辩护人认为，本案涉案金额 ${masks.join(" ")} 的核算标准应当重新审查。综上所述，恳请合议庭采纳本意见。`
                : "一、关于涉案数额认定\n\n辩护人认为，本案公诉机关认定的 180 万元涉案数额依据尚不充分。首先，银行流水明细缺乏对应交易单据佐证；其次，抽样鉴定未严格遵循取证规范；最后，被告人已全额退赔的款项应当予以扣减。\n\n综上所述，辩护人请求合议庭依法从轻处罚。",
          };
        }
        if (kind === "object" && system.includes("BriefExtractor")) {
          return {
            thesis: "公诉机关指控数额缺少原始凭证印证，建议核减并从轻处罚",
            targetAudience: "合议庭",
            keyEvidence: ["退赔款项未核减"],
            stance: "请求核减数额",
            constraints: [],
          };
        }
        if (kind === "object" && system.includes("forensic literary critic")) {
          return { pickedIndex: 99, reason: "formal style consistent" };
        }
        if (kind === "object" && system.includes("rubric evaluator")) {
          return {
            voiceAuthenticity: 4.8,
            argumentDepth: 4.5,
            antiSlopCleanliness: 5.0,
            channelFit: 4.8,
            concreteSpecificity: 4.5,
            openingHook: 4.5,
            dimensionNotes: {},
            topFixes: [],
            notes: "符合正式文书规范。",
          };
        }
        if (kind === "object" && system.includes("fidelity auditor")) {
          return { passed: true, missingFacts: [], addedHallucinations: [] };
        }
        return "正式文书。";
      },
    });

    const config = getDefaultConfig("/tmp/rt-formal-doc");
    const engine = new RealTalkEngine(store, llm, config);

    const profile = await engine.synthesizeProfile("defense-counsel");
    expect(profile.register).toBe("formal_doc");
    expect(profile.perspective).toBe("institutional");
    expect(profile.calibration?.allowedSelfReferences).toContain("辩护人");
    expect(profile.calibration?.exemptTerms).toContain("综上所述");
    expect(profile.calibration?.exemptRuleIds).toContain("zh-struct-sequential-scaffolding");
    // Exempted corpus terms must be removed from avoid list automatically
    expect(profile.lexicon.avoid).not.toContain("综上所述");

    const genRes = await engine.generate({
      prompt: "起草一份涉及 180 万元数额争议的刑辩意见",
      styleId: "defense-counsel",
      channels: ["doc"],
      mode: "instant",
    });
    expect(genRes.status).toBe("complete");
    if (genRes.status === "complete") {
      // Calibrated exempt terms ("综上所述") & institutional perspective must yield 0 slopHits!
      expect(genRes.drafts[0]!.report.slopHits).toEqual([]);
      expect(genRes.drafts[0]!.formatted.channel).toBe("doc");
    }

    const rewRes = await engine.personalize({
      text: "我们认为 180.5 万元金额有误，请合议庭查明。",
      styleId: "defense-counsel",
      channel: "doc",
    });
    expect(rewRes.rewritten.rawText).toContain("180.5");
    expect(rewRes.report.fidelity?.passed).toBe(true);

    await engine.buildEvalDataset("defense-counsel", 2);
    await engine.runEval("defense-counsel", { includeRubric: true, concurrency: 2 });

    const profileCall = llm.calls.find((c) => c.system.includes("computational stylistician"));
    const writerCall = llm.calls.find((c) => c.system.includes("Writer agent"));
    const rewriterCall = llm.calls.find((c) => c.system.includes("VoiceRewriter"));
    const criticCall = llm.calls.find((c) => c.system.includes("EditorialCritic"));
    const judgeCall = llm.calls.find((c) => c.system.includes("forensic literary critic"));
    const rubricCall = llm.calls.find((c) => c.system.includes("rubric evaluator"));

    expect(profileCall?.system).toContain("formal_doc");
    expect(writerCall?.system).toContain("中文正式文书主笔");
    expect(rewriterCall?.system).toContain("中文正式文书风格改写专家");
    expect(criticCall?.system).toContain("中文正式文书审稿专家");
    expect(judgeCall?.system).toContain("formal_doc");
    expect(rubricCall?.system).toContain("正式文书编辑 Rubric 评审");

    store.close();
  });

  it("routes EditorialCritic to role='critic' on normal write without --verify, caps span revisions at 2 (SKIP), and enforces minChars on X ingest", async () => {
    const store = new RealTalkStore(":memory:");
    await seedBloggerCorpus(store, "xstyle", 16);

    // 1. minChars filters short tweets cleanly
    await expect(
      ingestSamples(
        store,
        "xstyle",
        [{ kind: "text", title: "tiny-x", channel: "x", content: "Tested latency drop in prod today." }],
        { minChars: 100 },
      ),
    ).rejects.toMatchObject({ code: "PROSE_GATE_REJECTED" });

    // 2. Critic resolves after 1 span-revision round (REVISED)
    let criticCalls = 0;
    const revisingLlm = new MockLlmClient({
      roleFamilies: {
        writer: { model: "gemini-4-neon", family: "google" },
        critic: { model: "gpt-6.1-sol", family: "openai" },
        judge: { model: "kimi-k3.1-pro", family: "moonshot" },
      },
      responder: ({ kind, system }) => {
        if (kind === "object" && system.includes("computational stylistician")) {
          return {
            voice: {
              formal_casual: 7,
              technical_accessible: 5,
              serious_playful: 5,
              concise_elaborate: 4,
              reserved_expressive: 6,
            },
            lexicon: { signature: ["说白了"], preferred: ["实测"], avoid: [] },
            templates: { hooks: [], transitions: [], closers: [], argumentMoves: [] },
            styleGuideMarkdown: "# X Guide",
          };
        }
        if (kind === "object" && system.includes("channel-specific hooks")) {
          return { hooks: [], closers: [], toneNotes: "短平快" };
        }
        if (kind === "object" && system.includes("Interviewer")) {
          return {
            sufficient: true,
            brief: {
              thesis: "用 float32 扁平扫描把 14k 分块检索从 42ms 压到 3ms",
              targetAudience: "AI 工程师",
              keyEvidence: ["14k 分块", "42ms -> 3ms"],
              stance: "小规模直接暴力扫描更快",
              constraints: [],
            },
            questions: [],
          };
        }
        if (kind === "object" && system.includes("Writer agent")) {
          return {
            rawText:
              "我们在 14k 分块上把 HNSW 换成普通 float32 暴力扫描，检索延迟直接从 42ms 降到了 3ms，内存还省了一半。",
          };
        }
        if (kind === "object" && system.includes("EditorialCritic")) {
          criticCalls += 1;
          if (criticCalls === 1) {
            return {
              issues: ["首句缺少具体硬件上下文"],
              flaggedSpans: [{ quote: "我们在 14k 分块上", issue: "补一句测试环境" }],
              revisedDraft:
                "我们在 14k 分块上把 HNSW 换成普通 float32 暴力扫描，检索延迟直接从 42ms 降到了 3ms，内存还省了一半。",
            };
          }
          return {
            issues: [],
            revisedDraft:
              "我们在 14k 分块上把 HNSW 换成普通 float32 暴力扫描，检索延迟直接从 42ms 降到了 3ms，内存还省了一半。",
          };
        }
        return "ok";
      },
    });

    const config = getDefaultConfig("/tmp/rt-critic-test");
    config.roles = {
      writer: { provider: "mock", model: "gemini-4-neon" },
      critic: { provider: "mock", model: "gpt-6.1-sol" },
      judge: { provider: "mock", model: "kimi-k3.1-pro" },
    };
    const engine = new RealTalkEngine(store, revisingLlm, config);
    const res = await engine.generate({
      prompt: "写一条短推：14k chunks float32 暴力扫描",
      styleId: "xstyle",
      channels: ["x"],
      mode: "instant",
      verify: false,
    });
    expect(res.status).toBe("complete");
    if (res.status !== "complete") throw new Error("expected complete");
    const draft = res.drafts[0]!;
    expect(draft.report.criticStatus).toBe("REVISED");
    expect(draft.report.criticRounds).toBe(1);
    expect(draft.report.rolesUsed?.writer?.family).toBe("google");
    expect(draft.report.rolesUsed?.critic?.family).toBe("openai");
    expect(revisingLlm.calls.some((c) => c.role === "critic")).toBe(true);
    expect(
      revisingLlm.calls.some((c) => c.role === "writer" && c.system.includes("span-only") || c.system.includes("局部定向修订")),
    ).toBe(true);

    // 3. Always-failing critic hits max 2 rounds -> SKIP
    const alwaysFailLlm = new MockLlmClient({
      responder: ({ kind, system }) => {
        if (kind === "object" && system.includes("Interviewer")) {
          return {
            sufficient: true,
            brief: {
              thesis: "测试 Critic 上限 SKIP",
              targetAudience: "工程师",
              keyEvidence: ["2 rounds cap"],
              stance: "工程实测",
              constraints: [],
            },
            questions: [],
          };
        }
        if (kind === "object" && system.includes("Writer agent")) {
          return { rawText: "实测 capped 2 轮修订后直接返回 SKIP。" };
        }
        if (kind === "object" && system.includes("EditorialCritic")) {
          return {
            issues: ["仍然过于概括"],
            flaggedSpans: [{ quote: "仍然", issue: "继续改" }],
            revisedDraft: "实测 capped 2 轮修订后直接返回 SKIP。",
          };
        }
        return "ok";
      },
    });
    const engine2 = new RealTalkEngine(store, alwaysFailLlm, config);
    const skipReply = await engine2.draftReply({
      sourcePost: "Why cap critic revisions at 2?",
      sourceAuthor: "@builder",
      styleId: "xstyle",
    });
    expect(skipReply.status).toBe("skipped");
    expect(skipReply.approvalRequired).toBe(true);
    expect(skipReply.autoPosted).toBe(false);
    expect(skipReply.criticStatus).toBe("SKIP");
    expect(skipReply.criticRounds).toBe(2);

    store.close();
  });

  it("runs committed short-post benchmark fixture deterministically with seeded Blind Lineup", async () => {
    const fixturePath = resolve(__dirname, "../../../evals/short-post/ci-fixture.json");
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as ShortPostFixture;

    const store = new RealTalkStore(":memory:");
    const config = getDefaultConfig("/tmp/rt-short-post-test");
    config.roles = {
      writer: { provider: "mock", model: "gemini-4-neon" },
      critic: { provider: "mock", model: "gpt-6.1-sol" },
      judge: { provider: "mock", model: "kimi-k3.1-pro" },
    };
    const llm = new MockLlmClient({
      roleFamilies: {
        writer: { model: "gemini-4-neon", family: "google" },
        critic: { model: "gpt-6.1-sol", family: "openai" },
        judge: { model: "kimi-k3.1-pro", family: "moonshot" },
      },
      responder: ({ kind, system }) => {
        if (kind === "object" && system.includes("computational stylistician")) {
          return {
            voice: {
              formal_casual: 7,
              technical_accessible: 5,
              serious_playful: 5,
              concise_elaborate: 3,
              reserved_expressive: 6,
            },
            lexicon: { signature: [], preferred: ["ms", "float32"], avoid: [] },
            templates: { hooks: [], transitions: [], closers: [], argumentMoves: [] },
            styleGuideMarkdown: "# Short Builder Style\nOne concrete artifact and real numbers.",
          };
        }
        if (kind === "object" && system.includes("Writer agent")) {
          return {
            rawText:
              "Swapped HNSW for a plain float32 scan on 14k chunks and latency dropped from 42ms to 3ms.",
          };
        }
        if (kind === "object" && system.includes("EditorialCritic")) {
          return {
            issues: [],
            revisedDraft:
              "Swapped HNSW for a plain float32 scan on 14k chunks and latency dropped from 42ms to 3ms.",
          };
        }
        if (kind === "object" && system.includes("forensic literary critic")) {
          return { pickedIndex: 99, reason: "indistinguishable builder voice" };
        }
        if (kind === "object" && system.includes("rubric evaluator")) {
          return {
            voiceAuthenticity: 4.5,
            argumentDepth: 4.5,
            antiSlopCleanliness: 5.0,
            channelFit: 4.5,
            concreteSpecificity: 4.5,
            openingHook: 4.0,
            dimensionNotes: {},
            topFixes: [],
            notes: "Clean builder post.",
          };
        }
        return "ok";
      },
    });

    const engine = new RealTalkEngine(store, llm, config);
    const report = await engine.runShortPostEval({
      fixture,
      seed: 42,
      includeBaseline: true,
      includeRubric: true,
    });
    expect(report.passed).toBe(true);
    expect(report.itemCount).toBe(4);
    expect(report.realTalkAvgFoolScore).toBe(1);
    expect(report.avgSlopPer1k).toBe(0);
    expect(report.avgSlopScore).toBe(0);
    expect(report.avgRubricScore).toBeGreaterThan(4);
    expect(report.rolesUsed.writer?.family).toBe("google");
    expect(report.rolesUsed.critic?.family).toBe("openai");
    expect(report.rolesUsed.judge?.family).toBe("moonshot");

    store.close();
  });
});
