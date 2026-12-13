import {
  AgentCriticOutputSchema,
  type AgentWriterInput,
  type AngleOption,
  AngleOptionSchema,
  type AttachmentInput,
  applyDeterministicFixes,
  type Channel,
  type ChannelSpec,
  type CompiledArtifact,
  computeDocLengthStats,
  countShortPostWords,
  type DocLengthStats,
  type DraftOutput,
  detectLang,
  type EnMeasurements,
  type Finding,
  type FormattedChannelDraft,
  findThirdPersonAttributions,
  formatForChannel,
  type GenerateRequest,
  type GenerateResponse,
  getChannelSpec,
  type HumanizeRequest,
  type HumanizeResponse,
  type InterviewAnswer,
  type InterviewQuestion,
  type Lang,
  type LlmClient,
  type MasterBrief,
  MasterBriefSchema,
  maskProtectedZones,
  measureTextUnits,
  type PersonalizeRequest,
  type PersonalizeResponse,
  type RealTalkConfig,
  RealTalkError,
  type RefineRequest,
  type ReplyDraftRequest,
  type ReplyDraftResponse,
  type RetrievedExemplar,
  resolveEffectiveRoles,
  resolveReplyTargetLengthRange,
  restoreProtectedZones,
  type SessionRespondRequest,
  type ShortPostEvalReport,
  type ShortPostFixture,
  type ShortPostKind,
  type ShortPostPromptContext,
  type StyleProfile,
  type StyleRegister,
  segmentSentences,
  sha256,
  type TokenUsage,
  tokenizeForFts,
  validateCrossFamilyRoles,
  type ZhMeasurements,
} from "@realtalk/core";
import { z } from "zod";
import { chunkCleanProse } from "../corpus/index.js";
import {
  buildBackTranslationEvalDataset,
  checkFidelity,
  evaluateDraftQuality,
  runBackTranslationEval,
  runBlindLineupSanityCheck,
  runShortPostEval,
  SqliteBlindLineupJudge,
} from "../eval/index.js";
import { addTokenUsage } from "../llm/index.js";
import {
  getExemplarCountForConfidence,
  getOrBuildProfile,
  resolvePrimaryLang,
  type SynthesizeStyleOptions,
  synthesizeStyleProfile,
} from "../profile/index.js";
import { getPromptTrack, type PromptRegisterContext } from "../prompts/index.js";
import { SqliteRetrievalService } from "../retrieval/index.js";
import {
  executeShortPostVariantsPipeline,
  formatShortPostExtraPrompt,
} from "../shortpost/index.js";
import { RealTalkStore } from "../store/index.js";

const InterviewerBriefOnlySchema = z.object({
  sufficient: z.boolean().optional(),
  brief: MasterBriefSchema.optional(),
});

const InterviewerOutputSchema = z.object({
  sufficient: z.boolean(),
  brief: MasterBriefSchema.optional(),
  questions: z
    .array(
      z.object({
        id: z.string().min(1),
        target: z.string().transform((v): "agent" | "user" => (v === "agent" ? "agent" : "user")),
        text: z.string().min(1),
        suggestedAction: z.string().optional(),
      }),
    )
    .default([]),
});

const AngleCanvasOutputSchema = z.object({
  angles: z.array(AngleOptionSchema).min(1).max(4),
});

const WriterOutputSchema = z.object({
  rawText: z.string().min(1),
  titleOptions: z.array(z.string()).optional(),
  subtitleOrDigest: z.string().optional(),
});

function allowBimaoForProfile(profile: StyleProfile): boolean {
  return (
    profile.lexicon.signature.some((w) => w.includes("笔者")) ||
    profile.lexicon.preferred.some((w) => w.includes("笔者")) ||
    Boolean(profile.calibration?.allowedSelfReferences.some((w) => w.includes("笔者"))) ||
    profile.styleGuideMarkdown.includes("笔者")
  );
}

function resolveRegisterContext(profile: StyleProfile, channel?: Channel): PromptRegisterContext {
  const register: StyleRegister =
    profile.register ?? (channel === "doc" ? "formal_doc" : "editorial");
  return {
    register,
    perspective: profile.perspective ?? "first_person",
    synthesisMode: profile.synthesisMode,
    allowedSelfReferences: profile.calibration?.allowedSelfReferences ?? [],
  };
}

function preservesAllMasks(sourceText: string, candidateText: string): boolean {
  const masks = [...sourceText.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
  return masks.every((token) => candidateText.includes(token));
}

function findMaskDiffs(
  maskedSource: string,
  candidateText: string,
): { missing: string[]; fabricated: string[] } {
  const expected = new Set([...maskedSource.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]));
  const actual = new Set([...candidateText.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]));
  const missing = [...expected].filter((t) => !actual.has(t));
  const fabricated = [...actual].filter((t) => !expected.has(t));
  return { missing, fabricated };
}

function formatExemplarsForPrompt(exemplars: RetrievedExemplar[]): string {
  if (exemplars.length === 0)
    return "(No corpus exemplars matched; follow StyleProfile guide strictly.)";
  return exemplars
    .map(
      (ex) =>
        `<exemplar source="${ex.sourceLabel}" lang="${ex.lang}" channel="${ex.channel ?? "general"}">\n${ex.text}\n</exemplar>`,
    )
    .join("\n\n");
}

function formatMeasuredTargets(profile: StyleProfile, lang: Lang): string {
  const m = profile.measurements[lang];
  if (!m) return "";
  const n = (v: number | undefined, digits = 2): string =>
    v === undefined || Number.isNaN(v) ? "n/a" : v.toFixed(digits);
  const stat = (s: { mean: number; stdev: number } | undefined, digits = 2): string =>
    s ? `${n(s.mean, digits)}±${n(s.stdev, digits)}` : "n/a";

  const lines: string[] = [];
  if (lang === "en") {
    const en = m as EnMeasurements;
    const topPunct = Object.entries(en.punctPer1kWords ?? {})
      .sort((a, b) => b[1].mean - a[1].mean)
      .slice(0, 6)
      .map(([k, v]) => `${k} ${n(v.mean, 1)}`)
      .join(", ");
    lines.push(
      `Measured targets (en, from ${en.docCount} docs / ${en.totalWords} words) — match these numbers, they are the author's actual rhythm:`,
      en.docLengthWords
        ? `- post length distribution: p25 ${Math.round(en.docLengthWords.p25)}, median ${Math.round(en.docLengthWords.p50)}, p75 ${Math.round(en.docLengthWords.p75)} words (mean ${Math.round(en.docLengthWords.mean)})`
        : "",
      en.paragraphsPerDoc
        ? `- paragraphs per post: p25 ${Math.round(en.paragraphsPerDoc.p25)}, median ${Math.round(en.paragraphsPerDoc.p50)}, p75 ${Math.round(en.paragraphsPerDoc.p75)}${en.paragraphsPerDoc.p50 <= 3 ? ` (CRITICAL: keep total paragraphs <= ${Math.max(2, Math.round(en.paragraphsPerDoc.p75))}; write in dense, continuous multi-sentence blocks — NEVER split into 5+ short micro-paragraphs)` : ""}`
        : "",
      `- sentence length: ${stat(en.sentenceLenWords, 1)} words (p50 ${n(en.sentenceLenWords?.p50, 0)}, p90 ${n(en.sentenceLenWords?.p90, 0)})`,
      `- paragraph length: ${stat(en.paragraphLenSentences, 1)} sentences; one-sentence paragraphs ${n(en.paragraphLenSentences?.oneSentenceParaRate * 100, 0)}%`,
      `- punctuation per 1k words: ${topPunct || "n/a"}`,
      `- contractions ${n(en.contractionRate?.mean)}/1k, questions ${n(en.questionRate?.mean)}/1k, exclamations ${n(en.exclamationRate?.mean)}/1k`,
      `- pronouns per 1k words: 1st ${n(en.pronounRates?.firstPerson?.mean)}, 2nd ${n(en.pronounRates?.secondPerson?.mean)}, 3rd ${n(en.pronounRates?.thirdPerson?.mean)}`,
      `- emoji per 1k words: ${n(en.emojiPer1kWords?.mean)}`,
    );
  } else {
    const zh = m as ZhMeasurements;
    const topPunct = Object.entries(zh.punctPer1kUnits ?? {})
      .sort((a, b) => b[1].mean - a[1].mean)
      .slice(0, 6)
      .map(([k, v]) => `${k} ${n(v.mean, 1)}`)
      .join("，");
    lines.push(
      `定量文体靶标（zh，基于 ${zh.docCount} 篇 / ${zh.totalUnits} 字当量）——请对齐以下数字，它们代表作者真实写作节奏：`,
      zh.docLengthUnits
        ? `- 单篇篇幅分布：p25 ${Math.round(zh.docLengthUnits.p25)}，中位数 ${Math.round(zh.docLengthUnits.p50)}，p75 ${Math.round(zh.docLengthUnits.p75)} 字当量（均值 ${Math.round(zh.docLengthUnits.mean)}）`
        : "",
      zh.paragraphsPerDoc
        ? `- 单篇段落数：p25 ${Math.round(zh.paragraphsPerDoc.p25)}，中位数 ${Math.round(zh.paragraphsPerDoc.p50)}，p75 ${Math.round(zh.paragraphsPerDoc.p75)}${zh.paragraphsPerDoc.p50 <= 3 ? `（关键：总段落数控制在 <= ${Math.max(2, Math.round(zh.paragraphsPerDoc.p75))} 段，写成致密连贯段落，严禁切碎成满屏 1 句话微段落）` : ""}`
        : "",
      `- 句长：${stat(zh.sentenceLenUnits, 1)} 字当量（p50 ${n(zh.sentenceLenUnits?.p50, 0)}，p90 ${n(zh.sentenceLenUnits?.p90, 0)}）`,
      `- 段落长度：${stat(zh.paragraphLenSentences, 1)} 句/段；单句成段率 ${n(zh.paragraphLenSentences?.oneSentenceParaRate * 100, 0)}%`,
      `- 每千字当量高频标点：${topPunct || "无"}`,
      `- 全角标点纯度 ${n(zh.cjkPunctPurity?.mean * 100, 0)}%，盘古空格率 ${n(zh.panguSpacingRate?.mean * 100, 0)}%`,
      `- 语气词 ${n(zh.modalParticlesPer1k?.mean)}/千字，口语连接词 ${n(zh.colloquialConnectorsPer1k?.mean)}/千字`,
      `- 问句 ${n(zh.questionRate?.mean)}/千字，感叹句 ${n(zh.exclamationRate?.mean)}/千字，中英混排 ${n(zh.englishMixPer100Units?.mean)}/百字`,
      `- 人称代词/千字：第一人称 ${n(zh.pronounRates?.firstPerson?.mean)}，第二人称 ${n(zh.pronounRates?.secondPerson?.mean)}`,
      `- Emoji 密度：${n(zh.emojiPer1kUnits?.mean)}/千字`,
    );
  }
  return lines.filter(Boolean).join("\n");
}

export function resolveTargetLengthRange(params: {
  store: RealTalkStore;
  styleId: string;
  profile: StyleProfile;
  channel: Channel;
  lang: Lang;
}): { min: number; target: number; max: number } | undefined {
  const fromOverride: DocLengthStats | undefined =
    params.profile.channelOverrides?.[params.channel]?.docLengthStats;
  const fromMeasurements: DocLengthStats | undefined =
    params.lang === "zh"
      ? params.profile.measurements.zh?.docLengthUnits
      : params.profile.measurements.en?.docLengthWords;

  let stats = fromOverride ?? fromMeasurements;
  if (!stats || stats.p50 <= 0) {
    // Non-leaky fallback: compute distribution strictly from non-held-out training docs
    const trainDocs = params.store
      .listDocuments(params.styleId, { isHeldOut: false, lang: params.lang })
      .filter((d) => !d.channel || d.channel === params.channel);
    const pool =
      trainDocs.length >= 3
        ? trainDocs
        : params.store.listDocuments(params.styleId, { isHeldOut: false, lang: params.lang });
    if (pool.length > 0) {
      const lengths = pool.map((d) => {
        const m = measureTextUnits(d.cleanText);
        return params.lang === "zh" ? m.zhEquivalentUnits : m.latinWords;
      });
      stats = computeDocLengthStats(lengths);
    }
  }
  if (!stats || stats.p50 <= 0) return undefined;
  const minFloor = params.channel === "x" ? 6 : 25;
  const min = Math.max(minFloor, Math.round(stats.p25));
  const target = Math.max(min, Math.round(stats.p50));
  const max = Math.max(target, Math.round(stats.p75));
  return { min, target, max };
}

function buildStylePromptContext(
  profile: StyleProfile,
  channel?: Channel,
  compiled?: CompiledArtifact,
  lang?: Lang,
): string {
  const override = channel ? profile.channelOverrides?.[channel] : undefined;
  const activeRules = (profile.learnedRules ?? [])
    .filter((r) => r.status === "active")
    .map((r) => `- [${r.priority}] ${r.rule}`);
  const measured = lang ? formatMeasuredTargets(profile, lang) : "";

  const lines = [
    `Author: ${profile.author.name}`,
    profile.register ? `Register: ${profile.register}` : "",
    profile.perspective ? `Perspective: ${profile.perspective}` : "",
    profile.calibration?.allowedSelfReferences.length
      ? `Allowed Self-References: ${profile.calibration.allowedSelfReferences.join(", ")}`
      : "",
    profile.calibration?.exemptTerms.length
      ? `Corpus-Native Acceptable Phrases: ${profile.calibration.exemptTerms.join(", ")}`
      : "",
    `Voice dimensions (1-10): ${JSON.stringify(profile.voice)}`,
    `Signature lexicon: ${profile.lexicon.signature.join(", ") || "none"}`,
    `Preferred lexicon: ${profile.lexicon.preferred.join(", ") || "none"}`,
    `Avoid words: ${profile.lexicon.avoid.join(", ") || "none"}`,
    `Hooks: ${(override?.hooks.length ? override.hooks : profile.templates.hooks).join(" | ") || "none"}`,
    `Transitions: ${profile.templates.transitions.join(" | ") || "none"}`,
    `Closers: ${(override?.closers.length ? override.closers : profile.templates.closers).join(" | ") || "none"}`,
    `Argument moves: ${profile.templates.argumentMoves.join(" | ") || "none"}`,
    override ? `Channel Override (${channel}): ${override.toneNotes}` : "",
    profile.structuralFingerprint?.archetypes.length
      ? `Structural Archetypes: ${profile.structuralFingerprint.archetypes.join(" | ")}`
      : "",
    profile.structuralFingerprint?.antiPatterns.length
      ? `Structural Anti-Patterns (NEVER do these): ${profile.structuralFingerprint.antiPatterns.join(" | ")}`
      : "",
    profile.structuralFingerprint?.closingHabits.length
      ? `Closing Habits: ${profile.structuralFingerprint.closingHabits.join(" | ")}`
      : "",
    activeRules.length > 0 ? `Active Learned Rules:\n${activeRules.join("\n")}` : "",
    measured,
    `Style guide:\n${profile.styleGuideMarkdown}`,
    compiled
      ? `\nCompiled Optimizer Guidance (${compiled.optimizer}/${compiled.modelId}):\n${compiled.instruction}\nDemos:\n${JSON.stringify(compiled.demos.slice(0, 3))}`
      : "",
  ];
  return lines.filter(Boolean).join("\n");
}

function runBoundedConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  const runner = async () => {
    while (nextIdx < items.length) {
      const current = nextIdx++;
      results[current] = await worker(items[current]!);
    }
  };

  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () =>
    runner(),
  );
  return Promise.all(workers).then(() => results);
}

export async function runInterviewer(params: {
  llm: LlmClient;
  prompt: string;
  profile: StyleProfile;
  attachments?: AttachmentInput[];
  answers?: InterviewAnswer[];
  previousQuestions?: InterviewQuestion[];
  allowQuestions: boolean;
}): Promise<{
  sufficient: boolean;
  brief: MasterBrief;
  questions: InterviewQuestion[];
  usage: TokenUsage;
}> {
  const attachmentText = (params.attachments ?? [])
    .map(
      (a) =>
        `<attachment name="${a.name}" type="${a.mimeType}">\n${a.content.slice(0, 3000)}\n</attachment>`,
    )
    .join("\n\n");

  const qaText =
    params.answers && params.answers.length > 0
      ? params.answers
          .map((a) => {
            const q = params.previousQuestions?.find((x) => x.id === a.questionId);
            return `Q (${a.questionId}): ${q?.text ?? ""}\nA: ${a.answer}`;
          })
          .join("\n\n")
      : "";

  const system = [
    "You are the Interviewer agent in a multi-agent writing harness.",
    "Decide whether the user prompt + attachments + Q&A contain enough concrete facts, metrics, and stance to write an authentic post in the author’s style WITHOUT fabricating benchmarks, version numbers, or personal experiences.",
    params.allowQuestions
      ? [
          "If critical concrete evidence or the author’s personal stance is missing, set sufficient=false and return 1-3 focused questions.",
          'Tag objective evidence obtainable from local code/logs/benchmarks/web as target="agent" (with suggestedAction). Tag personal opinions/angles only the human author knows as target="user". Each question "target" MUST be strictly "agent" or "user".',
          "Also provide a provisional brief.",
          'Return JSON: { "sufficient": boolean, "brief": { "thesis", "targetAudience", "keyEvidence": [], "stance", "constraints": [] }, "questions": [{ "id", "target": "agent" | "user", "text", "suggestedAction?" }] }.',
        ].join(" ")
      : 'Questions are disabled for this turn; set sufficient=true and synthesize the best grounded MasterBrief from provided inputs without inventing missing metrics. Return JSON: { "sufficient": true, "brief": { "thesis", "targetAudience", "keyEvidence": [], "stance", "constraints": [] } }.',
  ].join("\n");

  const prompt = [
    `USER PROMPT:\n${params.prompt}`,
    attachmentText ? `\nATTACHMENTS:\n${attachmentText}` : "",
    qaText ? `\nFOLLOW-UP ANSWERS:\n${qaText}` : "",
    `\nAUTHOR PROFILE SUMMARY:\n${params.profile.styleGuideMarkdown.slice(0, 800)}`,
  ]
    .filter(Boolean)
    .join("\n");

  if (!params.allowQuestions) {
    const res = await params.llm.generateObject({
      role: "writer",
      system,
      prompt,
      schema: InterviewerBriefOnlySchema,
      temperature: 0.3,
    });
    const fallbackBrief: MasterBrief = res.data.brief ?? {
      thesis: params.prompt,
      targetAudience: "AI practitioners and engineers",
      keyEvidence: (params.answers ?? []).map((a) => a.answer).filter(Boolean),
      stance: "Grounded, pragmatic engineering perspective",
      constraints: ["Do not fabricate unverified benchmarks or version numbers."],
    };
    return {
      sufficient: true,
      brief: fallbackBrief,
      questions: [],
      usage: res.usage,
    };
  }

  const res = await params.llm.generateObject({
    role: "writer",
    system,
    prompt,
    schema: InterviewerOutputSchema,
    temperature: 0.3,
  });

  const fallbackBrief: MasterBrief = res.data.brief ?? {
    thesis: params.prompt,
    targetAudience: "AI practitioners and engineers",
    keyEvidence: (params.answers ?? []).map((a) => a.answer).filter(Boolean),
    stance: "Grounded, pragmatic engineering perspective",
    constraints: ["Do not fabricate unverified benchmarks or version numbers."],
  };

  return {
    sufficient: res.data.sufficient,
    brief: fallbackBrief,
    questions: !res.data.sufficient ? res.data.questions : [],
    usage: res.usage,
  };
}

export async function runAngleCanvas(params: {
  llm: LlmClient;
  brief: MasterBrief;
  profile: StyleProfile;
  channels: Channel[];
}): Promise<{ angles: AngleOption[]; usage: TokenUsage }> {
  const res = await params.llm.generateObject({
    role: "writer",
    system: [
      "You are the AngleCanvas strategist.",
      "Based on the MasterBrief and Author StyleProfile, propose 2-3 distinct, non-overlapping editorial angles and outlines.",
      "Do NOT write the full article.",
      'Return JSON: { "angles": [{ "id": "ang_1", "title": string, "angle": string, "hook": string, "outline": string[], "whyItFitsAuthor": string }] }.',
    ].join("\n"),
    prompt: [
      `TARGET CHANNELS: ${params.channels.join(", ")}`,
      `MASTER BRIEF:\n${JSON.stringify(params.brief, null, 2)}`,
      `AUTHOR PROFILE:\n${buildStylePromptContext(params.profile)}`,
    ].join("\n\n"),
    schema: AngleCanvasOutputSchema,
    temperature: 0.6,
  });

  return { angles: res.data.angles, usage: res.usage };
}

export async function runWriter(params: {
  llm: LlmClient;
  input: AgentWriterInput;
  lang: Lang;
  compiled?: CompiledArtifact;
}): Promise<{
  rawText: string;
  titleOptions?: string[];
  subtitleOrDigest?: string;
  usage: TokenUsage;
  model: string;
  family: string;
}> {
  const { brief, profile, exemplars, channelSpec, selectedAngle, retryFeedback, variantIndex } =
    params.input;
  const track = getPromptTrack(params.lang);
  const regCtx = resolveRegisterContext(profile, channelSpec.channel);
  const isShortPostXEn =
    channelSpec.channel === "x" && params.lang === "en" && regCtx.register !== "formal_doc";
  const shortPost = params.input.shortPost;
  const styleContext = buildStylePromptContext(
    profile,
    channelSpec.channel,
    params.compiled,
    params.lang,
  );
  const baseSystem = track.buildWriterSystem({
    channelSpec,
    ...regCtx,
    shortPostKind: shortPost?.kind,
  });
  const system = isShortPostXEn ? `${baseSystem}\n\nSTYLE PROFILE:\n${styleContext}` : baseSystem;
  const lengthInstruction = track.buildWriterLengthInstruction({
    targetLengthRange: params.input.targetLengthRange,
    targetLength: params.input.targetLength,
  });
  const extraBlock = shortPost ? formatShortPostExtraPrompt(shortPost).replace(/^\n+/, "") : "";
  const variationLine =
    variantIndex && variantIndex > 1
      ? `\nCANDIDATE VARIATION #${variantIndex}: Explore a fresh opening hook and pacing variation while staying true to the brief and author voice.`
      : "";

  const prompt = (
    isShortPostXEn
      ? [
          "MASTER BRIEF (facts & stance boundary):",
          JSON.stringify(brief, null, 2),
          selectedAngle
            ? `\nSELECTED ANGLE & OUTLINE:\n${JSON.stringify(selectedAngle, null, 2)}`
            : "",
          "",
          "EXEMPLARS:",
          formatExemplarsForPrompt(exemplars),
          lengthInstruction,
          retryFeedback && retryFeedback.length > 0
            ? `\nPREVIOUS BLIND-LINEUP CAUGHT REASONS (FIX THESE TELLS):\n- ${retryFeedback.join("\n- ")}`
            : "",
          extraBlock ? `\n${extraBlock}` : "",
          variationLine,
        ]
      : [
          "MASTER BRIEF (facts & stance boundary):",
          JSON.stringify(brief, null, 2),
          selectedAngle
            ? `\nSELECTED ANGLE & OUTLINE:\n${JSON.stringify(selectedAngle, null, 2)}`
            : "",
          variationLine,
          "",
          "STYLE PROFILE:",
          styleContext,
          "",
          "EXEMPLARS:",
          formatExemplarsForPrompt(exemplars),
          lengthInstruction,
          retryFeedback && retryFeedback.length > 0
            ? `\nPREVIOUS BLIND-LINEUP CAUGHT REASONS (FIX THESE TELLS):\n- ${retryFeedback.join("\n- ")}`
            : "",
          extraBlock ? `\n${extraBlock}` : "",
        ]
  )
    .filter(Boolean)
    .join("\n");

  const temperature =
    variantIndex && variantIndex > 1 ? Math.min(0.95, 0.7 + (variantIndex - 1) * 0.1) : 0.7;

  const res = await params.llm.generateObject({
    role: "writer",
    system,
    prompt,
    schema: WriterOutputSchema,
    temperature,
  });

  const attributions = findThirdPersonAttributions(res.data.rawText, {
    lang: params.lang,
    allowBimao: allowBimaoForProfile(profile),
    perspective: regCtx.perspective,
    allowedSelfReferences: regCtx.allowedSelfReferences,
  });
  if (attributions.length > 0) {
    const fixed = await params.llm.generateObject({
      role: "writer",
      system,
      prompt: track.buildThirdPersonRewritePrompt({
        originalPrompt: prompt,
        rejectedDraft: res.data.rawText,
        attributions,
        ...regCtx,
      }),
      schema: WriterOutputSchema,
      temperature,
    });
    return {
      rawText: fixed.data.rawText,
      titleOptions: fixed.data.titleOptions ?? res.data.titleOptions,
      subtitleOrDigest: fixed.data.subtitleOrDigest ?? res.data.subtitleOrDigest,
      usage: {
        input: res.usage.input + fixed.usage.input,
        output: res.usage.output + fixed.usage.output,
      },
      model: fixed.model,
      family: fixed.family,
    };
  }

  return {
    rawText: res.data.rawText,
    titleOptions: res.data.titleOptions,
    subtitleOrDigest: res.data.subtitleOrDigest,
    usage: res.usage,
    model: res.model,
    family: res.family,
  };
}

export async function runVoiceRewriter(params: {
  llm: LlmClient;
  maskedText: string;
  profile: StyleProfile;
  exemplars: RetrievedExemplar[];
  channelSpec: ChannelSpec;
  lang: Lang;
  missingFacts?: string[];
  addedHallucinations?: string[];
  targetLengthRange?: { min: number; target: number; max: number };
}): Promise<{
  rawText: string;
  titleOptions?: string[];
  subtitleOrDigest?: string;
  usage: TokenUsage;
}> {
  const track = getPromptTrack(params.lang);
  const regCtx = resolveRegisterContext(params.profile, params.channelSpec.channel);
  const system = track.buildVoiceRewriterSystem({
    channelSpec: params.channelSpec,
    ...regCtx,
  });
  const lengthInstruction = params.targetLengthRange
    ? track.buildWriterLengthInstruction({ targetLengthRange: params.targetLengthRange })
    : "";

  const prompt = [
    "SOURCE DRAFT (with protected [[MASK_xxx]] tokens):",
    params.maskedText,
    "",
    "STYLE PROFILE:",
    buildStylePromptContext(params.profile, params.channelSpec.channel, undefined, params.lang),
    "",
    "EXEMPLARS:",
    formatExemplarsForPrompt(params.exemplars),
    lengthInstruction,
    params.missingFacts && params.missingFacts.length > 0
      ? `\nRETRY FIX REQUIRED — RESTORE THESE MISSING FACTS:\n- ${params.missingFacts.join("\n- ")}`
      : "",
    params.addedHallucinations && params.addedHallucinations.length > 0
      ? `\nRETRY FIX REQUIRED — REMOVE THESE UNGROUNDED ADDITIONS / PHANTOM ROWS NOT IN SOURCE DRAFT:\n- ${params.addedHallucinations.join("\n- ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await params.llm.generateObject({
    role: "writer",
    system,
    prompt,
    schema: WriterOutputSchema,
    temperature: 0.5,
  });

  const attributions = findThirdPersonAttributions(res.data.rawText, {
    lang: params.lang,
    allowBimao: allowBimaoForProfile(params.profile),
    perspective: regCtx.perspective,
    allowedSelfReferences: regCtx.allowedSelfReferences,
  });
  if (attributions.length > 0) {
    const fixed = await params.llm.generateObject({
      role: "writer",
      system,
      prompt: track.buildThirdPersonRewritePrompt({
        originalPrompt: prompt,
        rejectedDraft: res.data.rawText,
        attributions,
        ...regCtx,
      }),
      schema: WriterOutputSchema,
      temperature: 0.5,
    });
    if (preservesAllMasks(res.data.rawText, fixed.data.rawText)) {
      return {
        rawText: fixed.data.rawText,
        titleOptions: fixed.data.titleOptions ?? res.data.titleOptions,
        subtitleOrDigest: fixed.data.subtitleOrDigest ?? res.data.subtitleOrDigest,
        usage: addTokenUsage(res.usage, fixed.usage),
      };
    }
    return {
      rawText: res.data.rawText,
      titleOptions: res.data.titleOptions,
      subtitleOrDigest: res.data.subtitleOrDigest,
      usage: addTokenUsage(res.usage, fixed.usage),
    };
  }

  return {
    rawText: res.data.rawText,
    titleOptions: res.data.titleOptions,
    subtitleOrDigest: res.data.subtitleOrDigest,
    usage: res.usage,
  };
}

export async function runEditorialCritic(params: {
  llm: LlmClient;
  draftText: string;
  brief: MasterBrief;
  profile: StyleProfile;
  channelSpec: ChannelSpec;
  lang: Lang;
  compiled?: CompiledArtifact;
  shortPost?: ShortPostPromptContext;
}): Promise<{
  issues: string[];
  flaggedSpans: Array<{ quote: string; issue: string; instruction?: string }>;
  revisedDraft: string;
  usage: TokenUsage;
  model: string;
  family: string;
}> {
  const track = getPromptTrack(params.lang);
  const regCtx = resolveRegisterContext(params.profile, params.channelSpec.channel);
  const isShortPostXEn =
    params.channelSpec.channel === "x" && params.lang === "en" && regCtx.register !== "formal_doc";
  const styleContext = buildStylePromptContext(
    params.profile,
    params.channelSpec.channel,
    undefined,
    params.lang,
  );
  const baseSystem = track.buildCriticSystem({
    channelSpec: params.channelSpec,
    compiled: params.compiled,
    ...regCtx,
    shortPostKind: params.shortPost?.kind,
  });
  const system = isShortPostXEn ? `${baseSystem}\n\nSTYLE GUIDE:\n${styleContext}` : baseSystem;

  const draftParas = params.draftText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean).length;
  const paraStats =
    params.lang === "zh"
      ? params.profile.measurements.zh?.paragraphsPerDoc
      : params.profile.measurements.en?.paragraphsPerDoc;
  const maxAllowedParas = paraStats ? Math.max(2, Math.round(paraStats.p75)) : undefined;
  const paraMismatchAlert =
    paraStats && maxAllowedParas && draftParas > maxAllowedParas
      ? track.buildParagraphMismatchAlert({
          draftParas,
          p25: paraStats.p25,
          p50: paraStats.p50,
          p75: maxAllowedParas,
        })
      : "";

  const extraBlock = params.shortPost
    ? formatShortPostExtraPrompt(params.shortPost).replace(/^\n+/, "")
    : "";

  const prompt = (
    isShortPostXEn
      ? [
          "MASTER BRIEF:",
          JSON.stringify(params.brief, null, 2),
          paraMismatchAlert,
          extraBlock ? `\n${extraBlock}` : "",
          "",
          "DRAFT TO AUDIT:",
          params.draftText,
        ]
      : [
          "MASTER BRIEF:",
          JSON.stringify(params.brief, null, 2),
          "",
          "STYLE GUIDE:",
          styleContext,
          paraMismatchAlert,
          extraBlock ? `\n${extraBlock}` : "",
          "",
          "DRAFT TO AUDIT:",
          params.draftText,
        ]
  )
    .filter(Boolean)
    .join("\n");

  const res = await params.llm.generateObject({
    role: "critic",
    system,
    prompt,
    schema: AgentCriticOutputSchema,
    temperature: 0.4,
  });

  return {
    issues: res.data.issues,
    flaggedSpans: res.data.flaggedSpans ?? [],
    revisedDraft: res.data.revisedDraft,
    usage: res.usage,
    model: res.model,
    family: res.family,
  };
}

export async function runSpanRewriter(params: {
  llm: LlmClient;
  draftText: string;
  issues: string[];
  flaggedSpans?: Array<{ quote: string; issue: string; instruction?: string }>;
  brief: MasterBrief;
  profile: StyleProfile;
  channelSpec: ChannelSpec;
  lang: Lang;
  compiled?: CompiledArtifact;
  shortPost?: ShortPostPromptContext;
}): Promise<{ rawText: string; usage: TokenUsage; model: string; family: string }> {
  const track = getPromptTrack(params.lang);
  const regCtx = resolveRegisterContext(params.profile, params.channelSpec.channel);
  const isShortPostXEn =
    params.channelSpec.channel === "x" && params.lang === "en" && regCtx.register !== "formal_doc";
  const styleContext = buildStylePromptContext(
    params.profile,
    params.channelSpec.channel,
    params.compiled,
    params.lang,
  );
  const baseSystem = track.buildSpanRewriterSystem({
    channelSpec: params.channelSpec,
    ...regCtx,
    shortPostKind: params.shortPost?.kind,
  });
  const system = isShortPostXEn ? `${baseSystem}\n\nSTYLE GUIDE:\n${styleContext}` : baseSystem;

  const spanText =
    params.flaggedSpans && params.flaggedSpans.length > 0
      ? params.flaggedSpans
          .map(
            (s, i) =>
              `${i + 1}. Quote: "${s.quote}"\n   Issue: ${s.issue}${s.instruction ? `\n   Fix: ${s.instruction}` : ""}`,
          )
          .join("\n")
      : "(No exact span quotes provided; revise only the sentences responsible for the listed issues.)";

  const extraBlock = params.shortPost
    ? formatShortPostExtraPrompt(params.shortPost).replace(/^\n+/, "")
    : "";

  const prompt = (
    isShortPostXEn
      ? [
          "MASTER BRIEF:",
          JSON.stringify(params.brief, null, 2),
          extraBlock ? `\n${extraBlock}` : "",
          "",
          "CRITIC ISSUES:",
          params.issues.map((iss) => `- ${iss}`).join("\n"),
          "",
          "FLAGGED SPANS (REVISE ONLY THESE):",
          spanText,
          "",
          "CURRENT DRAFT:",
          params.draftText,
        ]
      : [
          "MASTER BRIEF:",
          JSON.stringify(params.brief, null, 2),
          "",
          "STYLE GUIDE:",
          styleContext,
          extraBlock ? `\n${extraBlock}` : "",
          "",
          "CRITIC ISSUES:",
          params.issues.map((iss) => `- ${iss}`).join("\n"),
          "",
          "FLAGGED SPANS (REVISE ONLY THESE):",
          spanText,
          "",
          "CURRENT DRAFT:",
          params.draftText,
        ]
  )
    .filter(Boolean)
    .join("\n");

  const res = await params.llm.generateObject({
    role: "writer",
    system,
    prompt,
    schema: WriterOutputSchema,
    temperature: 0.45,
  });

  return { rawText: res.data.rawText, usage: res.usage, model: res.model, family: res.family };
}

export async function runCriticRevisionLoop(params: {
  llm: LlmClient;
  draftText: string;
  brief: MasterBrief;
  profile: StyleProfile;
  channelSpec: ChannelSpec;
  lang: Lang;
  compiledWriter?: CompiledArtifact;
  compiledCritic?: CompiledArtifact;
  maxRevisions?: number;
  preserveMasksFrom?: string;
  shortPost?: ShortPostPromptContext;
}): Promise<{
  text: string;
  status: "PASS" | "REVISED" | "SKIP";
  rounds: number;
  remainingIssues: string[];
  usage: TokenUsage;
  criticModel: string;
  criticFamily: string;
}> {
  const maxRevisions = Math.max(1, params.maxRevisions ?? 2);
  let totalUsage: TokenUsage = { input: 0, output: 0 };

  let critic = await runEditorialCritic({
    llm: params.llm,
    draftText: params.draftText,
    brief: params.brief,
    profile: params.profile,
    channelSpec: params.channelSpec,
    lang: params.lang,
    compiled: params.compiledCritic,
    shortPost: params.shortPost,
  });
  totalUsage = addTokenUsage(totalUsage, critic.usage);

  let currentText =
    params.preserveMasksFrom && !preservesAllMasks(params.preserveMasksFrom, critic.revisedDraft)
      ? params.draftText
      : critic.revisedDraft;

  if (critic.issues.length === 0) {
    return {
      text: currentText,
      status: "PASS",
      rounds: 0,
      remainingIssues: [],
      usage: totalUsage,
      criticModel: critic.model,
      criticFamily: critic.family,
    };
  }

  let remainingIssues = critic.issues;
  for (let round = 1; round <= maxRevisions; round++) {
    const revised = await runSpanRewriter({
      llm: params.llm,
      draftText: currentText,
      issues: remainingIssues,
      flaggedSpans: critic.flaggedSpans,
      brief: params.brief,
      profile: params.profile,
      channelSpec: params.channelSpec,
      lang: params.lang,
      compiled: params.compiledWriter,
      shortPost: params.shortPost,
    });
    totalUsage = addTokenUsage(totalUsage, revised.usage);

    const candidateText =
      params.preserveMasksFrom && !preservesAllMasks(params.preserveMasksFrom, revised.rawText)
        ? currentText
        : revised.rawText;

    critic = await runEditorialCritic({
      llm: params.llm,
      draftText: candidateText,
      brief: params.brief,
      profile: params.profile,
      channelSpec: params.channelSpec,
      lang: params.lang,
      compiled: params.compiledCritic,
      shortPost: params.shortPost,
    });
    totalUsage = addTokenUsage(totalUsage, critic.usage);

    currentText =
      params.preserveMasksFrom && !preservesAllMasks(params.preserveMasksFrom, critic.revisedDraft)
        ? candidateText
        : critic.revisedDraft;
    remainingIssues = critic.issues;

    if (remainingIssues.length === 0) {
      return {
        text: currentText,
        status: "REVISED",
        rounds: round,
        remainingIssues: [],
        usage: totalUsage,
        criticModel: critic.model,
        criticFamily: critic.family,
      };
    }
  }

  return {
    text: currentText,
    status: "SKIP",
    rounds: maxRevisions,
    remainingIssues,
    usage: totalUsage,
    criticModel: critic.model,
    criticFamily: critic.family,
  };
}

export interface TopEditorResult {
  text: string;
  appliedFixesCount: number;
  remainingFindings: Finding[];
  warnings: string[];
  usage: TokenUsage;
}

export async function runTopEditor(params: {
  llm?: LlmClient;
  text: string;
  lang: Lang;
  channel?: Channel;
  profile?: StyleProfile;
  whitelistTerms?: string[];
  footerPatterns?: string[];
}): Promise<TopEditorResult> {
  const warnings: string[] = [];
  let totalUsage: TokenUsage = { input: 0, output: 0 };

  const det = applyDeterministicFixes({
    text: params.text,
    lang: params.lang,
    channel: params.channel,
    profile: params.profile,
    whitelistTerms: params.whitelistTerms,
  });

  let appliedFixesCount = det.appliedFixesCount;
  const blockFindings = det.remainingFindings.filter((f) => f.severity === "block");
  if (blockFindings.length === 0 || !params.llm) {
    return {
      text: det.fixedText,
      appliedFixesCount,
      remainingFindings: det.remainingFindings,
      warnings,
      usage: totalUsage,
    };
  }

  const masked = maskProtectedZones(det.fixedText, params.footerPatterns);
  const sentences = segmentSentences(masked.proseText, params.lang);
  if (sentences.length === 0) {
    return {
      text: det.fixedText,
      appliedFixesCount,
      remainingFindings: det.remainingFindings,
      warnings,
      usage: totalUsage,
    };
  }

  let updatedProse = masked.proseText;
  const processedSentences = new Set<string>();

  for (const finding of blockFindings) {
    const hitSentence = sentences.find((s) => s.includes(finding.matchedText));
    if (!hitSentence || processedSentences.has(hitSentence)) continue;
    processedSentences.add(hitSentence);

    const idx = sentences.indexOf(hitSentence);
    const prevCtx = idx > 0 ? sentences[idx - 1] : undefined;
    const nextCtx = idx < sentences.length - 1 ? sentences[idx + 1] : undefined;
    const fixInstr =
      finding.fix.type === "llm"
        ? finding.fix.instruction
        : "Remove AI cliché phrasing while keeping exact facts and [[MASK_xxx]] tokens.";

    const llmRes = await params.llm.generateText({
      role: "fast",
      system: getPromptTrack(params.lang).buildTopEditorSystem(),
      prompt: [
        prevCtx ? `PREVIOUS CONTEXT: ${prevCtx}` : "",
        `TARGET SENTENCE: ${hitSentence}`,
        nextCtx ? `NEXT CONTEXT: ${nextCtx}` : "",
        `RULE VIOLATION (${finding.ruleId}): ${finding.matchedText}`,
        `INSTRUCTION: ${fixInstr}`,
      ]
        .filter(Boolean)
        .join("\n"),
      temperature: 0.3,
    });

    totalUsage = addTokenUsage(totalUsage, llmRes.usage);
    const replacement = llmRes.text.trim();
    if (!replacement) continue;

    const lenRatio = replacement.length / Math.max(hitSentence.length, 1);
    if (lenRatio < 0.4 || lenRatio > 1.6) {
      warnings.push(
        `TopEditor sentence length deviation (${Math.round(lenRatio * 100)}%) on rule ${finding.ruleId}.`,
      );
    }

    const postRes = applyDeterministicFixes({
      text: replacement,
      lang: params.lang,
      channel: params.channel,
      profile: params.profile,
      whitelistTerms: params.whitelistTerms,
    });

    updatedProse = updatedProse.replace(hitSentence, postRes.fixedText);
    appliedFixesCount += 1;
  }

  const finalRestored = restoreProtectedZones(updatedProse, masked.placeholders);
  const finalDet = applyDeterministicFixes({
    text: finalRestored,
    lang: params.lang,
    channel: params.channel,
    profile: params.profile,
    whitelistTerms: params.whitelistTerms,
  });

  return {
    text: finalDet.fixedText,
    appliedFixesCount,
    remainingFindings: finalDet.remainingFindings,
    warnings,
    usage: totalUsage,
  };
}

export type ProgressCallback = (message: string) => void;

export class RealTalkEngine {
  constructor(
    readonly store: RealTalkStore,
    readonly llm: LlmClient,
    readonly config: RealTalkConfig,
  ) {}

  private createRetrieval(): SqliteRetrievalService {
    return new SqliteRetrievalService(this.store, { llm: this.llm, config: this.config });
  }

  async synthesizeProfile(
    styleId: string,
    options?: SynthesizeStyleOptions,
  ): Promise<StyleProfile> {
    return synthesizeStyleProfile(this.store, this.llm, styleId, options);
  }

  async humanize(req: HumanizeRequest): Promise<HumanizeResponse> {
    const lang = req.lang ?? detectLang(req.text);
    const profile = req.styleId ? this.store.getActiveProfile(req.styleId) : undefined;

    const topEdited = await runTopEditor({
      llm: this.llm,
      text: req.text,
      lang,
      channel: req.channel,
      profile,
      whitelistTerms: this.config.antislop?.whitelistTerms,
      footerPatterns: this.config.corpus?.footerPatterns,
    });

    const formatted: FormattedChannelDraft = req.channel
      ? formatForChannel({
          channel: req.channel,
          rawText: topEdited.text,
          profile,
        })
      : {
          channel: "newsletter",
          rawText: topEdited.text,
          warnings: [],
        };

    return {
      cleaned: formatted,
      appliedFixesCount: topEdited.appliedFixesCount,
      remainingFindings: topEdited.remainingFindings,
    };
  }

  async personalize(
    req: PersonalizeRequest,
    onProgress?: ProgressCallback,
  ): Promise<PersonalizeResponse> {
    this.store.requireStyle(req.styleId);
    const profile = await getOrBuildProfile(this.store, this.llm, req.styleId);
    const lang = detectLang(req.text, resolvePrimaryLang(profile, req.channel, req.text));
    const channelSpec = getChannelSpec(req.channel);
    const retrieval = this.createRetrieval();
    const exemplarLimit = getExemplarCountForConfidence(profile.provenance.confidence);
    const roles = resolveEffectiveRoles(this.config);
    const crossCheck = validateCrossFamilyRoles(this.config, {
      checkCritic: true,
      checkJudge: Boolean(req.verify),
      failClosed: Boolean(req.verify),
    });
    const compiledWriter = this.store.getCompiledArtifact(
      req.styleId,
      "writer",
      roles.writer.model,
    );
    const compiledCritic = this.store.getCompiledArtifact(
      req.styleId,
      "critic",
      roles.critic.model,
    );
    const sourceUnits = measureTextUnits(req.text);
    const sourceLength = lang === "zh" ? sourceUnits.zhEquivalentUnits : sourceUnits.latinWords;

    onProgress?.(`Retrieving ${exemplarLimit} exemplars for ${req.channel}...`);
    const exemplars = await retrieval.search({
      styleId: req.styleId,
      query: req.text.slice(0, 400),
      lang,
      channel: req.channel,
      limit: exemplarLimit,
      maxTokenBudget: 3600,
      targetLength: sourceLength > 0 ? sourceLength : undefined,
    });

    const masked = maskProtectedZones(req.text, this.config.corpus?.footerPatterns);
    const isFormalDoc = profile.register === "formal_doc" || req.channel === "doc";
    const rewriteBrief: MasterBrief = {
      thesis:
        lang === "zh"
          ? isFormalDoc
            ? "保持源文档全部事实、编号、数据、表格与逻辑关系不变，对齐目标正式文档体例与视角"
            : "保持源初稿全部事实、数字、引用与逻辑不变，仅对齐目标作者文风与结构节奏"
          : isFormalDoc
            ? "Preserve 100% of original facts, identifiers, metrics, tables, and logic while aligning formal document register"
            : "Preserve 100% of original facts, claims, numbers, quotes, and logic while aligning voice and structure",
      targetAudience:
        lang === "zh"
          ? isFormalDoc
            ? "正式文书/报告审阅方"
            : "目标渠道读者"
          : isFormalDoc
            ? "Formal document reviewers"
            : "Target channel readers",
      keyEvidence: [],
      stance:
        lang === "zh"
          ? "忠于源文档立场与事实边界，零增删编造"
          : "Stay strictly faithful to the source draft's stance and factual boundaries",
      constraints: [
        lang === "zh"
          ? "必须原封不动保留所有 [[MASK_xxx]] 占位符，绝不丢弃、篡改或编造任何事实。"
          : "Preserve every [[MASK_xxx]] placeholder verbatim; never drop, alter, or invent facts.",
      ],
    };
    let totalUsage: TokenUsage = { input: 0, output: 0 };
    let missingFacts: string[] | undefined;
    let addedHallucinations: string[] | undefined;
    let finalFormatted!: FormattedChannelDraft;
    let finalFidelity: {
      passed: boolean;
      missingFacts: string[];
      addedHallucinations: string[];
    } = {
      passed: true,
      missingFacts: [],
      addedHallucinations: [],
    };
    const extraWarnings: string[] = [...crossCheck.warnings];
    let lastCriticLoop: Awaited<ReturnType<typeof runCriticRevisionLoop>> | undefined;

    for (let attempt = 1; attempt <= 2; attempt++) {
      onProgress?.(`Rewriting in ${profile.author.name}'s voice (attempt ${attempt})...`);
      const rewritten = await runVoiceRewriter({
        llm: this.llm,
        maskedText: masked.proseText,
        profile,
        exemplars,
        channelSpec,
        lang,
        missingFacts,
        addedHallucinations,
      });
      totalUsage = addTokenUsage(totalUsage, rewritten.usage);

      onProgress?.(
        `Running cross-family critic (${roles.critic.provider}/${roles.critic.model}, attempt ${attempt})...`,
      );
      const criticLoop = await runCriticRevisionLoop({
        llm: this.llm,
        draftText: rewritten.rawText,
        brief: rewriteBrief,
        profile,
        channelSpec,
        lang,
        compiledWriter,
        compiledCritic,
        maxRevisions: this.config.limits.maxCriticRevisions,
        preserveMasksFrom: rewritten.rawText,
      });
      lastCriticLoop = criticLoop;
      totalUsage = addTokenUsage(totalUsage, criticLoop.usage);
      const postCriticText = criticLoop.text;

      const topEdited = await runTopEditor({
        llm: this.llm,
        text: postCriticText,
        lang,
        channel: req.channel,
        profile,
        whitelistTerms: this.config.antislop?.whitelistTerms,
        footerPatterns: this.config.corpus?.footerPatterns,
      });
      totalUsage = addTokenUsage(totalUsage, topEdited.usage);
      extraWarnings.push(...topEdited.warnings);

      const maskDiffs = findMaskDiffs(masked.proseText, topEdited.text);
      const restoredText = restoreProtectedZones(topEdited.text, masked.placeholders);
      finalFormatted = formatForChannel({
        channel: req.channel,
        rawText: restoredText,
        titleOptions: rewritten.titleOptions,
        subtitleOrDigest: rewritten.subtitleOrDigest,
        profile,
      });

      onProgress?.("Verifying factual fidelity...");
      finalFidelity = await checkFidelity({
        llm: this.llm,
        originalText: req.text,
        rewrittenText: finalFormatted.rawText,
        lang,
      });
      if (maskDiffs.fabricated.length > 0) {
        finalFidelity = {
          ...finalFidelity,
          passed: false,
          addedHallucinations: [
            ...finalFidelity.addedHallucinations,
            `Fabricated unknown mask tokens: ${maskDiffs.fabricated.join(", ")}`,
          ],
        };
      }
      if (maskDiffs.missing.length > 0 && attempt === 1) {
        missingFacts = [
          ...(finalFidelity.missingFacts ?? []),
          `Keep original protected mask blocks verbatim: ${maskDiffs.missing.join(", ")}`,
        ];
      } else {
        missingFacts = finalFidelity.missingFacts;
      }

      if (finalFidelity.passed || attempt === 2) {
        break;
      }
      addedHallucinations = finalFidelity.addedHallucinations;
    }

    const report = await evaluateDraftQuality({
      store: this.store,
      llm: this.llm,
      config: this.config,
      styleId: req.styleId,
      draftText: finalFormatted.rawText,
      channel: req.channel,
      lang,
      profile,
      excludeContextText: req.text,
      runLineup: Boolean(req.verify),
      runRubric: Boolean(req.verify),
      shuffles: req.verify ? 1 : undefined,
    });

    report.fidelity = finalFidelity;
    report.criticSameFamily = roles.criticSameFamily;
    report.criticStatus = lastCriticLoop?.status;
    report.criticRounds = lastCriticLoop?.rounds;
    report.criticRemainingIssues = lastCriticLoop?.remainingIssues;
    report.rolesUsed = {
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
    };
    if (lastCriticLoop?.status === "SKIP") {
      extraWarnings.push(
        `Critic revision cap (${lastCriticLoop.rounds}) reached; status=SKIP with remaining issues: ${lastCriticLoop.remainingIssues.join("; ")}`,
      );
    }
    report.warnings.push(...extraWarnings, ...finalFormatted.warnings);
    if (!finalFidelity.passed) {
      report.warnings.push(
        `Fidelity check flagged missing/altered facts: ${finalFidelity.missingFacts.join("; ")}`,
      );
    }

    const saved = this.store.saveDraft({
      styleId: req.styleId,
      kind: "personalize",
      channel: req.channel,
      attempt: 1,
      formatted: finalFormatted,
      report,
      tokenUsage: totalUsage,
    });

    const deviations = [
      ...finalFidelity.missingFacts.map((f) => `Missing: ${f}`),
      ...finalFidelity.addedHallucinations.map((h) => `Added: ${h}`),
    ];

    return {
      draftId: saved.id,
      rewritten: finalFormatted,
      deviations,
      report,
    };
  }

  private expandPromptTemplate(req: GenerateRequest): string {
    if (!req.promptTemplate) return req.prompt;
    const saved = this.store.getSavedPrompt(req.promptTemplate, req.workspaceId);
    if (!saved) {
      throw new RealTalkError("VALIDATION_ERROR", `Saved prompt "${req.promptTemplate}" not found`);
    }
    return saved.template.includes("{{topic}}")
      ? saved.template.replace(/\{\{topic\}\}/g, req.prompt)
      : `${saved.template}\n\nTopic: ${req.prompt}`;
  }

  async generate(req: GenerateRequest, onProgress?: ProgressCallback): Promise<GenerateResponse> {
    this.store.requireStyle(req.styleId);
    const expandedPrompt = this.expandPromptTemplate(req);
    const effectiveReq: GenerateRequest = { ...req, prompt: expandedPrompt };
    const profile = await getOrBuildProfile(this.store, this.llm, req.styleId);
    const session = this.store.createSession({
      id: req.sessionId,
      styleId: req.styleId,
      mode: req.mode,
      state: req.mode === "interactive" && !req.force ? "Interviewing" : "Drafting",
      request: effectiveReq,
    });

    const allowQuestions =
      req.mode === "interactive" && !req.force && this.config.limits.maxInterviewRounds > 0;

    onProgress?.(allowQuestions ? "Evaluating brief sufficiency..." : "Building MasterBrief...");
    const interview = await runInterviewer({
      llm: this.llm,
      prompt: expandedPrompt,
      profile,
      attachments: req.attachments,
      allowQuestions,
    });

    this.store.updateSession(session.id, {
      masterBrief: interview.brief,
      questions: interview.questions,
    });

    if (!interview.sufficient && interview.questions.length > 0) {
      this.store.updateSession(session.id, { state: "NeedsInput" });
      return {
        status: "needs_input",
        sessionId: session.id,
        questions: interview.questions,
      };
    }

    let selectedAngle: AngleOption | undefined;
    if (req.useAngles) {
      onProgress?.("Generating editorial Angle Canvas...");
      const canvas = await runAngleCanvas({
        llm: this.llm,
        brief: interview.brief,
        profile,
        channels: req.channels,
      });
      this.store.updateSession(session.id, { angles: canvas.angles });

      if (req.mode === "interactive" && !req.force) {
        this.store.updateSession(session.id, { state: "NeedsAngle" });
        return {
          status: "needs_angle",
          sessionId: session.id,
          brief: interview.brief,
          angles: canvas.angles,
        };
      }
      selectedAngle = canvas.angles[0];
      if (selectedAngle) {
        this.store.updateSession(session.id, { selectedAngleId: selectedAngle.id });
      }
    }

    const drafts = await this.executeCampaign({
      sessionId: session.id,
      styleId: req.styleId,
      profile,
      brief: interview.brief,
      channels: req.channels,
      verify: Boolean(req.verify),
      numDrafts: req.numDrafts ?? 1,
      selectedAngle,
      onProgress,
      postKind: req.postKind ?? (req.quotedPost ? "quote" : undefined),
      quotedPost: req.quotedPost,
      sourcePrompt: expandedPrompt,
    });

    this.store.updateSession(session.id, { state: "Complete" });
    return {
      status: "complete",
      sessionId: session.id,
      drafts,
    };
  }

  async respondSession(
    req: SessionRespondRequest,
    onProgress?: ProgressCallback,
  ): Promise<GenerateResponse> {
    const session = this.store.requireSession(req.sessionId);
    if (session.state !== "NeedsInput" && session.state !== "NeedsAngle") {
      throw new RealTalkError(
        "INVALID_STATE",
        `Session "${req.sessionId}" is in state "${session.state}", expected "NeedsInput" or "NeedsAngle"`,
      );
    }

    const origReq = JSON.parse(session.requestJson) as GenerateRequest;
    const profile = await getOrBuildProfile(this.store, this.llm, session.styleId);

    let brief: MasterBrief;
    let selectedAngle: AngleOption | undefined;

    if (session.state === "NeedsAngle") {
      brief = JSON.parse(session.masterBriefJson!) as MasterBrief;
      const angles = session.anglesJson ? (JSON.parse(session.anglesJson) as AngleOption[]) : [];
      selectedAngle = req.selectedAngleId
        ? angles.find((a) => a.id === req.selectedAngleId)
        : angles[0];
      if (req.selectedAngleId && !selectedAngle) {
        throw new RealTalkError(
          "VALIDATION_ERROR",
          `Angle "${req.selectedAngleId}" not found in session "${session.id}"`,
        );
      }
      if (selectedAngle) {
        this.store.updateSession(session.id, { selectedAngleId: selectedAngle.id });
      }
    } else {
      const prevQuestions = session.questionsJson
        ? (JSON.parse(session.questionsJson) as InterviewQuestion[])
        : [];
      const nextRound = session.interviewRound + 1;
      const allowQuestions = !req.force && nextRound < this.config.limits.maxInterviewRounds;

      const interview = await runInterviewer({
        llm: this.llm,
        prompt: origReq.prompt,
        profile,
        attachments: origReq.attachments,
        answers: req.answers,
        previousQuestions: prevQuestions,
        allowQuestions,
      });

      this.store.updateSession(session.id, {
        interviewRound: nextRound,
        answers: req.answers,
        masterBrief: interview.brief,
        questions: interview.questions,
      });

      if (!interview.sufficient && interview.questions.length > 0) {
        this.store.updateSession(session.id, { state: "NeedsInput" });
        return {
          status: "needs_input",
          sessionId: session.id,
          questions: interview.questions,
        };
      }

      brief = interview.brief;

      if (origReq.useAngles && !req.selectedAngleId && !req.force) {
        onProgress?.("Generating editorial Angle Canvas...");
        const canvas = await runAngleCanvas({
          llm: this.llm,
          brief,
          profile,
          channels: origReq.channels,
        });
        this.store.updateSession(session.id, {
          state: "NeedsAngle",
          angles: canvas.angles,
        });
        return {
          status: "needs_angle",
          sessionId: session.id,
          brief,
          angles: canvas.angles,
        };
      }
    }

    const drafts = await this.executeCampaign({
      sessionId: session.id,
      styleId: session.styleId,
      profile,
      brief,
      channels: origReq.channels,
      verify: Boolean(origReq.verify),
      numDrafts: origReq.numDrafts ?? 1,
      selectedAngle,
      onProgress,
      postKind: origReq.postKind ?? (origReq.quotedPost ? "quote" : undefined),
      quotedPost: origReq.quotedPost,
      sourcePrompt: origReq.prompt,
    });

    this.store.updateSession(session.id, { state: "Complete" });
    return {
      status: "complete",
      sessionId: session.id,
      drafts,
    };
  }

  /**
   * M3 Session multi-round refinement: refine an existing session draft with targeted instructions.
   */
  async refineSession(req: RefineRequest, onProgress?: ProgressCallback): Promise<DraftOutput> {
    const session = this.store.requireSession(req.sessionId);
    const existingDrafts = this.store.listDraftsBySession(session.id);
    if (existingDrafts.length === 0) {
      throw new RealTalkError(
        "INVALID_STATE",
        `Session "${req.sessionId}" has no drafts yet to refine`,
      );
    }

    const targetDraft = req.draftId
      ? existingDrafts.find((d) => d.id === req.draftId)
      : req.channel
        ? [...existingDrafts].reverse().find((d) => d.channel === req.channel)
        : existingDrafts[existingDrafts.length - 1];

    if (!targetDraft) {
      throw new RealTalkError(
        "VALIDATION_ERROR",
        "Target draft not found in session for refinement",
      );
    }

    const profile = await getOrBuildProfile(this.store, this.llm, session.styleId);
    const brief = session.masterBriefJson
      ? (JSON.parse(session.masterBriefJson) as MasterBrief)
      : {
          thesis: "",
          targetAudience: "AI engineers",
          keyEvidence: [],
          stance: "",
          constraints: [],
        };
    const channelSpec = getChannelSpec(targetDraft.channel);
    const lang = detectLang(targetDraft.formatted.rawText);

    const history = session.refinementHistoryJson
      ? (JSON.parse(session.refinementHistoryJson) as Array<{
          instruction: string;
          channel?: Channel;
          timestamp: number;
        }>)
      : [];

    onProgress?.(`[${targetDraft.channel}] Refining draft ${targetDraft.id}...`);
    const masked = maskProtectedZones(
      targetDraft.formatted.rawText,
      this.config.corpus?.footerPatterns,
    );

    const refined = await this.llm.generateObject({
      role: "writer",
      system: [
        "You are an expert editor refining an existing draft in the target author’s voice.",
        "Apply ONLY the user’s targeted refinement instruction while preserving protected [[MASK_xxx]] tokens, factual accuracy, and the author’s style.",
        `Channel constraints: ${channelSpec.systemNotes}`,
        'Return JSON: { "rawText": string, "titleOptions"?: string[], "subtitleOrDigest"?: string }.',
      ].join("\n"),
      prompt: [
        `MASTER BRIEF:\n${JSON.stringify(brief, null, 2)}`,
        `STYLE PROFILE:\n${buildStylePromptContext(profile, targetDraft.channel)}`,
        history.length > 0
          ? `PRIOR REFINEMENTS:\n${history.map((h) => `- ${h.instruction}`).join("\n")}`
          : "",
        `CURRENT DRAFT:\n${masked.proseText}`,
        `REFINEMENT INSTRUCTION:\n${req.instruction}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      schema: WriterOutputSchema,
      temperature: 0.5,
    });

    const topEdited = await runTopEditor({
      llm: this.llm,
      text: refined.data.rawText,
      lang,
      channel: targetDraft.channel,
      profile,
      whitelistTerms: this.config.antislop?.whitelistTerms,
      footerPatterns: this.config.corpus?.footerPatterns,
    });

    const restoredText = restoreProtectedZones(topEdited.text, masked.placeholders);
    const formatted = formatForChannel({
      channel: targetDraft.channel,
      rawText: restoredText,
      titleOptions: refined.data.titleOptions ?? targetDraft.formatted.titleOptions,
      subtitleOrDigest: refined.data.subtitleOrDigest ?? targetDraft.formatted.subtitleOrDigest,
      profile,
    });

    const report = await evaluateDraftQuality({
      store: this.store,
      llm: this.llm,
      config: this.config,
      styleId: session.styleId,
      draftText: formatted.rawText,
      channel: targetDraft.channel,
      lang,
      profile,
      runLineup: false,
    });
    report.warnings.push(...topEdited.warnings, ...formatted.warnings);

    const nextAttempt =
      existingDrafts
        .filter((d) => d.channel === targetDraft.channel)
        .reduce((max, d) => Math.max(max, d.attempt), 0) + 1;

    this.store.updateSession(session.id, {
      refinementHistory: [
        ...history,
        { instruction: req.instruction, channel: targetDraft.channel, timestamp: Date.now() },
      ],
    });

    return this.store.saveDraft({
      styleId: session.styleId,
      sessionId: session.id,
      kind: "generate",
      channel: targetDraft.channel,
      attempt: nextAttempt,
      formatted,
      report,
      tokenUsage: addTokenUsage(refined.usage, topEdited.usage),
    });
  }

  private async executeCampaign(params: {
    sessionId: string;
    styleId: string;
    profile: StyleProfile;
    brief: MasterBrief;
    channels: Channel[];
    verify: boolean;
    numDrafts: number;
    selectedAngle?: AngleOption;
    onProgress?: ProgressCallback;
    excludeDocumentIds?: string[];
    postKind?: ShortPostKind;
    quotedPost?: string;
    sourcePrompt?: string;
  }): Promise<DraftOutput[]> {
    const retrieval = this.createRetrieval();
    const exemplarLimit = getExemplarCountForConfidence(params.profile.provenance.confidence);
    const briefContextText = [
      params.brief.thesis,
      params.brief.stance,
      ...params.brief.keyEvidence,
    ].join("\n");

    const roles = resolveEffectiveRoles(this.config);
    const crossCheck = validateCrossFamilyRoles(this.config, {
      checkCritic: true,
      checkJudge: params.verify,
      failClosed: params.verify,
    });
    const compiledWriter = this.store.getCompiledArtifact(
      params.styleId,
      "writer",
      roles.writer.model,
    );
    const compiledCritic = this.store.getCompiledArtifact(
      params.styleId,
      "critic",
      roles.critic.model,
    );

    this.store.updateSession(params.sessionId, { state: "Drafting" });

    const isShortPostEn = (channel: Channel, lang: Lang): boolean =>
      channel === "x" &&
      lang === "en" &&
      resolveRegisterContext(params.profile, channel).register !== "formal_doc";

    const tasks: Array<{ channel: Channel; variantIndex: number; shortPostBatch: boolean }> = [];
    for (const channel of params.channels) {
      const lang = resolvePrimaryLang(params.profile, channel, params.brief.thesis);
      if (isShortPostEn(channel, lang)) {
        tasks.push({ channel, variantIndex: 1, shortPostBatch: true });
        continue;
      }
      for (let v = 1; v <= params.numDrafts; v++) {
        tasks.push({ channel, variantIndex: v, shortPostBatch: false });
      }
    }

    const batches = await runBoundedConcurrency(
      tasks,
      this.config.limits.channelConcurrency,
      async ({ channel, variantIndex, shortPostBatch }) => {
        const lang = resolvePrimaryLang(params.profile, channel, params.brief.thesis);
        const channelSpec = getChannelSpec(channel);
        const targetLengthRange = resolveTargetLengthRange({
          store: this.store,
          styleId: params.styleId,
          profile: params.profile,
          channel,
          lang,
        });
        params.onProgress?.(
          `[${channel}#${variantIndex}] Retrieving ${exemplarLimit} exemplars...`,
        );

        const exemplars = await retrieval.search({
          styleId: params.styleId,
          query: `${params.brief.thesis} ${params.brief.keyEvidence.join(" ")}`,
          lang,
          channel,
          limit: exemplarLimit,
          maxTokenBudget: 3600,
          targetLength: targetLengthRange?.target,
          cohesiveStyle: channel === "x" && params.profile.synthesisMode === "general_human",
        });

        const maxAttempts = params.verify ? this.config.limits.maxRewriteAttempts : 1;

        if (shortPostBatch) {
          const postKind: ShortPostKind =
            params.postKind ?? (params.quotedPost ? "quote" : "original");
          const sourceText = params.sourcePrompt ?? params.brief.thesis;
          const isGeneralHuman = params.profile.synthesisMode === "general_human";
          const maxWordsOverride = isGeneralHuman
            ? (targetLengthRange?.max ?? (postKind === "original" ? 65 : 40))
            : postKind === "original"
              ? undefined
              : countShortPostWords(sourceText) >= 8
                ? undefined
                : (targetLengthRange?.max ?? 45);
          let retryFeedback: string[] | undefined;
          let bestOutputs:
            | Array<{
                attempt: number;
                formatted: FormattedChannelDraft;
                report: Awaited<ReturnType<typeof evaluateDraftQuality>>;
                usage: TokenUsage;
              }>
            | undefined;

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            params.onProgress?.(
              `[${channel}] Running v6.1 ${postKind} short-post pipeline (attempt ${attempt}/${maxAttempts})...`,
            );
            const pipeline = await executeShortPostVariantsPipeline({
              store: this.store,
              styleId: params.styleId,
              kind: postKind,
              brief: params.brief,
              exemplars,
              sourceText,
              contextText: params.quotedPost,
              maxWordsOverride,
              maxVariants: Math.max(3, params.numDrafts),
              synthesisMode: params.profile.synthesisMode,
              targetLengthRange,
              profile: params.profile,
              lang,
              deps: {
                runWriterStep: ({ variantIndex: vIdx, shortPost }) =>
                  runWriter({
                    llm: this.llm,
                    input: {
                      brief: params.brief,
                      profile: params.profile,
                      exemplars,
                      channelSpec,
                      selectedAngle: params.selectedAngle,
                      retryFeedback,
                      variantIndex: vIdx,
                      targetLengthRange,
                      shortPost,
                    },
                    lang,
                    compiled: compiledWriter,
                  }),
                runCriticStep: ({ draftText, shortPost }) =>
                  runCriticRevisionLoop({
                    llm: this.llm,
                    draftText,
                    brief: params.brief,
                    profile: params.profile,
                    channelSpec,
                    lang,
                    compiledWriter,
                    compiledCritic,
                    maxRevisions: this.config.limits.maxCriticRevisions,
                    shortPost,
                  }),
                runSpanRewriteStep: ({ draftText, issues, flaggedSpans, shortPost }) =>
                  runSpanRewriter({
                    llm: this.llm,
                    draftText,
                    issues,
                    flaggedSpans,
                    brief: params.brief,
                    profile: params.profile,
                    channelSpec,
                    lang,
                    compiled: compiledWriter,
                    shortPost,
                  }),
              },
            });

            const selectedVariants = pipeline.ranked.slice(0, params.numDrafts);
            const evaluated = await Promise.all(
              selectedVariants.map(async (item, idx) => {
                const formatted = formatForChannel({
                  channel,
                  rawText: item.text,
                  titleOptions: item.titleOptions,
                  subtitleOrDigest: item.subtitleOrDigest,
                  profile: params.profile,
                });
                const report = await evaluateDraftQuality({
                  store: this.store,
                  llm: this.llm,
                  config: this.config,
                  styleId: params.styleId,
                  draftText: formatted.rawText,
                  channel,
                  lang,
                  profile: params.profile,
                  excludeContextText: briefContextText,
                  excludeDocumentIds: params.excludeDocumentIds,
                  runLineup: params.verify && idx === 0,
                  runRubric: params.verify && idx === 0,
                  shuffles: params.verify && idx === 0 ? 1 : undefined,
                });
                report.criticSameFamily = roles.criticSameFamily;
                report.criticStatus = item.criticStatus;
                report.criticRounds = item.criticRounds;
                report.criticRemainingIssues = item.remainingIssues;
                report.rolesUsed = {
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
                };
                if (item.criticStatus === "SKIP") {
                  report.warnings.push(
                    `Critic revision cap (${item.criticRounds}) reached; status=SKIP with remaining issues: ${item.remainingIssues.join("; ")}`,
                  );
                }
                for (const viol of item.violations) {
                  report.warnings.push(`Short-post check (${viol.rule}): ${viol.issue}`);
                }
                report.warnings.push(...crossCheck.warnings, ...formatted.warnings);
                return {
                  attempt: idx === 0 ? attempt : idx + 1,
                  formatted,
                  report,
                  usage: idx === 0 ? pipeline.totalUsage : { input: 0, output: 0 },
                };
              }),
            );

            const primary = evaluated[0]!;
            const score = primary.report.lineup?.foolScore ?? 1;
            const prevBestScore = bestOutputs?.[0]?.report.lineup?.foolScore ?? -1;
            if (!bestOutputs || score > prevBestScore) {
              bestOutputs = evaluated;
            }
            if (!params.verify || !primary.report.lineup) break;
            if (primary.report.lineup.foolScore >= this.config.eval.passThreshold) break;
            retryFeedback = [
              ...primary.report.lineup.caughtReasons,
              ...(selectedVariants[0]?.remainingIssues ?? []),
            ];
          }

          return bestOutputs!.map((winner) =>
            this.store.saveDraft({
              styleId: params.styleId,
              sessionId: params.sessionId,
              kind: "generate",
              channel,
              attempt: winner.attempt,
              formatted: winner.formatted,
              report: winner.report,
              tokenUsage: winner.usage,
            }),
          );
        }

        let retryFeedback: string[] | undefined;
        let bestCandidate:
          | {
              attempt: number;
              formatted: FormattedChannelDraft;
              report: Awaited<ReturnType<typeof evaluateDraftQuality>>;
              usage: TokenUsage;
            }
          | undefined;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          let attemptUsage: TokenUsage = { input: 0, output: 0 };

          params.onProgress?.(
            `[${channel}#${variantIndex}] Writing draft (${roles.writer.provider}/${roles.writer.model}, attempt ${attempt}/${maxAttempts})...`,
          );
          const drafted = await runWriter({
            llm: this.llm,
            input: {
              brief: params.brief,
              profile: params.profile,
              exemplars,
              channelSpec,
              selectedAngle: params.selectedAngle,
              retryFeedback,
              variantIndex,
              targetLengthRange,
            },
            lang,
            compiled: compiledWriter,
          });
          attemptUsage = addTokenUsage(attemptUsage, drafted.usage);

          params.onProgress?.(
            `[${channel}#${variantIndex}] Critic review (${roles.critic.provider}/${roles.critic.model})...`,
          );
          const criticLoop = await runCriticRevisionLoop({
            llm: this.llm,
            draftText: drafted.rawText,
            brief: params.brief,
            profile: params.profile,
            channelSpec,
            lang,
            compiledWriter,
            compiledCritic,
            maxRevisions: this.config.limits.maxCriticRevisions,
          });
          attemptUsage = addTokenUsage(attemptUsage, criticLoop.usage);

          params.onProgress?.(`[${channel}#${variantIndex}] Top-Edit & formatting...`);
          const topEdited = await runTopEditor({
            llm: this.llm,
            text: criticLoop.text,
            lang,
            channel,
            profile: params.profile,
            whitelistTerms: this.config.antislop?.whitelistTerms,
            footerPatterns: this.config.corpus?.footerPatterns,
          });
          attemptUsage = addTokenUsage(attemptUsage, topEdited.usage);

          const formatted = formatForChannel({
            channel,
            rawText: topEdited.text,
            titleOptions: drafted.titleOptions,
            subtitleOrDigest: drafted.subtitleOrDigest,
            profile: params.profile,
          });

          const report = await evaluateDraftQuality({
            store: this.store,
            llm: this.llm,
            config: this.config,
            styleId: params.styleId,
            draftText: formatted.rawText,
            channel,
            lang,
            profile: params.profile,
            excludeContextText: briefContextText,
            excludeDocumentIds: params.excludeDocumentIds,
            runLineup: params.verify,
            runRubric: params.verify,
            shuffles: params.verify ? 1 : undefined,
          });
          report.criticSameFamily = roles.criticSameFamily;
          report.criticStatus = criticLoop.status;
          report.criticRounds = criticLoop.rounds;
          report.criticRemainingIssues = criticLoop.remainingIssues;
          report.rolesUsed = {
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
          };
          if (criticLoop.status === "SKIP") {
            report.warnings.push(
              `Critic revision cap (${criticLoop.rounds}) reached; status=SKIP with remaining issues: ${criticLoop.remainingIssues.join("; ")}`,
            );
          }
          report.warnings.push(
            ...crossCheck.warnings,
            ...topEdited.warnings,
            ...formatted.warnings,
          );

          const score = report.lineup?.foolScore ?? 1;
          const prevBestScore = bestCandidate?.report.lineup?.foolScore ?? -1;
          if (!bestCandidate || score > prevBestScore) {
            bestCandidate = { attempt, formatted, report, usage: attemptUsage };
          }

          if (!params.verify || !report.lineup) break;
          if (report.lineup.foolScore >= this.config.eval.passThreshold) break;
          retryFeedback = [...report.lineup.caughtReasons, ...(criticLoop.remainingIssues ?? [])];
        }

        const winner = bestCandidate!;
        return [
          this.store.saveDraft({
            styleId: params.styleId,
            sessionId: params.sessionId,
            kind: "generate",
            channel,
            attempt: variantIndex > 1 ? variantIndex : winner.attempt,
            formatted: winner.formatted,
            report: winner.report,
            tokenUsage: winner.usage,
          }),
        ];
      },
    );

    return batches.flat();
  }

  async buildEvalDataset(styleId: string, maxItems?: number) {
    return buildBackTranslationEvalDataset({
      store: this.store,
      llm: this.llm,
      styleId,
      maxItems,
    });
  }

  async runEvalSanityCheck(
    styleId: string,
    options: { samples?: number; shuffles?: number; concurrency?: number } = {},
  ) {
    return runBlindLineupSanityCheck({
      store: this.store,
      llm: this.llm,
      config: this.config,
      styleId,
      samples: options.samples,
      shuffles: options.shuffles,
      concurrency: options.concurrency,
    });
  }

  async runEval(
    styleId: string,
    options: {
      includeBaseline?: boolean;
      includeRubric?: boolean;
      datasetId?: string;
      concurrency?: number;
    } = {},
  ) {
    const profile = await getOrBuildProfile(this.store, this.llm, styleId);
    const retrieval = this.createRetrieval();
    const exemplarLimit = getExemplarCountForConfidence(profile.provenance.confidence);
    const roles = resolveEffectiveRoles(this.config);
    const compiledWriter = this.store.getCompiledArtifact(styleId, "writer", roles.writer.model);
    const compiledCritic = this.store.getCompiledArtifact(styleId, "critic", roles.critic.model);

    return runBackTranslationEval({
      store: this.store,
      llm: this.llm,
      config: this.config,
      styleId,
      datasetId: options.datasetId,
      concurrency: options.concurrency,
      includeBaseline: options.includeBaseline,
      includeRubric: options.includeRubric,
      generateRealTalk: async (item, retryFeedback) => {
        const channelSpec = getChannelSpec(item.channel);
        const targetLengthRange = resolveTargetLengthRange({
          store: this.store,
          styleId,
          profile,
          channel: item.channel,
          lang: item.lang,
        });
        const exemplars = await retrieval.search({
          styleId,
          query: `${item.brief.thesis} ${item.brief.keyEvidence.join(" ")}`,
          lang: item.lang,
          channel: item.channel,
          limit: exemplarLimit,
          maxTokenBudget: 3600,
          targetLength: targetLengthRange?.target,
        });
        const drafted = await runWriter({
          llm: this.llm,
          input: {
            brief: item.brief,
            profile,
            exemplars,
            channelSpec,
            retryFeedback,
            targetLengthRange,
          },
          lang: item.lang,
          compiled: compiledWriter,
        });
        const criticLoop = await runCriticRevisionLoop({
          llm: this.llm,
          draftText: drafted.rawText,
          brief: item.brief,
          profile,
          channelSpec,
          lang: item.lang,
          compiledWriter,
          compiledCritic,
          maxRevisions: this.config.limits.maxCriticRevisions,
        });
        const topEdited = await runTopEditor({
          llm: this.llm,
          text: criticLoop.text,
          lang: item.lang,
          channel: item.channel,
          profile,
          whitelistTerms: this.config.antislop?.whitelistTerms,
          footerPatterns: this.config.corpus?.footerPatterns,
        });
        const formatted = formatForChannel({
          channel: item.channel,
          rawText: topEdited.text,
          titleOptions: drafted.titleOptions,
          subtitleOrDigest: drafted.subtitleOrDigest,
          profile,
        });
        const report = await evaluateDraftQuality({
          store: this.store,
          config: this.config,
          styleId,
          draftText: formatted.rawText,
          channel: item.channel,
          lang: item.lang,
          profile,
          excludeContextText: `${item.brief.thesis}\n${item.brief.keyEvidence.join("\n")}`,
          excludeDocumentIds: [item.sourceDocumentId],
          runLineup: false,
        });
        report.criticSameFamily = roles.criticSameFamily;
        report.criticStatus = criticLoop.status;
        report.criticRounds = criticLoop.rounds;
        report.criticRemainingIssues = criticLoop.remainingIssues;
        return { text: formatted.rawText, report };
      },
    });
  }

  async runShortPostEval(params: {
    fixture: ShortPostFixture;
    styleId?: string;
    seed?: number;
    maxItems?: number;
    includeBaseline?: boolean;
    includeRubric?: boolean;
    allowSameFamily?: boolean;
    minFoolScore?: number;
    maxAvgSlopPer1k?: number;
    maxAvgSlopScore?: number;
  }): Promise<ShortPostEvalReport> {
    let evalStore = this.store;
    let ownsStore = false;
    let targetStyleId = params.styleId;

    if (!targetStyleId) {
      evalStore = new RealTalkStore(":memory:");
      ownsStore = true;
      targetStyleId = `short-post-${params.fixture.name.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()}`;
      evalStore.createStyle({ id: targetStyleId, name: params.fixture.name });

      const seedDoc = (id: string, label: string, text: string, lang: Lang, heldOut: boolean) => {
        const chunks = chunkCleanProse(text, lang).map((ch, idx) => ({
          id: `chk_${id}_${idx}`,
          channel: "x" as const,
          lang: ch.lang,
          isHeldOut: heldOut ? 1 : 0,
          chunkIndex: idx,
          text: ch.text,
          segTokens: ch.segTokens,
        }));
        if (chunks.length === 0) {
          chunks.push({
            id: `chk_${id}_0`,
            channel: "x" as const,
            lang,
            isHeldOut: heldOut ? 1 : 0,
            chunkIndex: 0,
            text,
            segTokens: tokenizeForFts(text, lang),
          });
        }
        evalStore.insertDocumentWithChunks({
          doc: {
            id,
            styleId: targetStyleId!,
            sourceType: "text",
            sourceRef: `fixture:${id}`,
            sourceLabel: label,
            title: label,
            contentHash: sha256(text),
            clusterId: `cl_${id}`,
            lang,
            channel: "x",
            isHeldOut: heldOut ? 1 : 0,
            rawText: text,
            cleanText: text,
            unitCount: measureTextUnits(text).zhEquivalentUnits,
          },
          chunks,
        });
      };

      for (const sample of params.fixture.styleSamples) {
        seedDoc(sample.id, sample.author, sample.text, sample.lang, sample.split === "held_out");
      }
      // Include unseen-author human eval posts as held-out lineup distractors (excluding item's own id at judge time)
      for (const item of params.fixture.evalItems) {
        if (item.split === "eval" && item.humanText.trim().length > 0) {
          seedDoc(item.id, item.author, item.humanText, item.lang, true);
        }
      }
    }

    try {
      const profile = await getOrBuildProfile(evalStore, this.llm, targetStyleId);
      const retrieval = new SqliteRetrievalService(evalStore, {
        llm: this.llm,
        config: this.config,
      });
      const roles = resolveEffectiveRoles(this.config);
      const compiledWriter = evalStore.getCompiledArtifact(
        targetStyleId,
        "writer",
        roles.writer.model,
      );
      const compiledCritic = evalStore.getCompiledArtifact(
        targetStyleId,
        "critic",
        roles.critic.model,
      );
      const channelSpec = getChannelSpec("x");
      const exemplarLimit = getExemplarCountForConfidence(profile.provenance.confidence);

      return await runShortPostEval({
        store: evalStore,
        llm: this.llm,
        config: this.config,
        fixture: params.fixture,
        styleId: targetStyleId,
        profile,
        seed: params.seed,
        maxItems: params.maxItems,
        includeBaseline: params.includeBaseline,
        includeRubric: params.includeRubric,
        allowSameFamily: params.allowSameFamily,
        minFoolScore: params.minFoolScore,
        maxAvgSlopPer1k: params.maxAvgSlopPer1k,
        maxAvgSlopScore: params.maxAvgSlopScore,
        generateShortPost: async ({ item, retryFeedback }) => {
          const brief: MasterBrief = {
            thesis: item.spark,
            targetAudience: "AI builders and engineers on X",
            keyEvidence: item.sourcePost ? [item.sourcePost] : [],
            stance: "Direct, concrete builder observation with zero AI filler",
            constraints: [
              "Include at least one concrete noun, tool, artifact, or grounded number.",
              "Never restate the prompt or quoted post verbatim.",
              "Avoid banned openers, encyclopedic appositives, and aphoristic wrap-ups.",
            ],
            concreteFacts: [item.spark],
            primaryQuotes: item.sourcePost ? [`${item.author}: "${item.sourcePost}"`] : [],
            artifacts: [],
          };
          const targetLengthRange = resolveTargetLengthRange({
            store: evalStore,
            styleId: targetStyleId!,
            profile,
            channel: "x",
            lang: item.lang,
          });
          const exemplars = await retrieval.search({
            styleId: targetStyleId!,
            query: item.spark,
            lang: item.lang,
            channel: "x",
            limit: exemplarLimit,
            maxTokenBudget: 2400,
            targetLength: targetLengthRange?.target,
            cohesiveStyle: profile.synthesisMode === "general_human",
          });
          if (item.lang === "en" && profile.register !== "formal_doc") {
            const pipeline = await executeShortPostVariantsPipeline({
              store: evalStore,
              styleId: targetStyleId!,
              kind: item.kind ?? (item.sourcePost ? "quote" : "original"),
              brief,
              exemplars,
              sourceText: item.spark,
              contextText: item.sourcePost,
              excludeTexts: [item.humanText],
              maxWordsOverride: targetLengthRange?.max ?? 45,
              maxVariants: 3,
              synthesisMode: profile.synthesisMode,
              targetLengthRange,
              profile,
              lang: item.lang,
              deps: {
                runWriterStep: ({ variantIndex: vIdx, shortPost }) =>
                  runWriter({
                    llm: this.llm,
                    input: {
                      brief,
                      profile,
                      exemplars,
                      channelSpec,
                      retryFeedback,
                      variantIndex: vIdx,
                      targetLengthRange,
                      shortPost,
                    },
                    lang: item.lang,
                    compiled: compiledWriter,
                  }),
                runCriticStep: ({ draftText, shortPost }) =>
                  runCriticRevisionLoop({
                    llm: this.llm,
                    draftText,
                    brief,
                    profile,
                    channelSpec,
                    lang: item.lang,
                    compiledWriter,
                    compiledCritic,
                    maxRevisions: this.config.limits.maxCriticRevisions,
                    shortPost,
                  }),
                runSpanRewriteStep: ({ draftText, issues, flaggedSpans, shortPost }) =>
                  runSpanRewriter({
                    llm: this.llm,
                    draftText,
                    issues,
                    flaggedSpans,
                    brief,
                    profile,
                    channelSpec,
                    lang: item.lang,
                    compiled: compiledWriter,
                    shortPost,
                  }),
              },
            });
            const winner = pipeline.winner;
            const formatted = formatForChannel({
              channel: "x",
              rawText: winner.text,
              profile,
            });
            const report = await evaluateDraftQuality({
              store: evalStore,
              config: this.config,
              styleId: targetStyleId!,
              draftText: formatted.rawText,
              channel: "x",
              lang: item.lang,
              profile,
              excludeContextText: item.spark,
              excludeDocumentIds: [item.id],
              runLineup: false,
            });
            report.criticSameFamily = roles.criticSameFamily;
            report.criticStatus = winner.criticStatus;
            report.criticRounds = winner.criticRounds;
            report.criticRemainingIssues = winner.remainingIssues;
            return { text: formatted.rawText, report };
          }
          const drafted = await runWriter({
            llm: this.llm,
            input: {
              brief,
              profile,
              exemplars,
              channelSpec,
              retryFeedback,
              targetLengthRange,
            },
            lang: item.lang,
            compiled: compiledWriter,
          });
          const criticLoop = await runCriticRevisionLoop({
            llm: this.llm,
            draftText: drafted.rawText,
            brief,
            profile,
            channelSpec,
            lang: item.lang,
            compiledWriter,
            compiledCritic,
            maxRevisions: this.config.limits.maxCriticRevisions,
          });
          const topEdited = await runTopEditor({
            llm: this.llm,
            text: criticLoop.text,
            lang: item.lang,
            channel: "x",
            profile,
            whitelistTerms: this.config.antislop?.whitelistTerms,
            footerPatterns: this.config.corpus?.footerPatterns,
          });
          const formatted = formatForChannel({
            channel: "x",
            rawText: topEdited.text,
            profile,
          });
          const report = await evaluateDraftQuality({
            store: evalStore,
            config: this.config,
            styleId: targetStyleId!,
            draftText: formatted.rawText,
            channel: "x",
            lang: item.lang,
            profile,
            excludeContextText: item.spark,
            excludeDocumentIds: [item.id],
            runLineup: false,
          });
          report.criticSameFamily = roles.criticSameFamily;
          report.criticStatus = criticLoop.status;
          report.criticRounds = criticLoop.rounds;
          report.criticRemainingIssues = criticLoop.remainingIssues;
          return { text: formatted.rawText, report };
        },
      });
    } finally {
      if (ownsStore) {
        evalStore.close();
      }
    }
  }

  /**
   * M4 replywright thin wrapper: draft an approval-gated X reply (no auto-posting).
   */
  async draftReply(req: ReplyDraftRequest): Promise<ReplyDraftResponse> {
    this.store.requireStyle(req.styleId);
    const crossCheck = validateCrossFamilyRoles(this.config, {
      checkCritic: true,
      checkJudge: Boolean(req.verify),
      failClosed: Boolean(req.verify),
      allowSameFamily: req.allowSameFamily,
    });
    const profile = await getOrBuildProfile(this.store, this.llm, req.styleId);
    const lang = detectLang(req.sourcePost, resolvePrimaryLang(profile, "x", req.sourcePost));
    const channelSpec = getChannelSpec("x");
    const roles = resolveEffectiveRoles(this.config);
    const compiledWriter = this.store.getCompiledArtifact(
      req.styleId,
      "writer",
      roles.writer.model,
    );
    const compiledCritic = this.store.getCompiledArtifact(
      req.styleId,
      "critic",
      roles.critic.model,
    );
    const retrieval = this.createRetrieval();
    const exemplarLimit = getExemplarCountForConfidence(profile.provenance.confidence);

    const brief: MasterBrief = {
      thesis:
        req.angleHint ?? `Concise builder reply reacting to ${req.sourceAuthor ?? "source post"}`,
      targetAudience: "X builders and engineers",
      keyEvidence: [req.sourcePost, ...(req.watchContext ? [req.watchContext] : [])],
      stance: req.angleHint ?? "Grounded practitioner response adding one concrete observation",
      constraints: [
        "Target 15-45 words (~<=280 weighted chars) for a tight X reply.",
        "Include at least one concrete noun, tool, metric, or mechanism.",
        "NEVER restate or summarize the source post.",
        "Never use banned openers, hashtags spam, or aphoristic codas.",
      ],
      concreteFacts: req.watchContext ? [req.watchContext] : [],
      primaryQuotes: [
        `${req.sourceAuthor ? `${req.sourceAuthor}: ` : ""}"${req.sourcePost.slice(0, 400)}"`,
      ],
      artifacts: [],
    };

    const replyLengthRange =
      profile.synthesisMode === "general_human"
        ? resolveReplyTargetLengthRange(brief).range
        : { min: 15, target: 30, max: 45 };
    brief.constraints[0] = `Target ${replyLengthRange.min}-${replyLengthRange.max} words (~<=280 weighted chars) for a tight X reply.`;
    const exemplars = await retrieval.search({
      styleId: req.styleId,
      query: `${req.sourcePost.slice(0, 300)} ${req.angleHint ?? ""}`,
      lang,
      channel: "x",
      limit: exemplarLimit,
      maxTokenBudget: 2000,
      targetLength: replyLengthRange.target,
      cohesiveStyle: profile.synthesisMode === "general_human",
      shortPostKind: "reply",
    });

    if (lang === "en" && resolveRegisterContext(profile, "x").register !== "formal_doc") {
      const sourceText =
        [req.angleHint, req.watchContext].filter(Boolean).join(" ").trim() || brief.thesis;
      const pipeline = await executeShortPostVariantsPipeline({
        store: this.store,
        styleId: req.styleId,
        kind: "reply",
        brief,
        exemplars,
        sourceText,
        contextText: req.sourcePost,
        maxWordsOverride: replyLengthRange.max,
        maxVariants: 3,
        synthesisMode: profile.synthesisMode,
        targetLengthRange: replyLengthRange,
        profile,
        lang,
        deps: {
          runWriterStep: ({ variantIndex: vIdx, shortPost }) =>
            runWriter({
              llm: this.llm,
              input: {
                brief,
                profile,
                exemplars,
                channelSpec,
                variantIndex: vIdx,
                targetLengthRange: replyLengthRange,
                shortPost,
              },
              lang,
              compiled: compiledWriter,
            }),
          runCriticStep: ({ draftText, shortPost }) =>
            runCriticRevisionLoop({
              llm: this.llm,
              draftText,
              brief,
              profile,
              channelSpec,
              lang,
              compiledWriter,
              compiledCritic,
              maxRevisions: this.config.limits.maxCriticRevisions,
              shortPost,
            }),
          runSpanRewriteStep: ({ draftText, issues, flaggedSpans, shortPost }) =>
            runSpanRewriter({
              llm: this.llm,
              draftText,
              issues,
              flaggedSpans,
              brief,
              profile,
              channelSpec,
              lang,
              compiled: compiledWriter,
              shortPost,
            }),
        },
      });

      const winner = pipeline.winner;
      const formatted = formatForChannel({
        channel: "x",
        rawText: winner.text,
        profile,
      });
      const report = await evaluateDraftQuality({
        store: this.store,
        llm: this.llm,
        config: this.config,
        styleId: req.styleId,
        draftText: formatted.rawText,
        channel: "x",
        lang,
        profile,
        excludeContextText: req.sourcePost,
        runLineup: Boolean(req.verify),
        runRubric: Boolean(req.verify),
        shuffles: req.verify ? 1 : undefined,
      });
      report.criticSameFamily = roles.criticSameFamily;
      report.criticStatus = winner.criticStatus;
      report.criticRounds = winner.criticRounds;
      report.criticRemainingIssues = winner.remainingIssues;
      report.rolesUsed = {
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
      };
      report.warnings.push(...crossCheck.warnings, ...formatted.warnings);
      for (const viol of winner.violations) {
        report.warnings.push(`Short-post check (${viol.rule}): ${viol.issue}`);
      }
      if (winner.criticStatus === "SKIP") {
        report.warnings.push(
          `Critic revision cap (${winner.criticRounds}) reached; status=SKIP with remaining issues: ${winner.remainingIssues.join("; ")}`,
        );
      }
      const saved = this.store.saveDraft({
        styleId: req.styleId,
        kind: "generate",
        channel: "x",
        attempt: winner.criticRounds + 1,
        formatted,
        report,
        tokenUsage: pipeline.totalUsage,
      });
      const units = measureTextUnits(formatted.rawText);
      return {
        status: winner.criticStatus === "SKIP" ? "skipped" : "pending_approval",
        approvalRequired: true,
        autoPosted: false,
        draftId: saved.id,
        replyText: formatted.rawText,
        wordCount: units.latinWords,
        criticStatus: winner.criticStatus,
        criticRounds: winner.criticRounds,
        remainingIssues: winner.remainingIssues,
        report,
      };
    }

    const drafted = await runWriter({
      llm: this.llm,
      input: {
        brief,
        profile,
        exemplars,
        channelSpec,
        targetLengthRange: replyLengthRange,
      },
      lang,
      compiled: compiledWriter,
    });

    const criticLoop = await runCriticRevisionLoop({
      llm: this.llm,
      draftText: drafted.rawText,
      brief,
      profile,
      channelSpec,
      lang,
      compiledWriter,
      compiledCritic,
      maxRevisions: this.config.limits.maxCriticRevisions,
    });

    const topEdited = await runTopEditor({
      llm: this.llm,
      text: criticLoop.text,
      lang,
      channel: "x",
      profile,
      whitelistTerms: this.config.antislop?.whitelistTerms,
      footerPatterns: this.config.corpus?.footerPatterns,
    });

    const formatted = formatForChannel({
      channel: "x",
      rawText: topEdited.text,
      profile,
    });

    const report = await evaluateDraftQuality({
      store: this.store,
      llm: this.llm,
      config: this.config,
      styleId: req.styleId,
      draftText: formatted.rawText,
      channel: "x",
      lang,
      profile,
      excludeContextText: req.sourcePost,
      runLineup: Boolean(req.verify),
      runRubric: Boolean(req.verify),
      shuffles: req.verify ? 1 : undefined,
    });
    report.criticSameFamily = roles.criticSameFamily;
    report.criticStatus = criticLoop.status;
    report.criticRounds = criticLoop.rounds;
    report.criticRemainingIssues = criticLoop.remainingIssues;
    report.rolesUsed = {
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
    };
    report.warnings.push(...crossCheck.warnings, ...topEdited.warnings, ...formatted.warnings);
    if (criticLoop.status === "SKIP") {
      report.warnings.push(
        `Critic revision cap (${criticLoop.rounds}) reached; status=SKIP with remaining issues: ${criticLoop.remainingIssues.join("; ")}`,
      );
    }

    const totalUsage = addTokenUsage(
      addTokenUsage(drafted.usage, criticLoop.usage),
      topEdited.usage,
    );
    const saved = this.store.saveDraft({
      styleId: req.styleId,
      kind: "generate",
      channel: "x",
      attempt: criticLoop.rounds + 1,
      formatted,
      report,
      tokenUsage: totalUsage,
    });

    const units = measureTextUnits(formatted.rawText);
    const wordCount = lang === "zh" ? units.zhEquivalentUnits : units.latinWords;

    return {
      status: criticLoop.status === "SKIP" ? "skipped" : "pending_approval",
      approvalRequired: true,
      autoPosted: false,
      draftId: saved.id,
      replyText: formatted.rawText,
      wordCount,
      criticStatus: criticLoop.status,
      criticRounds: criticLoop.rounds,
      remainingIssues: criticLoop.remainingIssues,
      report,
    };
  }
}

export { SqliteBlindLineupJudge };
