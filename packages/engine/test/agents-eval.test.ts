import { getDefaultConfig } from "@realtalk/core";
import { describe, expect, it } from "vitest";
import {
  computeFoolScore,
  ingestSamples,
  MockLlmClient,
  RealTalkEngine,
  RealTalkStore,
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
    store.close();
  });
});
