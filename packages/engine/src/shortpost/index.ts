import {
  type AngleOption,
  type ChannelSpec,
  type CompiledArtifact,
  checkShortPost,
  computeSurfaceAllowances,
  computeTokenOverlap,
  type CorpusSurfaceRates,
  countShortPostWords,
  endsWithPeriod,
  extractCleanSpecificsForPack,
  hasAtMentions,
  isMultiParagraph,
  type Lang,
  type MasterBrief,
  type RetrievedExemplar,
  rankShortPostVariants,
  SHORT_POST_EMOJI_OPENER_RE,
  SHORT_POST_EMOJI_RE,
  type ShortPostCheckContext,
  type ShortPostGroundingPack,
  type ShortPostKind,
  type ShortPostPromptContext,
  type ShortPostViolation,
  type StyleProfile,
  type StyleSynthesisMode,
  type SurfaceAllowances,
  scanAntiSlop,
  startsWithLowercase,
  stripAtMentions,
  type TokenUsage,
} from "@realtalk/core";
import { addTokenUsage } from "../llm/index.js";
import type { RealTalkStore } from "../store/index.js";

const CORPUS_SURFACE_RATES_CACHE = new WeakMap<
  RealTalkStore,
  Map<string, CorpusSurfaceRates | null>
>();

export function getCorpusSurfaceRates(
  store: RealTalkStore,
  styleId: string,
): CorpusSurfaceRates | undefined {
  let styleMap = CORPUS_SURFACE_RATES_CACHE.get(store);
  if (!styleMap) {
    styleMap = new Map();
    CORPUS_SURFACE_RATES_CACHE.set(store, styleMap);
  }
  if (styleMap.has(styleId)) {
    return styleMap.get(styleId) ?? undefined;
  }
  const allDocs = store.listDocuments(styleId, { isHeldOut: false, lang: "en" });
  const xDocs = allDocs.filter((doc) => doc.channel === "x");
  const docs = xDocs.length > 0 ? xDocs : allDocs;
  const texts = docs.map((doc) => doc.cleanText.trim()).filter(Boolean);
  if (texts.length === 0) {
    styleMap.set(styleId, null);
    return undefined;
  }
  const n = texts.length;
  const round3 = (count: number): number => Math.round((count / n) * 1000) / 1000;
  const rates: CorpusSurfaceRates = {
    emoji: round3(texts.filter((text) => (text.match(SHORT_POST_EMOJI_RE) || []).length > 0).length),
    emoji_opener: round3(texts.filter((text) => SHORT_POST_EMOJI_OPENER_RE.test(text)).length),
    exclamation: round3(texts.filter((text) => text.includes("!")).length),
    hashtag: round3(texts.filter((text) => /(?<!\w)#\w/.test(text)).length),
    period_end: round3(texts.filter(endsWithPeriod).length),
    multi_paragraph: round3(texts.filter(isMultiParagraph).length),
    lowercase_start: round3(texts.filter(startsWithLowercase).length),
    n,
  };
  styleMap.set(styleId, rates);
  return rates;
}

const PACK_STOP_WORDS = new Set(
  "the a an and or but of to in on at for with by from as is are was were be been it its this that these those i you we they he she my your our their not no so if then than too very just can will would should could do does did have has had get gets got more most some any all out up down over into about like really still also even only one".split(
    " ",
  ),
);

function contentWordSet(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? [];
  return new Set(matches.filter((word) => !PACK_STOP_WORDS.has(word)));
}

export function buildShortPostGroundingPack(params: {
  store: RealTalkStore;
  styleId: string;
  sourceText: string;
  brief: MasterBrief;
  contextText?: string;
  excludeTexts?: readonly string[];
  synthesisMode?: StyleSynthesisMode;
}): ShortPostGroundingPack {
  const briefSpecificsBlob = [
    ...(params.brief.concreteFacts ?? []),
    ...(params.brief.artifacts ?? []),
    ...(params.brief.primaryQuotes ?? []),
  ].join("\n");

  const sourceSpecifics = [
    ...new Set([
      ...extractCleanSpecificsForPack(params.sourceText, true),
      ...extractCleanSpecificsForPack(briefSpecificsBlob, false),
    ]),
  ].slice(0, 16);

  if (params.synthesisMode === "general_human") {
    const contextSpecifics = params.contextText
      ? extractCleanSpecificsForPack(params.contextText, true).slice(0, 12)
      : [];
    const specifics = [...new Set([...sourceSpecifics, ...contextSpecifics])].slice(0, 24);
    return {
      source_specifics: sourceSpecifics,
      author_specifics: [],
      specifics,
      author_posts: [],
      context_text: params.contextText || undefined,
    };
  }

  const excluded = new Set(
    [params.sourceText, params.contextText ?? "", ...(params.excludeTexts ?? [])]
      .map((item) => item.trim())
      .filter(Boolean),
  );

  const allTrainEn = params.store.listDocuments(params.styleId, { isHeldOut: false, lang: "en" });
  const xDocs = allTrainEn.filter((doc) => doc.channel === "x");
  const candidates = xDocs.length > 0 ? xDocs : allTrainEn;

  const seenTexts = new Set<string>();
  const uniqueDocs = candidates.filter((doc) => {
    const clean = doc.cleanText.trim();
    if (!clean || excluded.has(clean) || seenTexts.has(clean)) return false;
    seenTexts.add(clean);
    return true;
  });

  const refWords = contentWordSet(`${JSON.stringify(params.brief)} ${params.sourceText}`);
  const overlapScore = (text: string): number => {
    let score = 0;
    for (const word of contentWordSet(text)) {
      if (refWords.has(word)) score++;
    }
    return score;
  };

  const sortedDocs = [...uniqueDocs].sort(
    (left, right) => overlapScore(right.cleanText) - overlapScore(left.cleanText),
  );

  const authorPosts = sortedDocs.slice(0, 6).map((doc) => ({
    id: doc.id,
    text: stripAtMentions(doc.cleanText.slice(0, 400)),
  }));

  const authorSpecCounts = new Map<string, number>();
  const postBlob = authorPosts.map((post) => post.text).join("\n");
  for (const spec of extractCleanSpecificsForPack(postBlob, false)) {
    if (/^\d$/.test(spec)) continue;
    authorSpecCounts.set(spec, (authorSpecCounts.get(spec) ?? 0) + 1);
  }
  const sortedAuthorSpecs = [...authorSpecCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([spec]) => spec);

  const sourceSpecSet = new Set(sourceSpecifics);
  const authorSpecifics = sortedAuthorSpecs.filter((spec) => !sourceSpecSet.has(spec)).slice(0, 16);
  const specifics = [...new Set([...sourceSpecifics, ...sortedAuthorSpecs])].slice(0, 24);

  return {
    source_specifics: sourceSpecifics,
    author_specifics: authorSpecifics,
    specifics,
    author_posts: authorPosts,
    context_text: params.contextText || undefined,
  };
}

export function formatShortPostExtraPrompt(ctx: ShortPostPromptContext): string {
  const parts: string[] = [];
  const isGeneralHuman = ctx.synthesisMode === "general_human";

  if (ctx.allowances) {
    const header = isGeneralHuman
      ? ctx.allowances.corpus_rates
        ? "SURFACE ALLOWANCES (derived by code from the 4 style-cohesive human EXEMPLARS and corpus rates; never mirror source layout):"
        : "SURFACE ALLOWANCES (derived by code from the 4 style-cohesive human EXEMPLARS; never mirror source layout):"
      : "AUTHOR SURFACE ALLOWANCES (derived by code from the 4 EXEMPLARS only, NOT from the source post):";
    parts.push(`${header}\n${JSON.stringify(ctx.allowances)}`);
  }

  if (ctx.groundingPack) {
    const pack = ctx.groundingPack;
    if (isGeneralHuman) {
      const packLines = [
        "GROUNDED SPECIFICS (use only facts, entities, and numbers from MASTER BRIEF or this block; never invent unseen names or metrics):",
        `SOURCE SPECIFICS: ${pack.source_specifics.join(" | ") || "(none)"}`,
      ];
      if (pack.specifics.length > pack.source_specifics.length) {
        const ctxOnly = pack.specifics.filter((s) => !pack.source_specifics.includes(s));
        if (ctxOnly.length > 0) {
          packLines.push(`CONTEXT SPECIFICS: ${ctxOnly.join(" | ")}`);
        }
      }
      parts.push(packLines.join("\n"));
    } else {
      const postsText =
        pack.author_posts.length > 0
          ? pack.author_posts
              .map((post, idx) => `[${idx + 1}] ${post.text.replace(/\n+/g, " / ")}`)
              .join("\n")
          : "(none)";
      const contextLabel = ctx.kind === "reply" ? "POST BEING REPLIED TO" : "QUOTED POST";
      const packLines = [
        "CONCRETE MATERIAL (v6.1; real data only: this author's other posts and extracted specifics. When SOURCE SPECIFICS is non-empty, anchor on 1-2 fitting specifics; if empty, stay plain on-topic):",
        `SOURCE SPECIFICS: ${pack.source_specifics.join(" | ") || "(none)"}`,
        `AUTHOR BACKGROUND SPECIFICS: ${pack.author_specifics.join(" | ") || "(none)"}`,
        `AUTHOR'S OTHER POSTS (background only, do not copy or switch topic):\n${postsText}`,
      ];
      if (pack.context_text) {
        packLines.push(`${contextLabel}: """${pack.context_text}"""`);
      }
      parts.push(packLines.join("\n"));
    }
  }

  if (ctx.kind !== "original" && ctx.contextText) {
    const label =
      ctx.kind === "reply"
        ? "POST BEING REPLIED TO"
        : "QUOTED POST (shown under your text; do NOT summarize or restate it)";
    parts.push(`${label}:\n"""${ctx.contextText}"""`);
  }

  if (isGeneralHuman && ctx.hardMaxWords !== undefined) {
    const targetNote = ctx.targetLengthRange
      ? `TARGET LENGTH: ~${ctx.targetLengthRange.target} words (range ${ctx.targetLengthRange.min}–${ctx.targetLengthRange.max}). `
      : "";
    const noPaddingNote =
      ctx.kind === "reply"
        ? "LENGTH IS A CEILING, NOT A QUOTA: stop as soon as the situated point lands; a shorter complete reply beats a padded range-filling explanation. "
        : "";
    parts.push(`${targetNote}${noPaddingNote}HARD MAX: ${ctx.hardMaxWords} words.`);
  } else if (
    ctx.kind !== "original" &&
    ctx.sourceWords !== undefined &&
    ctx.hardMaxWords !== undefined
  ) {
    parts.push(
      `SOURCE COMMENTARY LENGTH: ${ctx.sourceWords} words. HARD MAX: ${ctx.hardMaxWords} words.`,
    );
  }

  return parts.length > 0 ? `\n\n${parts.join("\n\n")}` : "";
}

export interface ShortPostVariantOutcome {
  variant: number;
  text: string;
  criticStatus: "PASS" | "REVISED" | "SKIP";
  criticRounds: number;
  remainingIssues: string[];
  violationsAfterCritic: ShortPostViolation[];
  violations: ShortPostViolation[];
  contextOverlapC3: number;
  words: number;
  slopScore: number;
  writerModel?: string;
  writerFamily?: string;
  criticModel?: string;
  criticFamily?: string;
  spanRewriteModel?: string;
  spanRewriteFamily?: string;
  titleOptions?: string[];
  subtitleOrDigest?: string;
  usage: TokenUsage;
}

export interface ShortPostPipelineDeps {
  runWriterStep: (params: { variantIndex: number; shortPost: ShortPostPromptContext }) => Promise<{
    rawText: string;
    titleOptions?: string[];
    subtitleOrDigest?: string;
    usage: TokenUsage;
    model?: string;
    family?: string;
  }>;
  runCriticStep: (params: { draftText: string; shortPost: ShortPostPromptContext }) => Promise<{
    text: string;
    status: "PASS" | "REVISED" | "SKIP";
    rounds: number;
    remainingIssues: string[];
    usage: TokenUsage;
    criticModel?: string;
    criticFamily?: string;
  }>;
  runSpanRewriteStep: (params: {
    draftText: string;
    issues: string[];
    flaggedSpans: Array<{ quote: string; issue: string }>;
    shortPost: ShortPostPromptContext;
  }) => Promise<{ rawText: string; usage: TokenUsage; model?: string; family?: string }>;
}

export async function executeShortPostVariantsPipeline(params: {
  store: RealTalkStore;
  styleId: string;
  kind: ShortPostKind;
  brief: MasterBrief;
  exemplars: RetrievedExemplar[];
  sourceText: string;
  contextText?: string;
  excludeTexts?: readonly string[];
  maxWordsOverride?: number;
  maxVariants?: number;
  synthesisMode?: StyleSynthesisMode;
  targetLengthRange?: { min: number; target: number; max: number };
  profile?: StyleProfile;
  lang?: Lang;
  deps: ShortPostPipelineDeps;
}): Promise<{
  ranked: ShortPostVariantOutcome[];
  winner: ShortPostVariantOutcome;
  allowances: SurfaceAllowances;
  groundingPack: ShortPostGroundingPack;
  totalUsage: TokenUsage;
}> {
  const synthesisMode: StyleSynthesisMode =
    params.synthesisMode ?? params.profile?.synthesisMode ?? "single_author";
  const corpusRates =
    synthesisMode === "general_human" && params.kind === "reply"
      ? getCorpusSurfaceRates(params.store, params.styleId)
      : undefined;
  const allowances = computeSurfaceAllowances(params.exemplars, params.kind, params.sourceText, {
    synthesisMode,
    corpusRates,
  });
  const groundingPack = buildShortPostGroundingPack({
    store: params.store,
    styleId: params.styleId,
    sourceText: params.sourceText,
    brief: params.brief,
    contextText: params.contextText,
    excludeTexts: [...(params.excludeTexts ?? []), ...params.exemplars.map((ex) => ex.text)],
    synthesisMode,
  });

  const sourceWords = countShortPostWords(params.sourceText);
  const hardMaxWords =
    params.maxWordsOverride ??
    (synthesisMode === "general_human" && params.targetLengthRange
      ? params.targetLengthRange.max
      : Math.max(Math.round(1.25 * sourceWords), sourceWords + 3));

  const shortPostCtx: ShortPostPromptContext = {
    kind: params.kind,
    synthesisMode,
    allowances,
    groundingPack,
    contextText: params.contextText,
    sourceWords,
    hardMaxWords,
    targetLengthRange: params.targetLengthRange,
  };

  const checkCtx: ShortPostCheckContext = {
    kind: params.kind,
    synthesisMode,
    briefJson: JSON.stringify(params.brief),
    source: params.sourceText,
    context: params.contextText,
    pack: groundingPack,
    maxWordsOverride:
      params.maxWordsOverride ?? (synthesisMode === "general_human" ? hardMaxWords : undefined),
  };

  const variantCount = Math.max(1, params.maxVariants ?? 3);
  const variantIndices = Array.from({ length: variantCount }, (_, idx) => idx + 1);

  const outcomes = await Promise.all(
    variantIndices.map(async (variant): Promise<ShortPostVariantOutcome> => {
      const drafted = await params.deps.runWriterStep({
        variantIndex: variant,
        shortPost: shortPostCtx,
      });
      const critic = await params.deps.runCriticStep({
        draftText: drafted.rawText,
        shortPost: shortPostCtx,
      });
      let variantUsage = addTokenUsage(drafted.usage, critic.usage);
      let spanRewriteModel: string | undefined;
      let spanRewriteFamily: string | undefined;

      let text = critic.text;
      const violationsAfterCritic = checkShortPost(text, allowances, checkCtx);
      if (violationsAfterCritic.length > 0) {
        const rewritten = await params.deps.runSpanRewriteStep({
          draftText: text,
          issues: violationsAfterCritic.map((viol) => viol.issue),
          flaggedSpans: violationsAfterCritic
            .filter((viol) => Boolean(viol.quote))
            .map((viol) => ({ quote: viol.quote, issue: viol.issue })),
          shortPost: shortPostCtx,
        });
        variantUsage = addTokenUsage(variantUsage, rewritten.usage);
        spanRewriteModel = rewritten.model;
        spanRewriteFamily = rewritten.family;
        if (rewritten.rawText.trim()) {
          text = rewritten.rawText;
        }
      }

      if (hasAtMentions(text)) {
        text = stripAtMentions(text);
      }

      const violations = checkShortPost(text, allowances, checkCtx);
      const contextOverlapC3 = params.contextText
        ? computeTokenOverlap(text, params.contextText).c3
        : 0;
      const slopScore = scanAntiSlop({
        text,
        lang: params.lang ?? "en",
        channel: "x",
        profile: params.profile,
      }).reduce((score, finding) => score + (finding.severity === "block" ? 18 : 7), 0);

      return {
        variant,
        text,
        criticStatus: critic.status,
        criticRounds: critic.rounds,
        remainingIssues: critic.remainingIssues,
        violationsAfterCritic,
        violations,
        contextOverlapC3,
        words: countShortPostWords(text),
        slopScore,
        writerModel: drafted.model,
        writerFamily: drafted.family,
        criticModel: critic.criticModel,
        criticFamily: critic.criticFamily,
        spanRewriteModel,
        spanRewriteFamily,
        titleOptions: drafted.titleOptions,
        subtitleOrDigest: drafted.subtitleOrDigest,
        usage: variantUsage,
      };
    }),
  );

  const rankingTarget =
    params.kind === "reply" && params.targetLengthRange
      ? params.targetLengthRange
      : (params.targetLengthRange?.target ?? sourceWords);
  const ranked = rankShortPostVariants(outcomes, rankingTarget);
  const totalUsage = ranked.reduce<TokenUsage>((acc, item) => addTokenUsage(acc, item.usage), {
    input: 0,
    output: 0,
  });
  return {
    ranked,
    winner: ranked[0]!,
    allowances,
    groundingPack,
    totalUsage,
  };
}

export type { AngleOption, ChannelSpec, CompiledArtifact, StyleProfile };
