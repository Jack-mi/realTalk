import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealTalkError } from "@realtalk/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafePublicUrl,
  ingestSamples,
  RealTalkStore,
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
});
