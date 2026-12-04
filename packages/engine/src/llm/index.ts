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

export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  // Strip ```json ... ``` or ``` ... ```
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    // Fallback: locate outermost {...} or [...]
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

  constructor(
    private readonly config: RealTalkConfig,
    options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; retryBaseMs?: number } = {},
  ) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retryBaseMs = options.retryBaseMs ?? 800;
  }

  private resolveBinding(role: AgentRole): {
    binding: ModelBinding;
    provider: ProviderConfig;
    apiKey: string;
    family: ModelFamily;
  } {
    const roles = resolveEffectiveRoles(this.config);
    const resolved = roles[role];
    const provider = this.config.providers[resolved.provider];
    if (!provider) {
      throw new RealTalkError(
        "CONFIG_MISSING_PROVIDER",
        `Provider "${resolved.provider}" for role "${role}" is not configured`,
      );
    }
    const apiKey = this.env[provider.apiKeyEnv];
    if (!apiKey) {
      throw new RealTalkError(
        "CONFIG_MISSING_PROVIDER",
        `API key env "${provider.apiKeyEnv}" is missing for provider "${resolved.provider}"`,
      );
    }
    return {
      binding: resolved,
      provider,
      apiKey,
      family: inferModelFamily(resolved.model, resolved.family),
    };
  }

  private async callWithRetry(fn: () => Promise<Response>): Promise<Response> {
    let lastStatus = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fn();
      if (res.ok) return res;
      lastStatus = res.status;
      if (res.status === 429 || res.status === 503 || res.status === 502) {
        await sleep(this.retryBaseMs * 2 ** attempt);
        continue;
      }
      const errBody = await res.text().catch(() => "");
      throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }
    throw new RealTalkError(
      "LLM_RATE_LIMITED",
      `Upstream LLM provider rate-limited after 3 retries (HTTP ${lastStatus})`,
    );
  }

  async generateText(params: LlmGenerateParams<string>): Promise<LlmResult<string>> {
    return this.invokeRaw(params, false) as Promise<LlmResult<string>>;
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

  private async invokeRaw<T>(
    params: LlmGenerateParams<T>,
    expectJson: boolean,
  ): Promise<LlmResult<string>> {
    const { binding, provider, apiKey, family } = this.resolveBinding(params.role);
    const temperature = params.temperature ?? binding.temperature ?? 0.7;

    if (provider.type === "openai" || provider.type === "openai-compatible") {
      const baseUrl = (provider.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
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

      const res = await this.callWithRetry(() =>
        this.fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        }),
      );

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = json.choices?.[0]?.message?.content ?? "";
      return {
        data: text,
        text,
        model: binding.model,
        family,
        usage: {
          input:
            json.usage?.prompt_tokens ??
            Math.ceil((params.system.length + params.prompt.length) / 4),
          output: json.usage?.completion_tokens ?? Math.ceil(text.length / 4),
        },
      };
    }

    if (provider.type === "anthropic") {
      const baseUrl = (provider.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
      const res = await this.callWithRetry(() =>
        this.fetchImpl(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: binding.model,
            max_tokens: 4096,
            temperature,
            system: params.system,
            messages: [{ role: "user", content: params.prompt }],
          }),
        }),
      );

      const json = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text = (json.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      return {
        data: text,
        text,
        model: binding.model,
        family,
        usage: {
          input:
            json.usage?.input_tokens ??
            Math.ceil((params.system.length + params.prompt.length) / 4),
          output: json.usage?.output_tokens ?? Math.ceil(text.length / 4),
        },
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

    const res = await this.callWithRetry(() =>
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
      }),
    );

    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    return {
      data: text,
      text,
      model: binding.model,
      family,
      usage: {
        input:
          json.usageMetadata?.promptTokenCount ??
          Math.ceil((params.system.length + params.prompt.length) / 4),
        output: json.usageMetadata?.candidatesTokenCount ?? Math.ceil(text.length / 4),
      },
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

export class MockLlmClient implements LlmClient {
  readonly calls: RecordedLlmCall[] = [];
  private readonly responder?: MockResponder;
  private readonly roleFamilies: Record<AgentRole, { model: string; family: ModelFamily }>;

  constructor(
    options: {
      responder?: MockResponder;
      roleFamilies?: Partial<Record<AgentRole, { model: string; family: ModelFamily }>>;
    } = {},
  ) {
    this.responder = options.responder;
    this.roleFamilies = {
      writer: options.roleFamilies?.writer ?? { model: "claude-sonnet-4-5", family: "anthropic" },
      fast: options.roleFamilies?.fast ?? { model: "claude-haiku-4-5", family: "anthropic" },
      judge: options.roleFamilies?.judge ?? { model: "gemini-2.5-pro", family: "google" },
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
    const meta = this.roleFamilies[params.role];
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
    const meta = this.roleFamilies[params.role];
    return {
      data,
      text,
      model: meta.model,
      family: meta.family,
      usage: this.usageFor(params.system, params.prompt, text),
    };
  }
}

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return { input: a.input + b.input, output: a.output + b.output };
}
