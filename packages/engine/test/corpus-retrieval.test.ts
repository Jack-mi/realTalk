import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SampleSource } from "@realtalk/core";
import { RealTalkError } from "@realtalk/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafePublicUrl,
  chunkCleanProse,
  ingestSamples,
  MockLlmClient,
  RealTalkStore,
  recleanStyleCorpus,
  SqliteRetrievalService,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("corpus ingestion, SSRF guard & FTS5 retrieval", () => {
  it("blocks SSRF targets on localhost, private IPs, metadata IPs, and non-HTTP schemes", async () => {
    await expect(assertSafePublicUrl("http://127.0.0.1:8080/secret")).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
    });
    await expect(
      assertSafePublicUrl("http://169.254.169.254/latest/meta-data"),
    ).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
    });
    await expect(assertSafePublicUrl("http://10.0.0.5/internal")).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
    });
    await expect(assertSafePublicUrl("http://localhost:3000")).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
    });
    await expect(assertSafePublicUrl("file:///etc/passwd")).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
    });
  });

  it("ingests files recursively, clusters near-duplicates, isolates 20% held-out, and recalls 2-char Chinese words via FTS5", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-corpus-"));
    tempDirs.push(dir);

    // Create 10 Chinese technical articles + 1 near-duplicate + 1 HTML file
    for (let i = 0; i < 10; i++) {
      writeFileSync(
        join(dir, `post-${i}.md`),
        `---\ntitle: 模型推理笔记 ${i}\n---\n我们在第 ${i} 轮实验里优化了大模型推理引擎与算子融合，把 KV Cache 显存占用压缩了一半，吞吐量翻倍。\n\n说白了，底层调度比盲目堆卡更管用，大家在生产环境一定要先测长尾延迟。`,
        "utf8",
      );
    }

    // Near-duplicate of post-0 with minor phrasing tweak
    writeFileSync(
      join(dir, "post-0-repost.md"),
      `我们在第 0 轮实验里优化了大模型推理引擎与算子融合，把 KV Cache 显存占用压缩了一半，吞吐量翻倍。\n\n说白了，底层调度比盲目堆卡更管用，建议大家生产环境先测长尾延迟。`,
      "utf8",
    );

    // HTML file (>= 50 zh units so it passes Prose Gate)
    writeFileSync(
      join(dir, "article.html"),
      `<html><head><title>HTML Test</title></head><body><article><h1>微调实战</h1><p>大模型微调的时候，数据质量永远比参数量更重要，我们清洗了十万条高质量工程样本之后，线上效果和推理稳定性立刻立竿见影。</p></article></body></html>`,
      "utf8",
    );

    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "zh-blogger", name: "中文 AI 博主" });

    const report = await ingestSamples(store, "zh-blogger", [
      { kind: "file", path: dir, channel: "wechat" },
    ]);

    expect(report.added).toBe(12);

    // Verify near-duplicate post-0 and post-0-repost share the exact same cluster_id & held-out flag
    const allDocs = store.listDocuments("zh-blogger");
    const p0 = allDocs.find((d) => d.sourceLabel === "post-0.md")!;
    const p0Rep = allDocs.find((d) => d.sourceLabel === "post-0-repost.md")!;
    expect(p0.clusterId).toBe(p0Rep.clusterId);
    expect(p0.isHeldOut).toBe(p0Rep.isHeldOut);
    // sourceLabel must never leak full local directory path
    expect(p0.sourceLabel).not.toContain(dir);

    // Retrieval must match 2-char Chinese words ("模型", "推理") and strictly exclude held-out chunks
    const retrieval = new SqliteRetrievalService(store);
    const hits = await retrieval.search({
      styleId: "zh-blogger",
      query: "模型 推理 延迟",
      lang: "zh",
      channel: "wechat",
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);

    const heldOutDocIds = new Set(allDocs.filter((d) => d.isHeldOut === 1).map((d) => d.id));
    for (const h of hits) {
      expect(heldOutDocIds.has(h.documentId)).toBe(false);
    }

    store.close();
  });

  it("throws PROSE_GATE_REJECTED when all files fail the prose gate", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "bad", name: "Bad" });
    await expect(
      ingestSamples(store, "bad", [{ kind: "text", content: "太短" }]),
    ).rejects.toBeInstanceOf(RealTalkError);
    store.close();
  });

  it("joins split Chinese sentences in chunkCleanProse without inserting spurious ASCII spaces", () => {
    const longZhPara = Array.from(
      { length: 30 },
      (_, i) => `这是第${i + 1}个关于大模型推理调度与显存压缩的实测结论，我们在生产环境反复验证过它的稳定性。`,
    ).join("");
    const chunks = chunkCleanProse(longZhPara, "zh");
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.text).not.toMatch(/。\s+这是/);
    }
  });

  it("preserves blockquotes/tables for channel=doc ingestion and splits chunks before formal section headings", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "legal", name: "辩护律师" });
    const rawDoc = [
      "一、关于案件事实认定",
      "",
      "> 依据《刑法》第六十七条之规定，犯罪以后自动投案，如实供述自己的罪行的，是自首。",
      "",
      "| 涉案项目 | 核定金额（万元） |",
      "| --- | --- |",
      "| 合同款项 | 120.5 |",
      "",
      "二、关于量刑从轻情节",
      "",
      "辩护人认为，被告人具有自首情节且已全额退赔被害人损失，应当依法从轻或者减轻处罚。",
    ].join("\n");

    const rep = await ingestSamples(store, "legal", [
      { kind: "text", title: "brief-1", content: rawDoc, channel: "doc" },
    ]);
    expect(rep.added).toBe(1);
    const docs = store.listDocuments("legal");
    expect(docs[0]!.cleanText).toContain("依据《刑法》第六十七条之规定");
    expect(docs[0]!.cleanText).toContain("| 合同款项 | 120.5 |");

    const chunks = chunkCleanProse(docs[0]!.cleanText, "zh");
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.text).toContain("一、关于案件事实认定");
    expect(chunks[1]!.text.startsWith("二、关于量刑从轻情节")).toBe(true);
    store.close();
  });

  it("persists rawText, runs cross-doc boilerplate & optional LLM semantic scrub, and recleans without altering valid prose", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "mixed-blogger", name: "技术博主" });

    const bodyTopics = [
      "PostgreSQL 索引统计信息漂移的诊断步骤与直方图调整策略。",
      "Rust 异步调度器里跨线程唤醒开销的火焰图排查与优化。",
      "Kubernetes Pod 优雅退出时请求截断的抓包日志还原实录。",
      "Redis 大键值分片在秒杀链路下的长尾延迟优化对比测试。",
      "DuckDB 扫描 Parquet 列式存储时的分区裁剪与谓词下推实践。",
      "Node 内存泄漏排查里 AbortController 事件监听未清理定位。",
    ];
    const sources: SampleSource[] = bodyTopics.map((topic, i) => ({
      kind: "text" as const,
      title: `post-${i}`,
      channel: "wechat" as const,
      content: [
        `原创 技术博主 杂谈\n2026年12月7日 发表于北京\n\n这是第 ${i + 1} 篇实战笔记：我们深入排查了${topic}把系统长尾毛刺压到了三十毫秒以下。`,
        `另外第 ${10 + i} 期内部工程实战课程正在招募，扫码关注公众号或回复关键词领取优惠名额：https://example.com/c/${i}`,
        i === 0 ? "以下为嘉宾原话，我觉得这段很有启发：这是嘉宾的总结一句话，我个人完全认同。" : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    }));

    // Include one pure retweet and one news roundup that must be rejected cleanly
    sources.push(
      {
        kind: "text" as const,
        title: "rt-only",
        channel: "x" as const,
        content: "RT @someone: Great benchmark post!",
      },
      {
        kind: "text" as const,
        title: "news-only",
        channel: "newsletter" as const,
        content: [
          "## 本周 AI 资讯速览",
          "",
          "- 新模型发布细节见 [公告](https://example.com/a)",
          "- 开源框架升级详情见 [日志](https://example.com/b)",
          "- 芯片驱动性能更新见 [博客](https://example.com/c)",
          "- 评测工具链新特性见 [仓库](https://example.com/d)",
        ].join("\n"),
      },
    );

    const dry = await ingestSamples(store, "mixed-blogger", sources, { dryRun: true });
    expect(dry.added).toBe(6);
    expect(dry.skippedReasons.retweet).toBe(1);
    expect(dry.skippedReasons["news-roundup"]).toBe(1);
    expect(dry.cleaningSummary?.promoTailBlocks).toBeGreaterThan(0);
    expect(store.listDocuments("mixed-blogger")).toHaveLength(0);

    // Real ingest with optional Layer 4 llmClean on borderline suspicious block
    const cleanLlm = new MockLlmClient({
      responder: ({ kind, system }) => {
        if (kind === "object" && system.includes("corpus noise classifier")) {
          return { decisions: [{ index: 0, action: "keep" }] };
        }
        return {};
      },
    });
    const rep = await ingestSamples(store, "mixed-blogger", sources, {
      llmClean: true,
      llm: cleanLlm,
    });
    expect(rep.added).toBe(6);

    const stored = store.listDocuments("mixed-blogger");
    expect(stored).toHaveLength(6);
    for (const d of stored) {
      expect(d.rawText).toContain("发表于北京");
      expect(d.cleanText).not.toContain("发表于北京");
      expect(d.cleanText).not.toContain("内部工程实战课程");
      expect(d.cleaningMetaJson).toBeTruthy();
    }

    // Reclean dry-run and actual mode off -> strict
    const recleanDry = await recleanStyleCorpus({
      store,
      styleId: "mixed-blogger",
      mode: "strict",
      dryRun: true,
    });
    expect(recleanDry.scannedDocs).toBe(6);
    expect(recleanDry.removedDocs).toBe(0);

    store.close();
  });
});
