import {
  AxBootstrapFewShot,
  type AxChatRequest,
  type AxChatResponse,
  AxGEPA,
  AxGen,
  AxMockAIService,
  type AxTypedExample,
} from "@ax-llm/ax";
import {
  type Channel,
  type CompiledArtifact,
  type EvalDatasetItem,
  type LlmClient,
  type RealTalkConfig,
  RealTalkError,
  type RetrievedExemplar,
  resolveEffectiveRoles,
  scanAntiSlop,
} from "@realtalk/core";
import {
  buildBackTranslationEvalDataset,
  getExemplarCountForConfidence,
  getOrBuildProfile,
  type RealTalkStore,
  SqliteBlindLineupJudge,
  SqliteRetrievalService,
} from "@realtalk/engine";

function extractChatMessages(req: Readonly<AxChatRequest<unknown>>): {
  system: string;
  prompt: string;
} {
  const sysParts: string[] = [];
  const userParts: string[] = [];

  for (const msg of req.chatPrompt ?? []) {
    const role = msg.role;
    const rawContent = "content" in msg ? msg.content : "";
    const text =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) =>
                typeof part === "object" && part !== null && "text" in part
                  ? String((part as { text?: unknown }).text ?? "")
                  : "",
              )
              .join("\n")
          : "";

    if (role === "system") {
      sysParts.push(text);
    } else {
      userParts.push(`[${role}]\n${text}`);
    }
  }

  return {
    system: sysParts.join("\n\n") || "You are an expert AI writing assistant.",
    prompt: userParts.join("\n\n"),
  };
}

export function createAxBridgeService(
  llm: LlmClient,
  role: "writer" | "critic" | "fast" = "writer",
): AxMockAIService<string> {
  return new AxMockAIService<string>({
    name: `realtalk-${role}-bridge`,
    id: `realtalk-${role}`,
    chatResponse: async (req: Readonly<AxChatRequest<unknown>>): Promise<AxChatResponse> => {
      const { system, prompt } = extractChatMessages(req);
      const res = await llm.generateText({
        role,
        system,
        prompt,
        temperature: 0.4,
      });
      return {
        results: [
          {
            index: 0,
            content: res.text,
            finishReason: "stop",
          },
        ],
        modelUsage: {
          ai: "realtalk",
          model: res.model,
          tokens: {
            promptTokens: res.usage.input,
            completionTokens: res.usage.output,
            totalTokens: res.usage.input + res.usage.output,
          },
        },
      };
    },
  });
}

export interface OptimizeStyleOptions {
  store: RealTalkStore;
  llm: LlmClient;
  config: RealTalkConfig;
  styleId: string;
  optimizer?: "mipro" | "gepa";
  targetAgents?: Array<"writer" | "critic">;
  maxExamples?: number;
}

export interface OptimizeStyleResult {
  styleId: string;
  modelId: string;
  optimizer: "mipro" | "gepa";
  artifacts: CompiledArtifact[];
}

export async function optimizeStyleAgents(
  options: OptimizeStyleOptions,
): Promise<OptimizeStyleResult> {
  const { store, llm, config, styleId } = options;
  store.requireStyle(styleId);
  const optimizerKind = options.optimizer ?? "gepa";
  const targetAgents = options.targetAgents ?? ["writer", "critic"];
  const profile = await getOrBuildProfile(store, llm, styleId);
  const roles = resolveEffectiveRoles(config);
  const modelId = roles.writer.model;

  let dataset = store.getLatestEvalDataset(styleId);
  if (!dataset || dataset.items.length === 0) {
    const built = await buildBackTranslationEvalDataset({
      store,
      llm,
      styleId,
      maxItems: options.maxExamples ?? 6,
    });
    dataset = { id: built.datasetId, items: built.items };
  }

  if (dataset.items.length < 2) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `Need at least 2 eval dataset items to optimize "${styleId}" (got ${dataset.items.length})`,
    );
  }

  // 1. Pre-cache retrieval exemplars for each eval item (zero duplicate retrieval during compilation)
  const retrieval = new SqliteRetrievalService(store, { llm, config });
  const exemplarLimit = getExemplarCountForConfidence(profile.provenance.confidence);
  const cachedItems = new Map<string, { item: EvalDatasetItem; exemplars: RetrievedExemplar[] }>();

  for (const item of dataset.items.slice(0, options.maxExamples ?? 8)) {
    const exemplars = await retrieval.search({
      styleId,
      query: `${item.brief.thesis} ${item.brief.keyEvidence.join(" ")}`,
      lang: item.lang,
      channel: item.channel,
      limit: exemplarLimit,
    });
    cachedItems.set(item.id, { item, exemplars });
  }

  const judge = new SqliteBlindLineupJudge(store, llm, config);

  const scoreDraftProxy = async (params: {
    draftText: string;
    item: EvalDatasetItem;
    shuffles: number;
  }): Promise<number> => {
    const slopHits = scanAntiSlop({
      text: params.draftText,
      lang: params.item.lang,
      channel: params.item.channel,
      profile,
      whitelistTerms: config.antislop?.whitelistTerms,
    });
    const blockCount = slopHits.filter((h) => h.severity === "block").length;
    const antiSlopScore = Math.max(0, 1 - blockCount * 0.25);

    const lineup = await judge.evaluate({
      draftText: params.draftText,
      styleId,
      lang: params.item.lang,
      channel: params.item.channel,
      excludeDocumentIds: [params.item.sourceDocumentId],
      shuffles: params.shuffles,
    });

    const foolScore = lineup.report?.foolScore ?? 0.5;
    return 0.65 * foolScore + 0.35 * antiSlopScore;
  };

  const artifacts: CompiledArtifact[] = [];

  for (const agentName of targetAgents) {
    const agentRole: "writer" | "critic" = agentName === "critic" ? "critic" : "writer";
    const agentModelId = agentName === "critic" ? roles.critic.model : roles.writer.model;
    const studentAI = createAxBridgeService(llm, agentRole);
    const teacherAI = createAxBridgeService(llm, agentRole);
    type AgentIn = {
      itemId: string;
      brief: string;
      styleGuide: string;
      channel: Channel;
      exemplars: string;
      draft?: string;
    };
    type AgentOut = { draftText: string };

    const sig =
      agentName === "writer"
        ? "itemId:string, brief:string, styleGuide:string, channel:string, exemplars:string -> draftText:string"
        : "itemId:string, brief:string, styleGuide:string, channel:string, exemplars:string, draft:string -> draftText:string";

    const program = new AxGen<AgentIn, AgentOut>(sig, {
      description:
        agentName === "writer"
          ? `Draft a post in ${profile.author.name}'s voice matching the style guide and exemplars.`
          : `Critique and revise the draft to remove AI slop while preserving ${profile.author.name}'s voice.`,
    });

    const examples: AxTypedExample<AgentIn & AgentOut>[] = [...cachedItems.values()].map(
      ({ item, exemplars }) => ({
        itemId: item.id,
        brief: JSON.stringify(item.brief),
        styleGuide: profile.styleGuideMarkdown.slice(0, 600),
        channel: item.channel,
        exemplars: exemplars.map((e) => `[${e.sourceLabel}] ${e.text.slice(0, 300)}`).join("\n"),
        ...(agentName === "critic" ? { draft: item.realText.slice(0, 600) } : {}),
        draftText: item.realText.slice(0, 800),
      }),
    );

    const evalSetScore = async (shuffles: number): Promise<number> => {
      let total = 0;
      let count = 0;
      for (const ex of examples.slice(0, 3)) {
        const entry = cachedItems.get(ex.itemId);
        if (!entry) continue;
        const out = await program.forward(studentAI, ex);
        total += await scoreDraftProxy({
          draftText: out.draftText ?? "",
          item: entry.item,
          shuffles,
        });
        count += 1;
      }
      return count === 0 ? 0 : total / count;
    };

    const baselineScore = await evalSetScore(config.eval.lineupShuffles);

    const metricFn = async (args: {
      prediction: unknown;
      example: Record<string, unknown>;
    }): Promise<number> => {
      const pred = args.prediction as { draftText?: string } | undefined;
      const draftText = typeof pred?.draftText === "string" ? pred.draftText : "";
      const itemId = String(args.example.itemId ?? "");
      const entry = cachedItems.get(itemId);
      if (!entry || !draftText.trim()) return 0;
      return scoreDraftProxy({ draftText, item: entry.item, shuffles: 1 });
    };

    let compiledInstruction = program.getSignature().getDescription() ?? "";
    let compiledDemos: CompiledArtifact["demos"] = [];

    if (optimizerKind === "gepa") {
      const gepa = new AxGEPA({
        studentAI,
        teacherAI,
        numTrials: 2,
        minibatch: false,
        earlyStoppingTrials: 1,
        sampleCount: Math.min(2, examples.length),
      });
      const result = await gepa.compile(program, examples, metricFn, {
        maxIterations: 2,
        maxMetricCalls: 24,
      });
      if (result.optimizedProgram) {
        program.applyOptimization(result.optimizedProgram);
        const compTexts = Object.values(result.optimizedProgram.componentMap ?? {}).filter(Boolean);
        compiledInstruction =
          compTexts.join("\n") || program.getSignature().getDescription() || compiledInstruction;
        compiledDemos = (result.optimizedProgram.demos ?? []).map((d) => ({
          input: (d.traces?.[0]?.input ?? {}) as Record<string, unknown>,
          output: (d.traces?.[0]?.output ?? {}) as Record<string, unknown>,
        }));
      }
    } else {
      const bootstrap = new AxBootstrapFewShot({
        studentAI,
        teacherAI,
        options: {
          maxRounds: 2,
          maxDemos: 3,
          batchSize: Math.min(2, examples.length),
          earlyStoppingPatience: 1,
        },
      });
      const result = await bootstrap.compile(program, examples, metricFn);
      if (result.optimizedProgram) {
        program.applyOptimization(result.optimizedProgram);
        const compTexts = Object.values(result.optimizedProgram.componentMap ?? {}).filter(Boolean);
        compiledInstruction =
          compTexts.join("\n") || program.getSignature().getDescription() || compiledInstruction;
        compiledDemos = (result.optimizedProgram.demos ?? []).map((d) => ({
          input: (d.traces?.[0]?.input ?? {}) as Record<string, unknown>,
          output: (d.traces?.[0]?.output ?? {}) as Record<string, unknown>,
        }));
      }
    }

    const compiledScore = await evalSetScore(config.eval.lineupShuffles);
    const saved = store.saveCompiledArtifact({
      styleId,
      agentName,
      modelId: agentModelId,
      optimizer: optimizerKind,
      instruction: compiledInstruction,
      demos: compiledDemos,
      baselineScore,
      compiledScore,
    });
    artifacts.push(saved);
  }

  return {
    styleId,
    modelId,
    optimizer: optimizerKind,
    artifacts,
  };
}
