import { describe, expect, it } from "vitest";
import { cleanSingleDocument, stripCrossDocumentBoilerplate } from "../src/index.js";

describe("corpus cleaning 2.0 (platform chrome, boilerplate & semantic noise)", () => {
  it("handles X/Twitter retweets, thread markers, bare URLs, and reply chains", () => {
    const rt = cleanSingleDocument("RT @karpathy: Really interesting paper on tokenizers!", {
      channel: "x",
    });
    expect(rt.rejectedReason).toBe("retweet");

    const thread = cleanSingleDocument(
      "@alice @bob 1/8 We benchmarked SQLite WAL mode on NVMe drives and cut p95 write latency to 4ms. https://t.co/abc123 🧵👇",
      { channel: "x" },
    );
    expect(thread.rejectedReason).toBeUndefined();
    expect(thread.cleanText).not.toContain("@alice");
    expect(thread.cleanText).not.toContain("1/8");
    expect(thread.cleanText).not.toContain("https://t.co/");
    expect(thread.cleanText).toContain("cut p95 write latency to 4ms.");
  });

  it("strips Xiaohongshu trailing hashtag walls, GitHub badges, and WeChat chrome", () => {
    const xhs = cleanSingleDocument(
      "今天实测了这个本地推理工具，内存占用直接省了一半！\n\n-----------------------\n#AI工具 #大模型 #效率神器 #程序员日常 #本地部署",
      { channel: "xiaohongshu" },
    );
    expect(xhs.cleanText).toBe("今天实测了这个本地推理工具，内存占用直接省了一半！");

    const ghAndWechat = cleanSingleDocument(
      [
        "[![Build](https://img.shields.io/badge/build-passing-green)](https://github.com/org/repo)",
        "[[TOC]]",
        "原创 张三 技术手记",
        "2026年12月7日 20:00 发表于上海",
        "",
        "我们在生产集群把批处理吞吐提升了两倍，关键在于把异步队列的锁粒度拆细了。",
        "",
        "点击蓝字关注我们",
        "阅读原文",
      ].join("\n"),
      { channel: "wechat" },
    );
    expect(ghAndWechat.cleanText).toBe(
      "我们在生产集群把批处理吞吐提升了两倍，关键在于把异步队列的锁粒度拆细了。",
    );
  });

  it("strips trailing promo/course tails while keeping mid-article discussions and formal doc content intact", () => {
    const wechatWithAd = [
      "我们在服务网关上抓了一周的全量请求火焰图，发现反序列化消耗了四成 CPU，于是改成流式解析。",
      "",
      "不少团队在讨论业务商业化或课程内容设计时容易陷入盲目堆功能的误区，其实先把核心链路压稳更重要。",
      "",
      "## 课程推荐",
      "",
      "第 12 期大模型架构实战训练营限时早鸟价优惠中，扫码添加助教微信领取课程大纲与资料！",
    ].join("\n\n");

    const cleaned = cleanSingleDocument(wechatWithAd, { channel: "wechat" });
    expect(cleaned.cleanText).toContain("反序列化消耗了四成 CPU");
    expect(cleaned.cleanText).toContain("不少团队在讨论业务商业化或课程内容设计时");
    expect(cleaned.cleanText).not.toContain("训练营");
    expect(cleaned.stats.promoTailBlocks).toBeGreaterThanOrEqual(1);

    const substackWithSub = [
      "I spent the afternoon profiling our SQLite FTS5 tokenizer and cut index size by 38% across 50k posts.",
      "",
      "If you enjoyed this deep dive, upgrade to paid for weekly benchmarks and subscribe now: https://example.substack.com/subscribe",
    ].join("\n\n");
    const enCleaned = cleanSingleDocument(substackWithSub, { channel: "newsletter" });
    expect(enCleaned.cleanText).not.toContain("upgrade to paid");
    expect(enCleaned.stats.promoTailBlocks).toBe(1);

    // doc channel must never strip trailing paragraphs via promo heuristics
    const docRes = cleanSingleDocument(wechatWithAd, { channel: "doc" });
    expect(docRes.cleanText).toContain("训练营");
  });

  it("isolates author turns or rejects third-party interviews and strips long verbatim guest quotes", () => {
    const unknownInterview = [
      "主持人：能介绍一下你们今年的研发架构调整吗？",
      "李明：我们把核心计算引擎全部迁到了 Rust，目前线上稳定性提升明显。",
      "主持人：迁移过程中最难踩的坑是什么？",
      "李明：主要是异步运行时与旧版 C++ 扩展之间的内存生命周期协调问题。",
    ].join("\n\n");

    const rejected = cleanSingleDocument(unknownInterview, {
      channel: "wechat",
      authorName: "王五",
    });
    expect(rejected.rejectedReason).toBe("guest-or-interview");

    const authorMatched = cleanSingleDocument(unknownInterview, {
      channel: "wechat",
      authorName: "李明",
    });
    expect(authorMatched.rejectedReason).toBeUndefined();
    expect(authorMatched.cleanText).toContain("核心计算引擎全部迁到了 Rust");
    expect(authorMatched.cleanText).not.toContain("能介绍一下你们今年");

    const longGuestQuote = [
      "今天和一位做芯片编译器的老朋友深聊了两个小时，他的判断非常犀利。",
      "",
      "以下为对方原话：",
      "",
      "“现在很多团队盲目追新架构，连最基础的算子内存布局对齐、缓存局部性优化和流水线气泡消除都没做扎实，其实把底层这几件事做好就已经能跑赢市面上八成框架了，根本不用急着造全新的复杂抽象。”",
    ].join("\n\n");
    const strippedQuote = cleanSingleDocument(longGuestQuote, { channel: "wechat" });
    expect(strippedQuote.cleanText).toContain("深聊了两个小时");
    expect(strippedQuote.cleanText).not.toContain("算子内存布局对齐");
    expect(strippedQuote.stats.guestQuoteBlocks).toBe(1);
  });

  it("strips pure news roundup link-dumps while preserving personal link-blog commentary", () => {
    const linkDump = [
      "## 本周 AI 资讯速览",
      "",
      "- OpenAI 发布新推理接口更新，详情见 [官方公告](https://example.com/1)",
      "- Google 公布多模态模型新基准，详情见 [技术博客](https://example.com/2)",
      "- Anthropic 扩展工具调用上下文窗口，详情见 [更新日志](https://example.com/3)",
      "- Meta 开源端侧量化工具链新版本，详情见 [代码仓库](https://example.com/4)",
    ].join("\n");

    const dumpOnly = cleanSingleDocument(linkDump, { channel: "newsletter" });
    expect(dumpOnly.rejectedReason).toBe("news-roundup");

    const linkBlog = [
      "Simon Willison posted an interesting note on [sqlite-vec](https://example.com/sv) today.",
      "",
      "I tested this in our own embedding pipeline yesterday and immediately noticed a 3x drop in memory usage because we stopped loading full float64 arrays into Python.",
    ].join("\n\n");

    const keptBlog = cleanSingleDocument(linkBlog, { channel: "newsletter" });
    expect(keptBlog.rejectedReason).toBeUndefined();
    expect(keptBlog.cleanText).toContain("I tested this in our own embedding pipeline");
  });

  it("strips cross-document repeated boilerplate blocks even with varying issue numbers", () => {
    const bodyTopics = [
      ["PostgreSQL 查询优化器的统计信息漂移问题排查细节。", "把直方图采样调高后计划选择立刻恢复正常。"],
      ["Rust 异步调度器里跨线程唤醒开销的火焰图分析实录。", "改用批量派发后核心核占用下降三成。"],
      ["Kubernetes Pod 优雅退出时请求截断的真实网络抓包日志。", "延长终止宽限并等待探针摘除即可彻底消除报错。"],
      ["Redis 大键值拆分方案在高并发秒杀场景下的实测数据。", "使用哈希分片后单分片延迟抖动下降了一半。"],
      ["DuckDB 直接扫描 Parquet 列式存储时的谓词下推技巧。", "合理组织分区目录后冷数据扫描速度快了四倍。"],
      ["前端长列表虚拟滚动在低端机型上的重排性能剖析笔记。", "固化节点高度并用合成层隔离后帧率稳定在六十。"],
    ];
    const docs = bodyTopics.map(([b1, b2], i) => ({
      id: `d${i}`,
      lang: "zh" as const,
      channel: "wechat" as const,
      cleanText: [
        `这是第 ${i + 1} 篇技术复盘，聚焦于${b1}`,
        `通过真实线上验证我们确认：${b2}`,
        `第 ${10 + i} 期高并发架构训练营扫码添加微信即可获取优惠名额与全套实战代码：https://example.com/camp/${i}`,
      ].join("\n\n"),
    }));

    const res = stripCrossDocumentBoilerplate(docs);
    expect(res.totalRemovedBlocks).toBe(6);
    for (let i = 0; i < 6; i++) {
      const cleaned = res.cleanedById.get(`d${i}`)!;
      expect(cleaned).toContain("技术复盘");
      expect(cleaned).not.toContain("高并发架构训练营");
    }
  });
});
