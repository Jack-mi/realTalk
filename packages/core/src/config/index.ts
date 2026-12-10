import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ModelBinding,
  type ModelFamily,
  type RealTalkConfig,
  RealTalkConfigSchema,
  RealTalkError,
} from "../schema/index.js";

export function expandHomeDir(inputPath: string, home = homedir()): string {
  if (inputPath === "~") return home;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(home, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Infer canonical model family from model identifier (including OpenRouter-style `org/model` slugs).
 */
export function inferModelFamily(model: string, explicitFamily?: ModelFamily): ModelFamily {
  if (explicitFamily && explicitFamily !== "unknown") {
    return explicitFamily;
  }

  const normalized = model.trim().toLowerCase();
  const slashIdx = normalized.lastIndexOf("/");
  const baseName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const orgPrefix = slashIdx >= 0 ? normalized.slice(0, slashIdx) : "";

  if (baseName.startsWith("claude-") || orgPrefix === "anthropic") return "anthropic";
  if (
    baseName.startsWith("gpt-") ||
    baseName.startsWith("chatgpt-") ||
    /^o[134]($|-)/.test(baseName) ||
    orgPrefix === "openai"
  ) {
    return "openai";
  }
  if (baseName.startsWith("gemini-") || orgPrefix === "google") return "google";
  if (baseName.startsWith("deepseek-") || orgPrefix === "deepseek") return "deepseek";
  if (baseName.startsWith("qwen") || orgPrefix === "qwen") return "qwen";
  if (baseName.startsWith("kimi") || orgPrefix === "moonshot") return "moonshot";
  if (baseName.startsWith("glm") || orgPrefix === "zhipu" || orgPrefix === "zai") return "zhipu";
  if (baseName.startsWith("minimax") || orgPrefix === "minimax") return "minimax";
  if (baseName.startsWith("llama") || orgPrefix === "meta") return "meta";
  return "unknown";
}

export interface EffectiveRoles {
  writer: ModelBinding & { resolvedFamily: ModelFamily };
  critic: ModelBinding & { resolvedFamily: ModelFamily };
  fast: ModelBinding & { resolvedFamily: ModelFamily };
  judge: ModelBinding & { resolvedFamily: ModelFamily };
  judgeSecondary?: ModelBinding & { resolvedFamily: ModelFamily };
  criticSameFamily: boolean;
  judgeSameFamily: boolean;
}

export function resolveEffectiveRoles(config: RealTalkConfig): EffectiveRoles {
  const writerFamily = inferModelFamily(config.roles.writer.model, config.roles.writer.family);
  const fastBinding = config.roles.fast ?? config.roles.writer;
  const fastFamily = inferModelFamily(fastBinding.model, fastBinding.family);
  const judgeBinding = config.roles.judge ?? config.roles.critic ?? config.roles.writer;
  const judgeFamily = inferModelFamily(judgeBinding.model, judgeBinding.family);
  const criticBinding = config.roles.critic ?? config.roles.judge ?? config.roles.writer;
  const criticFamily = inferModelFamily(criticBinding.model, criticBinding.family);
  const judgeSecondaryBinding = config.roles.judgeSecondary;
  const judgeSecondaryFamily = judgeSecondaryBinding
    ? inferModelFamily(judgeSecondaryBinding.model, judgeSecondaryBinding.family)
    : undefined;

  const isSameAsWriter = (binding: ModelBinding, fam: ModelFamily): boolean =>
    fam === "unknown" || writerFamily === "unknown"
      ? binding.provider === config.roles.writer.provider &&
        binding.model === config.roles.writer.model
      : fam === writerFamily;

  const isSameAsWriterOrFast = (binding: ModelBinding, fam: ModelFamily): boolean =>
    isSameAsWriter(binding, fam) ||
    (fam !== "unknown" && fastFamily !== "unknown" && fam === fastFamily);

  const criticSameFamily = isSameAsWriter(criticBinding, criticFamily);
  const primarySame = isSameAsWriterOrFast(judgeBinding, judgeFamily);
  const secondarySame =
    judgeSecondaryBinding && judgeSecondaryFamily
      ? isSameAsWriterOrFast(judgeSecondaryBinding, judgeSecondaryFamily)
      : false;

  return {
    writer: { ...config.roles.writer, resolvedFamily: writerFamily },
    critic: { ...criticBinding, resolvedFamily: criticFamily },
    fast: { ...fastBinding, resolvedFamily: fastFamily },
    judge: { ...judgeBinding, resolvedFamily: judgeFamily },
    judgeSecondary:
      judgeSecondaryBinding && judgeSecondaryFamily
        ? { ...judgeSecondaryBinding, resolvedFamily: judgeSecondaryFamily }
        : undefined,
    criticSameFamily,
    judgeSameFamily: primarySame || secondarySame,
  };
}

export function getDefaultConfig(dataDir = "~/.realtalk"): RealTalkConfig {
  return RealTalkConfigSchema.parse({
    dataDir,
    providers: {},
    roles: {
      writer: { provider: "mock", model: "mock-writer" },
    },
  });
}

function readJsonFile(filePath: string): Record<string, unknown> {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new RealTalkError("VALIDATION_ERROR", `Config file must be a JSON object: ${filePath}`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof RealTalkError) throw error;
    throw new RealTalkError(
      "VALIDATION_ERROR",
      `Failed to parse config file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function deepMergeConfig(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const prev = out[key];
    if (
      typeof prev === "object" &&
      prev !== null &&
      !Array.isArray(prev) &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      out[key] = deepMergeConfig(prev as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface LoadConfigOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  cliOverrides?: Partial<RealTalkConfig>;
}

function parseEnvRoleBinding(
  spec: string,
  providers: Record<string, unknown>,
  fallbackProvider?: string,
): Record<string, unknown> | undefined {
  const trimmed = spec.trim();
  if (!trimmed) return undefined;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const provider = trimmed.slice(0, colonIdx).trim();
    const model = trimmed.slice(colonIdx + 1).trim();
    if (provider && model) return { provider, model };
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).trim();
    const rest = trimmed.slice(slashIdx + 1).trim();
    if (prefix in providers && rest) {
      return { provider: prefix, model: rest };
    }
  }
  if (fallbackProvider) {
    return { provider: fallbackProvider, model: trimmed };
  }
  return undefined;
}

/**
 * Load config with precedence: CLI Flag > ENV > ./realtalk.config.json > ~/.realtalk/config.json.
 */
export function loadConfig(options: LoadConfigOptions = {}): RealTalkConfig {
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  let merged: Record<string, unknown> = {
    dataDir: "~/.realtalk",
    providers: {},
    roles: {},
  };

  const userConfigPath = join(home, ".realtalk", "config.json");
  if (existsSync(userConfigPath)) {
    merged = deepMergeConfig(merged, readJsonFile(userConfigPath));
  }

  const localConfigPath = resolve(cwd, "realtalk.config.json");
  if (existsSync(localConfigPath)) {
    merged = deepMergeConfig(merged, readJsonFile(localConfigPath));
  }

  const explicitConfigPath = options.configPath ?? env.REALTALK_CONFIG;
  if (explicitConfigPath) {
    const resolvedExplicit = resolve(cwd, expandHomeDir(explicitConfigPath, home));
    if (!existsSync(resolvedExplicit)) {
      throw new RealTalkError("VALIDATION_ERROR", `Config file not found: ${resolvedExplicit}`);
    }
    merged = deepMergeConfig(merged, readJsonFile(resolvedExplicit));
  }

  if (env.REALTALK_HOME) {
    merged.dataDir = env.REALTALK_HOME;
  }

  // Auto-wire supported API keys (openai + google-gemini simultaneously; openrouter only as last fallback)
  const providers = (merged.providers ?? {}) as Record<string, unknown>;
  const configuredRoles = (merged.roles ?? {}) as Record<string, Record<string, unknown>>;
  const hasExplicitWriter = Boolean(configuredRoles.writer?.provider && configuredRoles.writer?.model);

  if (Object.keys(providers).length === 0) {
    const hasOpenAi = Boolean(env.OPENAI_API_KEY);
    const geminiEnvKey = env.GEMINI_API_KEY
      ? "GEMINI_API_KEY"
      : env.GOOGLE_API_KEY
        ? "GOOGLE_API_KEY"
        : undefined;
    const hasGemini = Boolean(geminiEnvKey);

    if (hasOpenAi) {
      providers.openai = {
        type: "openai",
        apiKeyEnv: "OPENAI_API_KEY",
        ...(env.OPENAI_BASE_URL ? { baseUrl: env.OPENAI_BASE_URL } : {}),
      };
    }
    if (hasGemini && geminiEnvKey) {
      providers.google = { type: "google-gemini", apiKeyEnv: geminiEnvKey };
    }

    if (!hasExplicitWriter) {
      if (hasGemini && hasOpenAi) {
        // Dual-family out-of-the-box: Gemini writer/fast + OpenAI critic/judge
        configuredRoles.writer = { provider: "google", model: "gemini-2.5-pro" };
        if (!configuredRoles.fast) {
          configuredRoles.fast = { provider: "google", model: "gemini-2.5-flash" };
        }
        if (!configuredRoles.critic) {
          configuredRoles.critic = { provider: "openai", model: "gpt-4.1" };
        }
        if (!configuredRoles.judge) {
          configuredRoles.judge = { provider: "openai", model: "gpt-4.1" };
        }
      } else if (hasOpenAi) {
        configuredRoles.writer = { provider: "openai", model: "gpt-4.1" };
      } else if (hasGemini) {
        configuredRoles.writer = { provider: "google", model: "gemini-2.5-pro" };
        if (!configuredRoles.fast) {
          configuredRoles.fast = { provider: "google", model: "gemini-2.5-flash" };
        }
      } else if (env.OPENROUTER_API_KEY && env.REALTALK_DISABLE_OPENROUTER !== "1") {
        providers.openrouter = {
          type: "openrouter",
          apiKeyEnv: "OPENROUTER_API_KEY",
          baseUrl: "https://openrouter.ai/api/v1",
        };
        configuredRoles.writer = { provider: "openrouter", model: "anthropic/claude-sonnet-4-5" };
      }
    }

    merged.providers = providers;
  }

  if (!configuredRoles.writer) {
    configuredRoles.writer = { provider: "openrouter", model: "anthropic/claude-sonnet-4-5" };
  }

  // Independent role-level ENV overrides: REALTALK_WRITER / REALTALK_CRITIC / REALTALK_JUDGE / REALTALK_FAST
  const defaultProv =
    typeof configuredRoles.writer?.provider === "string"
      ? configuredRoles.writer.provider
      : Object.keys(providers)[0];
  for (const [envName, roleKey] of [
    ["REALTALK_WRITER", "writer"],
    ["REALTALK_CRITIC", "critic"],
    ["REALTALK_JUDGE", "judge"],
    ["REALTALK_FAST", "fast"],
  ] as const) {
    const rawVal = env[envName];
    if (rawVal) {
      const binding = parseEnvRoleBinding(rawVal, providers, defaultProv);
      if (binding) {
        configuredRoles[roleKey] = binding;
      }
    }
  }
  merged.roles = configuredRoles;

  if (options.cliOverrides) {
    merged = deepMergeConfig(merged, options.cliOverrides as Record<string, unknown>);
  }

  const parsed = RealTalkConfigSchema.safeParse(merged);
  if (!parsed.success) {
    throw new RealTalkError("VALIDATION_ERROR", "Invalid realTalk configuration", {
      issues: parsed.error.issues,
    });
  }

  return {
    ...parsed.data,
    dataDir: expandHomeDir(parsed.data.dataDir, home),
  };
}

export interface ConfigHealthReport {
  ok: boolean;
  dataDir: string;
  writerReady: boolean;
  criticReady: boolean;
  criticCrossFamily: boolean;
  judgeCrossFamily: boolean;
  warnings: string[];
  errors: string[];
  roles: EffectiveRoles;
}

export function checkConfigHealth(
  config: RealTalkConfig,
  env: NodeJS.ProcessEnv = process.env,
): ConfigHealthReport {
  const warnings: string[] = [];
  const errors: string[] = [];
  const roles = resolveEffectiveRoles(config);

  const checkProviderReady = (
    binding: ModelBinding,
    roleLabel: string,
    isRequired: boolean,
  ): boolean => {
    const prov = config.providers[binding.provider];
    if (!prov) {
      if (binding.provider === "mock") return true;
      const msg = `Missing provider "${binding.provider}" for ${roleLabel}`;
      if (isRequired) errors.push(msg);
      else warnings.push(msg);
      return false;
    }
    if (!env[prov.apiKeyEnv]) {
      const msg = `Environment variable ${prov.apiKeyEnv} is not set for provider "${binding.provider}" (${roleLabel})`;
      if (isRequired) errors.push(msg);
      else warnings.push(msg);
      return false;
    }
    return true;
  };

  const writerReady = checkProviderReady(roles.writer, "roles.writer", true);
  const criticReady = checkProviderReady(roles.critic, "roles.critic", false);

  if (roles.criticSameFamily) {
    warnings.push(
      `Critic model (${roles.critic.model}) shares model family "${roles.critic.resolvedFamily}" with writer (${roles.writer.model}); in-loop cross-family critique disabled.`,
    );
  }
  if (roles.judgeSameFamily) {
    warnings.push(
      `Judge model (${roles.judge.model}) shares model family "${roles.judge.resolvedFamily}" with writer/fast; cross-family blind evaluation disabled or degraded.`,
    );
  }

  if (!config.roles.critic && !config.roles.judge) {
    warnings.push("roles.critic not configured; falling back to roles.writer.");
  } else if (!config.roles.critic && config.roles.judge) {
    warnings.push("roles.critic not configured; reusing roles.judge for in-loop critique.");
  }
  if (!config.roles.fast) {
    warnings.push("roles.fast not configured; falling back to roles.writer.");
  }
  if (!config.roles.judge && !config.roles.critic) {
    warnings.push("roles.judge not configured; falling back to roles.writer.");
  }

  return {
    ok: errors.length === 0,
    dataDir: config.dataDir,
    writerReady,
    criticReady,
    criticCrossFamily: !roles.criticSameFamily,
    judgeCrossFamily: !roles.judgeSameFamily,
    warnings,
    errors,
    roles,
  };
}

export function validateCrossFamilyRoles(
  config: RealTalkConfig,
  options: {
    checkCritic?: boolean;
    checkJudge?: boolean;
    failClosed?: boolean;
    allowSameFamily?: boolean;
  } = {},
): { ok: boolean; warnings: string[] } {
  const roles = resolveEffectiveRoles(config);
  const warnings: string[] = [];

  if (roles.writer.provider === "mock" || options.allowSameFamily) {
    return { ok: true, warnings };
  }

  const shouldFailClosed = Boolean(options.failClosed || config.eval.strictCrossFamily);

  if (options.checkCritic && roles.criticSameFamily) {
    const msg = `Cross-family critic violation: critic (${roles.critic.provider}/${roles.critic.model}, family=${roles.critic.resolvedFamily}) shares model family with writer (${roles.writer.provider}/${roles.writer.model}, family=${roles.writer.resolvedFamily}). Configure roles.critic (or roles.judge) with a distinct family.`;
    if (shouldFailClosed && config.eval.requireCrossFamilyCritic) {
      throw new RealTalkError("VALIDATION_ERROR", msg);
    }
    warnings.push(msg);
  }

  if (options.checkJudge && roles.judgeSameFamily) {
    const msg = `Cross-family judge violation: judge (${roles.judge.provider}/${roles.judge.model}, family=${roles.judge.resolvedFamily}) shares model family with writer/fast (${roles.writer.resolvedFamily}/${roles.fast.resolvedFamily}). Configure roles.judge with a distinct family.`;
    if (shouldFailClosed && config.eval.requireCrossFamilyJudge) {
      throw new RealTalkError("VALIDATION_ERROR", msg);
    }
    warnings.push(msg);
  }

  return { ok: warnings.length === 0, warnings };
}
