import {
  type AngleOption,
  type ChannelSpec,
  type CompiledArtifact,
  checkShortPost,
  computeSurfaceAllowances,
  computeTokenOverlap,
  countShortPostWords,
  extractCleanSpecificsForPack,
  hasAtMentions,
  type MasterBrief,
  type RetrievedExemplar,
  rankShortPostVariants,
  type ShortPostCheckContext,
  type ShortPostGroundingPack,
  type ShortPostKind,
  type ShortPostPromptContext,
  type ShortPostViolation,
  type StyleProfile,
  type SurfaceAllowances,
  stripAtMentions,
  type TokenUsage,
} from "@realtalk/core";
import { addTokenUsage } from "../llm/index.js";
import type { RealTalkStore } from "../store/index.js";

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
}): ShortPostGroundingPack {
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

  const briefSpecificsBlob = [
    ...(params.brief.concreteFacts ?? []),
    ...(params.brief.artifacts ?? []),
  ].join("\n");

  const sourceSpecifics = [
    ...new Set([
      ...extractCleanSpecificsForPack(params.sourceText, true),
      ...extractCleanSpecificsForPack(briefSpecificsBlob, false),
    ]),
  ].slice(0, 16);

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

  if (ctx.allowances) {
    parts.push(
      `AUTHOR SURFACE ALLOWANCES (derived by code from the 4 EXEMPLARS only, NOT from the source post):\n${JSON.stringify(ctx.allowances)}`,
    );
  }

  if (ctx.groundingPack) {
    const pack = ctx.groundingPack;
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

  if (ctx.kind !== "original" && ctx.contextText) {
    const label =
      ctx.kind === "reply"
        ? "POST BEING REPLIED TO"
        : "QUOTED POST (shown under your text; do NOT summarize or restate it)";
    parts.push(`${label}:\n"""${ctx.contextText}"""`);
  }

  if (ctx.kind !== "original" && ctx.sourceWords !== undefined && ctx.hardMaxWords !== undefined) {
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
  }>;
  runCriticStep: (params: { draftText: string; shortPost: ShortPostPromptContext }) => Promise<{
    text: string;
    status: "PASS" | "REVISED" | "SKIP";
    rounds: number;
    remainingIssues: string[];
    usage: TokenUsage;
  }>;
  runSpanRewriteStep: (params: {
    draftText: string;
    issues: string[];
    flaggedSpans: Array<{ quote: string; issue: string }>;
    shortPost: ShortPostPromptContext;
  }) => Promise<{ rawText: string; usage: TokenUsage }>;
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
  deps: ShortPostPipelineDeps;
}): Promise<{
  ranked: ShortPostVariantOutcome[];
  winner: ShortPostVariantOutcome;
  allowances: SurfaceAllowances;
  groundingPack: ShortPostGroundingPack;
  totalUsage: TokenUsage;
}> {
  const allowances = computeSurfaceAllowances(params.exemplars, params.kind, params.sourceText);
  const groundingPack = buildShortPostGroundingPack({
    store: params.store,
    styleId: params.styleId,
    sourceText: params.sourceText,
    brief: params.brief,
    contextText: params.contextText,
    excludeTexts: [...(params.excludeTexts ?? []), ...params.exemplars.map((ex) => ex.text)],
  });

  const sourceWords = countShortPostWords(params.sourceText);
  const hardMaxWords =
    params.maxWordsOverride ?? Math.max(Math.round(1.25 * sourceWords), sourceWords + 3);

  const shortPostCtx: ShortPostPromptContext = {
    kind: params.kind,
    allowances,
    groundingPack,
    contextText: params.contextText,
    sourceWords,
    hardMaxWords,
  };

  const checkCtx: ShortPostCheckContext = {
    kind: params.kind,
    briefJson: JSON.stringify(params.brief),
    source: params.sourceText,
    context: params.contextText,
    pack: groundingPack,
    maxWordsOverride: params.maxWordsOverride,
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
        titleOptions: drafted.titleOptions,
        subtitleOrDigest: drafted.subtitleOrDigest,
        usage: variantUsage,
      };
    }),
  );

  const ranked = rankShortPostVariants(outcomes, sourceWords);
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
