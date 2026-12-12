import {
  type Channel,
  type ChannelStyleOverride,
  calibrateStyleFromCorpus,
  computeDocLengthStats,
  computeEnMeasurements,
  computeMeasurementsBundle,
  computeZhMeasurements,
  type Lang,
  type LlmClient,
  type MeasurementsBundle,
  measureTextUnits,
  RealTalkError,
  type StyleProfile,
  type StyleRegister,
  type StyleSynthesisMode,
  VoiceDimensionsSchema,
} from "@realtalk/core";
import { z } from "zod";
import { getPromptTrack } from "../prompts/index.js";
import type { RealTalkStore } from "../store/index.js";

const SynthesizedProfileOutputSchema = z.object({
  voice: VoiceDimensionsSchema,
  lexicon: z.object({
    signature: z.array(z.string()).default([]),
    preferred: z.array(z.string()).default([]),
    avoid: z.array(z.string()).default([]),
  }),
  templates: z.object({
    hooks: z.array(z.string()).default([]),
    transitions: z.array(z.string()).default([]),
    closers: z.array(z.string()).default([]),
    argumentMoves: z.array(z.string()).default([]),
  }),
  styleGuideMarkdown: z.string().min(1),
  structuralFingerprint: z
    .object({
      archetypes: z.array(z.string()).default([]),
      antiPatterns: z.array(z.string()).default([]),
      closingHabits: z.array(z.string()).default([]),
    })
    .optional(),
});

const ChannelOverrideOutputSchema = z.object({
  hooks: z.array(z.string()).default([]),
  closers: z.array(z.string()).default([]),
  toneNotes: z.string().min(1),
});

const COMMON_AI_CANDIDATES_ZH = [
  "赋能",
  "抓手",
  "生态矩阵",
  "范式转移",
  "颠覆性",
  "里程碑式",
  "值得注意的是",
  "不可否认的是",
  "总而言之",
  "综上所述",
  "由此可见",
  "毫无疑问",
  "归根结底",
  "重塑格局",
  "开启新篇章",
];

const COMMON_AI_CANDIDATES_EN = [
  "delve",
  "tapestry",
  "testament",
  "underscore",
  "paramount",
  "pivotal",
  "meticulous",
  "intricate",
  "game-changer",
  "paradigm shift",
  "in conclusion",
  "it's worth noting",
  "at the end of the day",
];

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.5);
}

export function mineZeroUsageAvoidWords(
  docs: Array<{ cleanText: string; lang: string }>,
): string[] {
  const zhCorpus = docs
    .filter((d) => d.lang === "zh")
    .map((d) => d.cleanText)
    .join("\n");
  const enCorpus = docs
    .filter((d) => d.lang === "en")
    .map((d) => d.cleanText.toLowerCase())
    .join("\n");

  const avoid: string[] = [];
  if (zhCorpus.length > 0) {
    for (const term of COMMON_AI_CANDIDATES_ZH) {
      if (!zhCorpus.includes(term)) avoid.push(term);
    }
  }
  if (enCorpus.length > 0) {
    for (const term of COMMON_AI_CANDIDATES_EN) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (!new RegExp(`\\b${escaped}\\b`, "i").test(enCorpus)) {
        avoid.push(term);
      }
    }
  }
  return avoid;
}

function orderExcerptsRoundRobin(
  docs: Array<{
    id: string;
    sourceLabel: string;
    channel: string | null;
    lang: string;
    cleanText: string;
  }>,
): typeof docs {
  const buckets = new Map<string, typeof docs>();
  for (const doc of docs) {
    const key = `${doc.lang}:${doc.channel ?? "default"}`;
    const list = buckets.get(key) ?? [];
    list.push(doc);
    buckets.set(key, list);
  }

  const ordered: typeof docs = [];
  const queues = [...buckets.values()];
  let progress = true;
  while (progress) {
    progress = false;
    for (const q of queues) {
      const item = q.shift();
      if (item) {
        ordered.push(item);
        progress = true;
      }
    }
  }
  return ordered;
}

function buildExcerptBatches(
  docs: Array<{
    id: string;
    sourceLabel: string;
    channel: string | null;
    lang: string;
    cleanText: string;
  }>,
  batchTokenLimit = 8_000,
  maxTotalTokens = 40_000,
): string[][] {
  const ordered = orderExcerptsRoundRobin(docs);
  const batches: string[][] = [];
  let currentBatch: string[] = [];
  let currentTokens = 0;
  let totalTokens = 0;

  for (const doc of ordered) {
    // Preserve opening, middle reasoning (for long formal docs), and closing habits
    const slice =
      doc.cleanText.length <= 1600
        ? doc.cleanText
        : doc.cleanText.length <= 4000
          ? `${doc.cleanText.slice(0, 1000)}\n[...]\n${doc.cleanText.slice(-600)}`
          : [
              doc.cleanText.slice(0, 800),
              doc.cleanText.slice(
                Math.max(800, Math.floor(doc.cleanText.length / 2) - 300),
                Math.floor(doc.cleanText.length / 2) + 300,
              ),
              doc.cleanText.slice(-600),
            ].join("\n[...]\n");
    const cost = estimateTokens(slice);
    if (totalTokens + cost > maxTotalTokens && batches.length > 0) break;

    if (currentBatch.length > 0 && currentTokens + cost > batchTokenLimit) {
      batches.push(currentBatch);
      currentBatch = [];
      currentTokens = 0;
    }

    currentBatch.push(
      `<sample source="${doc.sourceLabel}" lang="${doc.lang}" channel="${doc.channel ?? "general"}">\n${slice}\n</sample>`,
    );
    currentTokens += cost;
    totalTokens += cost;
  }

  if (currentBatch.length > 0) batches.push(currentBatch);
  return batches;
}

async function computeChannelOverrides(params: {
  llm: LlmClient;
  authorName: string;
  trainDocs: Array<{ channel: string | null; lang: string; cleanText: string }>;
}): Promise<Partial<Record<Channel, ChannelStyleOverride>>> {
  const channels: Channel[] = ["x", "newsletter", "xiaohongshu", "wechat", "doc"];
  const overrides: Partial<Record<Channel, ChannelStyleOverride>> = {};

  for (const ch of channels) {
    const chDocs = params.trainDocs.filter((d) => d.channel === ch);
    if (chDocs.length < 10) continue;

    const zhDocs = chDocs.filter((d) => d.lang === "zh").map((d) => d.cleanText);
    const enDocs = chDocs.filter((d) => d.lang === "en").map((d) => d.cleanText);
    const sentenceLenMean =
      zhDocs.length >= enDocs.length
        ? computeZhMeasurements(zhDocs).sentenceLenUnits.mean
        : computeEnMeasurements(enDocs).sentenceLenWords.mean;
    const isZhPrimary = zhDocs.length >= enDocs.length;
    const docLengthStats = computeDocLengthStats(
      chDocs.map((d) => {
        const m = measureTextUnits(d.cleanText);
        return isZhPrimary ? m.zhEquivalentUnits : m.latinWords;
      }),
    );

    const sampleSnippets = chDocs
      .slice(0, 8)
      .map((d, i) => {
        const snippet =
          d.cleanText.length <= 600
            ? d.cleanText
            : `${d.cleanText.slice(0, 380)}\n[...]\n${d.cleanText.slice(-200)}`;
        return `[${i + 1}] ${snippet}`;
      })
      .join("\n\n");

    const chTrack = getPromptTrack(isZhPrimary ? "zh" : "en");
    const res = await params.llm.generateObject({
      role: "fast",
      system: chTrack.buildChannelOverrideSystem(),
      prompt: chTrack.buildChannelOverridePrompt({
        authorName: params.authorName,
        channel: ch,
        sampleCount: chDocs.length,
        sentenceLenMean,
        docLengthStats,
        sampleSnippets,
      }),
      schema: ChannelOverrideOutputSchema,
      temperature: 0.3,
    });

    overrides[ch] = {
      channel: ch,
      docCount: chDocs.length,
      sentenceLenMean,
      docLengthStats,
      hooks: res.data.hooks,
      closers: res.data.closers,
      toneNotes: res.data.toneNotes,
    };
  }

  return overrides;
}

export interface SynthesizeStyleOptions {
  register?: "auto" | StyleRegister;
  mode?: StyleSynthesisMode;
}

export async function synthesizeStyleProfile(
  store: RealTalkStore,
  llm: LlmClient,
  styleId: string,
  options: SynthesizeStyleOptions = {},
): Promise<StyleProfile> {
  const style = store.requireStyle(styleId);
  const previousProfile = store.getActiveProfile(styleId);
  const trainDocs = store.listDocuments(styleId, { isHeldOut: false });
  const heldOutDocs = store.listDocuments(styleId, { isHeldOut: true });

  if (trainDocs.length < 3) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `Style "${styleId}" only has ${trainDocs.length} non-held-out training documents (minimum 3 required)`,
      { corpusDocs: trainDocs.length, heldOutDocs: heldOutDocs.length },
    );
  }

  const bundle: MeasurementsBundle = computeMeasurementsBundle(
    trainDocs.map((d) => ({ text: d.cleanText, lang: d.lang as Lang })),
  );

  const calibrated = calibrateStyleFromCorpus({
    docs: trainDocs,
    measurements: bundle,
    overrideRegister: options.register ?? "auto",
  });

  const languages: Lang[] = [];
  if (bundle.zh) languages.push("zh");
  if (bundle.en) languages.push("en");

  const confidence: "high" | "medium" | "low" =
    trainDocs.length >= 30 ? "high" : trainDocs.length >= 15 ? "medium" : "low";

  const primaryLang: Lang =
    languages.includes("zh") && (!bundle.en || (bundle.zh?.docCount ?? 0) >= bundle.en.docCount)
      ? "zh"
      : "en";
  const track = getPromptTrack(primaryLang);

  const batches = buildExcerptBatches(trainDocs, 8_000, 36_000);
  const synthesisMode: StyleSynthesisMode = options.mode ?? "single_author";
  const systemPrompt = track.buildProfileSynthesizeSystem({
    register: calibrated.register,
    perspective: calibrated.perspective,
    synthesisMode,
    allowedSelfReferences: calibrated.calibration.allowedSelfReferences,
  });

  let synthesized: z.infer<typeof SynthesizedProfileOutputSchema>;
  let extractorModel = "unknown";

  if (batches.length <= 1) {
    // Single-pass synthesis (typical 3-30 articles)
    const calibrationMeta = JSON.stringify(
      {
        register: calibrated.register,
        perspective: calibrated.perspective,
        calibration: calibrated.calibration,
      },
      null,
      2,
    );
    const userPrompt =
      primaryLang === "zh"
        ? [
            `作者：${style.name}（是否本人风格：${Boolean(style.isSelf)}）`,
            `语言：${languages.join(", ")}`,
            `训练文档数：${trainDocs.length}（留出评测集：${heldOutDocs.length}）`,
            "",
            "确定性语域与校准检测：",
            calibrationMeta,
            "",
            "定量文体统计与高频短语候选：",
            JSON.stringify(bundle, null, 2),
            "",
            "代表性作者语料片段：",
            (batches[0] ?? []).join("\n\n"),
          ].join("\n")
        : [
            `Author: ${style.name} (isSelf: ${Boolean(style.isSelf)})`,
            `Languages: ${languages.join(", ")}`,
            `Training docs: ${trainDocs.length} (held-out: ${heldOutDocs.length})`,
            "",
            "Deterministic Register & Calibration:",
            calibrationMeta,
            "",
            "Quantitative Measurements & Candidates:",
            JSON.stringify(bundle, null, 2),
            "",
            "Representative Excerpts:",
            (batches[0] ?? []).join("\n\n"),
          ].join("\n");

    const result = await llm.generateObject({
      role: "writer",
      system: systemPrompt,
      prompt: userPrompt,
      schema: SynthesizedProfileOutputSchema,
      temperature: 0.3,
    });
    synthesized = result.data;
    extractorModel = result.model;
  } else {
    // M3 Map-Reduce synthesis for large corpora (> 12k tokens)
    const mapOutputs = await Promise.all(
      batches.map((batch, idx) =>
        llm.generateObject({
          role: "fast",
          system: systemPrompt,
          prompt: track.buildProfileMapPrompt({
            authorName: style.name,
            batchIndex: idx,
            batchCount: batches.length,
            excerptsText: batch.join("\n\n"),
          }),
          schema: SynthesizedProfileOutputSchema,
          temperature: 0.3,
        }),
      ),
    );

    const reduceRes = await llm.generateObject({
      role: "writer",
      system: systemPrompt,
      prompt: track.buildProfileReducePrompt({
        authorName: style.name,
        batchCount: mapOutputs.length,
        bundleJson: JSON.stringify(bundle, null, 2),
        batchSummariesJson: JSON.stringify(
          mapOutputs.map((m) => m.data),
          null,
          2,
        ),
      }),
      schema: SynthesizedProfileOutputSchema,
      temperature: 0.2,
    });
    synthesized = reduceRes.data;
    extractorModel = reduceRes.model;
  }

  const zeroUsageAvoid = mineZeroUsageAvoidWords(trainDocs);
  const exemptSet = new Set(calibrated.calibration.exemptTerms);
  const mergedAvoid = [...new Set([...synthesized.lexicon.avoid, ...zeroUsageAvoid])].filter(
    (w) => !exemptSet.has(w),
  );
  const channelOverrides = await computeChannelOverrides({
    llm,
    authorName: style.name,
    trainDocs,
  });

  const profile: StyleProfile = {
    id: style.id,
    version: 1,
    author: {
      name: style.name,
      isSelf: Boolean(style.isSelf),
    },
    languages,
    measurements: {
      zh: bundle.zh,
      en: bundle.en,
    },
    voice: synthesized.voice,
    lexicon: {
      signature: synthesisMode === "general_human" ? [] : synthesized.lexicon.signature,
      preferred: synthesized.lexicon.preferred,
      avoid: mergedAvoid,
    },
    templates: synthesized.templates,
    styleGuideMarkdown: synthesized.styleGuideMarkdown,
    register: calibrated.register,
    perspective: calibrated.perspective,
    synthesisMode,
    calibration: calibrated.calibration,
    structuralFingerprint: synthesized.structuralFingerprint,
    channelOverrides: Object.keys(channelOverrides).length > 0 ? channelOverrides : undefined,
    learnedRules: previousProfile?.learnedRules,
    zeroUsageAvoid: zeroUsageAvoid.length > 0 ? zeroUsageAvoid : undefined,
    provenance: {
      corpusDocs: trainDocs.length,
      heldOutDocs: heldOutDocs.length,
      confidence,
      builtAt: new Date().toISOString(),
      extractorModel,
    },
  };

  const saved = store.saveProfileVersion(styleId, profile, extractorModel);
  return JSON.parse(saved.profileJson) as StyleProfile;
}

export async function getOrBuildProfile(
  store: RealTalkStore,
  llm: LlmClient,
  styleId: string,
): Promise<StyleProfile> {
  const existing = store.getActiveProfile(styleId);
  if (existing) return existing;
  return synthesizeStyleProfile(store, llm, styleId);
}

export function getExemplarCountForConfidence(
  confidence: StyleProfile["provenance"]["confidence"],
): number {
  if (confidence === "high") return 5;
  if (confidence === "medium") return 4;
  return 4;
}

export function resolvePrimaryLang(
  profile: StyleProfile,
  channel?: Channel,
  hintText?: string,
): Lang {
  if (profile.languages.length === 1) return profile.languages[0]!;
  if (hintText) {
    const hanMatches = hintText.match(/\p{Script=Han}/gu);
    if (hanMatches && hanMatches.length >= 2 && profile.languages.includes("zh")) return "zh";
  }
  if ((channel === "xiaohongshu" || channel === "wechat") && profile.languages.includes("zh")) {
    return "zh";
  }
  return profile.languages[0] ?? "en";
}
