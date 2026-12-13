import { existsSync, readFileSync } from "node:fs";
import type {
  CorpusSurfaceRates,
  MasterBrief,
  ShortPostGroundingPack,
  ShortPostKind,
  StyleSynthesisMode,
  SurfaceAllowances,
} from "../schema/index.js";

export interface ShortPostThresholds {
  len_ratio_max: number;
  len_abs_slack: number;
  restate_c3_max: number;
}

export const SHORT_POST_DEFAULT_THRESHOLDS: ShortPostThresholds = {
  len_ratio_max: 1.25,
  len_abs_slack: 3,
  restate_c3_max: 0.3,
};

export const SHORT_POST_EXTRA_RULES: Record<ShortPostKind, readonly string[]> = {
  original: [
    "v6_1_period",
    "v6_1_multi_para",
    "v6_1_oxford3",
    "v6_1_buzzword",
    "v6_1_vague_consensus",
    "v6_second_person",
    "v6_gerund",
    "v6_parallel",
    "v6_marketing",
    "v6_grounding",
    "v6_1_concrete_anchor",
    "v6_1_entity_repeat",
  ],
  quote: [
    "authority",
    "forecast",
    "facts",
    "generic_you",
    "explains",
    "self_restate",
    "benefit",
    "v6_1_period",
    "v6_1_multi_para",
    "v6_1_oxford3",
    "v6_1_buzzword",
    "v6_1_vague_consensus",
    "v6_second_person",
    "v6_gerund",
    "v6_parallel",
    "v6_marketing",
    "v6_grounding",
    "v6_1_concrete_anchor",
    "v6_1_entity_repeat",
  ],
  reply: [
    "authority",
    "v6_1_oxford3",
    "v6_1_buzzword",
    "v6_1_vague_consensus",
    "v6_second_person",
    "v6_gerund",
    "v6_parallel",
    "v6_marketing",
    "v6_grounding",
  ],
};

export const SHORT_POST_GENERAL_HUMAN_EXTRA_RULES: Record<ShortPostKind, readonly string[]> = {
  original: [
    "authority",
    "v6_1_period",
    "v6_1_multi_para",
    "v6_1_oxford3",
    "v7_general_buzzword",
    "v6_1_vague_consensus",
    "v7_gerund",
    "v6_parallel",
    "v7_marketing",
    "v6_grounding",
    "v7_slogan_closer",
    "v6_1_entity_repeat",
  ],
  quote: [
    "authority",
    "forecast",
    "v6_1_period",
    "v6_1_multi_para",
    "v6_1_oxford3",
    "v7_general_buzzword",
    "v6_1_vague_consensus",
    "v7_gerund",
    "v6_parallel",
    "v7_marketing",
    "v6_grounding",
    "v7_slogan_closer",
    "v7_quote_praise_opener",
    "benefit",
    "explains",
    "self_restate",
    "v6_1_entity_repeat",
  ],
  reply: [
    "authority",
    "v6_1_period",
    "v6_1_multi_para",
    "v6_1_oxford3",
    "v7_general_buzzword",
    "v6_1_vague_consensus",
    "v7_gerund",
    "v6_parallel",
    "v7_marketing",
    "v6_grounding",
    "v7_slogan_closer",
    "v7_reply_support_script",
    "v6_1_entity_repeat",
    "r3_reply_empathy_script",
    "r3_reply_stock_solution",
    "r3_reply_blanket_enthusiasm",
    "r3_context_identifier_reuse",
  ],
};

export interface ShortPostViolation {
  rule: string;
  quote: string;
  issue: string;
  flags?: string[];
}

export interface ShortPostCheckContext {
  kind: ShortPostKind;
  synthesisMode?: StyleSynthesisMode;
  briefJson: string;
  source: string;
  context?: string;
  pack?: ShortPostGroundingPack;
  maxWordsOverride?: number;
  thresholds?: Partial<ShortPostThresholds>;
  extra?: readonly string[];
}

export const SHORT_POST_EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}\u{203C}\u{2049}]/gu;
export const SHORT_POST_EMOJI_OPENER_RE =
  /^\s*[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}]/u;
export const SHORT_POST_AT_MENTION_RE = /(?<![\w.])@\w{1,15}/g;

// Promotional calls to action are an AI/marketing tell on their own. Conversational asks ("try
// it", "what do you think?") are ordinary human phrasing, so they only count when stacked or
// combined with another promotional signal. Calibrated on the Train+Dev human corpus, where the
// single-match versions produced a 3.81% universal false-positive rate.
const PROMO_CTA_RE =
  /\b(learn more|get started|sign up|don'?t miss|grab it|link (below|in bio)|register (now|here)|read more|give it a (try|spin|go))\b/i;
const SOFT_CTA_RE =
  /\b(try it( out)?( today| now)?|check (it|this) out|let us know what you think|tell us what you think|what do you think\?|join (me|us))\b/gi;
const HYPE_RE =
  /\b(incredible|exciting|excited|thrilled|game[- ]?changer|huge|amazing|awesome|blazing|seamless(ly)?|supercharge\w*|unlock\w*|powerful|revolutioni[sz]\w*)\b/gi;
// Allowance-driven, length, output-only hard-redline, and source-relationship rules are not style
// signals, so they cannot corroborate a weak style signal.
const NON_CORROBORATING_RULES = new Set([
  "emoji",
  "emoji_opener",
  "exclamation",
  "hashtag",
  "period_end",
  "multi_paragraph",
  "v6_1_trailing_period",
  "v6_1_unwarranted_multi_para",
  "length",
  "at_mention",
  "source_overlap",
  "v6_ungrounded_specific",
  "too_many_facts",
  "v6_1_missing_concrete_anchor",
  "v6_1_entity_repeat",
]);
// A lone hype adjective or a lone conversational call to action appears in real human posts and
// showed no measured sensitivity on undistilled drafts, so it is only reported when a second
// universal signal corroborates it. Calibrated with scripts/12_human_fp_audit.mjs.
const WEAK_SINGLE_SIGNAL_RULES = new Set(["hype", "cta"]);
const AUTH_RE =
  /\b(from what i['\u2019]ve (seen|found|learned)|in my experience|i['\u2019]ve (seen|found|used|tested|been using)|having (used|tried|tested)|after (using|testing|trying)|we['\u2019]ve (seen|found)|from my (experience|testing))\b/i;
const FORECAST_RE =
  /\b(my bet|i bet|will be the year|is going to (be|change)|going forward|the future (of|is)|belongs to|this is what happens when|that['\u2019]s what happens when|is the new|the next (era|chapter)|here to stay|only going to)\b/i;
const BENEFIT_RE =
  /\b(makes?|made|making) (it |things |life |\w+ ){0,4}(a lot |much |way |so much |that much )?(easier|simpler|faster|smoother|safer|cheaper|possible)\b|\b(lets|let|helps?|allows?|enables?) (you|your|teams?|devs?|developers?|users?|agents?|everyone)\b|\bwithout (paying|having to|the need)\b|\breal (win|upgrade|game)\b|\b(worth (it|a look|trying)|a (big|huge|real) (win|deal))\b/i;
const GENERIC_YOU_RE =
  /\b(when you['\u2019]?re|when you|if you['\u2019]?re|if you|you['\u2019]ll|you can|you don['\u2019]t|you need|you want|you get|your (team|code|workflow|work|day))\b/i;
const EXPLAINS_RE =
  /^\s*(that means|this means|which means|in other words|that['\u2019]s why|this is why|so (you|it|that)|which is why|when you|if you)\b/i;
const V7_EXPLAINS_RE =
  /^\s*(that means|this means|which means|in other words|that['\u2019]s why|this is why|which is why)\b/i;

const V6_SECOND_RE = /^(You can|You get|If you('re| run| use| want)|Whether you're)\b/i;
const V6_GERUND_RE = /^[A-Z][a-z]+ing\s+[^.!?]{5,60}\s+(is|are|makes|feels)\b/;
const V7_PRESS_GERUND_RE =
  /^\s*(Introducing|Announcing|Launching|Unveiling|Empowering|Transforming|Reimagining|Streamlining|Revolutionizing|Unlocking)\b/;
const V6_PARALLEL_RE = /\b(whether you['\u2019]re \w+ or \w+|not \w+, but \w+)\b/i;
const V6_MARKETING_RE =
  /\b(is (now )?live|(is|are) now (live|available|generally available|rolling out)|now available|just (landed|dropped|shipped|launched)|out now|available today|rolling out (today|now|to everyone)|(we|i)['\u2019]?(re| am| are) (so )?(excited|thrilled|proud) to|introducing|meet the new|say hello to|such a fun (build|project)|game[- ]?chang(er|ing)|massive(ly)?|insane(ly)?|mind[- ]?blowing|next[- ]?level|level[- ]?up|10x(ing)?|supercharg\w*|unlock\w*|seamless(ly)?|effortless(ly)?|blazing(ly)?[- ]fast|lightning[- ]fast|best[- ]in[- ]class|cutting[- ]edge|state[- ]of[- ]the[- ]art|revolutioni[sz]\w*|transform(s|ing)? (the way|how)|the future of|don['\u2019]?t sleep on|stay tuned|big news|huge (unlock|win|news)|must[- ]have|you won['\u2019]?t believe|here['\u2019]s (why|how|the thing)|let that sink in|a whole new (level|way)|changes everything|is a beast|absolute(ly)? (banger|unit|game))\b/i;
const V7_MARKETING_RE =
  /\b((is|are) now generally available|rolling out (today|now) to everyone|(we|i)['\u2019]?(re| am| are) (so )?(excited|thrilled|proud) to (announce|share|introduce)|meet the new|say hello to|game[- ]?chang(er|ing)|mind[- ]?blowing|next[- ]?level|supercharg\w*|unlock\w*|seamless(ly)?|effortless(ly)?|blazing(ly)?[- ]fast|lightning[- ]fast|best[- ]in[- ]class|cutting[- ]edge|state[- ]of[- ]the[- ]art|revolutioni[sz]\w*|transform(s|ing)? (the way|how)|don['\u2019]?t sleep on|stay tuned|huge (unlock|win)|must[- ]have|you won['\u2019]?t believe|here['\u2019]s (why|how|the thing)|let that sink in|a whole new (level|way)|changes everything)\b/i;
const V6_DECOR_RE =
  /[\u26A1\u{1F680}\u2728\u{1F525}\u{1F389}\u{1F4AF}\u{1F64C}\u{1F447}\u{1F449}\u{1F31F}\u2705]/gu;
const V61_OXFORD3_RE =
  /\b[a-z0-9'-]+(?:\s+[a-z0-9'-]+){0,3},\s+[a-z0-9'-]+(?:\s+[a-z0-9'-]+){0,3},\s+and\s+[a-z0-9'-]+/i;
const V61_BUZZWORD_RE =
  /\b(workflows?|infra(structure)?|artifacts?|guardrails|leverage|unlock(s|ed|ing)?|ecosystem|at scale|test harness(es)?|agentic|throughput|abstraction|paradigm|synerg(y|ies)|end-to-end|capabilities|streamline|empower)\b/i;
const V7_GENERAL_BUZZWORD_RE =
  /\b(synerg(y|ies)|paradigm(s)?|leverage(s|d|ing)?|unlock(s|ed|ing)?|streamline(s|d|ing)?|empower(s|ed|ing)?|guardrails|ecosystem|at scale|game[- ]?chang(er|ing)|delve(s|d|ing)?|tapestry|testament|underscore(s|d|ing)?|paramount|pivotal|transformative|holistic|seamless(ly)?|effortless(ly)?)\b/i;
const V61_CONSENSUS_RE =
  /\b(teams|everyone|most people|developers|engineers|folks|people are)\s+(often|usually|always|tend to|try|think|realize|need|want|know|keep)\b/i;
const V7_SLOGAN_CLOSER_RE =
  /\b(at the end of the day|that['\u2019]s the real (win|unlock|shift|lesson|takeaway)|this is (the future|only the beginning|what matters most)|the future belongs to|let that sink in|more (products|tools|teams) should work like this|it['\u2019]s a reminder that)\b/i;
const V7_QUOTE_PRAISE_OPENER_RE =
  /^\s*(great (point|take|post|thread|breakdown|insight)|spot on|couldn['\u2019]t agree more|this is so true|love this( take| point)?|100% this|well said|absolutely agree|brilliant (point|take|breakdown)|such an important (point|take)|this right here)[!.,:\s]/i;
const V7_REPLY_SUPPORT_SCRIPT_RE =
  /\b(thanks for sharing|thank you for sharing|great question[!.]|i totally understand|happy to help|feel free to reach out|let me know if you need|appreciate you bringing|thank you for bringing this up|you might want to consider|hope this helps)\b/i;
const R3_CONDOLENCE_RE =
  /\b(that('s| is) rough|sorry you|that sucks|my condolences|that('s| is) hard|hang in there|sorry to hear)\b/i;
const R3_REASSURANCE_RE =
  /\b(doesn'?t have to be|it gets better|you'?ve got this|hope things|you can always|it will get better|things will get better)\b/i;
const R3_STOCK_SOLUTION_RE =
  /\b(that('s| is) what [a-z ]{1,20} (is|are) for|you can just (build|use|do|wire)|you already can|just use the api|there('s| is) an api)\b/i;
const R3_BLANKET_ENTHUSIASM_RE =
  /\b(every (track|episode|part|song|scene) (still )?(hits|slaps|is great|is perfect)|reason enough to love|so much fun|absolute(ly)? (love|gem|banger))\b/i;

const STOP_WORDS = new Set(
  "the a an and or but of to in on at for with by from as is are was were be been it its this that these those i you we they he she my your our their not no so if then than too very just can will would should could do does did have has had get gets got more most some any all out up down over into about like really still also even only one two".split(
    " ",
  ),
);

const V6_ALLOW = new Set(
  "i im ive id ill ok okay ai api apis llm llms ui ux cli ide pr prs ceo cto vp us uk eu tbh imo lol js ts css html url sdk gpu cpu mcp ci cd ios mac monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december x twitter".split(
    " ",
  ),
);

const V6_SPEC_RE =
  /\b(?:\d[\d,.]*(?:%|x|k|K|M|B|ms|s|h)?|[A-Z][A-Za-z0-9]*(?:[.\-+][A-Za-z0-9]+)*|[a-z]+[A-Z][A-Za-z0-9]*|[a-z]+[-.]?\d[\w.]*)\b/g;

const V6_COMMON = new Set(
  "I The A An And But So If When This That It We You My Our Just Not No Yes What How Why Also Then Now Here There Today Yesterday Tomorrow One Two Three Four Five Very Most More Some Any All Every Still Even Only Really Lots Thanks Thank Welcome Oh Nah Yeah Ok OK Well Same Let Do Does Is Are Was Can Will Would Should Could Have Has Had For In On At Of To By With From As Or Sure Exactly Better Hey Hi".split(
    " ",
  ),
);

const PACK_COMMON = new Set([
  ...V6_COMMON,
  "Related",
  "Between",
  "Might",
  "Let's",
  "We're",
  "I'm",
  "I'll",
  "TBH",
]);

const PACK_TECH_SHORT = new Set([
  "PR",
  "PRs",
  "CI",
  "CD",
  "AI",
  "UI",
  "UX",
  "API",
  "SDK",
  "CLI",
  "IDE",
  "LLM",
  "SSH",
  "WSL",
  "AoT",
  "V8",
  "GPU",
  "CPU",
  "MCP",
  "SF",
  "US",
  "UK",
  "EU",
]);

let cachedDict: Set<string> | undefined;
function getSystemDict(): Set<string> {
  if (cachedDict) return cachedDict;
  const dictPath = "/usr/share/dict/words";
  if (existsSync(dictPath)) {
    cachedDict = new Set(
      readFileSync(dictPath, "utf8")
        .split("\n")
        .map((word) => word.trim().toLowerCase()),
    );
  } else {
    cachedDict = new Set();
  }
  return cachedDict;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function countShortPostWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export function endsWithPeriod(text: string): boolean {
  const trimmed = text.trim();
  return /[^.]\.\s*$/.test(trimmed) || /^\.\s*$/.test(trimmed);
}

export function isMultiParagraph(text: string): boolean {
  return (
    text
      .trim()
      .split(/\n\s*\n/)
      .filter((para) => para.trim()).length >= 2
  );
}

export function startsWithLowercase(text: string): boolean {
  const match = text.match(/\p{L}/u);
  return Boolean(
    match && match[0] === match[0].toLowerCase() && match[0] !== match[0].toUpperCase(),
  );
}

function countSentencesForShortPost(text: string): number {
  return text.split(/(?<=[.!?])\s+|\n+/).filter((seg) => seg.trim()).length;
}

function countNumberTokens(text: string): number {
  return (text.match(/\b\d[\d,.]*(?:[kKmMbBx%]|\+)?/g) || []).length;
}

function r3Identifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (const tok of text.split(/[^A-Za-z0-9._-]+/)) {
    if (tok.length >= 4 && /[A-Za-z]/.test(tok) && /\d/.test(tok)) {
      out.add(tok.toLowerCase());
    }
  }
  return out;
}

function r3ReusedIdentifiers(text: string, contextText: string): string[] {
  if (!contextText.trim()) return [];
  const ctxIds = r3Identifiers(contextText);
  if (ctxIds.size === 0) return [];
  const draftIds = r3Identifiers(text);
  return [...draftIds].filter((tok) => ctxIds.has(tok));
}

function contentWordStems(text: string): string[] {
  return (text.toLowerCase().match(/[a-z]{3,}/g) || [])
    .filter((word) => !STOP_WORDS.has(word))
    .map((word) => word.slice(0, 5));
}

function tokenizeOverlap(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/\u2019/g, "'")
      .match(/[a-z0-9@#$%.+\-']+/g) || []
  );
}

export function computeTokenOverlap(
  text: string,
  source: string,
): { c3: number; c4: number; run: number; run_text: string; tokens: number } {
  const tokensA = tokenizeOverlap(text);
  const tokensB = tokenizeOverlap(source);
  const makeGrams = (tokens: string[], size: number): string[] => {
    const out: string[] = [];
    for (let idx = 0; idx + size <= tokens.length; idx++) {
      out.push(tokens.slice(idx, idx + size).join(" "));
    }
    return out;
  };
  const containment = (size: number): number => {
    const gramsA = makeGrams(tokensA, size);
    const gramsB = new Set(makeGrams(tokensB, size));
    return gramsA.length ? gramsA.filter((gram) => gramsB.has(gram)).length / gramsA.length : 0;
  };

  let bestRun = 0;
  let bestIndex = 0;
  for (let idxA = 0; idxA < tokensA.length; idxA++) {
    for (let idxB = 0; idxB < tokensB.length; idxB++) {
      let len = 0;
      while (
        idxA + len < tokensA.length &&
        idxB + len < tokensB.length &&
        tokensA[idxA + len] === tokensB[idxB + len]
      ) {
        len++;
      }
      if (len > bestRun) {
        bestRun = len;
        bestIndex = idxA;
      }
    }
  }

  return {
    c3: Number(containment(3).toFixed(3)),
    c4: Number(containment(4).toFixed(3)),
    run: bestRun,
    run_text: tokensA.slice(bestIndex, bestIndex + bestRun).join(" "),
    tokens: tokensA.length,
  };
}

export function computeSurfaceAllowances(
  exemplars: ReadonlyArray<{ text: string }>,
  kind: ShortPostKind,
  sourceText = "",
  options?: {
    synthesisMode?: StyleSynthesisMode;
    corpusRates?: CorpusSurfaceRates;
    corpusThreshold?: number;
  },
): SurfaceAllowances {
  const isGeneralHuman = options?.synthesisMode === "general_human";
  const corpusRates = options?.corpusRates;
  const corpusThreshold = options?.corpusThreshold ?? 0.05;
  const useCorpus = isGeneralHuman && corpusRates !== undefined;
  const countMatching = (predicate: (text: string) => boolean): number =>
    exemplars.filter((ex) => predicate(ex.text)).length;

  const counts = {
    emoji: countMatching((text) => (text.match(SHORT_POST_EMOJI_RE) || []).length > 0),
    emoji_opener: countMatching((text) => SHORT_POST_EMOJI_OPENER_RE.test(text)),
    exclamation: countMatching((text) => text.includes("!")),
    hashtag: countMatching((text) => /(?<!\w)#\w/.test(text)),
    period_end: countMatching(endsWithPeriod),
    multi_paragraph: countMatching(isMultiParagraph),
    lowercase_start: countMatching(startsWithLowercase),
    of: exemplars.length,
  };

  const base: SurfaceAllowances = {
    emoji_max:
      counts.emoji >= 2 || (useCorpus && corpusRates.emoji >= corpusThreshold)
        ? isGeneralHuman
          ? 1
          : 2
        : 0,
    emoji_opener_allowed:
      counts.emoji_opener >= 2 || (useCorpus && corpusRates.emoji_opener >= corpusThreshold),
    exclamation_max:
      counts.exclamation >= 2 || (useCorpus && corpusRates.exclamation >= corpusThreshold) ? 1 : 0,
    hashtags_max:
      counts.hashtag >= 2 || (useCorpus && corpusRates.hashtag >= corpusThreshold) ? 1 : 0,
    period_end_allowed: counts.period_end >= 2,
    multi_paragraph_allowed: counts.multi_paragraph >= 2,
    lowercase_start_preferred: counts.lowercase_start >= 2,
    exemplar_counts: counts,
    rule: ">=2 of 4 exemplars show it => allowed (emoji max 2, exclamation max 1, hashtag max 1); else not allowed",
    at_mentions_allowed: false,
  };

  if (isGeneralHuman) {
    if (corpusRates) {
      base.corpus_rates = corpusRates;
      base.rule = `general_human: allowed if >=2 of 4 exemplars OR >=${Math.round(corpusThreshold * 100)}% of train corpus uses it (lowercase_start stays exemplar-only); never mirror source layout`;
    } else {
      base.rule =
        "general_human: derived strictly from the 4 style-cohesive human exemplars (>=2 of 4); never mirror source layout";
    }
    return base;
  }

  if (kind === "original") {
    delete base.period_end_allowed;
    delete base.multi_paragraph_allowed;
    delete base.lowercase_start_preferred;
    base.rule =
      ">=2 of 4 exemplars use it => allowed (emoji max 2, exclamation max 1, hashtag max 1); else 0";
  } else {
    base.multi_paragraph_allowed = isMultiParagraph(sourceText);
    base.rule += ` | ${kind}: multi_paragraph_allowed = source has >=2 paragraphs`;
  }

  return base;
}

export type ReplyLengthBucket = "ultra_short" | "regular" | "expanded";

const REPLY_BUCKET_RANGES: Record<ReplyLengthBucket, { min: number; target: number; max: number }> =
  {
    ultra_short: { min: 5, target: 8, max: 12 },
    regular: { min: 8, target: 13, max: 22 },
    expanded: { min: 12, target: 20, max: 28 },
  };

const PUNCHY_REPLY_SIGNAL_RE =
  /\b(joke|blunt|quibble|question|skeptic|pushback|quip|dry|deadpan|playful|casual)\b/i;

export function resolveReplyTargetLengthRange(
  brief: MasterBrief,
  options?: { anchorWords?: number },
): { bucket: ReplyLengthBucket; range: { min: number; target: number; max: number } } {
  const thesisWords = countShortPostWords(brief.thesis || "");
  const evidenceItems = (brief.keyEvidence ?? []).map((item) => item.trim()).filter(Boolean);
  const evidenceCount = evidenceItems.length;
  const evidenceWords = countShortPostWords(evidenceItems.join(" "));
  const detailItems = [
    ...(brief.concreteFacts ?? []),
    ...(brief.artifacts ?? []),
    ...(brief.primaryQuotes ?? []),
  ]
    .map((item) => item.trim())
    .filter(Boolean);
  const detailWords = countShortPostWords(detailItems.join(" "));
  const uniqueDetails = new Set(
    [...(brief.concreteFacts ?? []), ...(brief.artifacts ?? [])]
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  ).size;
  const totalBriefWords = thesisWords + evidenceWords + detailWords;
  const isPunchySignal = PUNCHY_REPLY_SIGNAL_RE.test(
    `${brief.replyMove ?? ""} ${brief.replyTone ?? ""}`,
  );

  let bucket: ReplyLengthBucket;
  if (
    evidenceCount >= 3 ||
    totalBriefWords >= 70 ||
    (evidenceCount >= 2 && evidenceWords >= 34 && uniqueDetails >= 2)
  ) {
    bucket = "expanded";
  } else if (
    (evidenceCount === 0 && thesisWords <= 18 && uniqueDetails <= 2) ||
    (evidenceCount <= 1 && totalBriefWords <= 42) ||
    (evidenceWords <= 15 && totalBriefWords <= 43) ||
    (isPunchySignal && evidenceCount <= 1 && totalBriefWords <= 52) ||
    (options?.anchorWords !== undefined &&
      options.anchorWords <= 10 &&
      evidenceCount <= 1 &&
      totalBriefWords <= 48)
  ) {
    bucket = "ultra_short";
  } else {
    bucket = "regular";
  }

  return { bucket, range: { ...REPLY_BUCKET_RANGES[bucket] } };
}

export function extractShortPostSpecifics(text: string): string[] {
  const dict = getSystemDict();
  const out: string[] = [];
  for (const rawSeg of text.split(/(?<=[.!?:])\s+|\n+/)) {
    const cleaned = rawSeg.replace(/^\s*(?:[-*\u2022>]+|\(?\w\)|\d+[.)])\s*/, "");
    for (const match of cleaned.matchAll(V6_SPEC_RE)) {
      const token = match[0];
      if (V6_COMMON.has(token)) continue;
      if (match.index === 0 && /^[A-Z][a-z]+$/.test(token)) continue;
      if (/^[A-Z]{3,}$/.test(token) && dict.has(token.toLowerCase())) continue;
      out.push(token);
    }
  }
  return out;
}

function inSystemDictWithInflections(word: string, dict: Set<string>): boolean {
  const lower = word.toLowerCase();
  if (dict.has(lower)) return true;
  for (const suffix of ["s", "es", "ed", "d", "ing"]) {
    if (lower.endsWith(suffix) && lower.length > suffix.length + 2) {
      const stem = lower.slice(0, -suffix.length);
      if (dict.has(stem) || dict.has(`${stem}e`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Sanitized specifics extractor for building v6.1 grounding packs from corpus posts & briefs.
 */
export function extractCleanSpecificsForPack(text: string, allowDictProper = false): string[] {
  const dict = getSystemDict();
  const out: string[] = [];
  const specRe =
    /(?:\$\d[\d,.]*(?:%|x|k|K|M|B|ms|s|h)?|\b(?:\d[\d,.]*(?:%|x|k|K|M|B|ms|s|h)?|[A-Z][A-Za-z0-9]*(?:[.\-+][A-Za-z0-9]+)*|[a-z]+[A-Z][A-Za-z0-9]*|[a-z]+[-.]?\d[\w.]*)\b)/g;

  for (const rawSeg of text.split(/(?<=[.!?:])\s+|\n+/)) {
    const cleaned = rawSeg.replace(/^\s*(?:[-*\u2022>]+|\(?\w\)|\d+[.)])\s*/, "");
    for (const match of cleaned.matchAll(specRe)) {
      const token = match[0].replace(/^[.,:;!?()[\]{}"']+|[.,:;!?()[\]{}"']+$/g, "");
      if (!token || PACK_COMMON.has(token)) continue;
      if (
        /^\d$/.test(token) ||
        (token.length <= 2 && !PACK_TECH_SHORT.has(token) && !/\d/.test(token))
      ) {
        continue;
      }
      if (match.index === 0 && /^[A-Z][a-z]+$/.test(token)) continue;
      const isPlainAlpha = /^[A-Za-z-]+$/.test(token);
      if (isPlainAlpha && !PACK_TECH_SHORT.has(token)) {
        if (inSystemDictWithInflections(token, dict) || token.includes("-")) {
          if (
            !(
              allowDictProper &&
              /^[A-Z][a-z]{2,}$/.test(token) &&
              !/(ed|ing|s)$/i.test(token.toLowerCase())
            )
          ) {
            continue;
          }
        }
      }
      out.push(token);
    }
  }
  return out;
}

function normalizeSpecificToken(token: string): string {
  return token
    .toLowerCase()
    .replace(/[\u2019']/g, "")
    .replace(/,/g, "");
}

function buildGroundingVocab(
  ctx: Pick<ShortPostCheckContext, "briefJson" | "source" | "context" | "pack">,
): Set<string> {
  const blob = [
    ctx.briefJson,
    ctx.source,
    ctx.pack?.context_text ?? ctx.context ?? "",
    ...(ctx.pack?.author_posts ?? []).map((post) => post.text),
  ].join(" \n ");
  const normalizedBlob = blob
    .replace(/\\[nrt]/g, " ")
    .toLowerCase()
    .replace(/[\u2019']/g, "")
    .replace(/,/g, "");
  const tokens = normalizedBlob.match(/[a-z0-9][a-z0-9.+-]*/g) || [];
  const subTokens = normalizedBlob.match(/[a-z0-9]+(?:\.[0-9]+)?/g) || [];
  const numTokens = normalizedBlob.match(/\d+(?:\.\d+)?/g) || [];
  const out = new Set<string>();
  for (const token of [...tokens, ...subTokens, ...numTokens]) {
    out.add(token);
    out.add(token.replace(/[.\-+]+$/, ""));
    out.add(token.replace(/s$/, ""));
  }
  return out;
}

export function findUngroundedSpecifics(
  text: string,
  ctx: Pick<ShortPostCheckContext, "briefJson" | "source" | "context" | "pack">,
): string[] {
  const dict = getSystemDict();
  const vocab = buildGroundingVocab(ctx);
  const flags: string[] = [];
  for (const token of extractShortPostSpecifics(text)) {
    const norm = normalizeSpecificToken(token).replace(/[.\-+]+$/, "");
    if (!norm || V6_ALLOW.has(norm) || vocab.has(norm) || vocab.has(norm.replace(/s$/, ""))) {
      continue;
    }
    if (/^\d/.test(norm) && vocab.has(norm.replace(/[%xkmb]$|ms$|s$|h$/, ""))) {
      continue;
    }
    if (
      /^[a-z]+$/.test(norm) &&
      !/^[A-Z]{2,}$/.test(token) &&
      dict.has(norm) &&
      !/[A-Z].*[A-Z]/.test(token) &&
      !/^[A-Z][a-z]+$/.test(token)
    ) {
      continue;
    }
    flags.push(token);
  }
  return [...new Set(flags)];
}

export function matchSpecificAnchor(text: string, spec: string): boolean {
  const pat = escapeRegex(spec);
  const flags = spec.length <= 3 && /[A-Z]/.test(spec) ? "" : "i";
  return new RegExp(`(?<![A-Za-z0-9])${pat}(?![A-Za-z0-9])`, flags).test(text);
}

export function findAnchorHits(text: string, specifics: readonly string[]): string[] {
  return specifics.filter((spec) => matchSpecificAnchor(text, spec));
}

export function hasAtMentions(text: string): boolean {
  return (text.match(SHORT_POST_AT_MENTION_RE) || []).length > 0;
}

export function stripAtMentions(text: string): string {
  return text
    .replace(/^(\s*@\w{1,15}[,:]?\s*)+/, "")
    .replace(/(?<![\w.])@(\w{1,15})/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function checkShortPost(
  text: string,
  allowances: SurfaceAllowances,
  ctx: ShortPostCheckContext,
): ShortPostViolation[] {
  const kind = ctx.kind;
  const isGeneralHuman = ctx.synthesisMode === "general_human";
  const thresholds: ShortPostThresholds = {
    ...SHORT_POST_DEFAULT_THRESHOLDS,
    ...ctx.thresholds,
  };
  const extra =
    ctx.extra ??
    (isGeneralHuman ? SHORT_POST_GENERAL_HUMAN_EXTRA_RULES[kind] : SHORT_POST_EXTRA_RULES[kind]);
  const violations: ShortPostViolation[] = [];
  const briefLower = ctx.briefJson.toLowerCase();

  const emojis = text.match(SHORT_POST_EMOJI_RE) || [];
  if (emojis.length && SHORT_POST_EMOJI_OPENER_RE.test(text) && !allowances.emoji_opener_allowed) {
    violations.push({
      rule: "emoji_opener",
      quote: text.trim().slice(0, 2),
      issue: "Emoji opener not allowed by exemplars.",
    });
  }
  if (emojis.length > allowances.emoji_max) {
    violations.push({
      rule: "emoji",
      quote: emojis.join(" "),
      issue: `Emoji (${emojis.length}) > allowance (${allowances.emoji_max}).`,
    });
  }
  const exclamations = (text.match(/!/g) || []).length;
  if (exclamations > allowances.exclamation_max) {
    violations.push({
      rule: "exclamation",
      quote: "!",
      issue: `Exclamation marks (${exclamations}) > allowance (${allowances.exclamation_max}).`,
    });
  }
  const hashtags = text.match(/(?<!\w)#\w+/g) || [];
  if (hashtags.length > allowances.hashtags_max) {
    violations.push({
      rule: "hashtag",
      quote: hashtags.join(" "),
      issue: "Hashtags beyond allowance.",
    });
  }

  const promoCtaMatch = text.match(PROMO_CTA_RE);
  const softCtaMatches = text.match(SOFT_CTA_RE) ?? [];
  const hypeMatches = text.match(HYPE_RE) ?? [];
  const marketingHit = V6_MARKETING_RE.test(text) || V7_MARKETING_RE.test(text);
  // Distinct promotional signal types. A lone hype adjective appears in 4.45% of real human
  // posts, so one type is not enough; two types (or stacked hype) are.
  const promoSignalTypes =
    (promoCtaMatch ? 1 : 0) +
    (softCtaMatches.length > 0 ? 1 : 0) +
    (hypeMatches.length > 0 ? 1 : 0) +
    (marketingHit ? 1 : 0) +
    (SHORT_POST_EMOJI_OPENER_RE.test(text) ? 1 : 0) +
    (hashtags.length > 0 ? 1 : 0) +
    (exclamations >= 2 ? 1 : 0) +
    (emojis.length >= 3 ? 1 : 0);
  const stackedHype = hypeMatches.length >= 2;
  const ctaHit = promoSignalTypes >= 2 ? (promoCtaMatch?.[0] ?? softCtaMatches[0]) : undefined;
  if (ctaHit && !briefLower.includes(ctaHit.toLowerCase())) {
    violations.push({
      rule: "cta",
      quote: ctaHit,
      issue: "Call to action. Delete it.",
    });
  }
  const hypeHit =
    stackedHype || (hypeMatches.length > 0 && promoSignalTypes >= 2) ? hypeMatches[0] : undefined;
  if (hypeHit && !briefLower.includes(hypeHit.toLowerCase())) {
    violations.push({
      rule: "hype",
      quote: hypeHit,
      issue: "Hype adjective. Use plain wording.",
      ...(stackedHype ? { flags: ["stacked"] } : {}),
    });
  }
  const atMatches = text.match(SHORT_POST_AT_MENTION_RE) || [];
  if (atMatches.length) {
    violations.push({
      rule: "at_mention",
      quote: atMatches[0]!,
      issue: `@-mention (${atMatches.join(" ")}) is not allowed.`,
    });
  }
  const srcOverlap = computeTokenOverlap(text, ctx.source);
  if (srcOverlap.tokens >= 5 && (srcOverlap.c4 >= 0.5 || srcOverlap.run >= 12)) {
    violations.push({
      rule: "source_overlap",
      quote: "",
      issue: `Near-verbatim copy of source (${Math.round(srcOverlap.c4 * 100)}% 4-grams, run ${srcOverlap.run}: "${srcOverlap.run_text}"). Rephrase.`,
    });
  }

  const sourceWords = countShortPostWords(ctx.source);
  const hardCap =
    ctx.maxWordsOverride ??
    Math.max(
      Math.round(thresholds.len_ratio_max * sourceWords),
      sourceWords + thresholds.len_abs_slack,
    );
  const textWords = countShortPostWords(text);
  if (kind !== "original" || (isGeneralHuman && ctx.maxWordsOverride !== undefined)) {
    if (textWords > hardCap) {
      violations.push({
        rule: "length",
        quote: "",
        issue: `Too long: ${textWords} words; hard cap ${hardCap}. Cut to the single main point.`,
      });
    }
  }
  if (kind !== "original") {
    if (kind === "quote" && ctx.context) {
      const ctxOverlap = computeTokenOverlap(text, ctx.context);
      if (ctxOverlap.tokens >= 3 && ctxOverlap.c3 >= thresholds.restate_c3_max) {
        violations.push({
          rule: "restates_quoted_post",
          quote: ctxOverlap.run_text,
          issue: `Restates the quoted post (${Math.round(ctxOverlap.c3 * 100)}% 3-grams). React instead of re-telling it.`,
        });
      }
    }
    if (kind === "reply" && isGeneralHuman && ctx.context) {
      const ctxOverlap = computeTokenOverlap(text, ctx.context);
      if (ctxOverlap.tokens >= 4 && ctxOverlap.c3 >= thresholds.restate_c3_max) {
        violations.push({
          rule: "restates_parent_post",
          quote: ctxOverlap.run_text,
          issue: `Restates the parent post (${Math.round(ctxOverlap.c3 * 100)}% 3-grams). Respond directly instead of repeating it.`,
        });
      }
    }
    if (!isGeneralHuman && isMultiParagraph(text) && !allowances.multi_paragraph_allowed) {
      violations.push({
        rule: "multi_paragraph",
        quote: "",
        issue: "Use one paragraph with no blank lines.",
      });
    }
    if (!isGeneralHuman && endsWithPeriod(text) && !allowances.period_end_allowed) {
      violations.push({
        rule: "period_end",
        quote: text.trim().slice(-12),
        issue: "Do not end with a period (exemplars do not).",
      });
    }
  }

  const combinedSourceLower = `${ctx.source} ${ctx.briefJson} ${ctx.context ?? ""}`.toLowerCase();
  const trimmed = text.trim();
  const srcRaw = ctx.source.trim();

  if (extra.includes("authority")) {
    const authMatch = text.match(AUTH_RE);
    if (authMatch && !combinedSourceLower.includes(authMatch[0].toLowerCase())) {
      violations.push({
        rule: "invented_authority",
        quote: authMatch[0],
        issue: `Invented first-hand authority ("${authMatch[0]}"). Delete it.`,
      });
    }
  }
  if (extra.includes("forecast")) {
    const forecastMatch = text.match(FORECAST_RE);
    if (forecastMatch && !combinedSourceLower.includes(forecastMatch[0].toLowerCase())) {
      violations.push({
        rule: "closing_forecast",
        quote: forecastMatch[0],
        issue: `Closing forecast/slogan ("${forecastMatch[0]}"). Stop on main point.`,
      });
    }
  }
  if (extra.includes("facts")) {
    const numSents = countSentencesForShortPost(text);
    const srcSents = countSentencesForShortPost(ctx.source);
    const numCount = countNumberTokens(text);
    const srcNumCount = countNumberTokens(ctx.source);
    if (numSents > Math.max(2, srcSents) || numCount > Math.max(2, srcNumCount)) {
      violations.push({
        rule: "too_many_facts",
        quote: "",
        issue: `Too many facts (${numSents} sentences, ${numCount} numbers). Keep at most 2 facts.`,
      });
    }
  }

  const sents = text.split(/(?<=[.!?])\s+|\n+/).filter((seg) => seg.trim());
  if (extra.includes("generic_you")) {
    const youMatch = text.match(GENERIC_YOU_RE);
    if (youMatch && !combinedSourceLower.includes(youMatch[0].toLowerCase())) {
      violations.push({
        rule: "generic_you",
        quote: youMatch[0],
        issue: `Generic second-person address ("${youMatch[0]}").`,
      });
    }
  }
  if (extra.includes("benefit")) {
    const benefitMatch = text.match(BENEFIT_RE);
    if (benefitMatch && !combinedSourceLower.includes(benefitMatch[0].toLowerCase())) {
      violations.push({
        rule: "abstract_benefit",
        quote: benefitMatch[0],
        issue: `Abstract benefit statement ("${benefitMatch[0]}").`,
      });
    }
  }
  if (extra.includes("explains") && sents.length >= 2) {
    const expRe = isGeneralHuman ? V7_EXPLAINS_RE : EXPLAINS_RE;
    const refText = isGeneralHuman ? combinedSourceLower : ctx.source;
    for (let idx = 1; idx < sents.length; idx++) {
      if (expRe.test(sents[idx]!) && !expRe.test(refText)) {
        violations.push({
          rule: "explaining_second_sentence",
          quote: sents[idx]!.slice(0, 60),
          issue: "Second sentence explains/generalizes the first. Delete it.",
        });
        break;
      }
    }
  }
  if (extra.includes("self_restate") && sents.length >= 2) {
    const seenStems = new Set(contentWordStems(sents[0]!));
    const minShared = isGeneralHuman ? 4 : 2;
    const minRatio = isGeneralHuman ? 0.65 : 0.34;
    for (let idx = 1; idx < sents.length; idx++) {
      const sentStems = contentWordStems(sents[idx]!);
      if (sentStems.length >= 3) {
        const shared = sentStems.filter((stem) => seenStems.has(stem));
        if (shared.length >= minShared && shared.length / sentStems.length >= minRatio) {
          violations.push({
            rule: "self_restatement",
            quote: sents[idx]!.slice(0, 60),
            issue: "Repeats earlier sentence. Delete it.",
          });
          break;
        }
      }
      for (const stem of sentStems) seenStems.add(stem);
    }
  }

  if (extra.includes("v6_1_period")) {
    if (isGeneralHuman) {
      if (
        countShortPostWords(trimmed) <= 35 &&
        endsWithPeriod(trimmed) &&
        allowances.period_end_allowed === false
      ) {
        violations.push({
          rule: "v6_1_trailing_period",
          quote: trimmed.slice(-15),
          issue:
            "Short post (<=35 words) ends with a trailing period while exemplars do not. Remove final period.",
        });
      }
    } else if (
      kind !== "reply" &&
      countShortPostWords(trimmed) <= 45 &&
      endsWithPeriod(trimmed) &&
      !/[a-zA-Z0-9]\.\s*$/.test(srcRaw)
    ) {
      violations.push({
        rule: "v6_1_trailing_period",
        quote: trimmed.slice(-15),
        issue:
          "Short post (<=45 words) ending with a period when source does not. Remove final period.",
      });
    }
  }
  if (extra.includes("v6_1_multi_para")) {
    if (isGeneralHuman) {
      if (isMultiParagraph(trimmed) && allowances.multi_paragraph_allowed === false) {
        violations.push({
          rule: "v6_1_unwarranted_multi_para",
          quote: "",
          issue: "Exemplars are single-paragraph; merge into one tight paragraph.",
        });
      }
    } else if (kind !== "reply" && !isMultiParagraph(srcRaw) && isMultiParagraph(trimmed)) {
      violations.push({
        rule: "v6_1_unwarranted_multi_para",
        quote: "",
        issue: "Source post is a single paragraph; merge into one tight paragraph.",
      });
    }
  }
  if (extra.includes("v6_1_oxford3")) {
    const oxfordMatch = trimmed.match(V61_OXFORD3_RE);
    if (oxfordMatch && !V61_OXFORD3_RE.test(isGeneralHuman ? combinedSourceLower : srcRaw)) {
      violations.push({
        rule: "v6_1_oxford3_list",
        quote: oxfordMatch[0],
        issue: `Three-item Oxford-comma list ("${oxfordMatch[0]}"). Trim to 1-2 items.`,
      });
    }
  }
  if (extra.includes("v6_1_buzzword")) {
    const buzzMatch = trimmed.match(V61_BUZZWORD_RE);
    if (buzzMatch && !new RegExp(`\\b${escapeRegex(buzzMatch[0])}\\b`, "i").test(srcRaw)) {
      violations.push({
        rule: "v6_1_abstract_buzzword",
        quote: buzzMatch[0],
        issue: `Abstract buzzword ("${buzzMatch[0]}"). Replace with concrete specifics or plain wording.`,
      });
    }
  }
  if (extra.includes("v7_general_buzzword")) {
    const buzzMatch = trimmed.match(V7_GENERAL_BUZZWORD_RE);
    if (
      buzzMatch &&
      !new RegExp(`\\b${escapeRegex(buzzMatch[0])}\\b`, "i").test(combinedSourceLower)
    ) {
      violations.push({
        rule: "v6_1_abstract_buzzword",
        quote: buzzMatch[0],
        issue: `Corporate/AI buzzword ("${buzzMatch[0]}"). Replace with plain wording.`,
      });
    }
  }
  if (extra.includes("v7_slogan_closer")) {
    const sloganMatch = trimmed.match(V7_SLOGAN_CLOSER_RE);
    if (sloganMatch && !combinedSourceLower.includes(sloganMatch[0].toLowerCase())) {
      violations.push({
        rule: "v7_slogan_closer",
        quote: sloganMatch[0],
        issue: `Slogan/moralizing closer ("${sloganMatch[0]}"). Stop on the concrete point.`,
      });
    }
  }
  if (extra.includes("v7_quote_praise_opener")) {
    const praiseMatch = trimmed.match(V7_QUOTE_PRAISE_OPENER_RE);
    if (praiseMatch && !combinedSourceLower.includes(praiseMatch[0].trim().toLowerCase())) {
      violations.push({
        rule: "v7_quote_praise_opener",
        quote: praiseMatch[0].trim(),
        issue: `Generic cheerleading quote opener ("${praiseMatch[0].trim()}"). Cut it and lead with the actual reaction.`,
      });
    }
  }
  if (extra.includes("v7_reply_support_script")) {
    const supportMatch = trimmed.match(V7_REPLY_SUPPORT_SCRIPT_RE);
    if (supportMatch && !combinedSourceLower.includes(supportMatch[0].toLowerCase())) {
      violations.push({
        rule: "v7_reply_support_script",
        quote: supportMatch[0],
        issue: `Support-agent / assistant reply phrasing ("${supportMatch[0]}"). Reply like a person in a thread.`,
      });
    }
  }
  if (kind === "reply" && extra.includes("r3_reply_empathy_script")) {
    const condMatch = trimmed.match(R3_CONDOLENCE_RE);
    const reassureMatch = trimmed.match(R3_REASSURANCE_RE);
    if (
      condMatch &&
      reassureMatch &&
      !(
        combinedSourceLower.includes(condMatch[0].toLowerCase()) &&
        combinedSourceLower.includes(reassureMatch[0].toLowerCase())
      )
    ) {
      violations.push({
        rule: "r3_reply_empathy_script",
        quote: `${condMatch[0]} ... ${reassureMatch[0]}`,
        issue: `Sympathy-then-reassurance AI reply script ("${condMatch[0]}" + "${reassureMatch[0]}"). Drop the therapist script and react directly.`,
      });
    }
  }
  if (kind === "reply" && extra.includes("r3_reply_stock_solution")) {
    const stockMatch = trimmed.match(R3_STOCK_SOLUTION_RE);
    if (stockMatch && !combinedSourceLower.includes(stockMatch[0].toLowerCase())) {
      violations.push({
        rule: "r3_reply_stock_solution",
        quote: stockMatch[0],
        issue: `Stock dismissive solution phrasing ("${stockMatch[0]}"). Make a situated point instead of a canned workaround line.`,
      });
    }
  }
  if (kind === "reply" && extra.includes("r3_reply_blanket_enthusiasm")) {
    const blanketMatch = trimmed.match(R3_BLANKET_ENTHUSIASM_RE);
    if (blanketMatch && !combinedSourceLower.includes(blanketMatch[0].toLowerCase())) {
      violations.push({
        rule: "r3_reply_blanket_enthusiasm",
        quote: blanketMatch[0],
        issue: `Blanket enthusiasm without a named specific ("${blanketMatch[0]}"). React to one concrete detail instead.`,
      });
    }
  }
  if (kind === "reply" && extra.includes("r3_context_identifier_reuse")) {
    const r3ContextText = ctx.pack?.context_text ?? ctx.context ?? "";
    const reused = r3ReusedIdentifiers(trimmed, r3ContextText);
    if (reused.length >= 2) {
      violations.push({
        rule: "r3_context_identifier_reuse",
        quote: reused.join(", "),
        issue: `Echoes multiple identifiers from the parent post (${reused.join(", ")}). Use natural in-thread shorthand instead of repeating specs back.`,
      });
    }
  }
  if (extra.includes("v6_1_vague_consensus")) {
    const consMatch = trimmed.match(V61_CONSENSUS_RE);
    const refLower = isGeneralHuman ? combinedSourceLower : srcRaw.toLowerCase();
    if (consMatch && !refLower.includes(consMatch[0].toLowerCase())) {
      violations.push({
        rule: "v6_1_vague_consensus",
        quote: consMatch[0],
        issue: `Vague consensus ("${consMatch[0]}"). State concrete observation.`,
      });
    }
  }
  if (extra.includes("v6_second_person")) {
    const secondMatch = trimmed.match(V6_SECOND_RE);
    if (secondMatch && !V6_SECOND_RE.test(srcRaw)) {
      violations.push({
        rule: "v6_second_person_opener",
        quote: secondMatch[0],
        issue: `Second-person sales opener ("${secondMatch[0]}").`,
      });
    }
  }
  if (extra.includes("v6_gerund")) {
    const gerundMatch = trimmed.match(V6_GERUND_RE);
    if (gerundMatch && !V6_GERUND_RE.test(srcRaw)) {
      violations.push({
        rule: "v6_gerund_opener",
        quote: gerundMatch[0].slice(0, 50),
        issue: "Press-release gerund opener.",
      });
    }
  }
  if (extra.includes("v7_gerund")) {
    const gerundMatch = trimmed.match(V7_PRESS_GERUND_RE);
    if (
      gerundMatch &&
      !V7_PRESS_GERUND_RE.test(ctx.source) &&
      !combinedSourceLower.includes(gerundMatch[0].trim().toLowerCase())
    ) {
      violations.push({
        rule: "v6_gerund_opener",
        quote: gerundMatch[0].trim(),
        issue: `Press-release opener ("${gerundMatch[0].trim()}").`,
      });
    }
  }
  if (extra.includes("v6_parallel")) {
    const parallelMatch = trimmed.match(V6_PARALLEL_RE);
    const refStr = isGeneralHuman ? combinedSourceLower : srcRaw;
    if (parallelMatch && !V6_PARALLEL_RE.test(refStr)) {
      violations.push({
        rule: "v6_hedged_parallel",
        quote: parallelMatch[0],
        issue: `Hedged parallel ("${parallelMatch[0]}").`,
      });
    }
  }
  if (extra.includes("v6_marketing")) {
    const mktMatch = trimmed.match(V6_MARKETING_RE);
    if (mktMatch && !srcRaw.toLowerCase().includes(mktMatch[0].toLowerCase())) {
      violations.push({
        rule: "v6_marketing",
        quote: mktMatch[0],
        issue: `Marketing phrasing ("${mktMatch[0]}").`,
      });
    }
    const decorEmojis = (trimmed.match(V6_DECOR_RE) || []).filter(
      (emoji) => !srcRaw.includes(emoji),
    );
    if (decorEmojis.length) {
      violations.push({
        rule: "v6_decorative_emoji",
        quote: decorEmojis.join(""),
        issue: "Decorative hype emoji not in source.",
      });
    }
  }
  if (extra.includes("v7_marketing")) {
    const mktMatch = trimmed.match(V7_MARKETING_RE);
    if (mktMatch && !combinedSourceLower.includes(mktMatch[0].toLowerCase())) {
      violations.push({
        rule: "v6_marketing",
        quote: mktMatch[0],
        issue: `Marketing/press-release phrasing ("${mktMatch[0]}").`,
      });
    }
    const decorEmojis = trimmed.match(V6_DECOR_RE) || [];
    if (decorEmojis.length >= 2) {
      violations.push({
        rule: "v6_decorative_emoji",
        quote: decorEmojis.join(""),
        issue: "Decorative hype emoji wall.",
      });
    }
  }
  if (extra.includes("v6_grounding")) {
    const ungrounded = findUngroundedSpecifics(trimmed, ctx);
    if (ungrounded.length) {
      violations.push({
        rule: "v6_ungrounded_specific",
        quote: ungrounded[0]!,
        flags: ungrounded,
        issue: `Name/number not in MASTER BRIEF or CONCRETE MATERIAL (${ungrounded.join(", ")}).`,
      });
    }
  }
  if (extra.includes("v6_1_concrete_anchor")) {
    const srcSpecs = ctx.pack?.source_specifics ?? [];
    if (srcSpecs.length >= 1 && findAnchorHits(trimmed, ctx.pack?.specifics ?? []).length === 0) {
      violations.push({
        rule: "v6_1_missing_concrete_anchor",
        quote: "",
        issue: `Source has concrete specifics (${srcSpecs.slice(0, 6).join(", ")}) but none appear in draft.`,
      });
    }
  }
  if (extra.includes("v6_1_entity_repeat") && countShortPostWords(trimmed) <= 65) {
    const counts = new Map<string, number>();
    for (const tokItem of extractShortPostSpecifics(trimmed)) {
      if (tokItem.length < 3 || /^\d+$/.test(tokItem)) continue;
      counts.set(tokItem, (counts.get(tokItem) ?? 0) + 1);
    }
    const minRepeat = isGeneralHuman ? 4 : 3;
    const refEntityText = isGeneralHuman ? `${ctx.source} ${ctx.briefJson}` : srcRaw;
    for (const [ent, cnt] of counts.entries()) {
      const srcCnt = (
        refEntityText.match(
          new RegExp(`(?<![A-Za-z0-9])${escapeRegex(ent)}(?![A-Za-z0-9])`, "g"),
        ) || []
      ).length;
      if (cnt >= minRepeat && cnt > srcCnt) {
        violations.push({
          rule: "v6_1_entity_repeat",
          quote: ent,
          issue: `Entity "${ent}" repeated ${cnt} times in a short post.`,
        });
        break;
      }
    }
  }

  const universalSignals = violations.filter(
    (violation) => !NON_CORROBORATING_RULES.has(violation.rule),
  );
  if (universalSignals.length === 1) {
    const lone = universalSignals[0]!;
    const isStacked = (lone.flags ?? []).includes("stacked");
    if (WEAK_SINGLE_SIGNAL_RULES.has(lone.rule) && !isStacked) {
      return violations.filter((violation) => violation !== lone);
    }
  }

  return violations;
}

const STATUS_RANK: Record<"PASS" | "REVISED" | "SKIP", number> = {
  PASS: 0,
  REVISED: 1,
  SKIP: 2,
};

export interface RankableShortPostVariant {
  variant: number;
  criticStatus: "PASS" | "REVISED" | "SKIP";
  violations: readonly ShortPostViolation[];
  contextOverlapC3?: number;
  words: number;
  slopScore?: number;
}

export function rankShortPostVariants<T extends RankableShortPostVariant>(
  variants: readonly T[],
  targetWordsOrRange: number | { min: number; target: number; max: number },
): T[] {
  if (typeof targetWordsOrRange === "number") {
    const targetWords = targetWordsOrRange;
    return [...variants].sort(
      (left, right) =>
        left.violations.length - right.violations.length ||
        STATUS_RANK[left.criticStatus] - STATUS_RANK[right.criticStatus] ||
        (left.contextOverlapC3 ?? 0) - (right.contextOverlapC3 ?? 0) ||
        Math.abs(left.words - targetWords) - Math.abs(right.words - targetWords) ||
        (left.slopScore ?? 0) - (right.slopScore ?? 0) ||
        left.variant - right.variant,
    );
  }

  const range = targetWordsOrRange;
  const outsideRangeDist = (words: number): number =>
    words < range.min ? range.min - words : words > range.max ? words - range.max : 0;

  return [...variants].sort(
    (left, right) =>
      left.violations.length - right.violations.length ||
      STATUS_RANK[left.criticStatus] - STATUS_RANK[right.criticStatus] ||
      (left.contextOverlapC3 ?? 0) - (right.contextOverlapC3 ?? 0) ||
      outsideRangeDist(left.words) - outsideRangeDist(right.words) ||
      Math.abs(left.words - range.target) - Math.abs(right.words - range.target) ||
      (left.slopScore ?? 0) - (right.slopScore ?? 0) ||
      left.variant - right.variant,
  );
}
