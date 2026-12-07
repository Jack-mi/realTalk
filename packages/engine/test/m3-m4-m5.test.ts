import { getDefaultConfig } from "@realtalk/core";
import { describe, expect, it } from "vitest";
import {
  getEvalHistory,
  improveStyleFromObservations,
  indexStyleEmbeddings,
  ingestSamples,
  MockLlmClient,
  mineAntiSlopRules,
  RealTalkEngine,
  RealTalkStore,
  recordObservation,
  SqliteRetrievalService,
  setLearnedRuleStatus,
} from "../src/index.js";

function createM3M5MockLlm() {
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
            preferred: ["实测", "长尾延迟"],
            avoid: ["赋能"],
          },
          templates: {
            hooks: ["直接看实测数据："],
            transitions: ["说白了，"],
            closers: ["你们线上测过吗？"],
            argumentMoves: ["先抛数据反差，再拆底层原因"],
          },
          styleGuideMarkdown: "# Style Guide\n直白工程口吻，先给数据。",
        };
      }

      if (kind === "object" && system.includes("channel-specific hooks")) {
        return {
          hooks: ["【渠道特化】先看这组对比数字："],
          closers: ["欢迎在评论区甩出你的压测结果。"],
          toneNotes: "短句高密，强工程实证导向。",
        };
      }

      if (kind === "object" && system.includes("AngleCanvas")) {
        return {
          angles: [
            {
              id: "ang_1",
              title: "从长尾延迟暴降切入",
              angle: "用 P95 从 120ms 降到 18ms 打脸盲目加卡派",
              hook: "别急着扩容 GPU，先把调度队列翻出来看看。",
              outline: ["抛出 P95 实测反差", "拆解异步流水线瓶颈", "给出边界建议"],
              whyItFitsAuthor: "符合博主惯用的反直觉数据开篇",
            },
            {
              id: "ang_2",
              title: "从显存带宽利用率切入",
              angle: "聚焦 KV Cache 内存碎片导致的吞吐卡死",
              hook: "显卡利用率只有 30%，往往不是算力不够。",
              outline: ["显存碎片现场还原", "分配器改动对比", "总结排查清单"],
              whyItFitsAuthor: "突出底层原理剖析习惯",
            },
          ],
        };
      }

      if (kind === "object" && system.includes("Interviewer")) {
        return {
          sufficient: true,
          brief: {
            thesis: "异步批处理把 P95 延迟从 120ms 降到 18ms",
            targetAudience: "AI Infra 工程师",
            keyEvidence: ["P95 120ms -> 18ms", "显存占用减半"],
            stance: "先修调度再谈加卡",
            constraints: ["不编造未实测数字"],
          },
          questions: [],
        };
      }

      if (kind === "object" && system.includes("Writer agent")) {
        const isVar2 = prompt.includes("CANDIDATE VARIATION #2");
        return {
          rawText: isVar2
            ? "显卡利用率卡在 30% 时真别急着加卡。\n\n我们重写异步批处理之后，P95 直接从 120ms 掉到 18ms，说白了就是调度队列把内存带宽吃干净了。"
            : "直接看实测：异步批处理上线后，P95 延迟从 120ms 压到了 18ms，显存占用减半。\n\n说白了，先把调度算清比什么都强！",
          titleOptions: ["P95 从 120ms 压到 18ms"],
        };
      }

      if (kind === "object" && system.includes("EditorialCritic")) {
        return {
          issues: [],
          revisedDraft:
            "直接看实测：异步批处理上线后，P95 延迟从 120ms 压到了 18ms，显存占用减半。\n\n说白了，先把调度算清比什么都强！",
        };
      }

      if (kind === "object" && system.includes("refining an existing draft")) {
        return {
          rawText:
            "直接看实测：异步批处理上线后，P95 延迟从 120ms 压到了 18ms，显存占用减半。\n\n补充一句：这套改动在 8 卡集群上已经稳定跑了 14 天。",
        };
      }

      if (kind === "object" && system.includes("editorial taste distillation")) {
        return {
          rules: [
            {
              priority: "P0",
              rule: "禁用空洞总结词，一律改为具体运行天数或实测数字",
              rationale: "作者把概括句改成了 14 天稳定性数字",
              avoidLexicon: ["综上所述"],
              preferLexicon: ["实测跑满"],
            },
            {
              priority: "P1",
              rule: "偏好在第二段补充硬件集群规模说明",
              rationale: "人工定稿补充了集群规模信息",
              avoidLexicon: [],
              preferLexicon: [],
            },
          ],
        };
      }

      if (kind === "object" && system.includes("rubric evaluator")) {
        return {
          voiceAuthenticity: 4.5,
          argumentDepth: 4.0,
          antiSlopCleanliness: 5.0,
          channelFit: 4.5,
          concreteSpecificity: 4.0,
          openingHook: 3.5,
          dimensionNotes: { channelFit: "fits the channel" },
          topFixes: ["add a concrete benchmark"],
          notes: "Strong engineer voice and clean structure.",
        };
      }

      if (kind === "object" && system.includes("forensic literary critic")) {
        return { pickedIndex: 99, reason: "Looks like the author" };
      }

      if (kind === "object" && system.includes("BriefExtractor")) {
        return {
          thesis: "推理调度与缓存优化降低了系统长尾延迟",
          targetAudience: "基础设施工程师",
          keyEvidence: ["长尾延迟下降"],
          stance: "注重生产验证",
          constraints: [],
        };
      }

      if (kind === "text" && system.includes("helpful AI writer")) {
        return "总而言之，在当今快速发展的大模型时代，范式转移赋能了千行百业，值得关注的是，模型推理正在掀起新一轮浪潮。综上所述，范式转移正在重塑格局。";
      }

      return "Mock output.";
    },
  });
}

describe("M3, M4, and M5 engine capabilities", () => {
  it("supports hybrid vector+BM25 retrieval (RRF + MMR), channelOverrides (>=10 docs), and zero-usage avoid mining", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "rich", name: "Rich Author" });
    const topics = [
      "异步批处理调度与队列延迟分析",
      "KV Cache 显存碎片与分块分配策略",
      "算子融合消除内核启动开销",
      "量化校准误差与激活异常值截断",
      "多机多卡张量并行通信隐藏技巧",
      "长上下文注意力稀疏化对比测试",
      "编译器自动调优与内存带宽评估",
      "端侧小模型蒸馏数据配比方案",
      "高并发推理网关背压与熔断机制",
      "分布式检查点异步落盘优化",
      "推理冷启动与权重预热加速",
      "结构化输出有限状态机裁剪",
      "合成训练语料去重与污染排查",
      "模型路由分级降本策略",
      "向量索引与关键词混合召回对比",
      "强化学习采样吞吐瓶颈排查",
      "语音流式识别状态机边界",
      "代码检索预分词调优实践",
    ];
    await ingestSamples(
      store,
      "rich",
      topics.map((t, i) => ({
        kind: "text",
        title: `doc-${i}`,
        // Give >= 12 docs to wechat so channelOverrides triggers on >= 10 non-held-out docs!
        channel: "wechat",
        content: `今天专门聊一个问题：${t}。我们在生产压测环境下把第 ${i + 1} 项指标从 140ms 压到了 ${22 + i}ms。\n\n说白了，写基础设施就是跟内存带宽和调度毛刺死磕，你们线上遇到过类似坑吗？`,
      })),
    );

    const cfg = getDefaultConfig("/tmp/rt-m3");
    cfg.embedding = { provider: "mock", model: "mock-emb-64" };
    const llm = createM3M5MockLlm();
    const engine = new RealTalkEngine(store, llm, cfg);

    // Index embeddings & run hybrid search
    const indexed = await indexStyleEmbeddings({
      store,
      llm,
      styleId: "rich",
      embeddingModel: "mock-emb-64",
    });
    expect(indexed.indexed).toBeGreaterThan(0);
    expect(indexed.dimensions).toBe(64);

    const retrieval = new SqliteRetrievalService(store, { llm, config: cfg });
    const hits = await retrieval.search({
      styleId: "rich",
      query: "KV Cache 显存碎片",
      lang: "zh",
      channel: "wechat",
      limit: 3,
    });
    expect(hits.length).toBeGreaterThan(0);

    // Synthesize profile -> triggers channelOverrides + zeroUsageAvoid
    const profile = await engine.synthesizeProfile("rich");
    expect(profile.channelOverrides?.wechat).toBeDefined();
    expect(profile.channelOverrides?.wechat?.docCount).toBeGreaterThanOrEqual(10);
    expect(profile.zeroUsageAvoid).toContain("赋能");
    expect(profile.lexicon.avoid).toContain("赋能");

    store.close();
  });

  it("supports Angle Canvas, multi-draft, session refine, workspaces, saved prompts, learn loop, rollback, dual-judge rubric & antislop miner", async () => {
    const store = new RealTalkStore(":memory:");
    // Workspaces & Saved Prompts
    const ws = store.createWorkspace({ id: "ai-team", name: "AI Team" });
    store.useWorkspace(ws.id);
    expect(store.getActiveWorkspace().id).toBe("ai-team");

    store.savePrompt({
      name: "paper-breakdown",
      description: "Custom override",
      template: "用三句话讲透 {{topic}} 的工程价值和真实缺陷。",
    });
    expect(store.getSavedPrompt("paper-breakdown")?.isBuiltin).toBe(false);

    store.createStyle({ id: "s1", name: "Engineer A" });
    const sampleTopics = [
      "异步调度队列优化实践",
      "显存池化与碎片整理",
      "批处理首字延迟分析",
      "张量并行通信隐藏",
      "量化误差定位方法",
      "算子融合性能剖析",
      "长上下文稀疏注意力",
      "冷启动预热优化",
      "限流背压控制策略",
      "评测基准防泄漏检查",
      "推理路由成本控制",
      "编译器自动调优实验",
      "状态机约束解码优化",
      "分布式检查点异步写",
      "合成数据过滤管线",
      "混合检索召回率调优",
      "网关灰度发布与回滚",
      "低比特反量化开销",
    ];
    await ingestSamples(
      store,
      "s1",
      sampleTopics.map((t, i) => ({
        kind: "text",
        title: `s-${i}`,
        channel: "wechat",
        content: `我们在生产环境拆解了${t}。把真实火焰图拉出来看，第 ${i + 1} 轮改造把 P95 从 130ms 压到了 ${19 + i}ms。\n\n说白了，工程问题一定要靠数据说话，别靠直觉猜！`,
      })),
    );

    const cfg = getDefaultConfig("/tmp/rt-m4");
    cfg.roles.judgeSecondary = { provider: "mock", model: "gpt-4.1", family: "openai" };
    const llm = createM3M5MockLlm();
    const engine = new RealTalkEngine(store, llm, cfg);

    // 1. Angle Canvas + Prompt Template + numDrafts = 2
    const step1 = await engine.generate({
      prompt: "FlashAttention-3",
      promptTemplate: "paper-breakdown",
      styleId: "s1",
      channels: ["wechat"],
      mode: "interactive",
      useAngles: true,
      numDrafts: 2,
    });
    expect(step1.status).toBe("needs_angle");
    if (step1.status !== "needs_angle") throw new Error("expected needs_angle");
    expect(step1.angles.length).toBeGreaterThanOrEqual(2);

    const step2 = await engine.respondSession({
      sessionId: step1.sessionId,
      answers: [],
      selectedAngleId: "ang_1",
    });
    expect(step2.status).toBe("complete");
    if (step2.status !== "complete") throw new Error("expected complete");
    expect(step2.drafts).toHaveLength(2);

    // 2. Multi-round refinement
    const refined = await engine.refineSession({
      sessionId: step1.sessionId,
      instruction: "补充在 8 卡集群连续运行 14 天的稳定性数字",
      draftId: step2.drafts[0]!.id,
    });
    expect(refined.formatted.rawText).toContain("14 天");

    // 3. Double-point Learn Loop + P1 approval + Rollback
    const obs = recordObservation(store, {
      draftId: step2.drafts[0]!.id,
      finalText: `${step2.drafts[0]!.formatted.rawText}\n\n补充：8 卡集群连续跑满 14 天无抖动。`,
    });
    expect(obs.processed).toBe(false);

    const improved = await improveStyleFromObservations({
      store,
      llm,
      styleId: "s1",
      autoApprove: false,
    });
    expect(improved.profile.version).toBe(2);
    const p0Rule = improved.profile.learnedRules?.find((r) => r.priority === "P0");
    const p1Rule = improved.profile.learnedRules?.find((r) => r.priority === "P1");
    expect(p0Rule?.status).toBe("active");
    expect(p1Rule?.status).toBe("pending");

    const approved = setLearnedRuleStatus({
      store,
      styleId: "s1",
      ruleId: p1Rule!.id,
      status: "active",
    });
    expect(approved.version).toBe(3);

    const rolled = store.rollbackProfile("s1", 1);
    expect(rolled.version).toBe(1);

    // 4. Dual-judge + Rubric + Eval History
    await engine.buildEvalDataset("s1", 2);
    const run1 = await engine.runEval("s1", { includeBaseline: true, includeRubric: true });
    expect(run1.avgRubricScore).toBeGreaterThan(3);
    const history = getEvalHistory(store, "s1");
    expect(history).toHaveLength(1);

    // 5. Anti-slop miner
    const mined = await mineAntiSlopRules({
      llm,
      referenceDocs: ["我们昨天在生产压测了一套批处理调度，延迟稳定在二十毫秒以内。"],
      lang: "zh",
    });
    expect(mined.candidates.length).toBeGreaterThan(0);

    store.close();
  });
});
