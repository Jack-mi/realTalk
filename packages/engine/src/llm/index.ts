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

export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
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
    throw new RealTalkError("VALIDATION_ERROR", "LLM output did not contain valid JSON", {
      preview: raw.slice(0, 200),
    });
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class HttpLlmClient implements LlmClient {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly retryBaseMs: number;
  private readonly requestTimeoutMs: number;
  private readonly store?: RealTalkStore;
  private readonly operationLabel: string;

  constructor(
    private readonly config: RealTalkConfig,
    options: {
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
      retryBaseMs?: number;
      requestTimeoutMs?: number;
      store?: RealTalkStore;
      operationLabel?: string;
    } = {},
  ) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retryBaseMs = options.retryBaseMs ?? 800;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.store = options.store;
    this.operationLabel = options.operationLabel ?? "llm";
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
        if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
          await sleep(this.retryBaseMs * 2 ** attempt);
          continue;
        }
        const errBody = await res.text().catch(() => "");
        throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
      } catch (err) {
        lastError = err;
        // Do not retry non-transient 4xx HTTP errors we threw explicitly above
        if (err instanceof Error && err.message.startsWith("LLM HTTP ")) {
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
    return this.invokeRaw(params, false);
  }

  async generateObject<T>(params: LlmGenerateParams<T>): Promise<LlmResult<T>> {
    const rawResult = await this.invokeRaw(
      {
        ...params,
        system: `${params.system}\n\nIMPORTANT: Return ONLY a valid JSON object matching the requested schema. Do not include markdown prose outside the JSON.`,
      },
      true,
    );
    const parsedJson = extractJsonFromText(rawResult.text);
    const data = params.schema ? params.schema.parse(parsedJson) : (parsedJson as T);
    return {
      data,
      text: rawResult.text,
      model: rawResult.model,
      family: rawResult.family,
      usage: rawResult.usage,
    };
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
    const { binding, provider, apiKey, family } = this.resolveBinding(params.role);
    const temperature = params.temperature ?? binding.temperature ?? 0.7;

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
      if (expectJson) {
        body.response_format = { type: "json_object" };
      }

      const headers = this.buildBearerHeaders(provider.type, apiKey);

      const json = await this.fetchJsonWithRetry<{
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      }>((signal) =>
        this.fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        }),
      );
      const text = json.choices?.[0]?.message?.content ?? "";
      const usage: TokenUsage = {
        input:
          json.usage?.prompt_tokens ?? Math.ceil((params.system.length + params.prompt.length) / 4),
        output: json.usage?.completion_tokens ?? Math.ceil(text.length / 4),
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
