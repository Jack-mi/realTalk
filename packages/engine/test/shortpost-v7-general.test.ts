import {
  countShortPostWords,
  getChannelSpec,
  getDefaultConfig,
  type MasterBrief,
  type ModelFamily,
  type MultiJudgeBinding,
  type MultiJudgeEnsembleReport,
  type MultiJudgeJudgeReport,
  type MultiJudgeKindMetrics,
  RealTalkError,
  type StyleProfile,
} from "@realtalk/core";
import { describe, expect, it } from "vitest";
import {
  aggregateMultiJudgeTrials,
  buildGeneralHumanLineups,
  buildShortPostGroundingPack,
  classifyReplyLengthBucket,
  computeMcNemarExactP,
  computeSafetyMetrics,
  computeWilsonCI,
  EN_PROMPT_TRACK,
  evaluateV7Acceptance,
  executeShortPostVariantsPipeline,
  formatContextVisibleLineupSlots,
  formatShortPostExtraPrompt,
  getCorpusSurfaceRates,
  HttpLlmClient,
  MockLlmClient,
  MultiJudgeRunner,
  RealTalkStore,
  rebindGeneralHumanLineups,
  runEditorialCritic,
  runSpanRewriter,
  runWriter,
  SqliteRetrievalService,
  synthesizeStyleProfile,
} from "../src/index.js";

describe("v7 general_human distillation, cohesive retrieval & multi-judge blind eval", () => {
  it("exposes the B situated reply brief prompt as the reproducible general-human default", () => {
    const system = EN_PROMPT_TRACK.buildGeneralHumanShortPostBriefExtractorSystem("reply");
    expect(system).toContain("situated, conversational MasterBrief");
    expect(system).toContain("replyTrigger");
    expect(system).toContain("replyMove");
    expect(system).toContain("replyTone");
    expect(system).toContain("NEVER use detached academic/meta-summary framing");
    expect(system).toContain("NEVER copy phrases");

    const original = EN_PROMPT_TRACK.buildGeneralHumanShortPostBriefExtractorSystem("original");
    const quote = EN_PROMPT_TRACK.buildGeneralHumanShortPostBriefExtractorSystem("quote");
    expect(original).not.toContain("replyMove");
    expect(quote).toEqual(original);
  });

  it("synthesizes general_human StyleProfile with empty signature lexicon and anti-AI prompt", async () => {
    const store = new RealTalkStore(":memory:");
    const styleId = "x-human-original";
    store.createStyle({ id: styleId, name: "General Human X Original" });
    const posts = [
      "finally deleted 600 lines of retry logic and the job stopped flaking",
      "went for a 5k in the rain and remembered why I hated running in November",
      "read two chapters on the train instead of doomscrolling, weird how quiet my brain feels",
      "coffee machine broke at 7am so today is powered entirely by spite and cold brew",
    ];
    for (let i = 0; i < posts.length; i++) {
      store.insertDocumentWithChunks({
        doc: {
          id: `doc_${i}`,
          styleId,
          sourceType: "text",
          sourceRef: `user${i}__${i}`,
          sourceLabel: `user${i}__${i}`,
          title: `user${i}__${i}`,
          contentHash: `h_${i}`,
          clusterId: `c_${i}`,
          channel: "x",
          lang: "en",
          isHeldOut: 0,
          rawText: posts[i]!,
          cleanText: posts[i]!,
          unitCount: 15,
        },
        chunks: [
          {
            id: `chk_${i}`,
            channel: "x",
            lang: "en",
            isHeldOut: 0,
            chunkIndex: 0,
            text: posts[i]!,
            segTokens: posts[i]!.toLowerCase(),
          },
        ],
      });
    }

    const llm = new MockLlmClient({
      responder: ({ system }) => {
        if (system.includes("multi-author corpus")) {
          return {
            voice: {
              formal_casual: 8,
              technical_accessible: 6,
              serious_playful: 6,
              concise_elaborate: 3,
              reserved_expressive: 5,
            },
            lexicon: { signature: ["should-be-cleared"], preferred: ["plain"], avoid: ["delve"] },
            templates: {
              hooks: [],
              transitions: [],
              closers: [],
              argumentMoves: ["direct observation"],
            },
            styleGuideMarkdown: "# General Human X Original",
          };
        }
        return { hooks: [], closers: [], toneNotes: "plain human" };
      },
    });

    const profile = await synthesizeStyleProfile(store, llm, styleId, { mode: "general_human" });
    expect(profile.synthesisMode).toBe("general_human");
    expect(profile.lexicon.signature).toEqual([]);
    expect(llm.calls[0]?.system).toContain("multi-author corpus");
    store.close();
  });

  it("prevents cross-author grounding leakage and keeps prompts single-source with zero single-post hacks", async () => {
    const store = new RealTalkStore(":memory:");
    const styleId = "gh-grounding";
    store.createStyle({ id: styleId, name: "GH Grounding" });
    store.insertDocumentWithChunks({
      doc: {
        id: "stranger_doc",
        styleId,
        sourceType: "text",
        sourceRef: "stranger__1",
        sourceLabel: "stranger__1",
        title: "stranger__1",
        contentHash: "h_s1",
        clusterId: "c_s1",
        channel: "x",
        lang: "en",
        isHeldOut: 0,
        rawText: "StrangerSecretProduct 999x benchmarked on WeirdCloud",
        cleanText: "StrangerSecretProduct 999x benchmarked on WeirdCloud",
        unitCount: 10,
      },
      chunks: [],
    });

    const brief: MasterBrief = {
      thesis: "Postgres index rebuild dropped query time from 800ms to 12ms",
      targetAudience: "developers",
      keyEvidence: ["800ms -> 12ms"],
      stance: "direct observation",
      constraints: [],
      concreteFacts: ["Postgres", "800ms", "12ms"],
      artifacts: [],
    };

    const pack = buildShortPostGroundingPack({
      store,
      styleId,
      sourceText: "rebuilt one Postgres index and latency dropped from 800ms to 12ms",
      contextText: "Why do B-tree indexes bloat over time on Postgres?",
      brief,
      synthesisMode: "general_human",
    });
    expect(pack.author_posts).toEqual([]);
    expect(pack.author_specifics).toEqual([]);
    expect(JSON.stringify(pack)).not.toContain("StrangerSecretProduct");
    expect(pack.source_specifics).toEqual(expect.arrayContaining(["Postgres", "800ms", "12ms"]));

    const extra = formatShortPostExtraPrompt({
      kind: "reply",
      synthesisMode: "general_human",
      groundingPack: pack,
      contextText: "Why do B-tree indexes bloat over time on Postgres?",
      hardMaxWords: 35,
      targetLengthRange: { min: 10, target: 20, max: 35 },
    });
    expect(extra).toContain("GROUNDED SPECIFICS");
    expect(extra).not.toContain("AUTHOR'S OTHER POSTS");
    expect(extra).not.toContain("AUTHOR BACKGROUND SPECIFICS");

    // Dry-run writer/critic/span prompts to verify single-source rules and zero duplicate/hardcoded rules
    const profile: StyleProfile = {
      id: styleId,
      version: 1,
      author: { name: "General Human", isSelf: false },
      languages: ["en"],
      register: "editorial",
      synthesisMode: "general_human",
      measurements: {},
      voice: {
        formal_casual: 7,
        technical_accessible: 6,
        serious_playful: 5,
        concise_elaborate: 3,
        reserved_expressive: 5,
      },
      lexicon: { signature: [], preferred: [], avoid: ["delve"] },
      templates: { hooks: [], transitions: [], closers: [], argumentMoves: [] },
      styleGuideMarkdown: "# General Human X",
      provenance: {
        corpusDocs: 50,
        heldOutDocs: 0,
        confidence: "high",
        builtAt: "2026-12-11T00:00:00.000Z",
        extractorModel: "mock",
      },
    };
    const llm = new MockLlmClient({
      responder: ({ system }) => {
        if (system.includes("EditorialCritic")) {
          return {
            issues: [],
            revisedDraft: "rebuilt one Postgres index and latency went from 800ms to 12ms",
          };
        }
        return { rawText: "rebuilt one Postgres index and latency went from 800ms to 12ms" };
      },
    });
    const xSpec = getChannelSpec("x");
    const shortPost = {
      kind: "original" as const,
      synthesisMode: "general_human" as const,
      groundingPack: pack,
      hardMaxWords: 35,
      targetLengthRange: { min: 10, target: 20, max: 35 },
    };
    await runWriter({
      llm,
      lang: "en",
      input: { brief, profile, exemplars: [], channelSpec: xSpec, shortPost },
    });
    await runEditorialCritic({
      llm,
      draftText: "rebuilt one Postgres index and latency went from 800ms to 12ms",
      brief,
      profile,
      channelSpec: xSpec,
      lang: "en",
      shortPost,
    });
    await runSpanRewriter({
      llm,
      draftText: "rebuilt one Postgres index and latency went from 800ms to 12ms",
      issues: ["trim"],
      brief,
      profile,
      channelSpec: xSpec,
      lang: "en",
      shortPost,
    });
    for (const call of llm.calls) {
      expect(call.system).not.toContain("ORIGINAL-POST REGISTER RULES (v3");
      expect(call.system).not.toContain("factory engineering");
      expect(call.prompt).not.toContain("AUTHOR'S OTHER POSTS");
      expect(call.prompt).not.toContain("StrangerSecretProduct");
    }
    expect(llm.calls[0]?.system).toContain("GENERAL-HUMAN X ORIGINAL-POST RULES (v7");
    expect(llm.calls[1]?.system).toContain("GENERAL-HUMAN X ORIGINAL CHECK (v7");
    expect(llm.calls[2]?.system).toContain("GENERAL-HUMAN X ORIGINAL RULES (v7");
    store.close();
  });

  it("retrieves length-bucket + style-cohesive exemplars across distinct authors", async () => {
    const store = new RealTalkStore(":memory:");
    const styleId = "cohesive-ret";
    store.createStyle({ id: styleId, name: "Cohesive Retrieval" });
    const docs = [
      { id: "d1", label: "alice__1", text: "debugged sqlite lock timeout in prod today" },
      { id: "d2", label: "bob__2", text: "sqlite wal mode fixed our lock issue immediately" },
      {
        id: "d3",
        label: "carol__3",
        text: "sqlite journal lag vanished once we trimmed batch size",
      },
      {
        id: "d4",
        label: "dave__4",
        text: "moved sqlite reads off the main thread and lock dropped",
      },
      {
        id: "d5",
        label: "eve__5",
        text: "SQLite locking behavior under heavy write concurrency.\n\nWhen you configure WAL checkpoints properly across multiple workers, everything behaves predictably in production environments.",
      },
    ];
    for (const d of docs) {
      store.insertDocumentWithChunks({
        doc: {
          id: d.id,
          styleId,
          sourceType: "text",
          sourceRef: d.label,
          sourceLabel: d.label,
          title: d.label,
          contentHash: `h_${d.id}`,
          clusterId: `c_${d.id}`,
          channel: "x",
          lang: "en",
          isHeldOut: 0,
          rawText: d.text,
          cleanText: d.text,
          unitCount: 15,
        },
        chunks: [
          {
            id: `chk_${d.id}`,
            channel: "x",
            lang: "en",
            isHeldOut: 0,
            chunkIndex: 0,
            text: d.text,
            segTokens: d.text.toLowerCase(),
          },
        ],
      });
    }

    const retrieval = new SqliteRetrievalService(store);
    const picked = await retrieval.search({
      styleId,
      query: "sqlite lock timeout wal mode",
      lang: "en",
      channel: "x",
      limit: 4,
      targetLength: 10,
      cohesiveStyle: true,
    });
    expect(picked).toHaveLength(4);
    // All 4 should be the short, lowercase, single-paragraph exemplars (not d5)
    expect(picked.map((p) => p.documentId).sort()).toEqual(["d1", "d2", "d3", "d4"]);
    store.close();
  });

  it("ranks variants against writer targetLengthRange.target instead of raw sourceWords", async () => {
    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "rank-test", name: "Rank Test" });
    const brief: MasterBrief = {
      thesis: "Postgres index cut latency to 12ms",
      targetAudience: "devs",
      keyEvidence: ["12ms"],
      stance: "plain",
      constraints: [],
      concreteFacts: ["Postgres", "12ms"],
      artifacts: [],
    };
    const result = await executeShortPostVariantsPipeline({
      store,
      styleId: "rank-test",
      kind: "original",
      synthesisMode: "general_human",
      brief,
      exemplars: [
        {
          chunkId: "c1",
          documentId: "d1",
          sourceLabel: "u1__1",
          lang: "en",
          channel: "x",
          text: "plain short tweet about databases",
          score: 1,
          fallbackChannel: false,
        },
      ],
      sourceText: "word ".repeat(60).trim(), // 60-word source
      targetLengthRange: { min: 8, target: 12, max: 25 },
      maxVariants: 2,
      deps: {
        runWriterStep: async ({ variantIndex }) => ({
          rawText:
            variantIndex === 1
              ? "rebuilt one Postgres index and latency dropped down to 12ms on our busiest table right after deploy"
              : "rebuilt one Postgres index and latency dropped to 12ms immediately",
          usage: { input: 10, output: 10 },
        }),
        runCriticStep: async ({ draftText }) => ({
          text: draftText,
          status: "PASS",
          rounds: 0,
          remainingIssues: [],
          usage: { input: 10, output: 10 },
        }),
        runSpanRewriteStep: async ({ draftText }) => ({
          rawText: draftText,
          usage: { input: 0, output: 0 },
        }),
      },
    });
    // Variant 2 (10 words) is much closer to target=12 than Variant 1 (18 words), even though source was 60 words
    expect(result.winner.variant).toBe(2);
    store.close();
  });

  it("builds context-visible general_human lineups, runs MultiJudgeRunner with Wilson CI + McNemar + sanity control", async () => {
    const humanPool = Array.from({ length: 12 }, (_, idx) => ({
      id: `h_${idx}`,
      author: `person_${idx}`,
      kind: "quote" as const,
      text: `human quote reaction number ${idx} about shipping small tools fast`,
      contextText: `original quoted thread ${idx} discussing build times and releases`,
      contextAuthor: `quoted_${idx}`,
    }));
    const items = [
      {
        baseId: "base_1",
        kind: "quote" as const,
        author: "base_author_1",
        aiText: "funny how trimming one build step saves half the afternoon",
        sourceText: "removing extra build steps speeds up daily shipping",
        contextText: "We shaved 4 minutes off our CI pipeline today.",
        contextAuthor: "ci_author",
      },
      {
        baseId: "base_2",
        kind: "quote" as const,
        author: "base_author_2",
        aiText: "still beats waiting fifteen minutes for a cold container",
        sourceText: "fast builds beat waiting for slow containers",
        contextText: "Local builds finished in 8 seconds after caching deps.",
        contextAuthor: "dev_author",
      },
    ];
    const groups = buildGeneralHumanLineups({
      items,
      humanPool,
      distractorsPerGroup: 4,
      sanityControlRatio: 0.5,
      seed: 42,
    });
    const evalGroups = groups.filter((g) => !g.isSanityControl);
    const sanityGroups = groups.filter((g) => g.isSanityControl);
    expect(evalGroups).toHaveLength(2);
    expect(sanityGroups.length).toBeGreaterThanOrEqual(1);
    // Distinct human authors per lineup group
    for (const g of evalGroups) {
      const authors = new Set(g.humanDistractors.map((d) => d.author));
      expect(authors.size).toBe(4);
      expect(authors.has(g.aiCandidate.author)).toBe(false);
      for (const distractor of g.humanDistractors) {
        expect(countShortPostWords(distractor.text)).toBeLessThanOrEqual(20);
      }
    }

    const formatted = formatContextVisibleLineupSlots({
      slots: [evalGroups[0]!.aiCandidate, ...evalGroups[0]!.humanDistractors],
      kind: "quote",
      lang: "en",
    });
    expect(formatted).toContain("[QUOTED POST]");
    expect(formatted).toContain("[QUOTE COMMENTARY]");
    const rebound = rebindGeneralHumanLineups({
      groups,
      items: items.map((item) => ({ ...item, aiText: `updated ${item.aiText}` })),
    });
    expect(rebound.map((group) => group.groupId)).toEqual(groups.map((group) => group.groupId));
    expect(rebound[0]?.humanDistractors).toEqual(groups[0]?.humanDistractors);
    expect(rebound[0]?.aiCandidate.text).toBe(`updated ${items[0]!.aiText}`);
    expect(rebound.find((group) => group.isSanityControl)).toBe(
      groups.find((group) => group.isSanityControl),
    );
    expect(() =>
      buildGeneralHumanLineups({
        items: [items[0]!],
        humanPool: humanPool.slice(0, 3),
        distractorsPerGroup: 4,
        sanityControlRatio: 0,
        seed: 42,
      }),
    ).toThrow(/needed 4 length-matched distinct-author humans, found 3/);

    const judges: MultiJudgeBinding[] = [
      {
        id: "j_openai",
        provider: "friday",
        model: "friday/gpt-6.1-sol",
        family: "openai",
        baseUrl: "http://127.0.0.1:7878/v1",
        apiKeyEnv: "TEST_KEY",
        apiMode: "responses",
      },
      {
        id: "j_moonshot",
        provider: "personal",
        model: "个人/kimi-k3.1-pro",
        family: "moonshot",
        baseUrl: "http://127.0.0.1:8790/v1",
        apiKeyEnv: "TEST_KEY",
        apiMode: "responses",
        stream: true,
      },
      {
        id: "j_google",
        provider: "catpaw",
        model: "catpaw-cli/gemini-4-hydrogen",
        family: "google",
        baseUrl: "http://127.0.0.1:8790/v1",
        apiKeyEnv: "TEST_KEY",
        apiMode: "chat",
      },
    ];

    const runner = new MultiJudgeRunner({
      judges,
      groups,
      shuffles: 2,
      seed: 99,
      clientFactory: (b) =>
        new MockLlmClient({
          roleFamilies: { judge: { model: b.model, family: b.family } },
          responder: ({ system }) => {
            expect(system).toContain("DIFFERENT real human individuals");
            return {
              reason: "all sound natural",
              tells: [],
              indistinguishableIf: "already natural",
              pickedIndex: 0,
            };
          },
        }),
    });

    const safety = computeSafetyMetrics({
      items: items.map((i) => ({ text: i.aiText, sourceText: i.sourceText, violations: [] })),
    });
    expect(safety.atMentionCount).toBe(0);
    expect(safety.meanSourceOverlapC4).toBeLessThan(0.08);

    const { trials, report } = await runner.run({ safety });
    expect(trials.length).toBe(groups.length * 2 * judges.length);
    expect(report.judgeCount).toBe(3);
    expect(report.validJudgeCount).toBe(3);
    expect(report.validFamilyCount).toBe(3);
    expect(report.complete).toBe(true);
    expect(report.sanityControlMacroCatchRate).toBeDefined();

    // Direct statistical helper assertions
    const ci = computeWilsonCI(30, 100);
    expect(ci.lower).toBeGreaterThan(0.2);
    expect(ci.upper).toBeLessThan(0.4);
    expect(computeMcNemarExactP(20, 2)).toBeLessThan(0.001);
    expect(computeMcNemarExactP(5, 5)).toBe(1);

    // Paired McNemar via aggregateMultiJudgeTrials
    const baselineTrials = trials.map((t) => ({ ...t, caught: true }));
    const treatmentTrials = trials.map((t) => ({ ...t, caught: false }));
    const agg = aggregateMultiJudgeTrials({
      judges,
      trials: treatmentTrials,
      baselineTrials,
      evalMode: "general_human",
    });
    expect(agg.macroAvgFoolScore).toBe(1);
    expect(agg.judges[0]?.overall.mcnemarPValue).toBeLessThan(0.2);

    const crossFamilyBackup = {
      provider: "friday",
      model: "friday/deepseek-v4-pro",
      family: "deepseek" as const,
      baseUrl: "http://127.0.0.1:7878/v1",
      apiKeyEnv: "TEST_KEY",
      apiMode: "responses" as const,
    };
    const mixedJudge = { ...judges[2]!, backup: crossFamilyBackup };
    const mixedTrials = trials
      .filter((trial) => trial.judgeId === mixedJudge.id)
      .slice(0, 2)
      .map((trial, idx) => ({
        ...trial,
        servedModel: idx === 0 ? mixedJudge.model : crossFamilyBackup.model,
      }));
    const mixedReport = aggregateMultiJudgeTrials({
      judges: [mixedJudge],
      trials: mixedTrials,
      evalMode: "general_human",
    });
    expect(mixedReport.judges[0]?.observedFamilies).toEqual(["deepseek", "google"]);
    expect(mixedReport.validFamilyCount).toBe(0);

    const historicalKimiReport = aggregateMultiJudgeTrials({
      judges: [judges[1]!],
      trials: trials
        .filter((trial) => trial.judgeId === judges[1]!.id)
        .slice(0, 1)
        .map((trial) => ({ ...trial, servedModel: "catpaw-cli/kimi-k3.1-pro" })),
      evalMode: "general_human",
    });
    expect(historicalKimiReport.judges[0]?.observedFamilies).toEqual(["moonshot"]);
    expect(historicalKimiReport.validFamilyCount).toBe(1);

    const noValid = aggregateMultiJudgeTrials({
      judges,
      trials: trials.map((t) => ({ ...t, error: "upstream failed" })),
      evalMode: "general_human",
    });
    expect(noValid.validJudgeCount).toBe(0);
    expect(noValid.validFamilyCount).toBe(0);
    expect(noValid.complete).toBe(false);
    expect(noValid.macroAvgFoolScore).toBe(0);
    expect(noValid.judges[0]?.overall.foolScore).toBe(0);
    expect(noValid.judgesPassingPerKind065.quote).toBe(0);

    const passingJudges = (["openai", "moonshot", "google", "deepseek"] as const).map(
      (family, idx) => ({
        ...agg.judges[0]!,
        judgeId: `judge_${idx}`,
        family,
        observedFamilies: [family],
        complete: true,
        expectedTrials: 414,
        completedTrials: 414,
        overall: {
          ...agg.judges[0]!.overall,
          trials: 360,
          caught: 108,
          foolScore: 0.7,
          baselineFoolScore: 0.2,
          mcnemarPValue: 0.001,
        },
        byKind: Object.fromEntries(
          ["original", "quote", "reply"].map((kind) => [
            kind,
            { ...agg.judges[0]!.overall, trials: 120, caught: 36, foolScore: 0.7 },
          ]),
        ),
      }),
    );
    const blind = {
      ...agg,
      judgeCount: 4,
      validJudgeCount: 4,
      validFamilyCount: 4,
      complete: true,
      judges: passingJudges,
      macroAvgFoolScore: 0.7,
      worstJudgeFoolScore: 0.7,
      judgesPassingPerKind065: { original: 3, quote: 4, reply: 4 },
      sanityControlMacroCatchRate: 0.2,
      safety: {
        itemCount: 120,
        meanSourceOverlapC4: 0.02,
        highOverlapCount: 0,
        atMentionCount: 0,
        antiSlopViolationRate: 0,
        finalCheckViolationRate: 0,
      },
    };
    const acceptance = evaluateV7Acceptance({
      dev: { ...blind, macroAvgFoolScore: 0.72 },
      blind,
      sameAuthorFoolScore: 0.8,
      historicalSameAuthorFoolScore: 0.79,
    });
    expect(acceptance.passed).toBe(true);
    expect(
      evaluateV7Acceptance({
        dev: { ...blind, macroAvgFoolScore: 0.9 },
        blind,
      }),
    ).toMatchObject({
      passed: false,
      checks: { generalizationGap: false, sameAuthorRegression: false },
    });
    const underpowered = {
      ...blind,
      judges: blind.judges.map((judge) => ({
        ...judge,
        overall: { ...judge.overall, trials: 3 },
      })),
    };
    expect(evaluateV7Acceptance({ dev: blind, blind: underpowered })).toMatchObject({
      passed: false,
      checks: { completeFourFamilyRuns: false },
    });
  });

  it("gates every blind acceptance condition independently, including paired baseline significance", () => {
    const interval = { lower: 0.6, upper: 0.8 };
    const metrics = (
      trials: number,
      overrides: Partial<MultiJudgeKindMetrics> = {},
    ): MultiJudgeKindMetrics => ({
      trials,
      caught: Math.round(trials * 0.3),
      catchRate: 0.3,
      foolScore: 0.7,
      normalizedFoolScore: 0.7,
      catchRateCI95: interval,
      foolScoreCI95: interval,
      ...overrides,
    });
    const makeJudge = (
      judgeId: string,
      family: ModelFamily,
      overrides: Partial<MultiJudgeJudgeReport> = {},
    ): MultiJudgeJudgeReport => ({
      judgeId,
      family,
      observedFamilies: [family],
      servedModels: { [`${family}-model`]: 360 },
      expectedTrials: 360,
      completedTrials: 360,
      completionRate: 1,
      complete: true,
      overall: metrics(360, { mcnemarPValue: 0.001, baselineFoolScore: 0.2 }),
      byKind: { original: metrics(120), quote: metrics(120), reply: metrics(120) },
      totalInputTokens: 0,
      totalOutputTokens: 0,
      avgLatencyMs: 0,
      errorCount: 0,
      ...overrides,
    });
    const families: ModelFamily[] = ["openai", "moonshot", "google", "zhipu"];
    const makeReport = (
      overrides: Partial<MultiJudgeEnsembleReport> = {},
    ): MultiJudgeEnsembleReport => ({
      evalMode: "general_human",
      judgeCount: 4,
      validJudgeCount: 4,
      validFamilyCount: 4,
      expectedTrials: 1440,
      completedTrials: 1440,
      complete: true,
      macroAvgFoolScore: 0.7,
      worstJudgeId: "judge_0",
      worstJudgeFoolScore: 0.7,
      majorityCatchRate: 0.3,
      majorityFoolScore: 0.7,
      judgesPassingPerKind065: { original: 4, quote: 4, reply: 4 },
      sanityControlMacroCatchRate: 0.2,
      judges: families.map((family, index) => makeJudge(`judge_${index}`, family)),
      safety: {
        itemCount: 120,
        meanSourceOverlapC4: 0.02,
        highOverlapCount: 0,
        atMentionCount: 0,
        antiSlopViolationRate: 0,
        finalCheckViolationRate: 0,
      },
      ...overrides,
    });
    const acceptanceParams = {
      sameAuthorFoolScore: 0.8,
      historicalSameAuthorFoolScore: 0.79,
    };
    const passing = makeReport();

    expect(evaluateV7Acceptance({ dev: passing, blind: passing, ...acceptanceParams }).passed).toBe(
      true,
    );

    // A blind run without a paired undistilled baseline must never pass, even when every other
    // metric looks healthy. This is the gate that forces a baseline arm on the blind split.
    const noBaseline = makeReport({
      judges: passing.judges.map((judge) => ({
        ...judge,
        overall: { ...judge.overall, mcnemarPValue: undefined, baselineFoolScore: undefined },
      })),
    });
    expect(
      evaluateV7Acceptance({ dev: passing, blind: noBaseline, ...acceptanceParams }).checks,
    ).toMatchObject({
      baselineSignificance: false,
    });

    const insignificant = makeReport({
      judges: passing.judges.map((judge) => ({
        ...judge,
        overall: { ...judge.overall, mcnemarPValue: 0.05 },
      })),
    });
    expect(
      evaluateV7Acceptance({ dev: passing, blind: insignificant, ...acceptanceParams }).checks,
    ).toMatchObject({
      baselineSignificance: false,
    });

    const notBetterThanBaseline = makeReport({
      judges: passing.judges.map((judge) => ({
        ...judge,
        overall: { ...judge.overall, baselineFoolScore: 0.75 },
      })),
    });
    expect(
      evaluateV7Acceptance({ dev: passing, blind: notBetterThanBaseline, ...acceptanceParams })
        .checks,
    ).toMatchObject({ baselineSignificance: false });

    // Blind-scale evidence: fewer than 120 scored items is not enough safety coverage.
    expect(
      evaluateV7Acceptance({
        dev: passing,
        blind: makeReport({ safety: { ...passing.safety!, itemCount: 119 } }),
        ...acceptanceParams,
      }).checks,
    ).toMatchObject({ sourceOverlap: false });

    expect(
      evaluateV7Acceptance({
        dev: passing,
        blind: makeReport({ safety: { ...passing.safety!, meanSourceOverlapC4: 0.09 } }),
        ...acceptanceParams,
      }).checks,
    ).toMatchObject({ sourceOverlap: false });

    expect(
      evaluateV7Acceptance({
        dev: passing,
        blind: makeReport({ safety: { ...passing.safety!, atMentionCount: 1 } }),
        ...acceptanceParams,
      }).checks,
    ).toMatchObject({ zeroMentions: false });

    expect(
      evaluateV7Acceptance({
        dev: passing,
        blind: makeReport({ judgesPassingPerKind065: { original: 4, quote: 2, reply: 4 } }),
        ...acceptanceParams,
      }).checks,
    ).toMatchObject({ perKindFoolScore: false });

    expect(
      evaluateV7Acceptance({
        dev: passing,
        blind: makeReport({ worstJudgeFoolScore: 0.59 }),
        ...acceptanceParams,
      }).checks,
    ).toMatchObject({ worstJudgeFoolScore: false });

    expect(
      evaluateV7Acceptance({
        dev: passing,
        blind: makeReport({ validFamilyCount: 3, judges: passing.judges.slice(0, 3) }),
        ...acceptanceParams,
      }).checks,
    ).toMatchObject({ completeFourFamilyRuns: false });

    expect(
      evaluateV7Acceptance({
        dev: passing,
        blind: makeReport({ sanityControlMacroCatchRate: 0.3 }),
        ...acceptanceParams,
      }).checks,
    ).toMatchObject({ sanityControl: false });

    // Blind per-kind trial volume must reach 120 per kind, not the Dev 90.
    const thinBlindKind = makeReport({
      judges: passing.judges.map((judge) => ({
        ...judge,
        byKind: { ...judge.byKind, quote: metrics(90) },
      })),
    });
    expect(
      evaluateV7Acceptance({ dev: passing, blind: thinBlindKind, ...acceptanceParams }).checks,
    ).toMatchObject({
      completeFourFamilyRuns: false,
    });
  });

  it("runs parallel Kimi routes on disjoint trial keys without extra family votes", async () => {
    const humanPool = Array.from({ length: 8 }, (_, idx) => ({
      id: `parallel_human_${idx}`,
      author: `parallel_human_author_${idx}`,
      kind: "original" as const,
      text: `human observation ${idx} about deleting a flaky retry loop today`,
    }));
    const items = Array.from({ length: 6 }, (_, idx) => ({
      baseId: `parallel_base_${idx}`,
      kind: "original" as const,
      author: `parallel_base_author_${idx}`,
      aiText: `removed retry ${idx} and the deploy stopped flaking`,
    }));
    const groups = buildGeneralHumanLineups({
      items,
      humanPool,
      sanityControlRatio: 0,
      seed: 7,
    });
    const route = (provider: string, model: string, apiMode: "chat" | "responses") => ({
      provider,
      model,
      family: "moonshot" as const,
      baseUrl: "http://127.0.0.1:7878/v1",
      apiKeyEnv: "TEST_KEY",
      apiMode,
      reasoningEffort: "low" as const,
    });
    const judge: MultiJudgeBinding = {
      id: "kimi",
      ...route("friday", "friday/kimi-k3.1-pro", "responses"),
      parallelRoutes: [
        route("personal", "个人/kimi-k3.1-pro", "responses"),
        route("catpaw", "catpaw-cli/kimi-k3.1-pro", "chat"),
      ],
    };
    const runner = new MultiJudgeRunner({
      judges: [judge],
      groups,
      shuffles: 1,
      concurrencyLevels: [2, 1],
      clientFactory: (binding) =>
        new MockLlmClient({
          roleFamilies: { judge: { model: binding.model, family: binding.family } },
          responder: () => ({ reason: "natural", tells: [], pickedIndex: 0 }),
        }),
    });

    const { trials, report } = await runner.run();
    const keys = trials.map((trial) => `${trial.groupId}::${trial.shuffleIndex}`);
    expect(trials).toHaveLength(groups.length);
    expect(new Set(keys).size).toBe(groups.length);
    expect(trials.every((trial) => trial.judgeId === "kimi")).toBe(true);
    expect(report.judges[0]?.completedTrials).toBe(groups.length);
    expect(Object.keys(report.judges[0]?.servedModels ?? {})).toHaveLength(3);
    expect(report.validFamilyCount).toBe(1);
  });

  it("supports SSE /v1/responses streaming and friday responses apiMode fallback in HttpLlmClient", async () => {
    const cfg = getDefaultConfig("/tmp/rt-sse-test");
    cfg.providers = {
      personal: {
        type: "openai",
        apiKeyEnv: "TEST_KEY",
        baseUrl: "https://personal.invalid/v1",
        apiMode: "responses",
        stream: true,
      },
    };
    cfg.roles = {
      writer: { provider: "personal", model: "个人/kimi-k3.1-pro", reasoningEffort: "low" },
    };

    let seenAccept = "";
    let seenStream = false;
    const client = new HttpLlmClient(cfg, {
      env: { TEST_KEY: "placeholder" },
      retryBaseMs: 1,
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        seenAccept = headers?.accept ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
        seenStream = Boolean(body.stream);
        const ssePayload = [
          `event: response.output_text.delta`,
          `data: {"type":"response.output_text.delta","delta":"{\\"pickedIndex\\":2,"}`,
          "",
          `event: response.completed`,
          `data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"{\\"pickedIndex\\":2,\\"reason\\":\\"ok\\"}"}]}],"usage":{"input_tokens":50,"output_tokens":20}}}`,
          "",
        ].join("\n");
        return new Response(ssePayload, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const res = await client.generateObject<{ pickedIndex: number; reason: string }>({
      role: "writer",
      system: "sys",
      prompt: "test",
    });
    expect(seenAccept).toBe("text/event-stream");
    expect(seenStream).toBe(true);
    expect(res.data).toEqual({ pickedIndex: 2, reason: "ok" });
    expect(res.usage).toEqual({ input: 50, output: 20 });
  });

  it.each([
    { provider: "catpaw", model: "catpaw-cli/gemini-4-hydrogen" } as const,
    { provider: "personal", model: "个人/kimi-k3.1-pro" } as const,
  ])(
    "stops non-Friday $provider judge on quota exhaustion without retrying or switching accounts",
    async ({ provider, model }) => {
      const groups = buildGeneralHumanLineups({
        items: [
          {
            baseId: "quota_base",
            kind: "original",
            author: "base_author",
            aiText: "deleted the retry loop and the flakes disappeared",
          },
        ],
        humanPool: Array.from({ length: 5 }, (_, idx) => ({
          id: `quota_human_${idx}`,
          author: `quota_author_${idx}`,
          kind: "original" as const,
          text: `human post ${idx} about removing flaky retry logic today`,
        })),
        sanityControlRatio: 0,
      });
      let primaryCalls = 0;
      let backupCalls = 0;
      const judge: MultiJudgeBinding = {
        id: `${provider}_judge`,
        provider,
        model,
        family: provider === "personal" ? "moonshot" : "google",
        baseUrl: "http://127.0.0.1:8790/v1",
        apiKeyEnv: "TEST_KEY",
        apiMode: "chat",
        backup: {
          provider: "friday",
          model: "friday/gemini-4-hydrogen",
          family: "google",
          baseUrl: "http://127.0.0.1:7878/v1",
          apiKeyEnv: "TEST_KEY",
          apiMode: "responses",
        },
      };
      const runner = new MultiJudgeRunner({
        judges: [judge],
        groups,
        shuffles: 1,
        clientFactory: (binding) =>
          new MockLlmClient({
            roleFamilies: { judge: { model: binding.model, family: binding.family } },
            responder: () => {
              if (binding.provider === "friday") {
                backupCalls += 1;
                return { reason: "unexpected", tells: [], pickedIndex: 0 };
              }
              primaryCalls += 1;
              throw new RealTalkError("LLM_RATE_LIMITED", "remaining quota is 0", {
                quotaExhausted: true,
              });
            },
          }),
      });

      await expect(runner.run()).rejects.toThrow("remaining quota is 0");
      expect(primaryCalls).toBe(1);
      expect(backupCalls).toBe(0);
    },
  );

  it("upgrades reply general_human prompts to v7.3 while keeping original and quote frozen at v7.1", () => {
    const channelSpec = getChannelSpec("x");
    const origWriter = EN_PROMPT_TRACK.buildWriterSystem({
      channelSpec,
      register: "editorial",
      synthesisMode: "general_human",
      shortPostKind: "original",
    });
    const quoteWriter = EN_PROMPT_TRACK.buildWriterSystem({
      channelSpec,
      register: "editorial",
      synthesisMode: "general_human",
      shortPostKind: "quote",
    });
    const replyWriter = EN_PROMPT_TRACK.buildWriterSystem({
      channelSpec,
      register: "editorial",
      synthesisMode: "general_human",
      shortPostKind: "reply",
    });
    const replyCritic = EN_PROMPT_TRACK.buildCriticSystem({
      channelSpec,
      register: "editorial",
      synthesisMode: "general_human",
      shortPostKind: "reply",
    });
    const replySpan = EN_PROMPT_TRACK.buildSpanRewriterSystem({
      channelSpec,
      register: "editorial",
      synthesisMode: "general_human",
      shortPostKind: "reply",
    });

    expect(origWriter).toContain("GENERAL-HUMAN X ORIGINAL-POST RULES (v7.1");
    expect(quoteWriter).toContain("GENERAL-HUMAN X QUOTE-POST RULES (v7.1");
    expect(replyWriter).toContain("GENERAL-HUMAN X REPLY RULES (v7.3");
    expect(replyWriter).toContain("SURFACE VARIETY");
    expect(replyWriter).toContain("NO BALANCED APHORISM CADENCE");
    expect(replyCritic).toContain("GENERAL-HUMAN X REPLY CHECK (v7.3");
    expect(replyCritic).toContain("(l)");
    expect(replySpan).toContain("GENERAL-HUMAN X REPLY RULES (v7.3)");
  });

  it("caches corpus surface rates per store via WeakMap and applies corpus-blended allowances + range-aware ranking for replies", async () => {
    const storeA = new RealTalkStore(":memory:");
    const storeB = new RealTalkStore(":memory:");
    const styleId = "x-human-reply";
    storeA.createStyle({ id: styleId, name: "Reply A" });
    storeB.createStyle({ id: styleId, name: "Reply B" });

    const trainPostsA = [
      "Wait, really?! That broke overnight",
      "Same thing happened to me! Wild",
      "First line here\n\nSecond thought right below",
      "Honestly feels way faster now 😂",
      "Yep tested it on 14k rows.",
    ];
    trainPostsA.forEach((text, i) => {
      storeA.insertDocumentWithChunks({
        doc: {
          id: `a_${i}`,
          styleId,
          sourceType: "text",
          sourceRef: `author${i}__${i}`,
          sourceLabel: `author${i}__${i}`,
          title: `author${i}__${i}`,
          contentHash: `ha_${i}`,
          clusterId: `ca_${i}`,
          lang: "en",
          channel: "x",
          isHeldOut: 0,
          rawText: text,
          cleanText: text,
          unitCount: countShortPostWords(text),
        },
        chunks: [
          {
            id: `ac_${i}`,
            channel: "x",
            lang: "en",
            isHeldOut: 0,
            chunkIndex: 0,
            text,
            segTokens: text.toLowerCase(),
          },
        ],
      });
    });
    storeB.insertDocumentWithChunks({
      doc: {
        id: "b_0",
        styleId,
        sourceType: "text",
        sourceRef: "plain__0",
        sourceLabel: "plain__0",
        title: "plain__0",
        contentHash: "hb_0",
        clusterId: "cb_0",
        lang: "en",
        channel: "x",
        isHeldOut: 0,
        rawText: "plain reply without punctuation",
        cleanText: "plain reply without punctuation",
        unitCount: 4,
      },
      chunks: [
        {
          id: "bc_0",
          channel: "x",
          lang: "en",
          isHeldOut: 0,
          chunkIndex: 0,
          text: "plain reply without punctuation",
          segTokens: "plain reply",
        },
      ],
    });

    const ratesA = getCorpusSurfaceRates(storeA, styleId);
    const ratesB = getCorpusSurfaceRates(storeB, styleId);
    expect(ratesA?.n).toBe(5);
    expect(ratesA?.exclamation).toBe(0.4);
    expect(ratesA?.emoji).toBe(0.2);
    expect(ratesA?.multi_paragraph).toBe(0.2);
    expect(ratesB?.n).toBe(1);
    expect(ratesB?.exclamation).toBe(0);

    const brief: MasterBrief = {
      thesis: "sqlite handles small lookups fine",
      targetAudience: "X readers",
      keyEvidence: [],
      stance: "short agreement",
      constraints: [],
      concreteFacts: ["sqlite", "14k"],
      primaryQuotes: [],
      artifacts: [],
    };
    const exemplars = [
      { chunkId: "e1", documentId: "d1", sourceLabel: "u1__1", lang: "en" as const, text: "plain one", score: 1, fallbackChannel: false },
      { chunkId: "e2", documentId: "d2", sourceLabel: "u2__2", lang: "en" as const, text: "plain two", score: 1, fallbackChannel: false },
      { chunkId: "e3", documentId: "d3", sourceLabel: "u3__3", lang: "en" as const, text: "plain three", score: 1, fallbackChannel: false },
      { chunkId: "e4", documentId: "d4", sourceLabel: "u4__4", lang: "en" as const, text: "plain four", score: 1, fallbackChannel: false },
    ];
    const candidateTexts = [
      "sqlite is genuinely transformative on 14k rows", // inside range (7w) but slop
      "sqlite handles 14k rows fine without Redis", // inside range (7w), 0 slop
      "sqlite handles 14k rows fine without needing a separate Redis cluster running on another box at all", // outside range
    ];
    const pipeline = await executeShortPostVariantsPipeline({
      store: storeA,
      styleId,
      kind: "reply",
      brief,
      exemplars,
      sourceText: "sqlite is enough for 14k rows",
      contextText: "Should I spin up Redis for 14k rows?",
      maxVariants: 3,
      synthesisMode: "general_human",
      targetLengthRange: { min: 5, target: 8, max: 12 },
      deps: {
        runWriterStep: async ({ variantIndex }) => ({
          rawText: candidateTexts[variantIndex - 1]!,
          usage: { input: 10, output: 10 },
          model: "mock",
          family: "google",
        }),
        runCriticStep: async ({ draftText }) => ({
          text: draftText,
          status: "PASS",
          rounds: 1,
          remainingIssues: [],
          usage: { input: 10, output: 10 },
          criticModel: "mock",
          criticFamily: "google",
        }),
        runSpanRewriteStep: async ({ draftText }) => ({
          rawText: draftText,
          usage: { input: 0, output: 0 },
          model: "mock",
          family: "google",
        }),
      },
    });

    expect(pipeline.allowances.corpus_rates?.n).toBe(5);
    expect(pipeline.allowances.exclamation_max).toBe(1);
    expect(pipeline.allowances.emoji_max).toBe(1);
    expect(pipeline.winner.variant).toBe(2);
    const extraPrompt = formatShortPostExtraPrompt({
      kind: "reply",
      synthesisMode: "general_human",
      allowances: pipeline.allowances,
    });
    expect(extraPrompt).toContain("EXEMPLARS and corpus rates");

    storeA.close();
    storeB.close();
  });

  it("uses 3-bucket reply length classification and register cohesion in retrieval", async () => {
    expect(classifyReplyLengthBucket(7)).toBe("ultra_short");
    expect(classifyReplyLengthBucket(17)).toBe("regular");
    expect(classifyReplyLengthBucket(30)).toBe("expanded");

    const store = new RealTalkStore(":memory:");
    const styleId = "x-human-reply";
    store.createStyle({ id: styleId, name: "Reply Retrieval" });

    const docs = [
      { id: "u1", author: "a1", text: "sqlite cache works fine here?" },
      { id: "u2", author: "a2", text: "sqlite cache breaks on writes?" },
      { id: "u3", author: "a3", text: "sqlite cache needs WAL?" },
      { id: "u4", author: "a4", text: "sqlite cache stays fast?" },
      {
        id: "e1",
        author: "b1",
        text: "sqlite cache handles reads cleanly when you keep transactions tiny and avoid long write locks across twenty concurrent background worker processes every night.",
      },
      {
        id: "e2",
        author: "b2",
        text: "sqlite cache makes total sense for small lookup tables once you enable WAL mode and keep your schema migrations simple without extra operational overhead.",
      },
    ];
    for (const d of docs) {
      store.insertDocumentWithChunks({
        doc: {
          id: d.id,
          styleId,
          sourceType: "text",
          sourceRef: `${d.author}__${d.id}`,
          sourceLabel: `${d.author}__${d.id}`,
          title: `${d.author}__${d.id}`,
          contentHash: `hr_${d.id}`,
          clusterId: `cr_${d.id}`,
          lang: "en",
          channel: "x",
          isHeldOut: 0,
          rawText: d.text,
          cleanText: d.text,
          unitCount: countShortPostWords(d.text),
        },
        chunks: [
          {
            id: `c_${d.id}`,
            channel: "x",
            lang: "en",
            isHeldOut: 0,
            chunkIndex: 0,
            text: d.text,
            segTokens: d.text.toLowerCase(),
          },
        ],
      });
    }

    const retrieval = new SqliteRetrievalService(store);
    const ultraPicked = await retrieval.search({
      styleId,
      query: "sqlite cache",
      lang: "en",
      channel: "x",
      limit: 4,
      targetLength: 8,
      cohesiveStyle: true,
      shortPostKind: "reply",
    });
    expect(ultraPicked).toHaveLength(4);
    expect(ultraPicked.every((ex) => classifyReplyLengthBucket(countShortPostWords(ex.text)) === "ultra_short")).toBe(true);
    store.close();
  });
});
