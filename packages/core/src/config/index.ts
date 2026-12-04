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
  return "unknown";
}

export interface EffectiveRoles {
  writer: ModelBinding & { resolvedFamily: ModelFamily };
  fast: ModelBinding & { resolvedFamily: ModelFamily };
  judge: ModelBinding & { resolvedFamily: ModelFamily };
  judgeSecondary?: ModelBinding & { resolvedFamily: ModelFamily };
  judgeSameFamily: boolean;
}

export function resolveEffectiveRoles(config: RealTalkConfig): EffectiveRoles {
  const writerFamily = inferModelFamily(config.roles.writer.model, config.roles.writer.family);
  const fastBinding = config.roles.fast ?? config.roles.writer;
  const fastFamily = inferModelFamily(fastBinding.model, fastBinding.family);
  const judgeBinding = config.roles.judge ?? config.roles.writer;
  const judgeFamily = inferModelFamily(judgeBinding.model, judgeBinding.family);
  const judgeSecondaryBinding = config.roles.judgeSecondary;
  const judgeSecondaryFamily = judgeSecondaryBinding
    ? inferModelFamily(judgeSecondaryBinding.model, judgeSecondaryBinding.family)
    : undefined;

  const isSameAsWriterOrFast = (binding: ModelBinding, fam: ModelFamily): boolean =>
    fam === "unknown" || writerFamily === "unknown"
      ? binding.provider === config.roles.writer.provider &&
        binding.model === config.roles.writer.model
      : fam === writerFamily || fam === fastFamily;

  const primarySame = isSameAsWriterOrFast(judgeBinding, judgeFamily);
  const secondarySame =
    judgeSecondaryBinding && judgeSecondaryFamily
      ? isSameAsWriterOrFast(judgeSecondaryBinding, judgeSecondaryFamily)
      : false;

  return {
    writer: { ...config.roles.writer, resolvedFamily: writerFamily },
    fast: { ...fastBinding, resolvedFamily: fastFamily },
    judge: { ...judgeBinding, resolvedFamily: judgeFamily },
    judgeSecondary:
      judgeSecondaryBinding && judgeSecondaryFamily
        ? { ...judgeSecondaryBinding, resolvedFamily: judgeSecondaryFamily }
        : undefined,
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
    roles: {
      writer: { provider: "openrouter", model: "anthropic/claude-sonnet-4-5" },
    },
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

  // Auto-wire supported API keys (openai / google-gemini / openrouter) if providers are not explicitly set
  const providers = (merged.providers ?? {}) as Record<string, unknown>;
  if (Object.keys(providers).length === 0) {
    if (env.OPENAI_API_KEY) {
      providers.openai = { type: "openai", apiKeyEnv: "OPENAI_API_KEY" };
      merged.roles = deepMergeConfig((merged.roles as Record<string, unknown>) ?? {}, {
        writer: { provider: "openai", model: "gpt-4.1" },
      });
    } else if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) {
      const apiKeyEnv = env.GEMINI_API_KEY ? "GEMINI_API_KEY" : "GOOGLE_API_KEY";
      providers.google = { type: "google-gemini", apiKeyEnv };
      merged.roles = deepMergeConfig((merged.roles as Record<string, unknown>) ?? {}, {
        writer: { provider: "google", model: "gemini-2.5-pro" },
      });
    } else if (env.OPENROUTER_API_KEY) {
      providers.openrouter = {
        type: "openrouter",
        apiKeyEnv: "OPENROUTER_API_KEY",
        baseUrl: "https://openrouter.ai/api/v1",
      };
      merged.roles = deepMergeConfig((merged.roles as Record<string, unknown>) ?? {}, {
        writer: { provider: "openrouter", model: "anthropic/claude-sonnet-4-5" },
      });
    }
    merged.providers = providers;
  }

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

  const writerProvider = config.providers[roles.writer.provider];
  let writerReady = false;
  if (!writerProvider) {
    if (roles.writer.provider === "mock") {
      writerReady = true;
    } else {
      errors.push(`Missing provider "${roles.writer.provider}" for roles.writer`);
    }
  } else if (!env[writerProvider.apiKeyEnv]) {
    errors.push(
      `Environment variable ${writerProvider.apiKeyEnv} is not set for provider "${roles.writer.provider}"`,
    );
  } else {
    writerReady = true;
  }

  if (roles.judgeSameFamily) {
    warnings.push(
      `Judge model (${roles.judge.model}) shares model family "${roles.judge.resolvedFamily}" with writer/fast; cross-family blind evaluation disabled or degraded.`,
    );
  }

  if (!config.roles.fast) {
    warnings.push("roles.fast not configured; falling back to roles.writer.");
  }
  if (!config.roles.judge) {
    warnings.push("roles.judge not configured; falling back to roles.writer.");
  }

  return {
    ok: errors.length === 0,
    dataDir: config.dataDir,
    writerReady,
    judgeCrossFamily: !roles.judgeSameFamily,
    warnings,
    errors,
    roles,
  };
}
