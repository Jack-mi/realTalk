import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type AttachmentInput,
  type Channel,
  ChannelSchema,
  checkConfigHealth,
  GenerateRequestSchema,
  HumanizeRequestSchema,
  type InterviewAnswer,
  InterviewAnswerSchema,
  type Lang,
  LangSchema,
  type LlmClient,
  loadConfig,
  PersonalizeRequestSchema,
  type RealTalkConfig,
  RealTalkError,
  type SampleSource,
  SessionRespondRequestSchema,
} from "@realtalk/core";
import {
  evaluateDraftQuality,
  HttpLlmClient,
  ingestSamples,
  RealTalkEngine,
  RealTalkStore,
  SqliteRetrievalService,
} from "@realtalk/engine";
import { Command } from "commander";
import { z } from "zod";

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
): { config: RealTalkConfig; store: RealTalkStore; llm: LlmClient; engine: RealTalkEngine } {
  const config = loadConfig({
    cwd: deps.cwd,
    env: deps.env,
    configPath: globalOpts.config,
    cliOverrides: globalOpts.dataDir ? { dataDir: globalOpts.dataDir } : undefined,
  });
  const dbPath = join(config.dataDir, "realtalk.db");
  const store = new RealTalkStore(dbPath);
  const llm = deps.llm ?? new HttpLlmClient(config, { env: deps.env });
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
    const { config, store, llm, engine } = resolveRuntime(globalOpts, deps);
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
        supportedChannels: ["x", "newsletter", "xiaohongshu", "wechat"],
        supportedLanguages: ["zh", "en"],
      };
      outputResult(
        jsonMode,
        payload,
        [
          `Status: ${health.ok ? "OK" : "ERROR"}`,
          `Data dir: ${health.dataDir}`,
          `Writer: ${health.roles.writer.provider}/${health.roles.writer.model} (${health.roles.writer.resolvedFamily})`,
          `Judge: ${health.roles.judge.provider}/${health.roles.judge.model} (${health.roles.judge.resolvedFamily}) [cross-family: ${health.judgeCrossFamily}]`,
          ...health.warnings.map((w) => `WARN: ${w}`),
          ...health.errors.map((e) => `ERROR: ${e}`),
        ].join("\n"),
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
    .action(async (name: string, opts: { id?: string; self?: boolean }) => {
      await withEngine(async ({ store, json }) => {
        const created = store.createStyle({ id: opts.id, name, isSelf: opts.self });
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
    .action(async () => {
      await withEngine(async ({ store, json }) => {
        const list = store.listStyles().map((s) => {
          const docs = store.listDocuments(s.id);
          const profile = store.getActiveProfile(s.id);
          return {
            id: s.id,
            name: s.name,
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
      await withEngine(async ({ store, json }) => {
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
              ? `Profile v${profile.version} (confidence: ${profile.provenance.confidence}, model: ${profile.provenance.extractorModel})`
              : "Profile: not synthesized yet (run `rt style build <id>`)",
          ].join("\n"),
        );
      });
    });

  styleCmd
    .command("add <styleId>")
    .description("Ingest corpus samples from files/directories, URLs, or RSS feeds")
    .option("-f, --file <paths...>", "Files or directories (.md, .txt, .html)")
    .option("-u, --url <urls...>", "Public article URLs (SSRF-guarded)")
    .option("--rss <feedUrl>", "RSS/Atom feed URL")
    .option("--limit <n>", "Max RSS items to ingest", (v) => Number.parseInt(v, 10))
    .option("-c, --channel <channel>", "Channel tag (x, newsletter, xiaohongshu, wechat)")
    .action(
      async (
        styleId: string,
        opts: {
          file?: string[];
          url?: string[];
          rss?: string;
          limit?: number;
          channel?: string;
        },
      ) => {
        await withEngine(async ({ config, store, json }) => {
          const channel = opts.channel ? ChannelSchema.parse(opts.channel) : undefined;
          const sources: SampleSource[] = [];
          for (const p of opts.file ?? []) sources.push({ kind: "file", path: p, channel });
          for (const u of opts.url ?? []) sources.push({ kind: "url", url: u, channel });
          if (opts.rss) {
            sources.push({ kind: "rss", feedUrl: opts.rss, limit: opts.limit, channel });
          }
          if (sources.length === 0) {
            throw new RealTalkError(
              "VALIDATION_ERROR",
              "Specify at least one --file, --url, or --rss input source",
            );
          }
          const report = await ingestSamples(store, styleId, sources, {
            footerPatterns: config.corpus?.footerPatterns,
          });
          outputResult(
            json,
            report,
            `Ingested into "${report.styleId}": added=${report.added}, heldOut=${report.heldOutCount}, duplicates=${report.skippedDuplicates}, unreadable=${report.skippedUnreadable}`,
          );
        });
      },
    );

  styleCmd
    .command("build <styleId>")
    .description("Synthesize or refresh the active StyleProfile from training corpus")
    .action(async (styleId: string) => {
      await withEngine(async ({ engine, json }) => {
        const profile = await engine.synthesizeProfile(styleId);
        outputResult(
          json,
          profile,
          `Built profile v${profile.version} for "${profile.id}" (confidence=${profile.provenance.confidence}, docs=${profile.provenance.corpusDocs})`,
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
        await withEngine(async ({ store, json }) => {
          const retrieval = new SqliteRetrievalService(store);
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
        await withEngine(async ({ engine, json }) => {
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
        await withEngine(async ({ engine, json, progress }) => {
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
      "Target channels (x, newsletter, xiaohongshu, wechat)",
    )
    .option("--mode <mode>", "interactive | instant", "instant")
    .option("--verify", "Run online Blind Lineup verification", false)
    .option("--force", "Skip interactive interview questions", false)
    .option("--attach <files...>", "Local text/code attachments for grounding")
    .action(
      async (
        promptText: string,
        opts: {
          style: string;
          channel: string[];
          mode: string;
          verify?: boolean;
          force?: boolean;
          attach?: string[];
        },
      ) => {
        await withEngine(async ({ engine, json, progress }) => {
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
            attachments: attachments.length > 0 ? attachments : undefined,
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
    .description("Submit answers for a needs_input writing session")
    .option(
      "--answers <jsonOrFile>",
      "JSON array of {questionId, answer} or path to JSON file",
      "[]",
    )
    .option("--force", "Skip remaining questions and proceed directly to drafting", false)
    .action(async (sessionId: string, opts: { answers: string; force?: boolean }) => {
      await withEngine(async ({ engine, json, progress }) => {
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
        outputResult(
          json,
          res,
          res.drafts
            .map((d) => `=== ${d.channel.toUpperCase()} (${d.id}) ===\n${d.formatted.rawText}`)
            .join("\n\n"),
        );
      });
    });

  // rt session show
  const sessionCmd = program.command("session").description("Inspect writing sessions");
  sessionCmd
    .command("show <sessionId>")
    .description("Show session state, questions, and produced drafts")
    .action(async (sessionId: string) => {
      await withEngine(async ({ store, json }) => {
        const session = store.requireSession(sessionId);
        const drafts = store.listDraftsBySession(sessionId);
        const payload = {
          id: session.id,
          styleId: session.styleId,
          mode: session.mode,
          state: session.state,
          interviewRound: session.interviewRound,
          questions: session.questionsJson ? JSON.parse(session.questionsJson) : [],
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
      "Score any draft against a style using Blind Lineup, stylometrics, anti-slop, and verbatim guard",
    )
    .requiredOption("-s, --style <styleId>", "Target style ID")
    .requiredOption("-c, --channel <channel>", "Channel")
    .option("--no-lineup", "Skip LLM Blind Lineup judge")
    .action(
      async (
        file: string | undefined,
        opts: { style: string; channel: string; lineup: boolean },
      ) => {
        await withEngine(async ({ config, store, llm, json }) => {
          const text = readInputText(file, deps);
          const channel = ChannelSchema.parse(opts.channel);
          store.requireStyle(opts.style);
          const report = await evaluateDraftQuality({
            store,
            llm: opts.lineup ? llm : undefined,
            config,
            styleId: opts.style,
            draftText: text,
            channel,
            runLineup: opts.lineup,
          });
          outputResult(
            json,
            report,
            [
              `Stylometric distance: ${report.stylometricDistance.toFixed(3)}`,
              `Slop hits: ${report.slopHits.length}`,
              `Verbatim flagged: ${report.verbatim.flagged} (max=${report.verbatim.maxNgram}/${report.verbatim.threshold})`,
              report.lineup
                ? `Blind Lineup foolScore: ${report.lineup.foolScore.toFixed(3)} (distractors=${report.lineup.nDistractors}, shuffles=${report.lineup.shuffles})`
                : "Blind Lineup: skipped",
              ...report.warnings.map((w) => `WARN: ${w}`),
            ].join("\n"),
          );
        });
      },
    );

  // rt eval build / run
  const evalCmd = program
    .command("eval")
    .description("Build and run back-translation evaluation sets");

  evalCmd
    .command("build <styleId>")
    .description("Extract neutral MasterBriefs from held-out documents")
    .option("--max <n>", "Max held-out items", (v) => Number.parseInt(v, 10), 15)
    .action(async (styleId: string, opts: { max: number }) => {
      await withEngine(async ({ engine, json }) => {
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
    .description("Run back-translation evaluation on the latest eval dataset")
    .option("--baseline", "Compare against raw zero-shot prompt baseline", false)
    .action(async (styleId: string, opts: { baseline?: boolean }) => {
      await withEngine(async ({ engine, json }) => {
        const report = await engine.runEval(styleId, { includeBaseline: opts.baseline });
        outputResult(
          json,
          report,
          [
            `Eval Run ${report.runId} (model: ${report.modelId}):`,
            report.baselineAvgFoolScore !== undefined
              ? `  Baseline avg foolScore : ${report.baselineAvgFoolScore.toFixed(3)}`
              : undefined,
            `  realTalk avg foolScore : ${report.realTalkAvgFoolScore.toFixed(3)}`,
            `  Avg slop / 1k          : ${report.avgSlopPer1k.toFixed(2)}`,
            `  Avg stylometric dist   : ${report.avgStylometricDistance.toFixed(3)}`,
            `  Verbatim flagged count : ${report.verbatimFlaggedCount}`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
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
    // Commander --help / --version throws CommanderError with exitCode 0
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
