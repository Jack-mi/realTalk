import http from "node:http";
import {
  type AgentRole,
  inferModelFamily,
  type LlmClient,
  type LlmGenerateParams,
  type LlmResult,
  type ModelBinding,
  type ModelFamily,
  type ProviderConfig,
  type RealTalkConfig,
  RealTalkError,
  resolveEffectiveRoles,
  type TokenUsage,
} from "@realtalk/core";
import type { RealTalkStore } from "../store/index.js";

const QUOTA_EXHAUSTED_RE =
  /额度已使用完毕|当前剩余额度为\s*0|额度已用完|insufficient_quota|quota_exceeded|daily quota/i;

function isQuotaExhaustedError(err: unknown): boolean {
  return (
    (err instanceof RealTalkError && err.details?.quotaExhausted === true) ||
    (err instanceof Error && QUOTA_EXHAUSTED_RE.test(err.message))
  );
}

function extractResponsesSseFailure(raw: string): { code?: string; message: string } | undefined {
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const event = JSON.parse(data) as {
        type?: string;
        code?: string;
        message?: string;
        error?: { code?: string; message?: string };
        response?: { error?: { code?: string; message?: string } };
      };
      if (event.type !== "response.failed" && event.type !== "error") continue;
      const error = event.response?.error ?? event.error;
      return {
        code: error?.code ?? event.code,
        message:
          error?.message ?? event.message ?? "Responses stream failed without an error message",
      };
    } catch {}
  }
  return undefined;
}

export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  // Only unwrap a fence that wraps the whole reply; a ```bash block inside a JSON
  // string value must not be mistaken for the JSON envelope.
  const fenceMatch = trimmed.startsWith("```")
    ? trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/)
    : null;
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstObj = candidate.indexOf("{");
    const lastObj = candidate.lastIndexOf("}");
    if (firstObj !== -1 && lastObj > firstObj) {
      return JSON.parse(candidate.slice(firstObj, lastObj + 1));
    }
    const firstArr = candidate.indexOf("[");
    const lastArr = candidate.lastIndexOf("]");
    if (firstArr !== -1 && lastArr > firstArr) {
      return JSON.parse(candidate.slice(firstArr, lastArr + 1));
    }
    let parseError = "unknown";
    try {
      JSON.parse(candidate);
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }
    throw new RealTalkError("VALIDATION_ERROR", "LLM output did not contain valid JSON", {
      preview: raw.slice(0, 200),
      tail: raw.slice(-200),
      length: raw.length,
      parseError,
      raw: raw.slice(0, 20_000),
    });
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isLocalHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch {
    return false;
  }
}

/**
 * Native node:http fetch adapter for local gateways with long reasoning calls (>300s),
 * avoiding Node's undici default 300s HeadersTimeoutError and always sending Content-Length.
 */
function localNodeHttpFetch(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const bodyStr = typeof init?.body === "string" ? init.body : undefined;
    const bodyBuf = bodyStr !== undefined ? Buffer.from(bodyStr, "utf8") : undefined;
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        if (v !== undefined) headers[k] = String(v);
      }
    }
    if (bodyBuf) {
      headers["content-length"] = String(bodyBuf.length);
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: init?.method ?? "GET",
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          resolve(
            new Response(text, {
              status,
              headers: {
                "content-type": String(res.headers["content-type"] ?? "application/json"),
              },
            }),
          );
        });
        res.on("error", reject);
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Local HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);

    if (init?.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error("This operation was aborted"));
        return;
      }
      init.signal.addEventListener(
        "abort",
        () => {
          req.destroy(new Error("This operation was aborted"));
        },
        { once: true },
      );
    }

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function describeJsonFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const details =
    err && typeof err === "object" && "details" in err
      ? (err as { details?: Record<string, unknown> }).details
      : undefined;
  const parseError = typeof details?.parseError === "string" ? details.parseError : undefined;
  return parseError ? `${message} (${parseError})` : message;
}

export interface LlmConcurrencyChange {
  from: number;
  to: number;
  reason: string;
  failuresAtLevel: number;
}

export interface LlmConcurrencyLimiterOptions {
  levels: readonly number[];
  failureThreshold?: number;
  onChange?: (change: LlmConcurrencyChange) => void;
}

/**
 * Caps real in-flight LLM operations across nested pipelines. A base-level pool is not enough:
 * one short-post base can fan out into several writer/critic calls, so the limiter belongs around
 * each logical generateText/generateObject operation.
 */
export class LlmConcurrencyLimiter {
  private readonly levels: number[];
  private readonly failureThreshold: number;
  private readonly onChange?: (change: LlmConcurrencyChange) => void;
  private readonly waiters: Array<() => void> = [];
  private levelIndex = 0;
  private inFlight = 0;
  private failuresAtLevel = 0;

  constructor(options: LlmConcurrencyLimiterOptions) {
    const levels = [
      ...new Set(
        options.levels
          .map((level) => Number(level))
          .filter((level) => Number.isInteger(level) && level > 0),
      ),
    ];
    if (levels.length === 0) {
      throw new RealTalkError(
        "VALIDATION_ERROR",
        "LLM concurrency levels must contain at least one positive integer",
      );
    }
    this.levels = levels;
    this.failureThreshold = Math.max(1, Math.floor(options.failureThreshold ?? 4));
    this.onChange = options.onChange;
  }

  get currentLimit(): number {
    return this.levels[this.levelIndex]!;
  }

  get state(): { limit: number; inFlight: number; queued: number; levelIndex: number } {
    return {
      limit: this.currentLimit,
      inFlight: this.inFlight,
      queued: this.waiters.length,
      levelIndex: this.levelIndex,
    };
  }

  private pump(): void {
    while (this.waiters.length > 0 && this.inFlight < this.currentLimit) {
      const resume = this.waiters.shift()!;
      this.inFlight += 1;
      resume();
    }
  }

  private async acquire(): Promise<void> {
    if (this.inFlight < this.currentLimit) {
      this.inFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.pump();
  }

  private noteFailure(reason: string): void {
    this.failuresAtLevel += 1;
    if (this.failuresAtLevel < this.failureThreshold) return;
    if (this.levelIndex >= this.levels.length - 1) return;
    const from = this.currentLimit;
    this.levelIndex += 1;
    this.failuresAtLevel = 0;
    this.onChange?.({
      from,
      to: this.currentLimit,
      reason,
      failuresAtLevel: this.failureThreshold,
    });
  }

  async run<T>(
    task: (context: { reportFailure: (reason: string) => void }) => Promise<T>,
  ): Promise<T> {
    await this.acquire();
    let failureReason: string | undefined;
    const reportFailure = (reason: string): void => {
      failureReason ??= reason;
    };
    try {
      return await task({ reportFailure });
    } catch (err) {
      if (!failureReason && !isQuotaExhaustedError(err)) {
        const message = err instanceof Error ? err.message : String(err);
        if (
          /rate.?limit|429|502|503|504|upstream|temporar|timeout|timed out|aborted|ECONNRESET/i.test(
            message,
          )
        ) {
          failureReason = "capacity";
        }
      }
      throw err;
    } finally {
      if (failureReason) this.noteFailure(failureReason);
      this.release();
    }
  }
}

export class HttpLlmClient implements LlmClient {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly retryBaseMs: number;
  private readonly requestTimeoutMs: number;
  private readonly store?: RealTalkStore;
  private readonly operationLabel: string;
  private readonly rpmTimestamps = new Map<string, number[]>();
  private readonly concurrency?: LlmConcurrencyLimiter;

  constructor(
    private readonly config: RealTalkConfig,
    options: {
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
      retryBaseMs?: number;
      requestTimeoutMs?: number;
      store?: RealTalkStore;
      operationLabel?: string;
      concurrencyLevels?: readonly number[];
      concurrencyFailureThreshold?: number;
      onConcurrencyChange?: (change: LlmConcurrencyChange) => void;
    } = {},
  ) {
    this.env = options.env ?? process.env;
    this.hasCustomFetch = Boolean(options.fetchImpl);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retryBaseMs = options.retryBaseMs ?? 800;
    const envTimeoutMs = Number(this.env.REALTALK_LLM_TIMEOUT_MS);
    this.requestTimeoutMs =
      options.requestTimeoutMs ??
      (Number.isFinite(envTimeoutMs) && envTimeoutMs > 0 ? envTimeoutMs : 60_000);
    this.store = options.store;
    this.operationLabel = options.operationLabel ?? "llm";
    this.concurrency = options.concurrencyLevels?.length
      ? new LlmConcurrencyLimiter({
          levels: options.concurrencyLevels,
          failureThreshold: options.concurrencyFailureThreshold,
          onChange: options.onConcurrencyChange,
        })
      : undefined;
  }

  private resolveProvider(
    providerName: string,
    roleLabel: string,
  ): {
    provider: ProviderConfig;
    apiKey: string;
  } {
    const provider = this.config.providers[providerName];
    if (!provider) {
      throw new RealTalkError(
        "CONFIG_MISSING_PROVIDER",
        `Provider "${providerName}" for ${roleLabel} is not configured`,
      );
    }
    const apiKey = this.env[provider.apiKeyEnv];
    if (!apiKey) {
      throw new RealTalkError(
        "CONFIG_MISSING_PROVIDER",
        `API key env "${provider.apiKeyEnv}" is missing for provider "${providerName}"`,
      );
    }
    return { provider, apiKey };
  }

  get concurrencyState(): {
    limit: number;
    inFlight: number;
    queued: number;
    levelIndex: number;
  } | null {
    return this.concurrency?.state ?? null;
  }

  private resolveBinding(role: AgentRole | "judgeSecondary"): {
    binding: ModelBinding;
    provider: ProviderConfig;
    apiKey: string;
    family: ModelFamily;
  } {
    const roles = resolveEffectiveRoles(this.config);
    const resolved =
      role === "judgeSecondary" ? (roles.judgeSecondary ?? roles.judge) : roles[role];
    const { provider, apiKey } = this.resolveProvider(resolved.provider, `role "${role}"`);
    return {
      binding: resolved,
      provider,
      apiKey,
      family: inferModelFamily(resolved.model, resolved.family),
    };
  }

  private estimateCostUsd(model: string, usage: TokenUsage): number {
    const pricing = this.config.pricing?.[model];
    if (!pricing) return 0;
    return (usage.input * pricing.inputPer1M + usage.output * pricing.outputPer1M) / 1_000_000;
  }

  private recordUsage(providerName: string, model: string, usage: TokenUsage): void {
    if (!this.store) return;
    try {
      this.store.logUsage({
        operation: this.operationLabel,
        provider: providerName,
        model,
        inputTokens: usage.input,
        outputTokens: usage.output,
        estimatedCostUsd: this.estimateCostUsd(model, usage),
      });
    } catch {
      // Usage logging must never break primary writing flows
    }
  }

  private assertNotQuotaExhaustedContent(content: string): void {
    if (!QUOTA_EXHAUSTED_RE.test(content)) return;
    throw new RealTalkError(
      "LLM_RATE_LIMITED",
      `LLM quota exhausted (HTTP 200): ${content.slice(0, 300)}`,
      { quotaExhausted: true, status: 200 },
    );
  }

  private buildBearerHeaders(
    providerType: "openai" | "openrouter",
    apiKey: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    };
    if (providerType === "openrouter") {
      headers["HTTP-Referer"] = "https://github.com/Jack-mi/realTalk";
      headers["X-Title"] = "realTalk";
    }
    return headers;
  }

  private doFetch(url: string, init: RequestInit): Promise<Response> {
    if (!this.hasCustomFetch && this.requestTimeoutMs > 250_000 && isLocalHttpUrl(url)) {
      return localNodeHttpFetch(url, init, this.requestTimeoutMs);
    }
    return this.fetchImpl(url, init);
  }

  private async fetchJsonWithRetry<J>(fn: (signal: AbortSignal) => Promise<Response>): Promise<J> {
    let lastStatus = 0;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const res = await fn(controller.signal);
        if (res.ok) {
          // Read and parse body inside the timeout + retry loop so chunked socket drops ("terminated") retry cleanly.
          return (await res.json()) as J;
        }
        lastStatus = res.status;
        const errBody = await res.text().catch(() => "");
        if (QUOTA_EXHAUSTED_RE.test(errBody)) {
          throw new RealTalkError(
            "LLM_RATE_LIMITED",
            `LLM quota exhausted (HTTP ${res.status}): ${errBody.slice(0, 300)}`,
            { quotaExhausted: true, status: res.status },
          );
        }
        if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
          await sleep(this.retryBaseMs * 2 ** attempt);
          continue;
        }
        throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
      } catch (err) {
        lastError = err;
        // Do not retry non-transient 4xx HTTP errors we threw explicitly above
        if (
          (err instanceof Error && err.message.startsWith("LLM HTTP ")) ||
          (err instanceof RealTalkError && err.details?.quotaExhausted === true)
        ) {
          throw err;
        }
        if (attempt < 2) {
          await sleep(this.retryBaseMs * 2 ** attempt);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    if (lastStatus === 0 && lastError) {
      throw lastError;
    }
    throw new RealTalkError(
      "LLM_RATE_LIMITED",
      `Upstream LLM provider rate-limited after 3 retries (HTTP ${lastStatus})`,
    );
  }

  private async waitForRpmSlot(key: string, rpmLimit?: number): Promise<void> {
    if (!rpmLimit || rpmLimit <= 0) return;
    while (true) {
      const now = Date.now();
      const recent = (this.rpmTimestamps.get(key) ?? []).filter((ts) => now - ts < 60_000);
      if (recent.length < rpmLimit) {
        recent.push(now);
        this.rpmTimestamps.set(key, recent);
        return;
      }
      const waitMs = Math.max(100, 60_000 - (now - recent[0]!) + 50);
      await sleep(Math.min(waitMs, 5_000));
    }
  }

  private parseResponsesSse(sseText: string): {
    text: string;
    model?: string;
    usage?: { input_tokens?: number; output_tokens?: number };
  } {
    let completedObj: {
      model?: string;
      output_text?: string;
      output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    } | null = null;
    const deltas: string[] = [];

    for (const rawLine of sseText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data) as {
          type?: string;
          delta?: string;
          response?: typeof completedObj;
          output_text?: string;
          output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        if (parsed.type === "response.output_text.delta" && typeof parsed.delta === "string") {
          deltas.push(parsed.delta);
        } else if (parsed.type === "response.completed" && parsed.response) {
          completedObj = parsed.response;
        } else if (parsed.output || parsed.output_text) {
          completedObj = parsed;
        }
      } catch {
        // ignore malformed partial SSE event
      }
    }

    if (completedObj) {
      if (typeof completedObj.output_text === "string" && completedObj.output_text.length > 0) {
        return {
          text: completedObj.output_text,
          model: completedObj.model,
          usage: completedObj.usage,
        };
      }
      const msgParts: string[] = [];
      for (const item of completedObj.output ?? []) {
        if (item.type === "reasoning") continue;
        for (const c of item.content ?? []) {
          if (c.type === "reasoning_text") continue;
          if (typeof c.text === "string") msgParts.push(c.text);
        }
      }
      if (msgParts.length > 0) {
        return { text: msgParts.join(""), model: completedObj.model, usage: completedObj.usage };
      }
    }
    return { text: deltas.join(""), model: completedObj?.model, usage: completedObj?.usage };
  }

  private async fetchTextWithRetry(
    fn: (signal: AbortSignal) => Promise<Response>,
  ): Promise<string> {
    let lastStatus = 0;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const res = await fn(controller.signal);
        if (res.ok) {
          const body = await res.text();
          const streamFailure = extractResponsesSseFailure(body);
          if (!streamFailure) return body;
          const detail = `${streamFailure.code ?? "unknown"}: ${streamFailure.message}`;
          if (QUOTA_EXHAUSTED_RE.test(detail)) {
            throw new RealTalkError(
              "LLM_RATE_LIMITED",
              `LLM quota exhausted (HTTP 200): ${detail.slice(0, 300)}`,
              { quotaExhausted: true, status: 200 },
            );
          }
          if (/rate|server|upstream|temporar|overload|502|503|504|timeout/i.test(detail)) {
            lastStatus = 502;
            if (attempt < 2) {
              await sleep(this.retryBaseMs * 2 ** attempt);
              continue;
            }
            throw new RealTalkError(
              "LLM_RATE_LIMITED",
              `Upstream LLM provider rate-limited after 3 retries (HTTP 502): ${detail.slice(0, 200)}`,
            );
          }
          throw new Error(`LLM HTTP 400: ${detail.slice(0, 300)}`);
        }
        lastStatus = res.status;
        const errBody = await res.text().catch(() => "");
        if (QUOTA_EXHAUSTED_RE.test(errBody)) {
          throw new RealTalkError(
            "LLM_RATE_LIMITED",
            `LLM quota exhausted (HTTP ${res.status}): ${errBody.slice(0, 300)}`,
            { quotaExhausted: true, status: res.status },
          );
        }
        if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
          await sleep(this.retryBaseMs * 2 ** attempt);
          continue;
        }
        throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
      } catch (err) {
        lastError = err;
        if (
          (err instanceof Error && err.message.startsWith("LLM HTTP ")) ||
          (err instanceof RealTalkError && err.details?.quotaExhausted === true)
        ) {
          throw err;
        }
        if (attempt < 2) {
          await sleep(this.retryBaseMs * 2 ** attempt);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    if (lastStatus === 0 && lastError) {
      throw lastError;
    }
    throw new RealTalkError(
      "LLM_RATE_LIMITED",
      `Upstream LLM provider rate-limited after 3 retries (HTTP ${lastStatus})`,
    );
  }
  async generateText(params: LlmGenerateParams<string>): Promise<LlmResult<string>> {
    const run = (): Promise<LlmResult<string>> => this.invokeRaw(params, false);
    return this.concurrency ? this.concurrency.run(() => run()) : run();
  }

  async generateObject<T>(params: LlmGenerateParams<T>): Promise<LlmResult<T>> {
    const run = (context: { reportFailure: (reason: string) => void }): Promise<LlmResult<T>> =>
      this.generateObjectUnbounded(params, context.reportFailure);
    return this.concurrency ? this.concurrency.run(run) : run({ reportFailure: () => undefined });
  }

  private async generateObjectUnbounded<T>(
    params: LlmGenerateParams<T>,
    reportFailure: (reason: string) => void,
  ): Promise<LlmResult<T>> {
    const baseSystem = `${params.system}\n\nIMPORTANT: Return ONLY a valid JSON object matching the requested schema. Do not include markdown prose outside the JSON.`;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const system =
        attempt === 0
          ? baseSystem
          : `${baseSystem}\n\nYour previous reply was rejected: ${describeJsonFailure(lastError)}\nReturn the complete JSON object again, including every required key. Inside string values, escape every double quote as \\" and every newline as \\n — never emit a raw quote or raw line break inside a string.`;
      const rawResult = await this.invokeRaw({ ...params, system }, true);
      try {
        const parsedJson = extractJsonFromText(rawResult.text);
        const data = params.schema ? params.schema.parse(parsedJson) : (parsedJson as T);
        return {
          data,
          text: rawResult.text,
          model: rawResult.model,
          family: rawResult.family,
          usage: rawResult.usage,
        };
      } catch (err) {
        if (isQuotaExhaustedError(err)) throw err;
        reportFailure("invalid_json_or_schema");
        lastError = err;
      }
    }
    throw lastError;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const embCfg = this.config.embedding;
    if (!embCfg) {
      throw new RealTalkError(
        "CONFIG_MISSING_PROVIDER",
        "config.embedding is required to compute embeddings",
      );
    }
    const { provider, apiKey } = this.resolveProvider(embCfg.provider, "embedding");

    if (provider.type === "openai" || provider.type === "openrouter") {
      const defaultUrl =
        provider.type === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : "https://api.openai.com/v1";
      const baseUrl = (provider.baseUrl ?? defaultUrl).replace(/\/$/, "");
      const headers = this.buildBearerHeaders(provider.type, apiKey);

      const body: Record<string, unknown> = {
        model: embCfg.model,
        input: texts,
      };
      if (embCfg.dimensions && provider.type === "openai") {
        body.dimensions = embCfg.dimensions;
      }

      const json = await this.fetchJsonWithRetry<{
        data?: Array<{ index?: number; embedding?: number[] }>;
        usage?: { prompt_tokens?: number };
      }>((signal) =>
        this.fetchImpl(`${baseUrl}/embeddings`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        }),
      );
      const sorted = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      this.recordUsage(embCfg.provider, embCfg.model, {
        input:
          json.usage?.prompt_tokens ?? texts.reduce((acc, t) => acc + Math.ceil(t.length / 4), 0),
        output: 0,
      });
      return sorted.map((d) => d.embedding ?? []);
    }

    // google-gemini batchEmbedContents
    const baseUrl = (
      provider.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/$/, "");
    const modelPath = embCfg.model.startsWith("models/") ? embCfg.model : `models/${embCfg.model}`;

    const json = await this.fetchJsonWithRetry<{
      embeddings?: Array<{ values?: number[] }>;
    }>((signal) =>
      this.fetchImpl(`${baseUrl}/${modelPath}:batchEmbedContents`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          requests: texts.map((t) => ({
            model: modelPath,
            content: { parts: [{ text: t }] },
            ...(embCfg.dimensions ? { outputDimensionality: embCfg.dimensions } : {}),
          })),
        }),
        signal,
      }),
    );
    this.recordUsage(embCfg.provider, embCfg.model, {
      input: texts.reduce((acc, t) => acc + Math.ceil(t.length / 4), 0),
      output: 0,
    });
    return (json.embeddings ?? []).map((e) => e.values ?? []);
  }

  private async invokeRaw<T>(
    params: LlmGenerateParams<T>,
    expectJson: boolean,
  ): Promise<LlmResult<string>> {
    return this.invokeWithBinding(this.resolveBinding(params.role), params, expectJson);
  }

  private async invokeWithBinding<T>(
    resolved: {
      binding: ModelBinding;
      provider: ProviderConfig;
      apiKey: string;
      family: ModelFamily;
    },
    params: LlmGenerateParams<T>,
    expectJson: boolean,
  ): Promise<LlmResult<string>> {
    const { binding, provider, apiKey, family } = resolved;
    const temperature = params.temperature ?? binding.temperature ?? 0.7;
    await this.waitForRpmSlot(`${binding.provider}/${binding.model}`, binding.rpmLimit);

    if (provider.type === "openai" || provider.type === "openrouter") {
      const defaultUrl =
        provider.type === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : "https://api.openai.com/v1";
      const baseUrl = (provider.baseUrl ?? defaultUrl).replace(/\/$/, "");
      const body: Record<string, unknown> = {
        model: binding.model,
        temperature,
        messages: [
          { role: "system", content: params.system },
          { role: "user", content: params.prompt },
        ],
      };
      if (binding.maxTokens) {
        body.max_tokens = binding.maxTokens;
      }
      if (binding.reasoningEffort) {
        body.reasoning = { effort: binding.reasoningEffort };
      }
      if (expectJson) {
        body.response_format = { type: "json_object" };
      }

      const headers = this.buildBearerHeaders(provider.type, apiKey);

      const extractResponsesText = (respJson: {
        output_text?: string;
        output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
      }): string => {
        if (typeof respJson.output_text === "string" && respJson.output_text.length > 0) {
          return respJson.output_text;
        }
        const parts: string[] = [];
        for (const item of respJson.output ?? []) {
          if (item.type === "reasoning") continue;
          for (const c of item.content ?? []) {
            if (c.type === "reasoning_text") continue;
            if (typeof c.text === "string") parts.push(c.text);
          }
        }
        return parts.join("");
      };

      const useStream = Boolean(binding.stream ?? provider.stream);
      const effectiveApiMode = binding.apiMode ?? provider.apiMode;

      const callResponsesApi = async (includeTemp = true): Promise<LlmResult<string>> => {
        const inputPrompt =
          expectJson && !/\bjson\b/i.test(params.prompt)
            ? `${params.prompt}\n\nRespond with a valid JSON object.`
            : params.prompt;
        // Use developer + user message array in `input` because local Responses gateways
        // (e.g. mccodex :7878) ignore top-level `instructions` and `role: "system"`, while
        // honouring `role: "developer"` alongside OpenAI Responses API semantics.
        const respBody: Record<string, unknown> = {
          model: binding.model,
          input: [
            { role: "developer", content: params.system },
            { role: "user", content: inputPrompt },
          ],
        };
        if (useStream) {
          respBody.stream = true;
        }
        if (includeTemp) {
          respBody.temperature = temperature;
        }
        if (binding.maxTokens) {
          respBody.max_output_tokens = binding.maxTokens;
        }
        if (binding.reasoningEffort) {
          respBody.reasoning = { effort: binding.reasoningEffort };
        }
        if (expectJson) {
          respBody.text = { format: { type: "json_object" } };
        }
        if (useStream) {
          let sseRaw: string;
          try {
            sseRaw = await this.fetchTextWithRetry((signal) =>
              this.doFetch(`${baseUrl}/responses`, {
                method: "POST",
                headers: { ...headers, accept: "text/event-stream" },
                body: JSON.stringify(respBody),
                signal,
              }),
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (includeTemp && msg.includes("LLM HTTP 400") && msg.includes("temperature")) {
              return callResponsesApi(false);
            }
            throw err;
          }
          const parsed = this.parseResponsesSse(sseRaw);
          this.assertNotQuotaExhaustedContent(parsed.text);
          const usage: TokenUsage = {
            input:
              parsed.usage?.input_tokens ??
              Math.ceil((params.system.length + params.prompt.length) / 4),
            output: parsed.usage?.output_tokens ?? Math.ceil(parsed.text.length / 4),
          };
          this.recordUsage(binding.provider, parsed.model ?? binding.model, usage);
          return {
            data: parsed.text,
            text: parsed.text,
            model: parsed.model ?? binding.model,
            family,
            usage,
          };
        }
        let respJson: {
          model?: string;
          output_text?: string;
          output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        try {
          respJson = await this.fetchJsonWithRetry((signal) =>
            this.doFetch(`${baseUrl}/responses`, {
              method: "POST",
              headers,
              body: JSON.stringify(respBody),
              signal,
            }),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (includeTemp && msg.includes("LLM HTTP 400") && msg.includes("temperature")) {
            return callResponsesApi(false);
          }
          throw err;
        }
        const text = extractResponsesText(respJson);
        this.assertNotQuotaExhaustedContent(text);
        const usage: TokenUsage = {
          input:
            respJson.usage?.input_tokens ??
            Math.ceil((params.system.length + params.prompt.length) / 4),
          output: respJson.usage?.output_tokens ?? Math.ceil(text.length / 4),
        };
        this.recordUsage(binding.provider, respJson.model ?? binding.model, usage);
        return {
          data: text,
          text,
          model: respJson.model ?? binding.model,
          family,
          usage,
        };
      };

      if (effectiveApiMode === "responses") {
        return callResponsesApi();
      }

      try {
        const json = await this.fetchJsonWithRetry<{
          model?: string;
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        }>((signal) =>
          this.doFetch(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
          }),
        );
        const text = json.choices?.[0]?.message?.content ?? "";
        this.assertNotQuotaExhaustedContent(text);
        const usage: TokenUsage = {
          input:
            json.usage?.prompt_tokens ??
            Math.ceil((params.system.length + params.prompt.length) / 4),
          output: json.usage?.completion_tokens ?? Math.ceil(text.length / 4),
        };
        this.recordUsage(binding.provider, json.model ?? binding.model, usage);
        return {
          data: text,
          text,
          model: json.model ?? binding.model,
          family,
          usage,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes("LLM HTTP 400") &&
          (msg.includes("input is required") || msg.includes("Responses API"))
        ) {
          return callResponsesApi();
        }
        throw err;
      }
    }

    // google-gemini
    const baseUrl = (
      provider.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/$/, "");
    const modelPath = binding.model.startsWith("models/")
      ? binding.model
      : `models/${binding.model}`;
    const generationConfig: Record<string, unknown> = { temperature };
    if (expectJson) {
      generationConfig.responseMimeType = "application/json";
    }

    const json = await this.fetchJsonWithRetry<{
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    }>((signal) =>
      this.fetchImpl(`${baseUrl}/${modelPath}:generateContent`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: params.system }] },
          contents: [{ role: "user", parts: [{ text: params.prompt }] }],
          generationConfig,
        }),
        signal,
      }),
    );
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    this.assertNotQuotaExhaustedContent(text);
    const usage: TokenUsage = {
      input:
        json.usageMetadata?.promptTokenCount ??
        Math.ceil((params.system.length + params.prompt.length) / 4),
      output: json.usageMetadata?.candidatesTokenCount ?? Math.ceil(text.length / 4),
    };
    this.recordUsage(binding.provider, binding.model, usage);
    return {
      data: text,
      text,
      model: binding.model,
      family,
      usage,
    };
  }
}

export type MockResponder = (params: {
  kind: "text" | "object";
  role: AgentRole;
  system: string;
  prompt: string;
}) => string | Record<string, unknown>;

export interface RecordedLlmCall {
  kind: "text" | "object";
  role: AgentRole;
  system: string;
  prompt: string;
}

/**
 * Deterministic L2-normalized character-trigram hashing embedding for offline tests.
 */
export function deterministicMockEmbed(text: string, dims = 64): number[] {
  const vec = new Array<number>(dims).fill(0);
  const norm = text.toLowerCase().replace(/\s+/g, " ").trim();
  for (let i = 0; i < norm.length; i++) {
    const gram = norm.slice(i, i + 3);
    let h = 2166136261;
    for (let j = 0; j < gram.length; j++) {
      h ^= gram.charCodeAt(j);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % dims;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  const mag = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  return mag === 0 ? vec : vec.map((v) => v / mag);
}

export class MockLlmClient implements LlmClient {
  readonly calls: RecordedLlmCall[] = [];
  private readonly responder?: MockResponder;
  private readonly roleFamilies: Record<
    AgentRole | "judgeSecondary",
    { model: string; family: ModelFamily }
  >;

  constructor(
    options: {
      responder?: MockResponder;
      roleFamilies?: Partial<
        Record<AgentRole | "judgeSecondary", { model: string; family: ModelFamily }>
      >;
    } = {},
  ) {
    this.responder = options.responder;
    this.roleFamilies = {
      writer: options.roleFamilies?.writer ?? { model: "claude-sonnet-4-5", family: "anthropic" },
      critic: options.roleFamilies?.critic ?? { model: "gemini-2.5-pro", family: "google" },
      fast: options.roleFamilies?.fast ?? { model: "claude-haiku-4-5", family: "anthropic" },
      judge: options.roleFamilies?.judge ?? { model: "gemini-2.5-pro", family: "google" },
      judgeSecondary: options.roleFamilies?.judgeSecondary ?? {
        model: "gpt-4.1",
        family: "openai",
      },
    };
  }

  private usageFor(system: string, prompt: string, outputText: string): TokenUsage {
    return {
      input: Math.max(10, Math.ceil((system.length + prompt.length) / 4)),
      output: Math.max(10, Math.ceil(outputText.length / 4)),
    };
  }

  async generateText(params: LlmGenerateParams<string>): Promise<LlmResult<string>> {
    this.calls.push({
      kind: "text",
      role: params.role,
      system: params.system,
      prompt: params.prompt,
    });
    const raw = this.responder
      ? this.responder({
          kind: "text",
          role: params.role,
          system: params.system,
          prompt: params.prompt,
        })
      : "Mock generated draft text.";
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    const meta = this.roleFamilies[params.role] ?? this.roleFamilies.judge;
    return {
      data: text,
      text,
      model: meta.model,
      family: meta.family,
      usage: this.usageFor(params.system, params.prompt, text),
    };
  }

  async generateObject<T>(params: LlmGenerateParams<T>): Promise<LlmResult<T>> {
    this.calls.push({
      kind: "object",
      role: params.role,
      system: params.system,
      prompt: params.prompt,
    });
    const raw = this.responder
      ? this.responder({
          kind: "object",
          role: params.role,
          system: params.system,
          prompt: params.prompt,
        })
      : {};
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    const parsed = typeof raw === "string" ? extractJsonFromText(raw) : raw;
    const data = params.schema ? params.schema.parse(parsed) : (parsed as T);
    const meta = this.roleFamilies[params.role] ?? this.roleFamilies.judge;
    return {
      data,
      text,
      model: meta.model,
      family: meta.family,
      usage: this.usageFor(params.system, params.prompt, text),
    };
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => deterministicMockEmbed(t));
  }
}

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return { input: a.input + b.input, output: a.output + b.output };
}
