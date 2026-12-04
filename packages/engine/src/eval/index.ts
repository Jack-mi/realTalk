import { randomUUID } from "node:crypto";
import {
  type BlindLineupJudge,
  type Channel,
  checkVerbatimOverlap,
  computeStylometricDistance,
  detectLang,
  type EvalDatasetItem,
  type EvalRunReport,
  type Lang,
  type LlmClient,
  MasterBriefSchema,
  measureTextUnits,
  type QualityReport,
  type RealTalkConfig,
  RealTalkError,
  type RubricScores,
  resolveEffectiveRoles,
  type StyleProfile,
  scanAntiSlop,
  segmentSentences,
} from "@realtalk/core";
import { z } from "zod";
import type { RealTalkStore } from "../store/index.js";

const LineupJudgmentSchema = z.object({
  pickedIndex: z.number().int().min(0),
  reason: z.string().min(1),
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

function shuffleWithIndex<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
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

export class SqliteBlindLineupJudge implements BlindLineupJudge {
  constructor(
    private readonly store: RealTalkStore,
    private readonly llm: LlmClient,
    private readonly config: RealTalkConfig,
  ) {}

  private async runLineupWithRole(params: {
    role: "judge" | "judgeSecondary";
    draftText: string;
    distractors: string[];
    shuffles: number;
  }): Promise<NonNullable<QualityReport["lineup"]>> {
    const nDistractors = params.distractors.length;
    let caughtCount = 0;
    const caughtReasons: string[] = [];

    for (let trial = 0; trial < params.shuffles; trial++) {
      const slots = shuffleWithIndex([
        { isAi: true, text: params.draftText },
        ...params.distractors.map((t) => ({ isAi: false, text: t })),
      ]);
      const aiIndex = slots.findIndex((s) => s.isAi);

      const formattedSlots = slots
        .map((s, idx) => `--- CANDIDATE ${idx} ---\n${s.text}`)
        .join("\n\n");

      const judgment = await this.llm.generateObject({
        role: params.role as "judge",
        system: [
          "You are an expert forensic literary critic.",
          `Below are ${slots.length} writing samples (indices 0..${slots.length - 1}). All except ONE are authentic excerpts written by the same human author; ONE sample is an AI imitation.`,
          "Analyze voice cadence, punctuation rhythm, concrete specificity, and any subtle AI tells. Identify the single AI-generated candidate index and explain why.",
          `Return JSON: { "pickedIndex": <integer 0..${slots.length - 1}>, "reason": "<concise explanation>" }.`,
        ].join("\n"),
        prompt: formattedSlots,
        schema: LineupJudgmentSchema,
        temperature: 0.2,
      });

      if (judgment.data.pickedIndex === aiIndex) {
        caughtCount += 1;
        caughtReasons.push(judgment.data.reason);
      }
    }

    return {
      foolScore: computeFoolScore(caughtCount, params.shuffles, nDistractors),
      nDistractors,
      shuffles: params.shuffles,
      caughtReasons,
    };
  }

  async evaluate(params: {
    draftText: string;
    styleId: string;
    lang: Lang;
    channel: Channel;
    excludeDocumentIds?: string[];
    shuffles?: number;
  }): Promise<{
    report?: QualityReport["lineup"];
    secondaryReport?: QualityReport["lineup"];
    warnings: string[];
    judgeSameFamily: boolean;
  }> {
    const warnings: string[] = [];
    const roles = resolveEffectiveRoles(this.config);
    const judgeSameFamily = roles.judgeSameFamily;

    if (judgeSameFamily) {
      warnings.push(
        `Judge model (${roles.judge.model}) shares family with writer/fast; blind lineup result may be biased.`,
      );
    }

    const excluded = new Set(params.excludeDocumentIds ?? []);
    const allHeldOut = this.store
      .listDocuments(params.styleId, { isHeldOut: true, lang: params.lang })
      .filter((d) => !excluded.has(d.id));

    const targetLen = Math.max(15, measureLength(params.draftText, params.lang));
    const desiredDistractors = this.config.eval.lineupDistractors;
    const shuffles = params.shuffles ?? this.config.eval.lineupShuffles;

    const pickFromDocs = (
      docs: typeof allHeldOut,
      tolerance: number,
      allowNearestFallback = false,
    ): string[] => {
      const picked: string[] = [];
      for (const doc of docs) {
        const excerpt = alignExcerptNaturalBoundary(
          doc.cleanText,
          params.lang,
          targetLen,
          tolerance,
        );
        if (excerpt) {
          picked.push(excerpt);
        } else if (allowNearestFallback) {
          const sents = segmentSentences(doc.cleanText, params.lang);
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
      draftText: params.draftText,
      distractors: activeDistractors,
      shuffles,
    });

    if (!roles.judgeSecondary) {
      return { report: primary, warnings, judgeSameFamily };
    }

    // Dual-judge aggregation (M4)
    const secondary = await this.runLineupWithRole({
      role: "judgeSecondary",
      draftText: params.draftText,
      distractors: activeDistractors,
      shuffles,
    });

    return {
      report: {
        foolScore: (primary.foolScore + secondary.foolScore) / 2,
        nDistractors,
        shuffles,
        caughtReasons: [...primary.caughtReasons, ...secondary.caughtReasons],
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
}): Promise<RubricScores> {
  const res = await params.llm.generateObject({
    role: "judge",
    system: [
      "You are an editorial rubric evaluator.",
      "Score the draft from 1 to 5 on four dimensions:",
      "- voiceAuthenticity: how closely cadence, persona, and lexicon match the StyleProfile",
      "- argumentDepth: concrete evidence density and non-obvious insight",
      "- antiSlopCleanliness: freedom from AI clichés, hollow transitions, and PR buzzwords",
      "- channelFit: structural fit for the target channel",
      "Return JSON: { voiceAuthenticity, argumentDepth, antiSlopCleanliness, channelFit, notes }.",
    ].join("\n"),
    prompt: `CHANNEL: ${params.channel}\nSTYLE GUIDE:\n${params.profile.styleGuideMarkdown.slice(0, 1000)}\n\nDRAFT:\n${params.draftText}`,
    schema: RubricOutputSchema,
    temperature: 0.2,
  });

  const d = res.data;
  const overall =
    (d.voiceAuthenticity + d.argumentDepth + d.antiSlopCleanliness + d.channelFit) / 4;
  return { ...d, overall };
}

export async function checkFidelity(params: {
  llm: LlmClient;
  originalText: string;
  rewrittenText: string;
}): Promise<{ passed: boolean; missingFacts: string[]; addedHallucinations: string[] }> {
  const res = await params.llm.generateObject({
    role: "fast",
    system: [
      "You are a strict factual fidelity auditor.",
      "Compare the ORIGINAL draft and the REWRITTEN draft.",
      "Check if any concrete numbers, benchmarks, names, technical claims, or core thesis points were dropped or distorted, or if fabricated facts/metrics were invented.",
      "Style, tone, sentence rhythm, and phrasing changes are EXPECTED and should pass as long as facts & meaning remain faithful.",
      'Return JSON: { "passed": boolean, "missingFacts": string[], "addedHallucinations": string[] }.',
    ].join("\n"),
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
    });
  }

  return {
    lineup,
    secondaryLineup,
    rubric,
    stylometricDistance,
    slopHits,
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
  const heldOutDocs = params.store.listDocuments(params.styleId, { isHeldOut: true });
  if (heldOutDocs.length === 0) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `Style "${params.styleId}" has 0 held-out documents to build an eval dataset`,
    );
  }

  const limit = Math.min(params.maxItems ?? 20, heldOutDocs.length);
  const selected = heldOutDocs.slice(0, limit);
  const items: EvalDatasetItem[] = [];

  for (const doc of selected) {
    const res = await params.llm.generateObject({
      role: "fast",
      system: [
        "You are a neutral content abstractor (BriefExtractor).",
        "Extract the factual core of the article into a neutral, objective third-person MasterBrief.",
        "CRITICAL: Strip ALL author catchphrases, emotional exclamations, signature metaphors, and stylistic quirks so no style cues leak into the brief.",
        'Return JSON matching: { "thesis": string, "targetAudience": string, "keyEvidence": string[], "stance": string, "constraints": string[] }.',
      ].join("\n"),
      prompt: doc.cleanText.slice(0, 4000),
      schema: MasterBriefSchema,
      temperature: 0.2,
    });

    items.push({
      id: `eval_${randomUUID().slice(0, 10)}`,
      sourceDocumentId: doc.id,
      lang: doc.lang as Lang,
      channel: (doc.channel as Channel | null) ?? "newsletter",
      brief: res.data,
      realText: doc.cleanText,
    });
  }

  const saved = params.store.saveEvalDataset(params.styleId, items);
  return { datasetId: saved.id, items };
}

export type EvalGenerateFn = (item: EvalDatasetItem) => Promise<{
  text: string;
  report: QualityReport;
}>;

export async function runBackTranslationEval(params: {
  store: RealTalkStore;
  llm: LlmClient;
  config: RealTalkConfig;
  styleId: string;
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
  const dataset = params.store.getLatestEvalDataset(params.styleId);
  if (!dataset || dataset.items.length === 0) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `No eval dataset found for style "${params.styleId}". Run eval build first.`,
    );
  }

  const judge = new SqliteBlindLineupJudge(params.store, params.llm, params.config);
  const roles = resolveEffectiveRoles(params.config);

  const rtFools: number[] = [];
  const baseFools: number[] = [];
  const slopRates: number[] = [];
  const distances: number[] = [];
  const rubricScores: number[] = [];
  let verbatimFlaggedCount = 0;
  const itemDetails: Array<{
    itemId: string;
    realTalkFool?: number;
    baselineFool?: number;
    rubricOverall?: number;
  }> = [];

  for (const item of dataset.items) {
    const rtOut = await params.generateRealTalk(item);
    const rtJudge = await judge.evaluate({
      draftText: rtOut.text,
      styleId: params.styleId,
      lang: item.lang,
      channel: item.channel,
      excludeDocumentIds: [item.sourceDocumentId],
    });

    const rtFool = rtJudge.report?.foolScore;
    if (rtFool !== undefined) rtFools.push(rtFool);

    let rubricOverall: number | undefined;
    if (params.includeRubric && profile) {
      const rubric = await evaluateRubric({
        llm: params.llm,
        draftText: rtOut.text,
        profile,
        channel: item.channel,
      });
      rubricOverall = rubric.overall;
      rubricScores.push(rubricOverall);
    }

    const units =
      item.lang === "zh"
        ? Math.max(measureTextUnits(rtOut.text).zhEquivalentUnits, 1)
        : Math.max(measureTextUnits(rtOut.text).latinWords, 1);
    const blockHits = rtOut.report.slopHits.filter((h) => h.severity === "block").length;
    slopRates.push((blockHits * 1000) / units);
    distances.push(rtOut.report.stylometricDistance);
    if (rtOut.report.verbatim.flagged) verbatimFlaggedCount += 1;

    let baseFool: number | undefined;
    if (params.includeBaseline) {
      const briefText = [
        `主题: ${item.brief.thesis}`,
        `受众: ${item.brief.targetAudience}`,
        `立场: ${item.brief.stance}`,
        `要点: ${item.brief.keyEvidence.join("；")}`,
      ].join("\n");

      const rawPromptRes = await params.llm.generateText({
        role: "writer",
        system: "You are a helpful writing assistant.",
        prompt: `请用 ${style.name} 的风格，根据以下要点写一篇 ${item.channel} 文章：\n${briefText}`,
        temperature: 0.7,
      });

      const baseJudge = await judge.evaluate({
        draftText: rawPromptRes.text,
        styleId: params.styleId,
        lang: item.lang,
        channel: item.channel,
        excludeDocumentIds: [item.sourceDocumentId],
      });
      baseFool = baseJudge.report?.foolScore;
      if (baseFool !== undefined) baseFools.push(baseFool);
    }

    itemDetails.push({
      itemId: item.id,
      realTalkFool: rtFool,
      baselineFool: baseFool,
      rubricOverall,
    });
  }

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
