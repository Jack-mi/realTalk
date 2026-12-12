import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  type AttachmentInput,
  type Channel,
  ChannelSchema,
  type CorpusCleanMode,
  checkConfigHealth,
  GenerateRequestSchema,
  HumanizeRequestSchema,
  type InterviewAnswer,
  InterviewAnswerSchema,
  type Lang,
  LangSchema,
  type LlmClient,
  loadConfig,
  type MultiJudgeBinding,
  type MultiJudgeLineupGroup,
  type MultiJudgeTrialRecord,
  PersonalizeRequestSchema,
  type RealTalkConfig,
  RealTalkError,
  RefineRequestSchema,
  type SampleSource,
  SessionRespondRequestSchema,
  type ShortPostFixture,
  StyleSynthesisModeSchema,
} from "@realtalk/core";
import {
  computePooledPairedDecision,
  evaluateDraftQuality,
  formatPooledPairedDecision,
  getEvalHistory,
  HttpLlmClient,
  improveStyleFromObservations,
  indexStyleEmbeddings,
  ingestSamples,
  MockLlmClient,
  MultiJudgeRunner,
  mineAntiSlopRules,
  RealTalkEngine,
  RealTalkStore,
  recleanStyleCorpus,
  recordObservation,
  SqliteRetrievalService,
  setLearnedRuleStatus,
} from "@realtalk/engine";
import { optimizeStyleAgents } from "@realtalk/optimizer";
import { exportPreferencesJsonl } from "@realtalk/preference-export";
import { Command } from "commander";
import { z } from "zod";
import { startLocalUiServer } from "./ui/server.js";

export interface CliRuntimeDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  llm?: LlmClient;
  stdinText?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  onExitCode?: (code: number) => void;
}

function readInputText(fileArg: string | undefined, deps: CliRuntimeDeps): string {
  if (fileArg && fileArg !== "-") {
    return readFileSync(fileArg, "utf8");
  }
  if (deps.stdinText !== undefined) {
    return deps.stdinText;
  }
  return readFileSync(0, "utf8");
}

function parseChannels(rawChannels: string[]): Channel[] {
  const expanded = rawChannels.flatMap((item) =>
    item
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return z.array(ChannelSchema).min(1).parse(expanded);
}

function resolveRuntime(
  globalOpts: { config?: string; dataDir?: string },
  deps: CliRuntimeDeps,
  operationLabel = "cli",
): { config: RealTalkConfig; store: RealTalkStore; llm: LlmClient; engine: RealTalkEngine } {
  const config = loadConfig({
    cwd: deps.cwd,
    env: deps.env,
    configPath: globalOpts.config,
    cliOverrides: globalOpts.dataDir ? { dataDir: globalOpts.dataDir } : undefined,
  });
  const dbPath = join(config.dataDir, "realtalk.db");
  const store = new RealTalkStore(dbPath);
  const llm =
    deps.llm ??
    new HttpLlmClient(config, {
      env: deps.env,
      store,
      operationLabel,
    });
  const engine = new RealTalkEngine(store, llm, config);
  return { config, store, llm, engine };
}

export function createCliProgram(deps: CliRuntimeDeps = {}): Command {
  const writeOut = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const writeErr = deps.stderr ?? ((s: string) => process.stderr.write(s));

  const program = new Command();
  program
    .name("rt")
    .description("realTalk — agent-native bilingual author-voice writing harness")
    .version("0.1.0")
    .option("--config <path>", "Path to realtalk.config.json")
    .option("--data-dir <path>", "Override data directory (default: ~/.realtalk)")
    .option("--json", "Output machine-readable JSON to stdout", false);

  const outputResult = (jsonMode: boolean, payload: unknown, humanText: string) => {
    if (jsonMode) {
      writeOut(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      writeOut(`${humanText}\n`);
    }
  };

  const withEngine = async (
    operationLabel: string,
    action: (ctx: {
      config: RealTalkConfig;
      store: RealTalkStore;
      llm: LlmClient;
      engine: RealTalkEngine;
      json: boolean;
      progress: (msg: string) => void;
    }) => Promise<void>,
  ) => {
    const globalOpts = program.opts<{ config?: string; dataDir?: string; json?: boolean }>();
    const jsonMode = Boolean(globalOpts.json);
    const { config, store, llm, engine } = resolveRuntime(globalOpts, deps, operationLabel);
    const progress = (msg: string) => {
      if (!jsonMode) {
        writeErr(`[realtalk] ${msg}\n`);
      }
    };
    try {
      await action({ config, store, llm, engine, json: jsonMode, progress });
    } finally {
      store.close();
    }
  };

  // rt doctor
  program
    .command("doctor")
    .description("Check local configuration, model-family routing, and supported channels")
    .action(async () => {
      const globalOpts = program.opts<{ config?: string; dataDir?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      const config = loadConfig({
        cwd: deps.cwd,
        env: deps.env,
        configPath: globalOpts.config,
        cliOverrides: globalOpts.dataDir ? { dataDir: globalOpts.dataDir } : undefined,
      });
      const health = checkConfigHealth(config, deps.env);
      const payload = {
        ...health,
        supportedProviders: ["openai", "google-gemini", "openrouter"],
        supportedChannels: ["x", "newsletter", "xiaohongshu", "wechat", "doc"],
        supportedLanguages: ["zh", "en"],
      };
      outputResult(
        jsonMode,
        payload,
        [
          `Status: ${health.ok ? "OK" : "ERROR"}`,
          `Data dir: ${health.dataDir}`,
          `Writer: ${health.roles.writer.provider}/${health.roles.writer.model} (${health.roles.writer.resolvedFamily})`,
          `Critic: ${health.roles.critic.provider}/${health.roles.critic.model} (${health.roles.critic.resolvedFamily}) [cross-family: ${health.criticCrossFamily}]`,
          `Fast: ${health.roles.fast.provider}/${health.roles.fast.model} (${health.roles.fast.resolvedFamily})`,
          `Judge: ${health.roles.judge.provider}/${health.roles.judge.model} (${health.roles.judge.resolvedFamily}) [cross-family: ${health.judgeCrossFamily}]`,
          health.roles.judgeSecondary
            ? `Secondary Judge: ${health.roles.judgeSecondary.provider}/${health.roles.judgeSecondary.model} (${health.roles.judgeSecondary.resolvedFamily})`
            : undefined,
          ...health.warnings.map((w) => `WARN: ${w}`),
          ...health.errors.map((e) => `ERROR: ${e}`),
        ]
          .filter(Boolean)
          .join("\n"),
      );
      if (!health.ok) {
        deps.onExitCode?.(1);
      }
    });

  // rt style ...
  const styleCmd = program.command("style").description("Manage author styles and corpora");

  styleCmd
    .command("create <name>")
    .description("Create a new style")
    .option("--id <slug>", "Explicit URL-safe style slug")
    .option("--self", "Mark as self voice", false)
    .option("--workspace <workspaceId>", "Target workspace ID")
    .action(async (name: string, opts: { id?: string; self?: boolean; workspace?: string }) => {
      await withEngine("style:create", async ({ store, json }) => {
        const created = store.createStyle({
          id: opts.id,
          name,
          isSelf: opts.self,
          workspaceId: opts.workspace,
        });
        outputResult(
          json,
          created,
          `Created style "${created.id}" (${created.name}, isSelf=${Boolean(created.isSelf)})`,
        );
      });
    });

  styleCmd
    .command("list")
    .description("List configured styles")
    .option("--workspace <workspaceId>", "Filter by workspace")
    .action(async (opts: { workspace?: string }) => {
      await withEngine("style:list", async ({ store, json }) => {
        const list = store.listStyles(opts.workspace).map((s) => {
          const docs = store.listDocuments(s.id);
          const profile = store.getActiveProfile(s.id);
          return {
            id: s.id,
            name: s.name,
            workspaceId: s.workspaceId,
            isSelf: Boolean(s.isSelf),
            languages: profile?.languages ?? [...new Set(docs.map((d) => d.lang))],
            corpusDocs: docs.filter((d) => d.isHeldOut === 0).length,
            heldOutDocs: docs.filter((d) => d.isHeldOut === 1).length,
            confidence: profile?.provenance.confidence ?? null,
          };
        });
        outputResult(
          json,
          { styles: list },
          list.length === 0
            ? "No styles found. Run `rt style create <name>` first."
            : list
                .map(
                  (s) =>
                    `${s.id}\t${s.name}\tdocs=${s.corpusDocs} (heldOut=${s.heldOutDocs})\tconf=${s.confidence ?? "unbuilt"}`,
                )
                .join("\n"),
        );
      });
    });

  styleCmd
    .command("show <styleId>")
    .description("Show style corpus breakdown and active StyleProfile")
    .action(async (styleId: string) => {
      await withEngine("style:show", async ({ store, json }) => {
        const style = store.requireStyle(styleId);
        const docs = store.listDocuments(styleId);
        const profile = store.getActiveProfile(styleId);
        const payload = {
          style,
          corpusDocs: docs.filter((d) => d.isHeldOut === 0).length,
          heldOutDocs: docs.filter((d) => d.isHeldOut === 1).length,
          languages: [...new Set(docs.map((d) => d.lang))],
          profile: profile ?? null,
        };
        outputResult(
          json,
          payload,
          [
            `Style: ${style.id} (${style.name})`,
            `Docs: ${payload.corpusDocs} train / ${payload.heldOutDocs} held-out`,
            `Languages: ${payload.languages.join(", ") || "none"}`,
            profile
              ? [
                  `Profile v${profile.version} (confidence: ${profile.provenance.confidence}, model: ${profile.provenance.extractorModel})`,
                  `Register: ${profile.register ?? "editorial"} | Perspective: ${profile.perspective ?? "first_person"}`,
                  profile.calibration?.allowedSelfReferences.length
                    ? `Allowed Self-References: ${profile.calibration.allowedSelfReferences.join(", ")}`
                    : undefined,
                  profile.calibration?.exemptTerms.length
                    ? `Calibrated Exempt Terms: ${profile.calibration.exemptTerms.join(", ")}`
                    : undefined,
                  profile.calibration?.exemptRuleIds.length
                    ? `Calibrated Exempt Rules: ${profile.calibration.exemptRuleIds.join(", ")}`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join("\n")
              : "Profile: not synthesized yet (run `rt style build <id>`)",
          ].join("\n"),
        );
      });
    });

  styleCmd
    .command("add <styleId>")
    .description(
      "Ingest corpus samples from files (.md/.txt/.html/.docx/.pdf), URLs, RSS, or --site",
    )
    .option("-f, --file <paths...>", "Files or directories")
    .option("-u, --url <urls...>", "Public article URLs (SSRF-guarded)")
    .option("--rss <feedUrl>", "RSS/Atom feed URL")
    .option("--site <siteUrl>", "Incremental site/sitemap crawler URL (SSRF-guarded)")
    .option("--limit <n>", "Max RSS/site items to ingest", (v) => Number.parseInt(v, 10))
    .option("-c, --channel <channel>", "Channel tag (x, newsletter, xiaohongshu, wechat, doc)")
    .option("--clean-mode <mode>", "Cleaning mode (standard, strict, off)")
    .option(
      "--llm-clean",
      "Use fast LLM classifier on shortlisted promo/quote/news paragraphs",
      false,
    )
    .option("--min-chars <n>", "Skip samples shorter than N characters (e.g. 100 for X)", (v) =>
      Number.parseInt(v, 10),
    )
    .option("--dry-run", "Preview ingestion & cleaning stats without writing to SQLite", false)
    .action(
      async (
        styleId: string,
        opts: {
          file?: string[];
          url?: string[];
          rss?: string;
          site?: string;
          limit?: number;
          channel?: string;
          cleanMode?: string;
          llmClean?: boolean;
          minChars?: number;
          dryRun?: boolean;
        },
      ) => {
        await withEngine("style:add", async ({ config, store, llm, json }) => {
          const channel = opts.channel ? ChannelSchema.parse(opts.channel) : undefined;
          const cleanMode: CorpusCleanMode | undefined = opts.cleanMode
            ? z.enum(["standard", "strict", "off"]).parse(opts.cleanMode)
            : config.corpus?.cleaning?.mode;
          const sources: SampleSource[] = [];
          for (const p of opts.file ?? []) sources.push({ kind: "file", path: p, channel });
          for (const u of opts.url ?? []) sources.push({ kind: "url", url: u, channel });
          if (opts.rss) {
            sources.push({ kind: "rss", feedUrl: opts.rss, limit: opts.limit, channel });
          }
          if (opts.site) {
            sources.push({ kind: "site", url: opts.site, limit: opts.limit, channel });
          }
          if (sources.length === 0) {
            throw new RealTalkError(
              "VALIDATION_ERROR",
              "Specify at least one --file, --url, --rss, or --site input source",
            );
          }
          const report = await ingestSamples(store, styleId, sources, {
            footerPatterns: config.corpus?.footerPatterns,
            cleaning: {
              ...config.corpus?.cleaning,
              ...(cleanMode ? { mode: cleanMode } : {}),
            },
            llmClean: Boolean(opts.llmClean),
            llm: opts.llmClean ? llm : undefined,
            minChars: opts.minChars,
            dryRun: Boolean(opts.dryRun),
          });
          const s = report.cleaningSummary;
          const cleanNote = s
            ? ` | stripped chrome=${s.platformChromeLines}, promo=${s.promoTailBlocks}, crossDoc=${s.crossDocBoilerplateBlocks}, guest=${s.guestQuoteBlocks}, news=${s.newsRoundupBlocks}`
            : "";
          outputResult(
            json,
            report,
            `${opts.dryRun ? "[DRY-RUN] " : ""}Ingested into "${report.styleId}": added=${report.added}, heldOut=${report.heldOutCount}, duplicates=${report.skippedDuplicates}, unreadable=${report.skippedUnreadable}${cleanNote}`,
          );
        });
      },
    );

  styleCmd
    .command("clean <styleId>")
    .description("Re-run Corpus Cleaning 2.0 on stored documents (use --dry-run to audit first)")
    .option("--clean-mode <mode>", "Cleaning mode (standard, strict, off)")
    .option(
      "--llm-clean",
      "Use fast LLM classifier on shortlisted promo/quote/news paragraphs",
      false,
    )
    .option("--dry-run", "Preview removals without modifying SQLite", false)
    .action(
      async (
        styleId: string,
        opts: { cleanMode?: string; llmClean?: boolean; dryRun?: boolean },
      ) => {
        await withEngine("style:clean", async ({ config, store, llm, json }) => {
          const mode: CorpusCleanMode | undefined = opts.cleanMode
            ? z.enum(["standard", "strict", "off"]).parse(opts.cleanMode)
            : config.corpus?.cleaning?.mode;
          const res = await recleanStyleCorpus({
            store,
            styleId,
            footerPatterns: config.corpus?.footerPatterns,
            cleaning: config.corpus?.cleaning,
            mode,
            llmClean: Boolean(opts.llmClean),
            llm: opts.llmClean ? llm : undefined,
            dryRun: Boolean(opts.dryRun),
          });
          const s = res.summary;
          outputResult(
            json,
            res,
            `${res.dryRun ? "[DRY-RUN] " : ""}Cleaned "${res.styleId}" (mode=${res.mode}): scanned=${res.scannedDocs}, updated=${res.updatedDocs}, removed=${res.removedDocs} | chrome=${s.platformChromeLines}, promo=${s.promoTailBlocks}, crossDoc=${s.crossDocBoilerplateBlocks}, guest=${s.guestQuoteBlocks}, news=${s.newsRoundupBlocks}`,
          );
        });
      },
    );

  styleCmd
    .command("build <styleId>")
    .description("Synthesize or refresh the active StyleProfile from training corpus")
    .option("--register <mode>", "Register calibration mode (auto, editorial, formal_doc)", "auto")
    .option("--mode <mode>", "Synthesis mode (single_author, general_human)", "single_author")
    .action(async (styleId: string, opts: { register?: string; mode?: string }) => {
      await withEngine("style:build", async ({ engine, json }) => {
        const registerMode = z
          .enum(["auto", "editorial", "formal_doc"])
          .parse(opts.register ?? "auto");
        const synthesisMode = StyleSynthesisModeSchema.parse(opts.mode ?? "single_author");
        const profile = await engine.synthesizeProfile(styleId, {
          register: registerMode,
          mode: synthesisMode,
        });
        outputResult(
          json,
          profile,
          `Built profile v${profile.version} for "${profile.id}" (mode=${profile.synthesisMode ?? "single_author"}, register=${profile.register ?? "editorial"}, perspective=${profile.perspective ?? "first_person"}, confidence=${profile.provenance.confidence}, docs=${profile.provenance.corpusDocs})`,
        );
      });
    });

  styleCmd
    .command("reindex <styleId>")
    .description("Build or update vector embeddings for hybrid retrieval (sqlite-vec)")
    .option("--model <embeddingModel>", "Override embedding model name")
    .action(async (styleId: string, opts: { model?: string }) => {
      await withEngine("style:reindex", async ({ config, store, llm, json }) => {
        const embModel = opts.model ?? config.embedding?.model ?? "text-embedding-3-small";
        const res = await indexStyleEmbeddings({
          store,
          llm,
          styleId,
          embeddingModel: embModel,
        });
        outputResult(
          json,
          res,
          `Indexed ${res.indexed} chunk embeddings for "${styleId}" (dims=${res.dimensions}, model=${embModel})`,
        );
      });
    });

  styleCmd
    .command("versions <styleId>")
    .description("List historical StyleProfile versions")
    .action(async (styleId: string) => {
      await withEngine("style:versions", async ({ store, json }) => {
        const versions = store.listProfileVersions(styleId).map((v) => ({
          id: v.id,
          version: v.version,
          extractorModel: v.extractorModel,
          createdAt: v.createdAt,
          learnedRulesCount: v.profile.learnedRules?.length ?? 0,
        }));
        outputResult(
          json,
          { versions },
          versions
            .map(
              (v) =>
                `v${v.version}\t${v.id}\tmodel=${v.extractorModel}\trules=${v.learnedRulesCount}`,
            )
            .join("\n"),
        );
      });
    });

  styleCmd
    .command("rollback <styleId>")
    .description("Rollback active StyleProfile to a previous version")
    .option("--to <n>", "Target version number", (v) => Number.parseInt(v, 10))
    .action(async (styleId: string, opts: { to?: number }) => {
      await withEngine("style:rollback", async ({ store, json }) => {
        const rolled = store.rollbackProfile(styleId, opts.to);
        outputResult(json, rolled, `Rolled back "${styleId}" active profile to v${rolled.version}`);
      });
    });

  // rt workspace ...
  const wsCmd = program.command("workspace").description("Manage isolated workspaces");
  wsCmd
    .command("list")
    .description("List all workspaces")
    .action(async () => {
      await withEngine("workspace:list", async ({ store, json }) => {
        const workspaces = store.listWorkspaces();
        outputResult(
          json,
          { workspaces },
          workspaces.map((w) => `${w.isActive ? "*" : " "} ${w.id}\t${w.name}`).join("\n"),
        );
      });
    });

  wsCmd
    .command("create <name>")
    .option("--id <slug>", "Workspace ID")
    .action(async (name: string, opts: { id?: string }) => {
      await withEngine("workspace:create", async ({ store, json }) => {
        const ws = store.createWorkspace({ id: opts.id, name });
        outputResult(json, ws, `Created workspace "${ws.id}" (${ws.name})`);
      });
    });

  wsCmd.command("use <workspaceId>").action(async (workspaceId: string) => {
    await withEngine("workspace:use", async ({ store, json }) => {
      const ws = store.useWorkspace(workspaceId);
      outputResult(json, ws, `Switched active workspace to "${ws.id}"`);
    });
  });

  // rt prompt ...
  const promptCmd = program
    .command("prompt")
    .description("Manage saved AI-vertical prompt templates");
  promptCmd
    .command("list")
    .option("--workspace <workspaceId>", "Workspace ID")
    .action(async (opts: { workspace?: string }) => {
      await withEngine("prompt:list", async ({ store, json }) => {
        const prompts = store.listSavedPrompts(opts.workspace);
        outputResult(
          json,
          { prompts },
          prompts
            .map((p) => `${p.name}\t[${p.isBuiltin ? "builtin" : "custom"}]\t${p.description}`)
            .join("\n"),
        );
      });
    });

  promptCmd
    .command("add <name>")
    .requiredOption("--template <text>", "Prompt template (supports {{topic}} placeholder)")
    .option("--desc <description>", "Short description", "Custom prompt template")
    .option("-c, --channel <channels...>", "Default channels")
    .action(async (name: string, opts: { template: string; desc: string; channel?: string[] }) => {
      await withEngine("prompt:add", async ({ store, json }) => {
        const saved = store.savePrompt({
          name,
          description: opts.desc,
          template: opts.template,
          defaultChannels: opts.channel ? parseChannels(opts.channel) : undefined,
        });
        outputResult(json, saved, `Saved prompt template "${saved.name}"`);
      });
    });

  promptCmd.command("remove <name>").action(async (name: string) => {
    await withEngine("prompt:remove", async ({ store, json }) => {
      const removed = store.removeSavedPrompt(name);
      outputResult(
        json,
        { removed, name },
        removed ? `Removed custom prompt "${name}"` : `Custom prompt "${name}" not found`,
      );
    });
  });

  // rt usage
  program
    .command("usage")
    .description("Show local LLM token usage and estimated spend")
    .option("--days <n>", "Lookback window in days", (v) => Number.parseInt(v, 10), 30)
    .action(async (opts: { days: number }) => {
      await withEngine("usage", async ({ store, json }) => {
        const summary = store.getUsageSummary(opts.days);
        outputResult(
          json,
          summary,
          [
            `Usage (last ${summary.days} days): calls=${summary.totalCalls}, input=${summary.totalInputTokens}, output=${summary.totalOutputTokens}, cost=$${summary.estimatedCostUsd.toFixed(4)}`,
            ...summary.byModel.map(
              (m) =>
                `  ${m.model}: calls=${m.calls}, in=${m.inputTokens}, out=${m.outputTokens}, cost=$${m.estimatedCostUsd.toFixed(4)}`,
            ),
          ].join("\n"),
        );
      });
    });

  // rt examples
  program
    .command("examples <styleId>")
    .description("Retrieve non-held-out exemplar chunks matching a topic query")
    .requiredOption("-q, --query <query>", "Topic or keyword query")
    .option("-l, --lang <lang>", "Language filter (zh|en)")
    .option("-c, --channel <channel>", "Preferred channel")
    .option("-n, --limit <n>", "Max exemplars", (v) => Number.parseInt(v, 10), 4)
    .action(
      async (
        styleId: string,
        opts: { query: string; lang?: string; channel?: string; limit: number },
      ) => {
        await withEngine("examples", async ({ config, store, llm, json }) => {
          const retrieval = new SqliteRetrievalService(store, { llm, config });
          const lang: Lang = opts.lang
            ? LangSchema.parse(opts.lang)
            : /[\p{Script=Han}]/u.test(opts.query)
              ? "zh"
              : "en";
          const channel = opts.channel ? ChannelSchema.parse(opts.channel) : undefined;
          const exemplars = await retrieval.search({
            styleId,
            query: opts.query,
            lang,
            channel,
            limit: opts.limit,
          });
          outputResult(
            json,
            { exemplars },
            exemplars.length === 0
              ? "No matching exemplars found."
              : exemplars
                  .map(
                    (e, i) =>
                      `[${i + 1}] ${e.sourceLabel} (${e.lang}/${e.channel ?? "general"}${e.fallbackChannel ? ", fallback" : ""})\n${e.text}`,
                  )
                  .join("\n\n---\n\n"),
          );
        });
      },
    );

  // rt clean
  program
    .command("clean [file]")
    .description("Remove AI slop via Top-Edit without altering voice (supports stdin)")
    .option("-l, --lang <lang>", "Language (zh|en)")
    .option("-c, --channel <channel>", "Target channel")
    .option("-s, --style <styleId>", "Optional styleId for baseline-calibrated punctuation rules")
    .action(
      async (
        file: string | undefined,
        opts: { lang?: string; channel?: string; style?: string },
      ) => {
        await withEngine("clean", async ({ engine, json }) => {
          const text = readInputText(file, deps);
          const parsed = HumanizeRequestSchema.parse({
            text,
            lang: opts.lang,
            channel: opts.channel,
            styleId: opts.style,
          });
          const res = await engine.humanize(parsed);
          outputResult(json, res, res.cleaned.rawText);
        });
      },
    );

  // rt rewrite
  program
    .command("rewrite [file]")
    .description("Rewrite a draft into the target author voice while preserving facts")
    .requiredOption("-s, --style <styleId>", "Target style ID")
    .requiredOption("-c, --channel <channel>", "Target channel")
    .option("--verify", "Run online Blind Lineup check", false)
    .action(
      async (
        file: string | undefined,
        opts: { style: string; channel: string; verify?: boolean },
      ) => {
        await withEngine("rewrite", async ({ engine, json, progress }) => {
          const text = readInputText(file, deps);
          const parsed = PersonalizeRequestSchema.parse({
            text,
            styleId: opts.style,
            channel: opts.channel,
            verify: opts.verify,
          });
          const res = await engine.personalize(parsed, progress);
          outputResult(json, res, res.rewritten.rawText);
        });
      },
    );

  // rt write
  program
    .command("write <prompt>")
    .description("Generate channel-ready drafts from scratch in the target author voice")
    .requiredOption("-s, --style <styleId>", "Target style ID")
    .requiredOption(
      "-c, --channel <channels...>",
      "Target channels (x, newsletter, xiaohongshu, wechat, doc)",
    )
    .option("--mode <mode>", "interactive | instant", "instant")
    .option("--verify", "Run online Blind Lineup verification", false)
    .option("--force", "Skip interactive interview/angle prompts", false)
    .option("--angles", "Enable Angle Canvas to propose 2-3 editorial angles first", false)
    .option(
      "--drafts <n>",
      "Generate 1-3 candidate drafts per channel",
      (v) => Number.parseInt(v, 10),
      1,
    )
    .option("--prompt-template <name>", "Expand a saved prompt template before writing")
    .option("--attach <files...>", "Local text/code attachments for grounding")
    .option("--kind <kind>", "Short-post kind for X channel (original | quote | reply)")
    .option("--quoted-post <text>", "Quoted or target post text for X quote/reply generation")
    .action(
      async (
        promptText: string,
        opts: {
          style: string;
          channel: string[];
          mode: string;
          verify?: boolean;
          force?: boolean;
          angles?: boolean;
          drafts: number;
          promptTemplate?: string;
          attach?: string[];
          kind?: string;
          quotedPost?: string;
        },
      ) => {
        await withEngine("write", async ({ engine, json, progress }) => {
          const channels = parseChannels(opts.channel);
          const attachments: AttachmentInput[] = (opts.attach ?? []).map((p) => ({
            name: basename(p),
            mimeType: "text/plain",
            content: readFileSync(p, "utf8"),
          }));
          const req = GenerateRequestSchema.parse({
            prompt: promptText,
            styleId: opts.style,
            channels,
            mode: opts.mode,
            verify: opts.verify,
            force: opts.force,
            useAngles: opts.angles,
            numDrafts: opts.drafts,
            promptTemplate: opts.promptTemplate,
            attachments: attachments.length > 0 ? attachments : undefined,
            postKind: opts.kind,
            quotedPost: opts.quotedPost,
          });

          const res = await engine.generate(req, progress);
          if (res.status === "needs_input") {
            outputResult(
              json,
              res,
              [
                `Session ${res.sessionId} needs input:`,
                ...res.questions.map(
                  (q) =>
                    `- [${q.target}] (${q.id}) ${q.text}${q.suggestedAction ? ` [action: ${q.suggestedAction}]` : ""}`,
                ),
              ].join("\n"),
            );
            return;
          }

          if (res.status === "needs_angle") {
            outputResult(
              json,
              res,
              [
                `Session ${res.sessionId} generated Angle Canvas:`,
                ...res.angles.map((a) => `- (${a.id}) ${a.title}: ${a.angle}\n  Hook: ${a.hook}`),
              ].join("\n"),
            );
            return;
          }

          outputResult(
            json,
            res,
            res.drafts
              .map((d) => `=== ${d.channel.toUpperCase()} (${d.id}) ===\n${d.formatted.rawText}`)
              .join("\n\n"),
          );
        });
      },
    );

  // rt respond
  program
    .command("respond <sessionId>")
    .description("Submit answers or angle choice for a paused writing session")
    .option(
      "--answers <jsonOrFile>",
      "JSON array of {questionId, answer} or path to JSON file",
      "[]",
    )
    .option("--angle <angleId>", "Selected AngleOption ID from Angle Canvas")
    .option("--force", "Skip remaining questions and proceed directly to drafting", false)
    .action(
      async (sessionId: string, opts: { answers: string; angle?: string; force?: boolean }) => {
        await withEngine("respond", async ({ engine, json, progress }) => {
          let rawAnswersJson = opts.answers;
          if (!rawAnswersJson.trim().startsWith("[")) {
            rawAnswersJson = readFileSync(rawAnswersJson, "utf8");
          }
          const parsedAnswers: InterviewAnswer[] = z
            .array(InterviewAnswerSchema)
            .parse(JSON.parse(rawAnswersJson));
          const req = SessionRespondRequestSchema.parse({
            sessionId,
            answers: parsedAnswers,
            selectedAngleId: opts.angle,
            force: opts.force,
          });

          const res = await engine.respondSession(req, progress);
          if (res.status === "needs_input") {
            outputResult(
              json,
              res,
              res.questions.map((q) => `- [${q.target}] (${q.id}) ${q.text}`).join("\n"),
            );
            return;
          }
          if (res.status === "needs_angle") {
            outputResult(
              json,
              res,
              res.angles.map((a) => `- (${a.id}) ${a.title}: ${a.angle}`).join("\n"),
            );
            return;
          }
          outputResult(
            json,
            res,
            res.drafts
              .map((d) => `=== ${d.channel.toUpperCase()} (${d.id}) ===\n${d.formatted.rawText}`)
              .join("\n\n"),
          );
        });
      },
    );

  // rt refine
  program
    .command("refine <sessionId> <instruction>")
    .description("Refine an existing session draft with a targeted instruction (M3)")
    .option("-c, --channel <channel>", "Target channel to refine")
    .option("--draft <draftId>", "Specific draft ID to refine")
    .action(
      async (
        sessionId: string,
        instruction: string,
        opts: { channel?: string; draft?: string },
      ) => {
        await withEngine("refine", async ({ engine, json, progress }) => {
          const req = RefineRequestSchema.parse({
            sessionId,
            instruction,
            channel: opts.channel,
            draftId: opts.draft,
          });
          const refined = await engine.refineSession(req, progress);
          outputResult(json, refined, refined.formatted.rawText);
        });
      },
    );

  // rt session show
  const sessionCmd = program.command("session").description("Inspect writing sessions");
  sessionCmd
    .command("show <sessionId>")
    .description("Show session state, questions, angles, and produced drafts")
    .action(async (sessionId: string) => {
      await withEngine("session:show", async ({ store, json }) => {
        const session = store.requireSession(sessionId);
        const drafts = store.listDraftsBySession(sessionId);
        const payload = {
          id: session.id,
          styleId: session.styleId,
          mode: session.mode,
          state: session.state,
          interviewRound: session.interviewRound,
          questions: session.questionsJson ? JSON.parse(session.questionsJson) : [],
          angles: session.anglesJson ? JSON.parse(session.anglesJson) : [],
          selectedAngleId: session.selectedAngleId ?? null,
          refinementHistory: session.refinementHistoryJson
            ? JSON.parse(session.refinementHistoryJson)
            : [],
          drafts,
        };
        outputResult(
          json,
          payload,
          `Session ${session.id}: state=${session.state}, round=${session.interviewRound}, drafts=${drafts.length}`,
        );
      });
    });

  // rt rate
  program
    .command("rate [file]")
    .description(
      "Score any draft against a style using Blind Lineup, Rubric, stylometrics, anti-slop, and verbatim guard",
    )
    .requiredOption("-s, --style <styleId>", "Target style ID")
    .requiredOption("-c, --channel <channel>", "Channel")
    .option("--no-lineup", "Skip LLM Blind Lineup judge")
    .option("--rubric", "Include 4-dimension Rubric scoring", false)
    .action(
      async (
        file: string | undefined,
        opts: { style: string; channel: string; lineup: boolean; rubric?: boolean },
      ) => {
        await withEngine("rate", async ({ config, store, llm, json }) => {
          const text = readInputText(file, deps);
          const channel = ChannelSchema.parse(opts.channel);
          store.requireStyle(opts.style);
          const report = await evaluateDraftQuality({
            store,
            llm: opts.lineup || opts.rubric ? llm : undefined,
            config,
            styleId: opts.style,
            draftText: text,
            channel,
            runLineup: opts.lineup,
            runRubric: opts.rubric,
          });
          outputResult(
            json,
            report,
            [
              `Stylometric distance: ${report.stylometricDistance.toFixed(3)}`,
              `Slop hits: ${report.slopHits.length}${report.slopScore !== undefined ? ` (slopScore: ${report.slopScore.toFixed(1)}/100)` : ""}`,
              `Verbatim flagged: ${report.verbatim.flagged} (max=${report.verbatim.maxNgram}/${report.verbatim.threshold})`,
              report.lineup
                ? `Blind Lineup foolScore: ${report.lineup.foolScore.toFixed(3)} (distractors=${report.lineup.nDistractors}, shuffles=${report.lineup.shuffles})`
                : "Blind Lineup: skipped",
              report.rubric
                ? `Rubric overall: ${report.rubric.overall.toFixed(2)}/5 (${report.rubric.notes})`
                : undefined,
              ...report.warnings.map((w) => `WARN: ${w}`),
            ]
              .filter(Boolean)
              .join("\n"),
          );
        });
      },
    );

  // rt eval build / run / history
  const evalCmd = program.command("eval").description("Build, run, and inspect evaluations");

  evalCmd
    .command("build <styleId>")
    .description("Extract neutral MasterBriefs from held-out documents")
    .option("--max <n>", "Max held-out items", (v) => Number.parseInt(v, 10), 15)
    .action(async (styleId: string, opts: { max: number }) => {
      await withEngine("eval:build", async ({ engine, json }) => {
        const res = await engine.buildEvalDataset(styleId, opts.max);
        outputResult(
          json,
          res,
          `Built eval dataset ${res.datasetId} with ${res.items.length} held-out items.`,
        );
      });
    });

  evalCmd
    .command("run <styleId>")
    .description("Run back-translation evaluation on an eval dataset (default: latest)")
    .option("--baseline", "Compare against raw zero-shot prompt baseline", false)
    .option("--rubric", "Score each item with 6-dimension Rubric", false)
    .option("--dataset <datasetId>", "Run against a specific frozen eval dataset ID")
    .option("--concurrency <n>", "Max concurrent judge/eval calls", (v) => Number.parseInt(v, 10))
    .action(
      async (
        styleId: string,
        opts: { baseline?: boolean; rubric?: boolean; dataset?: string; concurrency?: number },
      ) => {
        await withEngine("eval:run", async ({ engine, json }) => {
          const report = await engine.runEval(styleId, {
            includeBaseline: opts.baseline,
            includeRubric: opts.rubric,
            datasetId: opts.dataset,
            concurrency: opts.concurrency,
          });
          outputResult(
            json,
            report,
            [
              `Eval Run ${report.runId} (model: ${report.modelId}):`,
              report.baselineAvgFoolScore !== undefined
                ? `  Baseline avg foolScore : ${report.baselineAvgFoolScore.toFixed(3)}`
                : undefined,
              `  realTalk avg foolScore : ${report.realTalkAvgFoolScore.toFixed(3)}`,
              report.avgRubricScore !== undefined
                ? `  Avg Rubric score       : ${report.avgRubricScore.toFixed(2)}/5`
                : undefined,
              `  Avg slop / 1k          : ${report.avgSlopPer1k.toFixed(2)}`,
              `  Avg stylometric dist   : ${report.avgStylometricDistance.toFixed(3)}`,
              `  Verbatim flagged count : ${report.verbatimFlaggedCount}`,
            ]
              .filter(Boolean)
              .join("\n"),
          );
        });
      },
    );

  evalCmd
    .command("sanity <styleId>")
    .description("Run A/A Blind Lineup sanity check using authentic held-out docs as drafts")
    .option("--samples <n>", "Number of held-out docs to test", (v) => Number.parseInt(v, 10), 5)
    .option("--shuffles <n>", "Shuffles per doc", (v) => Number.parseInt(v, 10))
    .option("--concurrency <n>", "Max concurrent judge calls", (v) => Number.parseInt(v, 10))
    .action(
      async (
        styleId: string,
        opts: { samples: number; shuffles?: number; concurrency?: number },
      ) => {
        await withEngine("eval:sanity", async ({ engine, json }) => {
          const res = await engine.runEvalSanityCheck(styleId, {
            samples: opts.samples,
            shuffles: opts.shuffles,
            concurrency: opts.concurrency,
          });
          outputResult(
            json,
            res,
            [
              `A/A Sanity Check (${res.styleId}, normalized=${res.normalized}, samples=${res.sampleCount}):`,
              `  avgRealDocFoolScore : ${res.avgRealDocFoolScore.toFixed(3)} (${res.passed ? "PASS >= 0.80" : "WARN < 0.80"})`,
              ...res.items.map(
                (i) =>
                  `  - ${i.sourceLabel}: fool=${i.foolScore?.toFixed(3) ?? "n/a"} len=${i.draftLength ?? "?"} distractors=[${(i.distractorLengths ?? []).join(",")}]`,
              ),
            ].join("\n"),
          );
        });
      },
    );

  evalCmd
    .command("history <styleId>")
    .description("Show historical eval run trends across model and profile versions (M4)")
    .action(async (styleId: string) => {
      await withEngine("eval:history", async ({ store, json }) => {
        const history = getEvalHistory(store, styleId);
        outputResult(
          json,
          { history },
          history.length === 0
            ? "No evaluation runs recorded yet."
            : history
                .map(
                  (h) =>
                    `${h.runId}\tmodel=${h.modelId}\tprof=v${h.profileVersion ?? "?"}\tfool=${h.realTalkAvgFoolScore.toFixed(3)}\tdist=${h.avgStylometricDistance.toFixed(3)}`,
                )
                .join("\n"),
        );
      });
    });

  evalCmd
    .command("short-post")
    .description("Run the committed short-post humanization benchmark suite (M2)")
    .option("--fixture <path>", "Path to short-post fixture JSON")
    .option("-s, --style <styleId>", "Evaluate an existing stored style against the fixture")
    .option("--baseline", "Compare against raw zero-shot short-post baseline", false)
    .option("--rubric", "Score each draft with 6-dimension Rubric", false)
    .option(
      "--seed <n>",
      "Fixed PRNG seed for Blind Lineup shuffles",
      (v) => Number.parseInt(v, 10),
      42,
    )
    .option("--max <n>", "Max eval items to run", (v) => Number.parseInt(v, 10))
    .option("--min-fool <n>", "Fail if realTalkAvgFoolScore drops below threshold", (v) =>
      Number.parseFloat(v),
    )
    .option("--max-slop <n>", "Fail if avgSlopPer1k exceeds threshold", (v) => Number.parseFloat(v))
    .option("--max-slop-score <n>", "Fail if avgSlopScore exceeds threshold", (v) =>
      Number.parseFloat(v),
    )
    .option("--allow-same-family", "Allow running even if critic/judge shares model family", false)
    .option(
      "--mock",
      "Use deterministic offline MockLlmClient for CI fixture regression checks",
      false,
    )
    .action(
      async (opts: {
        fixture?: string;
        style?: string;
        baseline?: boolean;
        rubric?: boolean;
        seed: number;
        max?: number;
        minFool?: number;
        maxSlop?: number;
        maxSlopScore?: number;
        allowSameFamily?: boolean;
        mock?: boolean;
      }) => {
        if (opts.mock) {
          const globalOpts = program.opts<{ dataDir?: string; json?: boolean }>();
          const jsonMode = Boolean(globalOpts.json);
          const baseDir = deps.cwd ?? process.cwd();
          const fixturePath = resolve(baseDir, opts.fixture ?? "evals/short-post/ci-fixture.json");
          if (!existsSync(fixturePath)) {
            throw new RealTalkError(
              "VALIDATION_ERROR",
              `Short-post fixture not found: ${fixturePath}`,
            );
          }
          const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as ShortPostFixture;
          const mockConfig = loadConfig({
            cwd: deps.cwd,
            env: { GEMINI_API_KEY: "ci-mock", OPENAI_API_KEY: "ci-mock" },
            cliOverrides: {
              dataDir: globalOpts.dataDir ?? "~/.realtalk",
              roles: {
                writer: { provider: "mock", model: "gemini-4-neon" },
                critic: { provider: "mock", model: "gpt-6.1-sol" },
                judge: { provider: "mock", model: "kimi-k3.1-pro" },
              },
            },
          });
          const mockLlm = new MockLlmClient({
            roleFamilies: {
              writer: { model: "gemini-4-neon", family: "google" },
              critic: { model: "gpt-6.1-sol", family: "openai" },
              judge: { model: "kimi-k3.1-pro", family: "moonshot" },
            },
            responder: ({ kind, system }) => {
              if (kind === "object" && system.includes("computational stylistician")) {
                return {
                  voice: {
                    formal_casual: 7,
                    technical_accessible: 5,
                    serious_playful: 5,
                    concise_elaborate: 3,
                    reserved_expressive: 6,
                  },
                  lexicon: { signature: [], preferred: ["ms", "float32"], avoid: [] },
                  templates: { hooks: [], transitions: [], closers: [], argumentMoves: [] },
                  styleGuideMarkdown: "# CI Short Builder Style",
                };
              }
              if (kind === "object" && system.includes("Writer agent")) {
                return {
                  rawText:
                    "Swapped HNSW for a plain float32 scan on 14k chunks and latency dropped from 42ms to 3ms.",
                };
              }
              if (kind === "object" && system.includes("EditorialCritic")) {
                return {
                  issues: [],
                  revisedDraft:
                    "Swapped HNSW for a plain float32 scan on 14k chunks and latency dropped from 42ms to 3ms.",
                };
              }
              if (kind === "object" && system.includes("forensic literary critic")) {
                return { pickedIndex: 99, reason: "indistinguishable builder voice" };
              }
              if (kind === "object" && system.includes("rubric evaluator")) {
                return {
                  voiceAuthenticity: 4.5,
                  argumentDepth: 4.5,
                  antiSlopCleanliness: 5.0,
                  channelFit: 4.5,
                  concreteSpecificity: 4.5,
                  openingHook: 4.0,
                  dimensionNotes: {},
                  topFixes: [],
                  notes: "Clean builder post.",
                };
              }
              return "Swapped HNSW for a float32 scan on 14k chunks.";
            },
          });
          const mockStore = new RealTalkStore(":memory:");
          const mockEngine = new RealTalkEngine(mockStore, mockLlm, mockConfig);
          try {
            const report = await mockEngine.runShortPostEval({
              fixture,
              styleId: opts.style,
              seed: opts.seed,
              maxItems: opts.max,
              includeBaseline: opts.baseline,
              includeRubric: opts.rubric,
              allowSameFamily: opts.allowSameFamily,
              minFoolScore: opts.minFool,
              maxAvgSlopPer1k: opts.maxSlop,
              maxAvgSlopScore: opts.maxSlopScore,
            });
            outputResult(
              jsonMode,
              report,
              `Short-Post CI Benchmark (${report.fixtureName} v${report.fixtureVersion}, seed=${report.seed}, items=${report.itemCount}): ${report.passed ? "PASS" : "FAIL"} | fool=${report.realTalkAvgFoolScore.toFixed(3)} slop/1k=${report.avgSlopPer1k.toFixed(2)} slopScore=${report.avgSlopScore.toFixed(2)} dist=${report.avgStylometricDistance.toFixed(3)}`,
            );
            if (!report.passed) deps.onExitCode?.(1);
          } finally {
            mockStore.close();
          }
          return;
        }
        await withEngine("eval:short-post", async ({ engine, json }) => {
          const baseDir = deps.cwd ?? process.cwd();
          const defaultPrivate = resolve(baseDir, "evals/short-post/private/v5-hydrated.json");
          const defaultCi = resolve(baseDir, "evals/short-post/ci-fixture.json");
          const fixturePath = opts.fixture
            ? resolve(baseDir, opts.fixture)
            : existsSync(defaultPrivate)
              ? defaultPrivate
              : defaultCi;
          if (!existsSync(fixturePath)) {
            throw new RealTalkError(
              "VALIDATION_ERROR",
              `Short-post fixture not found: ${fixturePath}`,
            );
          }
          const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as ShortPostFixture;
          const report = await engine.runShortPostEval({
            fixture,
            styleId: opts.style,
            seed: opts.seed,
            maxItems: opts.max,
            includeBaseline: opts.baseline,
            includeRubric: opts.rubric,
            allowSameFamily: opts.allowSameFamily,
            minFoolScore: opts.minFool,
            maxAvgSlopPer1k: opts.maxSlop,
            maxAvgSlopScore: opts.maxSlopScore,
          });
          outputResult(
            json,
            report,
            [
              `Short-Post Benchmark (${report.fixtureName} v${report.fixtureVersion}, style=${report.styleId}, seed=${report.seed}, items=${report.itemCount}):`,
              `  Status                 : ${report.passed ? "PASS" : "FAIL"}`,
              report.baselineAvgFoolScore !== undefined
                ? `  Baseline avg foolScore : ${report.baselineAvgFoolScore.toFixed(3)}`
                : undefined,
              `  realTalk avg foolScore : ${report.realTalkAvgFoolScore.toFixed(3)}`,
              report.avgRubricScore !== undefined
                ? `  Avg Rubric score       : ${report.avgRubricScore.toFixed(2)}/5`
                : undefined,
              `  Avg slop / 1k          : ${report.avgSlopPer1k.toFixed(2)} (hitRate=${(report.antiSlopHitRate * 100).toFixed(1)}%)`,
              `  Avg slopScore (0-100)  : ${report.avgSlopScore.toFixed(2)}`,
              `  Avg stylometric dist   : ${report.avgStylometricDistance.toFixed(3)}`,
              ...report.regressions.map((r) => `  REGRESSION: ${r}`),
            ]
              .filter(Boolean)
              .join("\n"),
          );
          if (!report.passed) {
            deps.onExitCode?.(1);
          }
        });
      },
    );

  evalCmd
    .command("multi-judge")
    .description("Run 3+ cross-family context-visible blind lineup evaluation (v7)")
    .requiredOption("--groups <path>", "Path to MultiJudgeLineupGroup[] JSON file")
    .requiredOption("--judges <path>", "Path to MultiJudgeBinding[] JSON file")
    .option(
      "--shuffles <n>",
      "Deterministic shuffles per lineup group",
      (v) => Number.parseInt(v, 10),
      3,
    )
    .option("--seed <n>", "Deterministic PRNG seed", (v) => Number.parseInt(v, 10), 42)
    .option("--log <path>", "JSONL file for trial logging and resume")
    .option("--baseline-log <path>", "Optional baseline trials JSONL for paired McNemar testing")
    .action(
      async (opts: {
        groups: string;
        judges: string;
        shuffles: number;
        seed: number;
        log?: string;
        baselineLog?: string;
      }) => {
        const globalOpts = program.opts<{ json?: boolean }>();
        const jsonMode = Boolean(globalOpts.json);
        const baseDir = deps.cwd ?? process.cwd();
        const groups = JSON.parse(
          readFileSync(resolve(baseDir, opts.groups), "utf8"),
        ) as MultiJudgeLineupGroup[];
        const judges = JSON.parse(
          readFileSync(resolve(baseDir, opts.judges), "utf8"),
        ) as MultiJudgeBinding[];
        let baselineTrials: MultiJudgeTrialRecord[] | undefined;
        if (opts.baselineLog && existsSync(resolve(baseDir, opts.baselineLog))) {
          baselineTrials = readFileSync(resolve(baseDir, opts.baselineLog), "utf8")
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .map((l) => JSON.parse(l) as MultiJudgeTrialRecord);
        }
        const runner = new MultiJudgeRunner({
          judges,
          groups,
          shuffles: opts.shuffles,
          seed: opts.seed,
          logPath: opts.log ? resolve(baseDir, opts.log) : undefined,
          env: deps.env,
          onProgress: (msg) => {
            if (!jsonMode) writeErr(`[realtalk] ${msg}\n`);
          },
        });
        const { report } = await runner.run({ baselineTrials });
        outputResult(
          jsonMode,
          report,
          [
            `Multi-Judge Blind Lineup (${report.evalMode}, judges=${report.judgeCount}):`,
            `  Status              : ${report.complete ? "COMPLETE" : "INCOMPLETE"} (${report.completedTrials}/${report.expectedTrials}, families=${report.validFamilyCount})`,
            `  Macro Avg foolScore : ${report.macroAvgFoolScore.toFixed(4)}`,
            `  Worst Judge         : ${report.worstJudgeId} (${report.worstJudgeFoolScore.toFixed(4)})`,
            `  Majority foolScore  : ${report.majorityFoolScore.toFixed(4)}`,
            report.sanityControlMacroCatchRate !== undefined
              ? `  Sanity Catch Rate   : ${(report.sanityControlMacroCatchRate * 100).toFixed(1)}%`
              : undefined,
            ...report.judges.map(
              (j) =>
                `  - ${j.judgeId} (${j.family}): fool=${j.overall.foolScore.toFixed(4)} [CI ${j.overall.foolScoreCI95.lower.toFixed(3)}..${j.overall.foolScoreCI95.upper.toFixed(3)}] orig=${j.byKind.original?.foolScore?.toFixed(3) ?? "n/a"} quote=${j.byKind.quote?.foolScore?.toFixed(3) ?? "n/a"} reply=${j.byKind.reply?.foolScore?.toFixed(3) ?? "n/a"}${j.overall.mcnemarPValue !== undefined ? ` p=${j.overall.mcnemarPValue}` : ""}`,
            ),
          ]
            .filter(Boolean)
            .join("\n"),
        );
        if (!report.complete) {
          deps.onExitCode?.(1);
        }
      },
    );

  evalCmd
    .command("paired-decision")
    .description(
      "Pooled paired decision between two multi-judge trial logs on the same lineups (v7 iteration rule)",
    )
    .requiredOption("--treatment <path>", "Treatment arm trials JSONL")
    .requiredOption("--reference <path>", "Reference arm trials JSONL")
    .option("--alpha <n>", "Significance level", (v) => Number.parseFloat(v), 0.05)
    .option(
      "--bootstraps <n>",
      "Base-level cluster bootstrap resamples",
      (v) => Number.parseInt(v, 10),
      2000,
    )
    .option("--seed <n>", "Deterministic bootstrap seed", (v) => Number.parseInt(v, 10), 20261212)
    .option("--out <path>", "Optional JSON output path")
    .action(
      async (opts: {
        treatment: string;
        reference: string;
        alpha: number;
        bootstraps: number;
        seed: number;
        out?: string;
      }) => {
        const globalOpts = program.opts<{ json?: boolean }>();
        const jsonMode = Boolean(globalOpts.json);
        const baseDir = deps.cwd ?? process.cwd();
        const readTrials = (relativePath: string): MultiJudgeTrialRecord[] =>
          readFileSync(resolve(baseDir, relativePath), "utf8")
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => JSON.parse(line) as MultiJudgeTrialRecord);
        const decision = computePooledPairedDecision({
          treatmentTrials: readTrials(opts.treatment),
          referenceTrials: readTrials(opts.reference),
          alpha: opts.alpha,
          bootstraps: opts.bootstraps,
          seed: opts.seed,
        });
        if (opts.out) {
          writeFileSync(
            resolve(baseDir, opts.out),
            `${JSON.stringify(decision, null, 2)}\n`,
            "utf8",
          );
        }
        outputResult(jsonMode, decision, formatPooledPairedDecision(decision));
      },
    );

  // rt reply (M4 replywright thin wrapper — strictly approval-gated, zero auto-post)
  program
    .command("reply [postFile]")
    .description(
      "Draft an approval-gated X reply (15-45 words) via Writer -> Cross-Family Critic (no auto-post)",
    )
    .requiredOption("-s, --style <styleId>", "Target style ID")
    .option("--post <text>", "Source X post text (or pass file / stdin)")
    .option("--author <handle>", "Source post author handle (e.g. @karpathy)")
    .option("--angle <hint>", "Optional reply angle or concrete point to make")
    .option("--watch <context>", "Optional watch-list / builder context note")
    .option(
      "--verify",
      "Run Blind Lineup + Rubric verification (requires cross-family judge)",
      false,
    )
    .option(
      "--allow-same-family",
      "Allow running without distinct cross-family critic/judge",
      false,
    )
    .action(
      async (
        postFile: string | undefined,
        opts: {
          style: string;
          post?: string;
          author?: string;
          angle?: string;
          watch?: string;
          verify?: boolean;
          allowSameFamily?: boolean;
        },
      ) => {
        await withEngine("reply", async ({ engine, json }) => {
          const sourcePost = opts.post ?? readInputText(postFile, deps);
          if (!sourcePost.trim()) {
            throw new RealTalkError(
              "VALIDATION_ERROR",
              "Provide source post via --post, file path, or stdin.",
            );
          }
          const res = await engine.draftReply({
            sourcePost,
            sourceAuthor: opts.author,
            styleId: opts.style,
            angleHint: opts.angle,
            watchContext: opts.watch,
            verify: opts.verify,
            allowSameFamily: opts.allowSameFamily,
          });
          outputResult(
            json,
            res,
            [
              `[APPROVAL REQUIRED | autoPosted=false | status=${res.status}] Draft ${res.draftId} (${res.wordCount} words, critic=${res.criticStatus} rounds=${res.criticRounds})`,
              `---`,
              res.replyText,
              `---`,
              res.remainingIssues.length > 0
                ? `Remaining issues: ${res.remainingIssues.join("; ")}`
                : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
          );
        });
      },
    );

  // rt learn record / improve / approve (M4)
  const learnCmd = program
    .command("learn")
    .description("Double-point observation diff learning loop (M4)");

  learnCmd
    .command("record [finalFile]")
    .description("Record final published human edit against an AI draft or original file")
    .option("--draft <draftId>", "Draft ID produced by realTalk")
    .option("-s, --style <styleId>", "Style ID (when not using --draft)")
    .option("-c, --channel <channel>", "Channel (when not using --draft)")
    .option("--original <file>", "Original draft file (when not using --draft)")
    .action(
      async (
        finalFile: string | undefined,
        opts: { draft?: string; style?: string; channel?: string; original?: string },
      ) => {
        await withEngine("learn:record", async ({ store, json }) => {
          const finalText = readInputText(finalFile, deps);
          const originalText = opts.original ? readFileSync(opts.original, "utf8") : undefined;
          const channel = opts.channel ? ChannelSchema.parse(opts.channel) : undefined;
          const obs = recordObservation(store, {
            draftId: opts.draft,
            styleId: opts.style,
            channel,
            originalText,
            finalText,
          });
          outputResult(
            json,
            obs,
            `Recorded observation ${obs.id} for "${obs.styleId}" (${obs.channel}/${obs.lang})`,
          );
        });
      },
    );

  learnCmd
    .command("improve <styleId>")
    .description(
      "Distill P0/P1/P2 style rules from unprocessed observations into a new profile version",
    )
    .option("--auto-approve", "Automatically activate P1/P2 rules as well as P0", false)
    .action(async (styleId: string, opts: { autoApprove?: boolean }) => {
      await withEngine("learn:improve", async ({ store, llm, json }) => {
        const res = await improveStyleFromObservations({
          store,
          llm,
          styleId,
          autoApprove: opts.autoApprove,
        });
        outputResult(
          json,
          res,
          `Updated "${styleId}" to v${res.profile.version} with ${res.newRules.length} new learned rule(s) from ${res.processedObservationIds.length} observation(s).`,
        );
      });
    });

  learnCmd
    .command("approve <styleId> <ruleId>")
    .description("Approve or reject a pending P1/P2 learned rule")
    .option("--reject", "Reject rule instead of approving", false)
    .action(async (styleId: string, ruleId: string, opts: { reject?: boolean }) => {
      await withEngine("learn:approve", async ({ store, json }) => {
        const updated = setLearnedRuleStatus({
          store,
          styleId,
          ruleId,
          status: opts.reject ? "rejected" : "active",
        });
        outputResult(
          json,
          updated,
          `Rule "${ruleId}" marked ${opts.reject ? "rejected" : "active"} (profile v${updated.version}).`,
        );
      });
    });

  // rt optimize (M4 Ax compiler)
  program
    .command("optimize <styleId>")
    .description(
      "Compile & optimize Writer/Critic prompts for the active model via @ax-llm/ax (M4)",
    )
    .option("--optimizer <kind>", "gepa | mipro", "gepa")
    .option("--agents <list>", "Comma-separated agents (writer,critic)", "writer,critic")
    .option("--max <n>", "Max eval examples during compilation", (v) => Number.parseInt(v, 10), 6)
    .action(async (styleId: string, opts: { optimizer: string; agents: string; max: number }) => {
      await withEngine("optimize", async ({ config, store, llm, json }) => {
        const optimizer = z.enum(["mipro", "gepa"]).parse(opts.optimizer);
        const targetAgents = z
          .array(z.enum(["writer", "critic"]))
          .min(1)
          .parse(
            opts.agents
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          );

        const res = await optimizeStyleAgents({
          store,
          llm,
          config,
          styleId,
          optimizer,
          targetAgents,
          maxExamples: opts.max,
        });
        outputResult(
          json,
          res,
          res.artifacts
            .map(
              (a) =>
                `Compiled ${a.agentName} (${a.modelId}/${a.optimizer}): baseline=${a.baselineScore.toFixed(3)} -> compiled=${a.compiledScore.toFixed(3)}`,
            )
            .join("\n"),
        );
      });
    });

  // rt antislop mine (M5)
  const antislopCmd = program.command("antislop").description("Anti-slop rule tools");
  antislopCmd
    .command("mine")
    .description("Mine over-represented LLM n-grams compared against human reference corpus (M5)")
    .requiredOption("--ref <dir>", "Directory of human reference .md/.txt prose")
    .option("-l, --lang <lang>", "Target language (zh|en)", "zh")
    .option("--out <file>", "Write candidate AntiSlopRule JSON to file")
    .action(async (opts: { ref: string; lang: string; out?: string }) => {
      await withEngine("antislop:mine", async ({ config, llm, json }) => {
        const lang = LangSchema.parse(opts.lang);
        const { readdirSync } = await import("node:fs");
        const refFiles = readdirSync(opts.ref)
          .filter((f) => f.endsWith(".md") || f.endsWith(".txt"))
          .map((f) => readFileSync(join(opts.ref, f), "utf8"));

        const res = await mineAntiSlopRules({
          llm,
          referenceDocs: refFiles,
          lang,
          whitelistTerms: config.antislop?.whitelistTerms,
        });

        if (opts.out) {
          mkdirSync(dirname(opts.out), { recursive: true });
          writeFileSync(opts.out, JSON.stringify(res.candidates, null, 2), "utf8");
        }

        outputResult(
          json,
          res,
          `Mined ${res.candidates.length} candidate slop rule(s) across ${res.llmSampleCount} LLM samples vs ${res.referenceDocCount} human refs.`,
        );
      });
    });

  // rt export preferences (M5)
  const exportCmd = program.command("export").description("Export open-source training datasets");
  exportCmd
    .command("preferences <styleId>")
    .description("Export DPO/ORPO/TRL {prompt, chosen, rejected} JSONL pairs (M5)")
    .option("--out <file>", "Output JSONL path")
    .action(async (styleId: string, opts: { out?: string }) => {
      await withEngine("export:preferences", async ({ store, json }) => {
        const res = exportPreferencesJsonl(store, {
          styleId,
          outPath: opts.out,
        });
        outputResult(
          json,
          res,
          opts.out ? `Exported ${res.count} preference pairs to ${opts.out}` : res.jsonl.trimEnd(),
        );
      });
    });

  // rt ui (M5 local loopback studio)
  program
    .command("ui")
    .description("Launch local loopback (127.0.0.1) editorial studio dashboard")
    .option("--port <n>", "Local port", (v) => Number.parseInt(v, 10), 4173)
    .action(async (opts: { port: number }) => {
      const globalOpts = program.opts<{ config?: string; dataDir?: string; json?: boolean }>();
      const { store } = resolveRuntime(globalOpts, deps, "ui");
      const handle = await startLocalUiServer({ store, port: opts.port });
      writeOut(`realTalk Local Studio running at ${handle.url} (Ctrl+C to stop)\n`);
      await new Promise<void>((resolve) => {
        const shutdown = () => {
          void handle.close().finally(() => {
            store.close();
            resolve();
          });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
    });

  return program;
}

export async function runCli(argv: string[], deps: CliRuntimeDeps = {}): Promise<number> {
  const writeErr = deps.stderr ?? ((s: string) => process.stderr.write(s));
  let exitCode = 0;
  const program = createCliProgram({
    ...deps,
    onExitCode: (code) => {
      exitCode = code;
    },
  });
  program.exitOverride();

  try {
    await program.parseAsync(argv);
    return exitCode;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "exitCode" in error &&
      (error as { exitCode: number }).exitCode === 0
    ) {
      return 0;
    }

    const payload =
      error instanceof RealTalkError
        ? error.toPayload()
        : {
            code: "VALIDATION_ERROR" as const,
            message: error instanceof Error ? error.message : String(error),
          };

    writeErr(`${JSON.stringify(payload)}\n`);
    return 1;
  }
}
