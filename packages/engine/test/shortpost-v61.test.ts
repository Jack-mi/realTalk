import {
  getChannelSpec,
  getDefaultConfig,
  type MasterBrief,
  type RealTalkConfig,
  type StyleProfile,
} from "@realtalk/core";
import { describe, expect, it } from "vitest";
import {
  buildShortPostGroundingPack,
  getPromptTrack,
  HttpLlmClient,
  ingestSamples,
  MockLlmClient,
  RealTalkEngine,
  RealTalkStore,
  runEditorialCritic,
  runSpanRewriter,
  runWriter,
} from "../src/index.js";

function makeEnglishXProfile(styleId = "en-x"): StyleProfile {
  const stat = (mean: number) => ({ mean, stdev: 0 });
  return {
    id: styleId,
    version: 1,
    author: { name: "Eng Builder", isSelf: false },
    languages: ["en"],
    register: "editorial",
    measurements: {
      en: {
        docCount: 6,
        totalWords: 80,
        sentenceLenWords: { mean: 12, stdev: 3, p50: 12, p90: 16 },
        paragraphLenSentences: { mean: 1, stdev: 0, oneSentenceParaRate: 1 },
        punctPer1kWords: { period: stat(10) },
        contractionRate: stat(0.1),
        questionRate: stat(0),
        exclamationRate: stat(0),
        pronounRates: {
          firstPerson: stat(0.01),
          secondPerson: stat(0),
          thirdPerson: stat(0.02),
        },
        emojiPer1kWords: stat(0),
      },
    },
    voice: {
      formal_casual: 7,
      technical_accessible: 5,
      serious_playful: 5,
      concise_elaborate: 3,
      reserved_expressive: 4,
    },
    lexicon: {
      signature: ["flat scan"],
      preferred: ["float32", "latency"],
      avoid: ["leverage", "unlock"],
    },
    templates: {
      hooks: [],
      transitions: [],
      closers: [],
      argumentMoves: ["state the concrete measurement directly"],
    },
    styleGuideMarkdown: "# Eng Builder\nShort, concrete engineering observations.",
    provenance: {
      corpusDocs: 6,
      heldOutDocs: 0,
      confidence: "high",
      builtAt: "2026-12-10T00:00:00.000Z",
      extractorModel: "mock",
    },
  };
}

async function seedEnglishXCorpus(store: RealTalkStore, styleId: string): Promise<StyleProfile> {
  store.createStyle({ id: styleId, name: "Eng Builder" });
  const samples = [
    "dropped p95 latency from 42ms to 3ms on sqlite-vec with a flat float32 scan",
    "plain float32 scan beat hnsw on 14k rows and cut ram usage in half",
    "cut batch size to 32 on RTX 4090 and gpu memory stayed flat",
    "no retries needed once keepalive stopped stalling on nginx",
    "moved vector lookup out of postgres into sqlite-vec for local reads",
    "switched jsonl parsing to a streaming buffer and saved 180MB rss",
  ];
  await ingestSamples(
    store,
    styleId,
    samples.map((content, idx) => ({
      kind: "text" as const,
      title: `en-sample-${idx}`,
      channel: "x" as const,
      content,
    })),
  );
  const profile = makeEnglishXProfile(styleId);
  store.saveProfileVersion(styleId, profile, "mock");
  return profile;
}

describe("v6.1 short-post pipeline", () => {
  it("injects per-kind rules into EN writer/critic/span systems and leaves ZH untouched", () => {
    const enTrack = getPromptTrack("en");
    const zhTrack = getPromptTrack("zh");
    const xSpec = getChannelSpec("x");

    const origWriter = enTrack.buildWriterSystem({ channelSpec: xSpec, shortPostKind: "original" });
    const quoteWriter = enTrack.buildWriterSystem({ channelSpec: xSpec, shortPostKind: "quote" });
    const replyWriter = enTrack.buildWriterSystem({ channelSpec: xSpec, shortPostKind: "reply" });

    expect(origWriter).toContain("ORIGINAL-POST REGISTER RULES");
    expect(quoteWriter).toContain("QUOTE-POST RULES");
    expect(replyWriter).toContain("REPLY-POST RULES");

    expect(enTrack.buildCriticSystem({ channelSpec: xSpec, shortPostKind: "quote" })).toContain(
      "QUOTE-POST CHECK",
    );
    expect(enTrack.buildCriticSystem({ channelSpec: xSpec, shortPostKind: "reply" })).toContain(
      "REPLY-POST CHECK",
    );
    expect(
      enTrack.buildSpanRewriterSystem({ channelSpec: xSpec, shortPostKind: "original" }),
    ).toContain("ORIGINAL-POST REGISTER RULES");
    expect(
      enTrack.buildSpanRewriterSystem({ channelSpec: xSpec, shortPostKind: "quote" }),
    ).toContain("QUOTE-POST RULES");

    const zhWriter = zhTrack.buildWriterSystem({ channelSpec: xSpec, shortPostKind: "quote" });
    const zhCritic = zhTrack.buildCriticSystem({ channelSpec: xSpec, shortPostKind: "reply" });
    const zhSpan = zhTrack.buildSpanRewriterSystem({ channelSpec: xSpec, shortPostKind: "quote" });
    expect(zhWriter).not.toContain("QUOTE-POST RULES");
    expect(zhCritic).not.toContain("REPLY-POST CHECK");
    expect(zhSpan).not.toContain("QUOTE-POST RULES");
  });

  it("places static STYLE PROFILE / STYLE GUIDE in system prompt for EN X prefix caching", async () => {
    const xSpec = getChannelSpec("x");
    const profile = makeEnglishXProfile();
    const brief: MasterBrief = {
      thesis: "flat float32 scan cut sqlite-vec latency from 42ms to 3ms",
      targetAudience: "engineers",
      keyEvidence: ["42ms -> 3ms", "14k rows"],
      stance: "flat scans win at small scale",
      constraints: [],
    };
    const exemplars = [
      {
        chunkId: "chk_1",
        documentId: "doc_1",
        score: 1,
        fallbackChannel: false,
        sourceLabel: "ex1",
        lang: "en" as const,
        channel: "x" as const,
        text: "sample one",
      },
    ];

    const llm = new MockLlmClient({
      responder: ({ system }) => {
        if (system.includes("EditorialCritic")) {
          return { issues: [], revisedDraft: "flat float32 scan cut latency to 3ms" };
        }
        return { rawText: "flat float32 scan cut latency to 3ms" };
      },
    });

    await runWriter({
      llm,
      lang: "en",
      input: {
        brief,
        profile,
        exemplars,
        channelSpec: xSpec,
        variantIndex: 2,
        shortPost: { kind: "quote", contextText: "Benchmarking HNSW indexes" },
      },
    });
    await runEditorialCritic({
      llm,
      draftText: "flat float32 scan cut latency to 3ms",
      brief,
      profile,
      channelSpec: xSpec,
      lang: "en",
      shortPost: { kind: "quote", contextText: "Benchmarking HNSW indexes" },
    });
    await runSpanRewriter({
      llm,
      draftText: "flat float32 scan cut latency to 3ms",
      issues: ["remove period"],
      flaggedSpans: [{ quote: "3ms.", issue: "remove period" }],
      brief,
      profile,
      channelSpec: xSpec,
      lang: "en",
      shortPost: { kind: "quote", contextText: "Benchmarking HNSW indexes" },
    });

    const [writerCall, criticCall, spanCall] = llm.calls;
    expect(writerCall?.system).toContain("STYLE PROFILE:");
    expect(writerCall?.prompt).not.toContain("STYLE PROFILE:");
    expect(writerCall?.prompt.trimEnd().endsWith("author voice.")).toBe(true);

    expect(criticCall?.system).toContain("STYLE GUIDE:");
    expect(criticCall?.prompt).not.toContain("STYLE GUIDE:");

    expect(spanCall?.system).toContain("STYLE GUIDE:");
    expect(spanCall?.prompt).not.toContain("STYLE GUIDE:");
  });

  it("builds grounding pack from non-held-out corpus excluding source/context and stripping @", async () => {
    const store = new RealTalkStore(":memory:");
    const styleId = "pack-test";
    store.createStyle({ id: styleId, name: "Pack Test" });
    const docsToSeed = [
      {
        id: "doc_train_source",
        title: "train-source",
        isHeldOut: 0,
        text: "swapped SQLiteVec for flat float32 on 14k rows and dropped latency to 3ms",
      },
      {
        id: "doc_train_author_1",
        title: "train-author-1",
        isHeldOut: 0,
        text: "@alice tested DuckDB 1.2 with @bob on 50k parquet rows in 19ms",
      },
      {
        id: "doc_heldout_1",
        title: "held-out-doc",
        isHeldOut: 1,
        text: "heldout SecretModel99 benchmarks should never leak into grounding pack",
      },
    ];
    for (const item of docsToSeed) {
      store.insertDocumentWithChunks({
        doc: {
          id: item.id,
          styleId,
          sourceType: "text",
          sourceRef: item.title,
          sourceLabel: item.title,
          title: item.title,
          contentHash: `hash_${item.id}`,
          clusterId: `cluster_${item.id}`,
          channel: "x",
          lang: "en",
          isHeldOut: item.isHeldOut,
          rawText: item.text,
          cleanText: item.text,
          unitCount: 10,
        },
        chunks: [],
      });
    }

    const pack = buildShortPostGroundingPack({
      store,
      styleId,
      sourceText: "swapped SQLiteVec for flat float32 on 14k rows and dropped latency to 3ms",
      contextText: "original quoted thread about HNSW",
      brief: {
        thesis: "flat float32 beats SQLiteVec on 14k rows",
        targetAudience: "engineers",
        keyEvidence: ["3ms"],
        stance: "direct scan",
        constraints: [],
        concreteFacts: ["SQLiteVec", "14k", "3ms"],
        artifacts: ["float32"],
      },
    });

    expect(pack.source_specifics).toEqual(
      expect.arrayContaining(["SQLiteVec", "float32", "14k", "3ms"]),
    );
    expect(pack.author_posts).toHaveLength(1);
    expect(pack.author_posts[0]?.text).not.toContain("@alice");
    expect(pack.author_posts[0]?.text).toBe(
      "tested DuckDB 1.2 with bob on 50k parquet rows in 19ms",
    );
    expect(JSON.stringify(pack)).not.toContain("SecretModel99");
    expect(pack.author_specifics).toContain("DuckDB");
    store.close();
  });

  it("runs native 3-variant v6.1 pipeline for generate (original/quote) and draftReply with span fix, @-strip, and ranking", async () => {
    const store = new RealTalkStore(":memory:");
    const styleId = "v61-e2e";
    await seedEnglishXCorpus(store, styleId);

    let writerSeq = 0;
    const llm = new MockLlmClient({
      roleFamilies: {
        writer: { model: "gemini-4-neon", family: "google" },
        critic: { model: "gpt-6.1-sol", family: "openai" },
        judge: { model: "kimi-k3.1-pro", family: "moonshot" },
      },
      responder: ({ kind, system, prompt }) => {
        if (kind === "object" && system.includes("Interviewer")) {
          return {
            sufficient: true,
            brief: {
              thesis: "flat float32 scan cut sqlite-vec latency from 42ms to 3ms on 14k rows",
              targetAudience: "engineers",
              keyEvidence: ["sqlite-vec", "float32", "14k", "42ms", "3ms"],
              stance: "flat scan beats hnsw here",
              constraints: [],
              concreteFacts: ["sqlite-vec", "float32", "14k", "42ms", "3ms"],
              artifacts: ["sqlite-vec"],
            },
            questions: [],
          };
        }
        if (kind === "object" && system.includes("performing a targeted span-only revision")) {
          if (prompt.includes("@bob")) {
            return { rawText: "@bob flat float32 scan on 14k rows cut sqlite-vec to 3ms" };
          }
          return { rawText: "flat float32 scan on 14k rows cut sqlite-vec from 42ms to 3ms" };
        }
        if (kind === "object" && system.includes("Writer agent")) {
          writerSeq += 1;
          if (writerSeq % 3 === 1) {
            return { rawText: "Incredible workflows on 14k rows with @bob!" };
          }
          if (writerSeq % 3 === 2) {
            return { rawText: "flat float32 scan cut sqlite-vec from 42ms to 3ms on 14k rows" };
          }
          return { rawText: "flat float32 scan on 14k rows cut sqlite-vec to 3ms." };
        }
        if (kind === "object" && system.includes("EditorialCritic")) {
          if (prompt.includes("Incredible workflows")) {
            return {
              issues: ["contains hype"],
              flaggedSpans: [{ quote: "Incredible", issue: "remove hype" }],
              revisedDraft: "flat float32 scan on 14k rows cut workflows with @bob",
            };
          }
          return {
            issues: [],
            revisedDraft: prompt.split("DRAFT TO AUDIT:\n")[1]?.trim() ?? "",
          };
        }
        return "ok";
      },
    });

    const config = getDefaultConfig("/tmp/rt-v61-e2e");
    config.roles = {
      writer: { provider: "mock", model: "gemini-4-neon" },
      critic: { provider: "mock", model: "gpt-6.1-sol" },
      judge: { provider: "mock", model: "kimi-k3.1-pro" },
    };
    const engine = new RealTalkEngine(store, llm, config);

    const orig = await engine.generate({
      prompt:
        "swapped sqlite-vec for flat float32 on 14k rows and latency dropped from 42ms to 3ms",
      styleId,
      channels: ["x"],
      mode: "instant",
      verify: false,
      postKind: "original",
    });
    expect(orig.status).toBe("complete");
    if (orig.status !== "complete") throw new Error("expected complete");
    expect(orig.drafts[0]?.formatted.rawText).toBe(
      "flat float32 scan cut sqlite-vec from 42ms to 3ms on 14k rows",
    );
    expect(orig.drafts[0]?.formatted.rawText).not.toContain("@");
    expect(llm.calls.some((c) => c.system.includes("targeted span-only revision"))).toBe(true);

    const quote = await engine.generate({
      prompt: "wild that a plain float32 scan beat sqlite-vec on 14k rows",
      styleId,
      channels: ["x"],
      mode: "instant",
      verify: false,
      postKind: "quote",
      quotedPost: "We benchmarked HNSW indexes on 14k vectors.",
    });
    expect(quote.status).toBe("complete");
    if (quote.status !== "complete") throw new Error("expected complete");
    expect(quote.drafts[0]?.formatted.rawText).not.toContain("@");
    expect(llm.calls.some((c) => c.system.includes("QUOTE-POST RULES"))).toBe(true);

    const reply = await engine.draftReply({
      sourcePost: "Why use flat float32 instead of HNSW on 14k rows?",
      sourceAuthor: "@builder",
      angleHint: "sqlite-vec dropped from 42ms to 3ms",
      styleId,
    });
    expect(reply.replyText).not.toContain("@");
    expect(llm.calls.some((c) => c.system.includes("REPLY-POST RULES"))).toBe(true);
    store.close();
  });

  it("falls back from catpaw-cli/gemini-4-neon to friday/gemini-4-neon on quota exhaustion, but retries transient 429s", async () => {
    const baseConfig = (): RealTalkConfig => {
      const cfg = getDefaultConfig("/tmp/rt-quota-test");
      cfg.providers = {
        catpaw: {
          type: "openai",
          apiKeyEnv: "CATPAW_KEY",
          baseUrl: "https://catpaw.invalid/v1",
        },
        friday: {
          type: "openai",
          apiKeyEnv: "FRIDAY_KEY",
          baseUrl: "https://friday.invalid/v1",
        },
      };
      cfg.roles = {
        writer: { provider: "catpaw", model: "catpaw-cli/gemini-4-neon" },
      };
      return cfg;
    };

    const seenQuotaRequests: Array<{ url: string; model: string }> = [];
    const quotaClient = new HttpLlmClient(baseConfig(), {
      env: { CATPAW_KEY: "cat-key", FRIDAY_KEY: "fri-key" },
      retryBaseMs: 1,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        seenQuotaRequests.push({ url, model: body.model ?? "" });
        if (url.startsWith("https://catpaw.invalid")) {
          return new Response("当前剩余额度为 0", { status: 429 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"rawText":"ok via friday"}' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 },
        );
      },
    });

    const res = await quotaClient.generateObject<{ rawText: string }>({
      role: "writer",
      system: "sys",
      prompt: "hi",
    });
    expect(res.data.rawText).toBe("ok via friday");
    expect(seenQuotaRequests).toEqual([
      { url: "https://catpaw.invalid/v1/chat/completions", model: "catpaw-cli/gemini-4-neon" },
      { url: "https://friday.invalid/v1/chat/completions", model: "friday/gemini-4-neon" },
    ]);

    let transientCalls = 0;
    const transientClient = new HttpLlmClient(baseConfig(), {
      env: { CATPAW_KEY: "cat-key", FRIDAY_KEY: "fri-key" },
      retryBaseMs: 1,
      fetchImpl: async (input) => {
        transientCalls += 1;
        expect(String(input)).toContain("catpaw.invalid");
        return new Response("rate limit exceeded, slow down", { status: 429 });
      },
    });

    await expect(
      transientClient.generateObject({ role: "writer", system: "sys", prompt: "hi" }),
    ).rejects.toMatchObject({ code: "LLM_RATE_LIMITED" });
    expect(transientCalls).toBe(3);
  });
});
