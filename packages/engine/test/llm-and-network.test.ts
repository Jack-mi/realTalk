import { getDefaultConfig, type RealTalkConfig, RealTalkError } from "@realtalk/core";
import { describe, expect, it } from "vitest";
import {
  HttpLlmClient,
  ingestSamples,
  LlmConcurrencyLimiter,
  RealTalkStore,
} from "../src/index.js";
import { extractJsonFromText } from "../src/llm/index.js";

function makeConfig(providerType: "openai" | "google-gemini" | "openrouter"): RealTalkConfig {
  const cfg = getDefaultConfig("/tmp/rt-http-test");
  cfg.providers = {
    p: {
      type: providerType,
      apiKeyEnv: "TEST_API_KEY",
    },
  };
  cfg.roles = {
    writer: {
      provider: "p",
      model:
        providerType === "google-gemini"
          ? "gemini-2.5-pro"
          : providerType === "openrouter"
            ? "anthropic/claude-sonnet-4-5"
            : "gpt-4.1",
    },
  };
  cfg.embedding = {
    provider: "p",
    model: providerType === "google-gemini" ? "text-embedding-004" : "text-embedding-3-small",
    dimensions: 4,
  };
  cfg.pricing = {
    "gpt-4.1": { inputPer1M: 2.0, outputPer1M: 8.0 },
  };
  return cfg;
}

describe("HttpLlmClient (openai / google-gemini / openrouter) & network ingestors", () => {
  it("formats chat & embedding requests for openai, openrouter, and google-gemini and logs usage", async () => {
    const store = new RealTalkStore(":memory:");
    const seenUrls: string[] = [];

    // 1. OpenAI
    const openaiClient = new HttpLlmClient(makeConfig("openai"), {
      env: { TEST_API_KEY: "sk-openai" },
      store,
      operationLabel: "test-openai",
      fetchImpl: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith("/embeddings")) {
          return new Response(
            JSON.stringify({
              data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
              usage: { prompt_tokens: 12 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 50 },
          }),
          { status: 200 },
        );
      },
    });
    const oaObj = await openaiClient.generateObject<{ ok: boolean }>({
      role: "writer",
      system: "sys",
      prompt: "hi",
    });
    expect(oaObj.data.ok).toBe(true);
    const oaEmb = await openaiClient.embed(["hello"]);
    expect(oaEmb[0]).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(seenUrls.some((u) => u.startsWith("https://api.openai.com/v1"))).toBe(true);

    // 2. OpenRouter
    const orClient = new HttpLlmClient(makeConfig("openrouter"), {
      env: { TEST_API_KEY: "sk-or" },
      fetchImpl: async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers["X-Title"]).toBe("realTalk");
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "openrouter reply" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 },
        );
      },
    });
    const orText = await orClient.generateText({ role: "writer", system: "s", prompt: "p" });
    expect(orText.text).toBe("openrouter reply");
    expect(orText.family).toBe("anthropic");
    expect(seenUrls.some((u) => u.startsWith("https://openrouter.ai/api/v1"))).toBe(true);

    // 3. Google Gemini
    const geminiClient = new HttpLlmClient(makeConfig("google-gemini"), {
      env: { TEST_API_KEY: "gm-key" },
      fetchImpl: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes(":batchEmbedContents")) {
          return new Response(JSON.stringify({ embeddings: [{ values: [0.5, 0.5, 0.5, 0.5] }] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "gemini reply" }] } }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
          }),
          { status: 200 },
        );
      },
    });
    const gmText = await geminiClient.generateText({ role: "writer", system: "s", prompt: "p" });
    expect(gmText.text).toBe("gemini reply");
    const gmEmb = await geminiClient.embed(["hello"]);
    expect(gmEmb[0]).toEqual([0.5, 0.5, 0.5, 0.5]);

    const usage = store.getUsageSummary(7);
    expect(usage.totalCalls).toBe(2);
    expect(usage.estimatedCostUsd).toBeGreaterThan(0);
    store.close();
  });

  it("auto-falls back to /v1/responses when openai-compatible gateway rejects /chat/completions with input is required", async () => {
    const cfg = makeConfig("openai");
    cfg.providers.p!.baseUrl = "http://127.0.0.1:8790/v1";
    cfg.roles.writer = { provider: "p", model: "friday/gemini-4-neon" };
    const hitUrls: string[] = [];

    const client = new HttpLlmClient(cfg, {
      env: { TEST_API_KEY: "local" },
      fetchImpl: async (input) => {
        const url = String(input);
        hitUrls.push(url);
        if (url.endsWith("/chat/completions")) {
          return new Response(
            JSON.stringify({
              error: { message: "input is required", type: "invalid_request_error" },
            }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({
            output: [{ content: [{ text: '{"ok":true}' }] }],
            usage: { input_tokens: 15, output_tokens: 5 },
          }),
          { status: 200 },
        );
      },
    });

    const res = await client.generateObject<{ ok: boolean }>({
      role: "writer",
      system: "sys",
      prompt: "hi",
    });
    expect(res.data.ok).toBe(true);
    expect(res.family).toBe("google");
    expect(hitUrls).toEqual([
      "http://127.0.0.1:8790/v1/chat/completions",
      "http://127.0.0.1:8790/v1/responses",
    ]);
  });

  it("retries 3 times on HTTP 429 and throws LLM_RATE_LIMITED", async () => {
    let attempts = 0;
    const client = new HttpLlmClient(makeConfig("openai"), {
      env: { TEST_API_KEY: "sk-test" },
      retryBaseMs: 1,
      fetchImpl: async () => {
        attempts += 1;
        return new Response("rate limit", { status: 429 });
      },
    });

    await expect(
      client.generateText({ role: "writer", system: "s", prompt: "p" }),
    ).rejects.toMatchObject({ code: "LLM_RATE_LIMITED" });
    expect(attempts).toBe(3);
  });

  it.each(["chat", "responses"] as const)(
    "stops immediately when an HTTP 200 %s body contains quota exhaustion",
    async (apiMode) => {
      let attempts = 0;
      const cfg = makeConfig("openai");
      cfg.providers.p!.apiMode = apiMode;
      const client = new HttpLlmClient(cfg, {
        env: { TEST_API_KEY: "sk-test" },
        retryBaseMs: 1,
        fetchImpl: async () => {
          attempts += 1;
          const content = "您的2026-12-12额度已使用完毕，当前剩余额度为 0。";
          return new Response(
            JSON.stringify(
              apiMode === "chat"
                ? { choices: [{ message: { content } }] }
                : { output_text: content },
            ),
            { status: 200 },
          );
        },
      });

      await expect(
        client.generateText({ role: "writer", system: "s", prompt: "p" }),
      ).rejects.toMatchObject({
        code: "LLM_RATE_LIMITED",
        details: { quotaExhausted: true, status: 200 },
      });
      expect(attempts).toBe(1);
    },
  );

  it("retries HTTP 200 Responses stream failures as transient upstream errors", async () => {
    let attempts = 0;
    const cfg = makeConfig("openai");
    cfg.providers.p!.apiMode = "responses";
    cfg.providers.p!.stream = true;
    const client = new HttpLlmClient(cfg, {
      env: { TEST_API_KEY: "sk-test" },
      retryBaseMs: 1,
      fetchImpl: async () => {
        attempts += 1;
        return new Response(
          'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"upstream rate limited"}}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    await expect(
      client.generateText({ role: "writer", system: "s", prompt: "p" }),
    ).rejects.toMatchObject({ code: "LLM_RATE_LIMITED" });
    expect(attempts).toBe(3);
  });

  it("stops immediately on quota exhaustion inside an HTTP 200 Responses stream", async () => {
    let attempts = 0;
    const cfg = makeConfig("openai");
    cfg.providers.p!.apiMode = "responses";
    cfg.providers.p!.stream = true;
    const client = new HttpLlmClient(cfg, {
      env: { TEST_API_KEY: "sk-test" },
      retryBaseMs: 1,
      fetchImpl: async () => {
        attempts += 1;
        return new Response(
          'data: {"type":"response.failed","response":{"error":{"code":"insufficient_quota","message":"remaining quota is 0"}}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    await expect(
      client.generateText({ role: "writer", system: "s", prompt: "p" }),
    ).rejects.toMatchObject({
      code: "LLM_RATE_LIMITED",
      details: { quotaExhausted: true, status: 200 },
    });
    expect(attempts).toBe(1);
  });

  it("ingests --url, --rss, and incremental --site while blocking SSRF redirects", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "net", name: "Net Author" });

    // Note: assertSafePublicUrl performs real DNS lookup on hostnames unless literal public IP is used.
    // Using a public IP literal like 93.184.216.34 avoids external DNS dependency in offline CI!
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://93.184.216.34/redirect-evil") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:8080/admin" },
        });
      }
      if (url === "https://93.184.216.34/post-1") {
        return new Response(
          `<html><head><title>Post One</title></head><body><article><h1>Post One</h1><p>We optimized KV cache memory allocation across distributed inference workers and lowered tail latency from 120ms down to 19ms in production benchmarks.</p></article></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url === "https://93.184.216.34/feed.xml") {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <rss version="2.0"><channel><title>Tech Blog</title>
          <item><title>RSS Item</title><link>https://93.184.216.34/rss-full</link><description>Short summary</description></item>
          </channel></rss>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        );
      }
      if (url === "https://93.184.216.34/rss-full") {
        return new Response(
          `<html><head><title>RSS Full</title></head><body><article><p>Benchmarking continuous batching schedulers on multi-node clusters revealed that prefix caching eliminates 60 percent of redundant compute under heavy load.</p></article></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url === "https://93.184.216.34/sitemap.xml") {
        return new Response(
          `<urlset><url><loc>https://93.184.216.34/post-1</loc></url><url><loc>https://93.184.216.34/site-2</loc></url></urlset>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        );
      }
      if (url === "https://93.184.216.34/site-2") {
        return new Response(
          `<html><head><title>Site Two</title></head><body><article><p>When tuning quantized tensor kernels for edge devices, memory bandwidth saturation happens long before compute cores hit peak FLOPs.</p></article></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    // SSRF redirect must be rejected
    await expect(
      ingestSamples(store, "net", [{ kind: "url", url: "https://93.184.216.34/redirect-evil" }], {
        fetchImpl: mockFetch,
      }),
    ).rejects.toBeInstanceOf(RealTalkError);

    // URL + RSS
    const r1 = await ingestSamples(
      store,
      "net",
      [
        { kind: "url", url: "https://93.184.216.34/post-1", channel: "newsletter" },
        { kind: "rss", feedUrl: "https://93.184.216.34/feed.xml", limit: 5, channel: "newsletter" },
      ],
      { fetchImpl: mockFetch },
    );
    expect(r1.added).toBe(2);

    // Site incremental crawl: /post-1 is skipped via source_ref check, /site-2 is added!
    const r2 = await ingestSamples(
      store,
      "net",
      [{ kind: "site", url: "https://93.184.216.34/", limit: 5, channel: "newsletter" }],
      { fetchImpl: mockFetch },
    );
    expect(r2.added).toBe(1);
    expect(r2.skippedDuplicates).toBe(1);

    store.close();
  });
});

describe("extractJsonFromText", () => {
  it("keeps JSON intact when a string value contains a fenced code block", () => {
    const raw =
      '{"rawText":"Install it:\\n\\n```bash\\ndatasette llm keys set openai\\n```\\n\\nThen paste the key."}';
    const parsed = extractJsonFromText(raw) as { rawText: string };
    expect(parsed.rawText).toContain("```bash");
    expect(parsed.rawText).toContain("datasette llm keys set openai");
  });

  it("still unwraps a reply that is entirely fenced", () => {
    const parsed = extractJsonFromText('```json\n{"ok":true}\n```') as { ok: boolean };
    expect(parsed.ok).toBe(true);
  });
});

describe("LlmConcurrencyLimiter", () => {
  it("caps real in-flight operations and downshifts after repeated protocol failures", async () => {
    const changes: Array<{ from: number; to: number; reason: string }> = [];
    const limiter = new LlmConcurrencyLimiter({
      levels: [3, 2, 1],
      failureThreshold: 2,
      onChange: (change) => changes.push(change),
    });
    let active = 0;
    let maxActive = 0;
    let maxActiveAfterDownshift = 0;

    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        limiter.run(async ({ reportFailure }) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          // Task 3 may already have started at the old limit before the downshift.
          if (index >= 4) maxActiveAfterDownshift = Math.max(maxActiveAfterDownshift, active);
          await new Promise((resolve) => setTimeout(resolve, index < 2 ? 1 : 20));
          active -= 1;
          if (index < 2) reportFailure("invalid_json_or_schema");
          return index;
        }),
      ),
    );

    expect(maxActive).toBe(3);
    expect(changes).toEqual([
      { from: 3, to: 2, reason: "invalid_json_or_schema", failuresAtLevel: 2 },
    ]);
    expect(maxActiveAfterDownshift).toBe(2);
    expect(limiter.state).toMatchObject({ limit: 2, inFlight: 0, queued: 0 });
  });

  it("does not downshift on quota exhaustion", async () => {
    const changes: unknown[] = [];
    const limiter = new LlmConcurrencyLimiter({
      levels: [2, 1],
      failureThreshold: 1,
      onChange: (change) => changes.push(change),
    });

    await expect(
      limiter.run(async () => {
        throw new RealTalkError("LLM_RATE_LIMITED", "remaining quota is 0", {
          quotaExhausted: true,
        });
      }),
    ).rejects.toMatchObject({ code: "LLM_RATE_LIMITED" });
    expect(changes).toEqual([]);
    expect(limiter.currentLimit).toBe(2);
  });
});
