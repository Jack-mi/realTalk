import { getDefaultConfig } from "@realtalk/core";
import { ingestSamples, MockLlmClient, RealTalkStore } from "@realtalk/engine";
import { describe, expect, it } from "vitest";
import { optimizeStyleAgents } from "../src/index.js";

describe("@realtalk/optimizer (Ax compilation)", () => {
  it("compiles and persists writer and critic artifacts per (style, agent, model)", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "opt-style", name: "Opt Author" });

    const topics = [
      "异步批处理调度器压测",
      "显存碎片回收算法",
      "量化推理误差控制",
      "多机张量通信重叠",
      "长上下文稀疏注意力",
      "冷启动预热加速策略",
      "算子融合内核优化",
      "结构化输出状态机",
      "高并发网关限流熔断",
      "合成数据质量过滤",
      "分布式检查点异步写",
      "端侧模型蒸馏实践",
      "混合检索重排序对比",
      "评测基准防泄漏检查",
      "推理路由成本优化",
    ];
    const angles = [
      "今天在八卡集群上做了全链路对比，",
      "刚刚把生产网关的火焰图拉出来看了一遍，",
      "昨晚踩到一个特别隐蔽的内存碎片坑，",
      "连续压测十二小时之后终于定位了根因，",
      "翻完底层调度器源码才发现之前想错了，",
    ];
    const conclusions = [
      "把无效拷贝砍掉之后吞吐直接翻倍。",
      "长尾毛刺从三位数降到了十几毫秒。",
      "显存峰值立刻稳住，再也没触发过 OOM。",
      "首字延迟几乎减半，用户体感变化非常明显。",
      "单机并发上限轻松多扛了三倍流量。",
    ];
    await ingestSamples(
      store,
      "opt-style",
      topics.map((t, i) => ({
        kind: "text",
        title: `doc-${i}`,
        channel: "wechat",
        content: `${angles[i % angles.length]}${t}比想象中复杂得多。我们在第 ${i + 1} 轮验证里重新设计了核心路径，${conclusions[i % conclusions.length]}\n\n说白了，做基础设施优化不能靠拍脑袋猜结论，把基准数字测透比盲目堆卡管用多了！`,
      })),
    );

    const llm = new MockLlmClient({
      responder: ({ kind, system }) => {
        if (kind === "object" && system.includes("computational stylistician")) {
          return {
            voice: {
              formal_casual: 7,
              technical_accessible: 4,
              serious_playful: 5,
              concise_elaborate: 4,
              reserved_expressive: 6,
            },
            lexicon: { signature: ["说白了"], preferred: ["实测"], avoid: ["赋能"] },
            templates: { hooks: [], transitions: [], closers: [], argumentMoves: [] },
            styleGuideMarkdown: "# Guide\n简洁工程口吻。",
          };
        }
        if (kind === "object" && system.includes("channel-specific hooks")) {
          return {
            hooks: ["先看实测："],
            closers: ["你们测过吗？"],
            toneNotes: "简洁直白。",
          };
        }
        if (kind === "object" && system.includes("BriefExtractor")) {
          return {
            thesis: "基础设施优化降低推理延迟",
            targetAudience: "工程师",
            keyEvidence: ["P95 延迟降低"],
            stance: "数据优先",
            constraints: [],
          };
        }
        if (kind === "object" && system.includes("forensic literary critic")) {
          return { pickedIndex: 99, reason: "authentic" };
        }
        // AxGen expects wire key `draftText: <value>`
        return "draftText: 直接看实测：这次改造把 P95 延迟压到了 18ms，说白了就是调度算清了。";
      },
    });

    const config = getDefaultConfig("/tmp/rt-opt");
    const res = await optimizeStyleAgents({
      store,
      llm,
      config,
      styleId: "opt-style",
      optimizer: "mipro",
      targetAgents: ["writer"],
      maxExamples: 3,
    });

    expect(res.artifacts).toHaveLength(1);
    const saved = store.getCompiledArtifact("opt-style", "writer", config.roles.writer.model);
    expect(saved).toBeDefined();
    expect(saved?.compiledScore).toBeGreaterThanOrEqual(0);

    const gepaRes = await optimizeStyleAgents({
      store,
      llm,
      config,
      styleId: "opt-style",
      optimizer: "gepa",
      targetAgents: ["critic"],
      maxExamples: 3,
    });
    expect(gepaRes.artifacts).toHaveLength(1);
    expect(
      store.getCompiledArtifact("opt-style", "critic", config.roles.writer.model)?.optimizer,
    ).toBe("gepa");
    store.close();
  });
});
