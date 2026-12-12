import { randomUUID } from "node:crypto";
import {
  type BlindLineupJudge,
  type Channel,
  checkVerbatimOverlap,
  computeSlopScore,
  computeStylometricDistance,
  detectLang,
  type EvalDatasetItem,
  type EvalRunReport,
  type Lang,
  type LlmClient,
  MasterBriefSchema,
  measureTextUnits,
  normalizeForLineup,
  type QualityReport,
  type RealTalkConfig,
  RealTalkError,
  type RubricScores,
  resolveEffectiveRoles,
  type ShortPostEvalItemReport,
  type ShortPostEvalReport,
  type ShortPostFixture,
  type StyleProfile,
  type StyleRegister,
  scanAntiSlop,
  segmentSentences,
  validateCrossFamilyRoles,
} from "@realtalk/core";
import { z } from "zod";
import { getPromptTrack } from "../prompts/index.js";
import type { RealTalkStore } from "../store/index.js";

const LineupJudgmentSchema = z.object({
  pickedIndex: z.number().int().min(0),
  reason: z.string().min(1),
  tells: z
    .array(
      z.object({
        dimension: z.string().min(1),
        quote: z.string().default(""),
        why: z.string().min(1),
        severity: z.enum(["fatal", "major", "minor"]).default("major"),
      }),
    )
    .default([]),
  indistinguishableIf: z.string().default(""),
});

const FidelityResultSchema = z.object({
  passed: z.boolean(),
  missingFacts: z.array(z.string()).default([]),
  addedHallucinations: z.array(z.string()).default([]),
});

const RubricOutputSchema = z.object({
  voiceAuthenticity: z.number().min(1).max(5),
  argumentDepth: z.number().min(1).max(5),
  antiSlopCleanliness: z.number().min(1).max(5),
  channelFit: z.number().min(1).max(5),
  concreteSpecificity: z.number().min(1).max(5),
  openingHook: z.number().min(1).max(5),
  dimensionNotes: z.record(z.string(), z.string()).default({}),
  topFixes: z.array(z.string()).default([]),
  notes: z.string().min(1),
});

function measureLength(text: string, lang: Lang): number {
  const m = measureTextUnits(text);
  return lang === "zh" ? m.zhEquivalentUnits : m.latinWords;
}

export function alignExcerptNaturalBoundary(
  docText: string,
  lang: Lang,
  targetLen: number,
  toleranceRatio: number,
): string | undefined {
  const minLen = Math.max(10, Math.floor(targetLen * (1 - toleranceRatio)));
  const maxLen = Math.ceil(targetLen * (1 + toleranceRatio));
  const fullLen = measureLength(docText, lang);
  if (fullLen >= minLen && fullLen <= maxLen) return docText;

  const paras = docText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paras.length > 1) {
    let buf = "";
    for (const p of paras) {
      const cand = buf ? `${buf}\n\n${p}` : p;
      const candLen = measureLength(cand, lang);
      if (candLen <= maxLen) {
        buf = cand;
        if (candLen >= minLen) return buf;
      } else if (!buf) {
        break;
      } else {
        break;
      }
    }
    const bufLen = measureLength(buf, lang);
    if (buf && bufLen >= minLen && bufLen <= maxLen) return buf;
  }

  const sents = segmentSentences(docText, lang);
  let sentBuf = "";
  for (const s of sents) {
    const sep = lang === "zh" ? "" : " ";
    const cand = sentBuf ? `${sentBuf}${sep}${s}` : s;
    const candLen = measureLength(cand, lang);
    if (candLen <= maxLen) {
      sentBuf = cand;
      if (candLen >= minLen) return sentBuf;
    } else if (!sentBuf) {
      return undefined;
    } else {
      break;
    }
  }

  const finalLen = measureLength(sentBuf, lang);
  return sentBuf && finalLen >= minLen && finalLen <= maxLen ? sentBuf : undefined;
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithIndex<T>(items: T[], rng: () => number = Math.random): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

export function computeFoolScore(
  caughtCount: number,
  shuffles: number,
  nDistractors: number,
): number {
  if (shuffles <= 0 || nDistractors <= 0) return 0;
  const pickRate = caughtCount / shuffles;
  const baselineChance = 1 / (nDistractors + 1);
  const raw = (1 - pickRate) / (1 - baselineChance);
  return Math.max(0, Math.min(1, raw));
}

class ConcurrencySemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export class SqliteBlindLineupJudge implements BlindLineupJudge {
  constructor(
    private readonly store: RealTalkStore,
    private readonly llm: LlmClient,
    private readonly config: RealTalkConfig,
    private readonly semaphore?: ConcurrencySemaphore,
  ) {}

  private async runLineupWithRole(params: {
    role: "judge" | "judgeSecondary";
    draftText: string;
    distractors: string[];
    shuffles: number;
    lang: Lang;
    register?: StyleRegister;
    evalMode?: "same_author" | "general_human";
    shortPostKind?: "original" | "quote" | "reply";
    rng?: () => number;
  }): Promise<NonNullable<QualityReport["lineup"]>> {
    const nDistractors = params.distractors.length;
    const sem =
      this.semaphore ?? new ConcurrencySemaphore(Math.max(1, this.config.eval.concurrency ?? 6));

    const trialResults = await Promise.all(
      Array.from({ length: params.shuffles }, async () => {
        const slots = shuffleWithIndex(
          [
            { isAi: true, text: params.draftText },
            ...params.distractors.map((t) => ({ isAi: false, text: t })),
          ],
          params.rng,
        );
        const aiIndex = slots.findIndex((s) => s.isAi);

        const formattedSlots = slots
          .map((s, idx) => `--- CANDIDATE ${idx} ---\n${s.text}`)
          .join("\n\n");

        const judgment = await sem.run(() =>
          this.llm.generateObject({
            role: params.role as "judge",
            system: getPromptTrack(params.lang).buildLineupJudgeSystem({
              slotCount: slots.length,
              register: params.register,
              evalMode: params.evalMode,
              shortPostKind: params.shortPostKind,
            }),
            prompt: formattedSlots,
            schema: LineupJudgmentSchema,
            temperature: 0.2,
          }),
        );

        return {
          caught: judgment.data.pickedIndex === aiIndex,
          reason: judgment.data.reason,
          tells: judgment.data.tells.slice(0, 5),
          indistinguishableIf: judgment.data.indistinguishableIf,
        };
      }),
    );

    let caughtCount = 0;
    const caughtReasons: string[] = [];
    const tells: NonNullable<QualityReport["lineup"]>["tells"] = [];
    const indistinguishableIf: string[] = [];

    for (const r of trialResults) {
      if (r.caught) {
        caughtCount += 1;
        caughtReasons.push(r.reason);
        tells.push(...r.tells);
        if (r.indistinguishableIf) {
          indistinguishableIf.push(r.indistinguishableIf);
        }
      }
    }

    return {
      foolScore: computeFoolScore(caughtCount, params.shuffles, nDistractors),
      nDistractors,
      shuffles: params.shuffles,
      caughtReasons,
      tells,
      indistinguishableIf: indistinguishableIf.join(" | "),
      draftLength: measureLength(params.draftText, params.lang),
      distractorLengths: params.distractors.map((d) => measureLength(d, params.lang)),
    };
  }

  async evaluate(params: {
    draftText: string;
    styleId: string;
    lang: Lang;
    channel: Channel;
    register?: StyleRegister;
    evalMode?: "same_author" | "general_human";
    shortPostKind?: "original" | "quote" | "reply";
    excludeDocumentIds?: string[];
    shuffles?: number;
    rng?: () => number;
  }): Promise<{
    report?: QualityReport["lineup"];
    secondaryReport?: QualityReport["lineup"];
    warnings: string[];
    judgeSameFamily: boolean;
  }> {
    const warnings: string[] = [];
    const roles = resolveEffectiveRoles(this.config);
    const judgeSameFamily = roles.judgeSameFamily;
    const profile = this.store.getActiveProfile(params.styleId);
    const effectiveRegister: StyleRegister =
      params.register ??
      profile?.register ??
      (params.channel === "doc" ? "formal_doc" : "editorial");

    if (judgeSameFamily) {
      warnings.push(
        `Judge model (${roles.judge.model}) shares family with writer/fast; blind lineup result may be biased.`,
      );
    }

    const excluded = new Set(params.excludeDocumentIds ?? []);
    const allHeldOut = this.store
      .listDocuments(params.styleId, { isHeldOut: true, lang: params.lang })
      .filter((d) => !excluded.has(d.id));

    const normalize = this.config.eval.normalizeLineupText !== false;
    const normalizedDraft = normalize
      ? normalizeForLineup(params.draftText, params.lang)
      : params.draftText;
    const targetLen = Math.max(15, measureLength(normalizedDraft, params.lang));
    const desiredDistractors = this.config.eval.lineupDistractors;
    const shuffles = params.shuffles ?? this.config.eval.lineupShuffles;

    const pickFromDocs = (
      docs: typeof allHeldOut,
      tolerance: number,
      allowNearestFallback = false,
    ): string[] => {
      const picked: string[] = [];
      for (const doc of docs) {
        const cleanDocText = normalize
          ? normalizeForLineup(doc.cleanText, params.lang)
          : doc.cleanText;
        const excerpt = alignExcerptNaturalBoundary(
          cleanDocText,
          params.lang,
          targetLen,
          tolerance,
        );
        if (excerpt) {
          picked.push(excerpt);
        } else if (allowNearestFallback) {
          const sents = segmentSentences(cleanDocText, params.lang);
          let buf = "";
          for (const s of sents) {
            const sep = params.lang === "zh" ? "" : " ";
            const cand = buf ? `${buf}${sep}${s}` : s;
            if (buf && measureLength(cand, params.lang) > targetLen * 1.6) break;
            buf = cand;
            if (measureLength(buf, params.lang) >= targetLen * 0.6) break;
          }
          if (buf) picked.push(buf);
        }
        if (picked.length >= desiredDistractors) break;
      }
      return picked;
    };

    const sameChannelDocs = allHeldOut.filter((d) => d.channel === params.channel);
    let distractors = pickFromDocs(sameChannelDocs, 0.15);

    if (distractors.length < desiredDistractors) {
      if (sameChannelDocs.length < desiredDistractors) {
        warnings.push(
          `Held-out samples for (${params.lang}, ${params.channel}) < ${desiredDistractors}; widened lineup to cross-channel held-out docs.`,
        );
      }
      distractors = pickFromDocs(allHeldOut, 0.15);
    }

    if (distractors.length < desiredDistractors) {
      warnings.push("Widened Blind Lineup distractor length tolerance to ±35%.");
      distractors = pickFromDocs(allHeldOut, 0.35);
    }

    if (distractors.length < 2 && allHeldOut.length >= 2) {
      warnings.push(
        "Used nearest natural-boundary held-out excerpts to assemble minimal Blind Lineup.",
      );
      distractors = pickFromDocs(allHeldOut, 0.35, true);
    }

    if (distractors.length < 2) {
      warnings.push(
        `Skipped Blind Lineup: only ${distractors.length} valid held-out distractors available for lang "${params.lang}" (minimum 2 required).`,
      );
      return { report: undefined, warnings, judgeSameFamily };
    }

    const nDistractors = Math.min(desiredDistractors, distractors.length);
    if (nDistractors < desiredDistractors) {
      warnings.push(
        `Reduced Blind Lineup distractors from ${desiredDistractors} to ${nDistractors} due to limited held-out corpus.`,
      );
    }
    const activeDistractors = distractors.slice(0, nDistractors);

    const primary = await this.runLineupWithRole({
      role: "judge",
      draftText: normalizedDraft,
      distractors: activeDistractors,
      shuffles,
      lang: params.lang,
      register: effectiveRegister,
      evalMode: params.evalMode,
      shortPostKind: params.shortPostKind,
      rng: params.rng,
    });

    if (!roles.judgeSecondary) {
      return { report: primary, warnings, judgeSameFamily };
    }

    // Dual-judge aggregation (M4)
    const secondary = await this.runLineupWithRole({
      role: "judgeSecondary",
      draftText: normalizedDraft,
      distractors: activeDistractors,
      shuffles,
      lang: params.lang,
      register: effectiveRegister,
      evalMode: params.evalMode,
      shortPostKind: params.shortPostKind,
      rng: params.rng,
    });

    return {
      report: {
        foolScore: (primary.foolScore + secondary.foolScore) / 2,
        nDistractors,
        shuffles,
        caughtReasons: [...primary.caughtReasons, ...secondary.caughtReasons],
        tells: [...(primary.tells ?? []), ...(secondary.tells ?? [])],
        indistinguishableIf: [primary.indistinguishableIf, secondary.indistinguishableIf]
          .filter(Boolean)
          .join(" | "),
      },
      secondaryReport: secondary,
      warnings,
      judgeSameFamily,
    };
  }
}

export async function evaluateRubric(params: {
  llm: LlmClient;
  draftText: string;
  profile: StyleProfile;
  channel: Channel;
  lang?: Lang;
}): Promise<RubricScores> {
  const lang = params.lang ?? detectLang(params.draftText);
  const register: StyleRegister =
    params.profile.register ?? (params.channel === "doc" ? "formal_doc" : "editorial");
  const res = await params.llm.generateObject({
    role: "judge",
    system: getPromptTrack(lang).buildRubricSystem({ register }),
    prompt: `CHANNEL: ${params.channel}\nSTYLE GUIDE:\n${params.profile.styleGuideMarkdown.slice(0, 1000)}\n\nDRAFT:\n${params.draftText}`,
    schema: RubricOutputSchema,
    temperature: 0.2,
  });

  const d = res.data;
  const overall =
    (d.voiceAuthenticity + d.argumentDepth + d.antiSlopCleanliness + d.channelFit) / 4;
  const overall6 =
    (d.voiceAuthenticity +
      d.argumentDepth +
      d.antiSlopCleanliness +
      d.channelFit +
      d.concreteSpecificity +
      d.openingHook) /
    6;
  return { ...d, overall, overall6 };
}

export async function checkFidelity(params: {
  llm: LlmClient;
  originalText: string;
  rewrittenText: string;
  lang?: Lang;
}): Promise<{ passed: boolean; missingFacts: string[]; addedHallucinations: string[] }> {
  const lang = params.lang ?? detectLang(params.originalText);
  const res = await params.llm.generateObject({
    role: "fast",
    system: getPromptTrack(lang).buildFidelitySystem(),
    prompt: `ORIGINAL:\n${params.originalText}\n\nREWRITTEN:\n${params.rewrittenText}`,
    schema: FidelityResultSchema,
    temperature: 0.1,
  });
  return res.data;
}

export async function evaluateDraftQuality(params: {
  store: RealTalkStore;
  llm?: LlmClient;
  config: RealTalkConfig;
  styleId: string;
  draftText: string;
  channel: Channel;
  lang?: Lang;
  profile?: StyleProfile;
  excludeContextText?: string;
  excludeDocumentIds?: string[];
  runLineup?: boolean;
  runRubric?: boolean;
  shuffles?: number;
}): Promise<QualityReport> {
  const profile = params.profile ?? params.store.getActiveProfile(params.styleId);
  const lang = params.lang ?? detectLang(params.draftText);
  const warnings: string[] = [];

  const stylometricDistance = profile
    ? computeStylometricDistance({
        draftText: params.draftText,
        lang,
        measurements: profile.measurements,
      })
    : 0;

  if (!profile) {
    warnings.push(
      `No active StyleProfile for "${params.styleId}"; stylometricDistance defaulted to 0.`,
    );
  }

  const slopHits = scanAntiSlop({
    text: params.draftText,
    lang,
    channel: params.channel,
    profile,
    whitelistTerms: params.config.antislop?.whitelistTerms,
  });
  const slopScore = computeSlopScore({
    text: params.draftText,
    lang,
    channel: params.channel,
    profile,
    whitelistTerms: params.config.antislop?.whitelistTerms,
  });

  const allCorpusDocs = params.store
    .listDocuments(params.styleId)
    .filter((d) => !(params.excludeDocumentIds ?? []).includes(d.id))
    .map((d) => ({ sourceLabel: d.sourceLabel, cleanText: d.cleanText }));

  const verbatim = checkVerbatimOverlap({
    draftText: params.draftText,
    corpusDocs: allCorpusDocs,
    lang,
    excludeContextText: params.excludeContextText,
    thresholdZhUnits: params.config.eval.verbatimThresholdZhUnits,
    thresholdEnWords: params.config.eval.verbatimThresholdEnWords,
  });

  if (verbatim.flagged) {
    warnings.push(
      `Verbatim overlap detected (${verbatim.maxNgram} ${verbatim.unit}s >= ${verbatim.threshold}) matching "${verbatim.matchedSource}".`,
    );
  }

  let lineup: QualityReport["lineup"];
  let secondaryLineup: QualityReport["secondaryLineup"];
  let rubric: RubricScores | undefined;
  let judgeSameFamily = resolveEffectiveRoles(params.config).judgeSameFamily;

  if (params.runLineup && params.llm) {
    const judge = new SqliteBlindLineupJudge(params.store, params.llm, params.config);
    const judgeOut = await judge.evaluate({
      draftText: params.draftText,
      styleId: params.styleId,
      lang,
      channel: params.channel,
      excludeDocumentIds: params.excludeDocumentIds,
      shuffles: params.shuffles,
    });
    lineup = judgeOut.report;
    secondaryLineup = judgeOut.secondaryReport;
    judgeSameFamily = judgeOut.judgeSameFamily;
    warnings.push(...judgeOut.warnings);
  }

  if (params.runRubric && params.llm && profile) {
    rubric = await evaluateRubric({
      llm: params.llm,
      draftText: params.draftText,
      profile,
      channel: params.channel,
      lang,
    });
  }

  return {
    lineup,
    secondaryLineup,
    rubric,
    stylometricDistance,
    slopHits,
    slopScore,
    verbatim,
    warnings,
    judgeSameFamily,
  };
}

export async function buildBackTranslationEvalDataset(params: {
  store: RealTalkStore;
  llm: LlmClient;
  styleId: string;
  maxItems?: number;
}): Promise<{ datasetId: string; items: EvalDatasetItem[] }> {
  params.store.requireStyle(params.styleId);
  const profile = params.store.getActiveProfile(params.styleId);
  const defaultChannel: Channel = profile?.register === "formal_doc" ? "doc" : "newsletter";
  const heldOutDocs = params.store.listDocuments(params.styleId, { isHeldOut: true });
  if (heldOutDocs.length === 0) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `Style "${params.styleId}" has 0 held-out documents to build an eval dataset`,
    );
  }

  const limit = Math.min(params.maxItems ?? 20, heldOutDocs.length);
  const selected = heldOutDocs.slice(0, limit);
  const sem = new ConcurrencySemaphore(4);

  const items: EvalDatasetItem[] = await Promise.all(
    selected.map((doc) =>
      sem.run(async () => {
        const docLang = doc.lang as Lang;
        const docChannel = (doc.channel as Channel | null) ?? defaultChannel;
        const docRegister: StyleRegister =
          docChannel === "doc" ? "formal_doc" : (profile?.register ?? "editorial");
        const res = await params.llm.generateObject({
          role: "fast",
          system: getPromptTrack(docLang).buildBriefExtractorSystem({ register: docRegister }),
          prompt: doc.cleanText.slice(0, 12_000),
          schema: MasterBriefSchema,
          temperature: 0.2,
        });

        return {
          id: `eval_${randomUUID().slice(0, 10)}`,
          sourceDocumentId: doc.id,
          lang: doc.lang as Lang,
          channel: docChannel,
          brief: res.data,
          realText: doc.cleanText,
        };
      }),
    ),
  );

  const saved = params.store.saveEvalDataset(params.styleId, items);
  return { datasetId: saved.id, items };
}

/**
 * A/A Blind Lineup sanity check: treat authentic held-out documents as "drafts"
 * against other held-out distractors. A fair, leak-free lineup ruler should score >= 0.80.
 */
export async function runBlindLineupSanityCheck(params: {
  store: RealTalkStore;
  llm: LlmClient;
  config: RealTalkConfig;
  styleId: string;
  samples?: number;
  shuffles?: number;
  concurrency?: number;
}): Promise<{
  styleId: string;
  normalized: boolean;
  sampleCount: number;
  avgRealDocFoolScore: number;
  passed: boolean;
  items: Array<{
    documentId: string;
    sourceLabel: string;
    foolScore?: number;
    draftLength?: number;
    distractorLengths?: number[];
    warnings: string[];
    caughtReasons: string[];
  }>;
}> {
  params.store.requireStyle(params.styleId);
  const profile = params.store.getActiveProfile(params.styleId);
  const defaultChannel: Channel = profile?.register === "formal_doc" ? "doc" : "newsletter";
  const heldOut = params.store.listDocuments(params.styleId, { isHeldOut: true });
  if (heldOut.length < 3) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `Style "${params.styleId}" requires at least 3 held-out documents for A/A sanity check (found ${heldOut.length})`,
    );
  }
  const n = Math.min(params.samples ?? 5, heldOut.length);
  const selected = heldOut.slice(0, n);
  const sem = new ConcurrencySemaphore(
    Math.max(1, params.concurrency ?? params.config.eval.concurrency ?? 6),
  );
  const judge = new SqliteBlindLineupJudge(params.store, params.llm, params.config, sem);

  const items = await Promise.all(
    selected.map(async (doc) => {
      const docChannel = (doc.channel as Channel | null) ?? defaultChannel;
      const res = await judge.evaluate({
        draftText: doc.cleanText,
        styleId: params.styleId,
        lang: doc.lang as Lang,
        channel: docChannel,
        register: docChannel === "doc" ? "formal_doc" : profile?.register,
        excludeDocumentIds: [doc.id],
        shuffles: params.shuffles,
      });
      return {
        documentId: doc.id,
        sourceLabel: doc.sourceLabel,
        foolScore: res.report?.foolScore,
        draftLength: res.report?.draftLength,
        distractorLengths: res.report?.distractorLengths,
        warnings: res.warnings,
        caughtReasons: res.report?.caughtReasons ?? [],
      };
    }),
  );

  const valid = items.map((i) => i.foolScore).filter((v): v is number => v !== undefined);
  const avgRealDocFoolScore =
    valid.length === 0 ? 0 : valid.reduce((a, b) => a + b, 0) / valid.length;

  return {
    styleId: params.styleId,
    normalized: params.config.eval.normalizeLineupText !== false,
    sampleCount: items.length,
    avgRealDocFoolScore,
    passed: avgRealDocFoolScore >= 0.8,
    items,
  };
}

export type EvalGenerateFn = (
  item: EvalDatasetItem,
  retryFeedback?: string[],
) => Promise<{
  text: string;
  report: QualityReport;
}>;

export async function runBackTranslationEval(params: {
  store: RealTalkStore;
  llm: LlmClient;
  config: RealTalkConfig;
  styleId: string;
  datasetId?: string;
  concurrency?: number;
  includeBaseline?: boolean;
  includeRubric?: boolean;
  generateRealTalk: EvalGenerateFn;
}): Promise<
  EvalRunReport & {
    items: Array<{
      itemId: string;
      realTalkFool?: number;
      baselineFool?: number;
      rubricOverall?: number;
    }>;
  }
> {
  const style = params.store.requireStyle(params.styleId);
  const profile = params.store.getActiveProfile(params.styleId);
  const dataset = params.datasetId
    ? params.store.getEvalDatasetById(params.datasetId, params.styleId)
    : params.store.getLatestEvalDataset(params.styleId);
  if (!dataset || dataset.items.length === 0) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      params.datasetId
        ? `Eval dataset "${params.datasetId}" not found for style "${params.styleId}".`
        : `No eval dataset found for style "${params.styleId}". Run eval build first.`,
    );
  }

  const concurrency = Math.max(1, params.concurrency ?? params.config.eval.concurrency ?? 6);
  const judgeSem = new ConcurrencySemaphore(concurrency);
  const judge = new SqliteBlindLineupJudge(params.store, params.llm, params.config, judgeSem);
  const roles = resolveEffectiveRoles(params.config);

  const itemResults = await Promise.all(
    dataset.items.map(async (item) => {
      const maxAttempts = Math.max(1, params.config.eval.maxVerifyAttempts);
      let best: {
        out: Awaited<ReturnType<EvalGenerateFn>>;
        judge: Awaited<ReturnType<typeof judge.evaluate>>;
        fool: number;
        feedback: string[];
      } | null = null;
      let retryFeedback: string[] | undefined;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const out = await params.generateRealTalk(item, retryFeedback);
        const judged = await judge.evaluate({
          draftText: out.text,
          styleId: params.styleId,
          lang: item.lang,
          channel: item.channel,
          excludeDocumentIds: [item.sourceDocumentId],
        });
        const fool = judged.report?.foolScore ?? 0;
        const feedback = [
          ...(judged.report?.caughtReasons ?? []),
          ...(judged.report?.tells ?? []).map(
            (t) =>
              `[${t.severity}] ${t.dimension}: ${t.why}${t.quote ? ` (e.g. "${t.quote}")` : ""}`,
          ),
          ...(judged.report?.indistinguishableIf
            ? [`To become indistinguishable: ${judged.report.indistinguishableIf}`]
            : []),
        ];
        if (!best || fool > best.fool) {
          best = { out, judge: judged, fool, feedback };
        }
        if (fool >= params.config.eval.passThreshold) break;
        retryFeedback = best.feedback;
      }

      const rtOut = best!.out;
      const rtJudge = best!.judge;
      const rtFool = best!.fool;

      // Run Rubric and optional Baseline concurrently under the same judge semaphore
      const [rubric, baseFool] = await Promise.all([
        params.includeRubric && profile
          ? judgeSem.run(() =>
              evaluateRubric({
                llm: params.llm,
                draftText: rtOut.text,
                profile,
                channel: item.channel,
                lang: item.lang,
              }),
            )
          : Promise.resolve(undefined),
        params.includeBaseline
          ? (async () => {
              const briefText =
                item.lang === "zh"
                  ? [
                      `主题：${item.brief.thesis}`,
                      `受众：${item.brief.targetAudience}`,
                      `立场：${item.brief.stance}`,
                      `要点：${item.brief.keyEvidence.join("；")}`,
                    ].join("\n")
                  : [
                      `Thesis: ${item.brief.thesis}`,
                      `Audience: ${item.brief.targetAudience}`,
                      `Stance: ${item.brief.stance}`,
                      `Key evidence: ${item.brief.keyEvidence.join("; ")}`,
                    ].join("\n");

              const rawPromptRes = await params.llm.generateText({
                role: "writer",
                system:
                  item.lang === "zh"
                    ? "你是一个专业中文写作助手。"
                    : "You are a helpful writing assistant.",
                prompt:
                  item.lang === "zh"
                    ? `请用 ${style.name} 的风格，根据以下要点写一篇 ${item.channel} 文章：\n${briefText}`
                    : `Write a ${item.channel} post in the style of ${style.name} based on the following brief:\n${briefText}`,
                temperature: 0.7,
              });

              const baseJudge = await judge.evaluate({
                draftText: rawPromptRes.text,
                styleId: params.styleId,
                lang: item.lang,
                channel: item.channel,
                excludeDocumentIds: [item.sourceDocumentId],
              });
              return baseJudge.report?.foolScore;
            })()
          : Promise.resolve(undefined),
      ]);

      const units =
        item.lang === "zh"
          ? Math.max(measureTextUnits(rtOut.text).zhEquivalentUnits, 1)
          : Math.max(measureTextUnits(rtOut.text).latinWords, 1);
      const blockHits = rtOut.report.slopHits.filter((h) => h.severity === "block").length;

      return {
        rtFool,
        baseFool,
        slopRate: (blockHits * 1000) / units,
        distance: rtOut.report.stylometricDistance,
        rubricOverall: rubric?.overall,
        verbatimFlagged: rtOut.report.verbatim.flagged,
        detail: {
          itemId: item.id,
          realTalkFool: rtFool,
          baselineFool: baseFool,
          rubricOverall: rubric?.overall,
          rubricOverall6: rubric?.overall6,
          attempts: maxAttempts,
          caughtReasons: best!.feedback,
          tells: rtJudge.report?.tells ?? [],
          indistinguishableIf: rtJudge.report?.indistinguishableIf,
          topFixes: rubric?.topFixes,
          dimensionNotes: rubric?.dimensionNotes,
          lineupWarnings: rtJudge.warnings,
          draftLength: rtJudge.report?.draftLength,
          distractorLengths: rtJudge.report?.distractorLengths,
        },
      };
    }),
  );

  const rtFools = itemResults.map((r) => r.rtFool).filter((v): v is number => v !== undefined);
  const baseFools = itemResults.map((r) => r.baseFool).filter((v): v is number => v !== undefined);
  const slopRates = itemResults.map((r) => r.slopRate);
  const distances = itemResults.map((r) => r.distance);
  const rubricScores = itemResults
    .map((r) => r.rubricOverall)
    .filter((v): v is number => v !== undefined);
  const verbatimFlaggedCount = itemResults.filter((r) => r.verbatimFlagged).length;
  const itemDetails = itemResults.map((r) => r.detail);

  const avg = (arr: number[]) =>
    arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;

  const report: EvalRunReport = {
    runId: `run_${randomUUID().slice(0, 12)}`,
    datasetId: dataset.id,
    modelId: roles.writer.model,
    profileVersion: profile?.version,
    baselineAvgFoolScore:
      params.includeBaseline && baseFools.length > 0 ? avg(baseFools) : undefined,
    realTalkAvgFoolScore: avg(rtFools),
    avgSlopPer1k: avg(slopRates),
    avgStylometricDistance: avg(distances),
    avgRubricScore: rubricScores.length > 0 ? avg(rubricScores) : undefined,
    verbatimFlaggedCount,
  };

  params.store.saveEvalRun(report, { report, items: itemDetails });
  return { ...report, items: itemDetails };
}

export function getEvalHistory(store: RealTalkStore, styleId: string) {
  store.requireStyle(styleId);
  const runs = store.listEvalRuns(styleId);
  return runs.map((run, idx) => {
    const prev = idx > 0 ? runs[idx - 1] : undefined;
    return {
      ...run,
      deltaFoolScore: prev ? run.realTalkAvgFoolScore - prev.realTalkAvgFoolScore : undefined,
      deltaStylometricDistance: prev
        ? run.avgStylometricDistance - prev.avgStylometricDistance
        : undefined,
    };
  });
}

export interface ShortPostEvalDeps {
  store: RealTalkStore;
  llm: LlmClient;
  config: RealTalkConfig;
  fixture: ShortPostFixture;
  styleId: string;
  profile: StyleProfile;
  seed?: number;
  maxItems?: number;
  includeBaseline?: boolean;
  includeRubric?: boolean;
  allowSameFamily?: boolean;
  minFoolScore?: number;
  maxAvgSlopPer1k?: number;
  maxAvgSlopScore?: number;
  generateShortPost: (params: {
    item: ShortPostFixture["evalItems"][number];
    retryFeedback?: string[];
  }) => Promise<{ text: string; report: QualityReport }>;
}

export async function runShortPostEval(deps: ShortPostEvalDeps): Promise<ShortPostEvalReport> {
  const { store, llm, config, fixture, styleId, profile } = deps;
  validateCrossFamilyRoles(config, {
    checkCritic: true,
    checkJudge: true,
    failClosed: true,
    allowSameFamily: deps.allowSameFamily,
  });

  const seed = deps.seed ?? 42;
  const rng = createSeededRng(seed);
  const roles = resolveEffectiveRoles(config);
  const concurrency = Math.max(1, config.eval.concurrency ?? 6);
  const judgeSem = new ConcurrencySemaphore(concurrency);
  const judge = new SqliteBlindLineupJudge(store, llm, config, judgeSem);

  const evalPool = fixture.evalItems
    .filter((it) => it.split === "eval")
    .slice(0, deps.maxItems ?? fixture.evalItems.length);
  if (evalPool.length === 0) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `Short-post fixture "${fixture.name}" has 0 eval items.`,
    );
  }

  const results = await Promise.all(
    evalPool.map(async (item) => {
      const out = await deps.generateShortPost({ item });
      const judged = await judge.evaluate({
        draftText: out.text,
        styleId,
        lang: item.lang,
        channel: "x",
        excludeDocumentIds: [item.id],
        rng,
      });
      const foolScore = judged.report?.foolScore ?? 0;

      const [rubric, baselineFoolScore] = await Promise.all([
        deps.includeRubric
          ? judgeSem.run(() =>
              evaluateRubric({
                llm,
                draftText: out.text,
                profile,
                channel: "x",
                lang: item.lang,
              }),
            )
          : Promise.resolve(undefined),
        deps.includeBaseline
          ? (async () => {
              const rawRes = await llm.generateText({
                role: "writer",
                system:
                  item.lang === "zh"
                    ? "你是一个中文社交写作助手。"
                    : "You are a helpful social media writer.",
                prompt:
                  item.lang === "zh"
                    ? `请写一条简短自然的 X 帖子（15-45 词），不要使用列表或套话：\n${item.spark}`
                    : `Write a short X post (15-45 words) about:\n${item.spark}`,
                temperature: 0.7,
              });
              const baseJ = await judge.evaluate({
                draftText: rawRes.text,
                styleId,
                lang: item.lang,
                channel: "x",
                excludeDocumentIds: [item.id],
                rng,
              });
              return baseJ.report?.foolScore;
            })()
          : Promise.resolve(undefined),
      ]);

      const metrics = measureTextUnits(out.text);
      const scaleUnits =
        item.lang === "zh"
          ? Math.max(metrics.zhEquivalentUnits, 1)
          : Math.max(metrics.latinWords, 1);
      const blockHits = out.report.slopHits.filter((h) => h.severity === "block").length;
      const slopPer1k = (blockHits * 1000) / scaleUnits;
      const slopScore =
        out.report.slopScore ??
        computeSlopScore({
          text: out.text,
          lang: item.lang,
          channel: "x",
          profile,
          whitelistTerms: config.antislop?.whitelistTerms,
        });

      const itemReport: ShortPostEvalItemReport = {
        id: item.id,
        author: item.author,
        draftText: out.text,
        foolScore,
        baselineFoolScore,
        rubricOverall: rubric?.overall,
        slopHitsCount: out.report.slopHits.length,
        slopPer1k,
        slopScore,
        stylometricDistance: out.report.stylometricDistance,
        criticStatus: out.report.criticStatus,
        criticRounds: out.report.criticRounds,
        caughtReasons: judged.report?.caughtReasons ?? [],
      };
      return itemReport;
    }),
  );

  const avg = (arr: number[]) =>
    arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;

  const foolScores = results.map((r) => r.foolScore).filter((v): v is number => v !== undefined);
  const baseScores = results
    .map((r) => r.baselineFoolScore)
    .filter((v): v is number => v !== undefined);
  const rubricScores = results
    .map((r) => r.rubricOverall)
    .filter((v): v is number => v !== undefined);

  const realTalkAvgFoolScore = avg(foolScores);
  const baselineAvgFoolScore = baseScores.length > 0 ? avg(baseScores) : undefined;
  const avgRubricScore = rubricScores.length > 0 ? avg(rubricScores) : undefined;
  const avgSlopPer1k = avg(results.map((r) => r.slopPer1k));
  const avgSlopScore = avg(results.map((r) => r.slopScore));
  const antiSlopHitRate = results.filter((r) => r.slopHitsCount > 0).length / results.length;
  const avgStylometricDistance = avg(results.map((r) => r.stylometricDistance));

  const regressions: string[] = [];
  const minFool = deps.minFoolScore ?? fixture.thresholds?.minFoolScore;
  const maxSlop1k = deps.maxAvgSlopPer1k ?? fixture.thresholds?.maxAvgSlopPer1k;
  const maxSlopScore = deps.maxAvgSlopScore ?? fixture.thresholds?.maxAvgSlopScore;
  const maxDist = fixture.thresholds?.maxAvgStylometricDistance;
  const minRubric = fixture.thresholds?.minRubricOverall;

  if (minFool !== undefined && realTalkAvgFoolScore < minFool) {
    regressions.push(
      `realTalkAvgFoolScore ${realTalkAvgFoolScore.toFixed(3)} < threshold ${minFool.toFixed(3)}`,
    );
  }
  if (maxSlop1k !== undefined && avgSlopPer1k > maxSlop1k) {
    regressions.push(`avgSlopPer1k ${avgSlopPer1k.toFixed(2)} > threshold ${maxSlop1k.toFixed(2)}`);
  }
  if (maxSlopScore !== undefined && avgSlopScore > maxSlopScore) {
    regressions.push(
      `avgSlopScore ${avgSlopScore.toFixed(2)} > threshold ${maxSlopScore.toFixed(2)}`,
    );
  }
  if (maxDist !== undefined && avgStylometricDistance > maxDist) {
    regressions.push(
      `avgStylometricDistance ${avgStylometricDistance.toFixed(3)} > threshold ${maxDist.toFixed(3)}`,
    );
  }
  if (minRubric !== undefined && avgRubricScore !== undefined && avgRubricScore < minRubric) {
    regressions.push(
      `avgRubricScore ${avgRubricScore.toFixed(2)} < threshold ${minRubric.toFixed(2)}`,
    );
  }

  return {
    fixtureName: fixture.name,
    fixtureVersion: fixture.version,
    styleId,
    seed,
    itemCount: results.length,
    realTalkAvgFoolScore,
    baselineAvgFoolScore,
    avgRubricScore,
    avgSlopPer1k,
    avgSlopScore,
    antiSlopHitRate,
    avgStylometricDistance,
    passed: regressions.length === 0,
    regressions,
    rolesUsed: {
      writer: {
        provider: roles.writer.provider,
        model: roles.writer.model,
        family: roles.writer.resolvedFamily,
      },
      critic: {
        provider: roles.critic.provider,
        model: roles.critic.model,
        family: roles.critic.resolvedFamily,
      },
      judge: {
        provider: roles.judge.provider,
        model: roles.judge.model,
        family: roles.judge.resolvedFamily,
      },
    },
    items: results,
  };
}

export * from "./multi-judge.js";
export * from "./paired-decision.js";
