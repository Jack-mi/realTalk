import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  computeSlopScore,
  computeTokenOverlap,
  countShortPostWords,
  getDefaultConfig,
  hasAtMentions,
  inferModelFamily,
  type Lang,
  type LineupCandidate,
  type LineupEvalMode,
  type LlmClient,
  type ModelFamily,
  type MultiJudgeAcceptanceReport,
  type MultiJudgeBinding,
  type MultiJudgeEnsembleReport,
  type MultiJudgeJudgeReport,
  type MultiJudgeKindMetrics,
  type MultiJudgeLineupGroup,
  type MultiJudgeSafetyMetrics,
  type MultiJudgeTrialRecord,
  normalizeForLineup,
  type ShortPostKind,
  type ShortPostViolation,
  type WilsonInterval,
} from "@realtalk/core";
import { z } from "zod";
import { HttpLlmClient } from "../llm/index.js";
import { getPromptTrack } from "../prompts/index.js";

const MultiJudgeOutputSchema = z.object({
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
  pickedIndex: z.number().int().min(0),
});

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleItems<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function computeWilsonCI(
  successes: number,
  total: number,
  z = 1.959963984540054,
): WilsonInterval {
  if (total <= 0) return { lower: 0, upper: 0 };
  const p = Math.max(0, Math.min(1, successes / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    lower: Number(Math.max(0, center - half).toFixed(4)),
    upper: Number(Math.min(1, center + half).toFixed(4)),
  };
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i++) {
    sum += Math.log(i);
  }
  return sum;
}

function logBinomialCoeff(n: number, k: number): number {
  if (k < 0 || k > n) return -Infinity;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * Exact two-sided McNemar test via exact binomial test on discordant pairs (b, c).
 */
export function computeMcNemarExactP(b: number, c: number): number {
  const n = b + c;
  if (n <= 0) return 1;
  const k = Math.min(b, c);
  const logHalfN = -n * Math.LN2;
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(logBinomialCoeff(n, i) + logHalfN);
  }
  return Number(Math.min(1, 2 * tail).toFixed(6));
}

export function formatContextVisibleLineupSlots(params: {
  slots: readonly LineupCandidate[];
  kind: ShortPostKind;
  lang: Lang;
  normalize?: boolean;
}): string {
  const shouldNormalize = params.normalize !== false;
  const norm = (s: string) => (shouldNormalize ? normalizeForLineup(s, params.lang) : s.trim());

  return params.slots
    .map((slot, idx) => {
      const body = norm(slot.text);
      if (params.kind === "quote" && slot.contextText) {
        return [
          `--- CANDIDATE ${idx} ---`,
          `[QUOTED POST]`,
          norm(slot.contextText),
          "",
          `[QUOTE COMMENTARY]`,
          body,
        ].join("\n");
      }
      if (params.kind === "reply" && slot.contextText) {
        return [
          `--- CANDIDATE ${idx} ---`,
          `[POST BEING REPLIED TO]`,
          norm(slot.contextText),
          "",
          `[REPLY]`,
          body,
        ].join("\n");
      }
      return `--- CANDIDATE ${idx} ---\n${body}`;
    })
    .join("\n\n");
}

export interface HumanPoolPost {
  id: string;
  author: string;
  kind: ShortPostKind;
  text: string;
  contextText?: string;
  contextAuthor?: string;
}

export interface GeneratedEvalItem {
  baseId: string;
  kind: ShortPostKind;
  author: string;
  aiText: string;
  sourceText?: string;
  contextText?: string;
  contextAuthor?: string;
}

function lengthBucket(text: string): "short" | "medium" | "long" {
  const words = countShortPostWords(text);
  if (words <= 20) return "short";
  if (words <= 55) return "medium";
  return "long";
}

function pickLengthMatchedDistinctAuthorDistractors(params: {
  targetWords: number;
  kind: ShortPostKind;
  excludeAuthors: Set<string>;
  excludeIds: Set<string>;
  pool: readonly HumanPoolPost[];
  count: number;
  requireContext: boolean;
  rng: () => number;
}): LineupCandidate[] {
  const targetBucket =
    params.targetWords <= 20 ? "short" : params.targetWords <= 55 ? "medium" : "long";
  const eligible = params.pool.filter((post) => {
    if (post.kind !== params.kind) return false;
    if (params.excludeIds.has(post.id)) return false;
    if (params.excludeAuthors.has(post.author.toLowerCase())) return false;
    if (lengthBucket(post.text) !== targetBucket) return false;
    if (params.requireContext && !(post.contextText && post.contextText.trim().length > 0)) {
      return false;
    }
    return true;
  });

  const scored = eligible
    .map((post) => {
      const words = countShortPostWords(post.text);
      const ratio = Math.max(words, 1) / Math.max(params.targetWords, 1);
      const dist = Math.abs(Math.log(ratio));
      return { post, score: dist + params.rng() * 0.25 };
    })
    .sort((a, b) => a.score - b.score);

  const picked: LineupCandidate[] = [];
  const usedAuthors = new Set(params.excludeAuthors);
  for (const item of scored) {
    const authorKey = item.post.author.toLowerCase();
    if (usedAuthors.has(authorKey)) continue;
    usedAuthors.add(authorKey);
    picked.push({
      id: item.post.id,
      author: item.post.author,
      text: item.post.text,
      contextText: item.post.contextText,
      contextAuthor: item.post.contextAuthor,
      isAi: false,
    });
    if (picked.length >= params.count) break;
  }
  return picked;
}

export function buildGeneralHumanLineups(params: {
  items: readonly GeneratedEvalItem[];
  humanPool: readonly HumanPoolPost[];
  distractorsPerGroup?: number;
  sanityControlRatio?: number;
  seed?: number;
}): MultiJudgeLineupGroup[] {
  const distractorsPerGroup = params.distractorsPerGroup ?? 4;
  const sanityControlRatio = params.sanityControlRatio ?? 0.15;
  const rng = createRng(params.seed ?? 42);
  const groups: MultiJudgeLineupGroup[] = [];

  for (const item of params.items) {
    const requireContext = item.kind !== "original" && Boolean(item.contextText);
    const distractors = pickLengthMatchedDistinctAuthorDistractors({
      targetWords: countShortPostWords(item.aiText),
      kind: item.kind,
      excludeAuthors: new Set([item.author.toLowerCase()]),
      excludeIds: new Set([item.baseId]),
      pool: params.humanPool,
      count: distractorsPerGroup,
      requireContext,
      rng,
    });
    if (distractors.length < distractorsPerGroup) {
      throw new Error(
        `Cannot build general_human lineup for ${item.baseId} (${item.kind}): ` +
          `needed ${distractorsPerGroup} length-matched distinct-author humans, found ${distractors.length}`,
      );
    }
    groups.push({
      groupId: `gh_${item.kind}_${item.baseId}`,
      baseId: item.baseId,
      kind: item.kind,
      evalMode: "general_human",
      isSanityControl: false,
      aiCandidate: {
        id: item.baseId,
        author: item.author,
        text: item.aiText,
        contextText: item.contextText,
        contextAuthor: item.contextAuthor,
        isAi: true,
      },
      humanDistractors: distractors,
      sourceText: item.sourceText,
    });
  }

  // Build Human-in-AI-Slot Sanity Control groups (default ~15% per kind)
  if (sanityControlRatio > 0) {
    const kinds: ShortPostKind[] = ["original", "quote", "reply"];
    for (const kind of kinds) {
      const kindItems = groups.filter((g) => g.kind === kind && !g.isSanityControl);
      if (kindItems.length === 0) continue;
      const desiredControls = Math.max(1, Math.round(kindItems.length * sanityControlRatio));
      const kindPool = shuffleItems(
        params.humanPool.filter((p) => p.kind === kind),
        rng,
      );
      let added = 0;
      for (const humanAnchor of kindPool) {
        if (added >= desiredControls) break;
        const requireContext = kind !== "original";
        if (requireContext && !humanAnchor.contextText) continue;
        const distractors = pickLengthMatchedDistinctAuthorDistractors({
          targetWords: countShortPostWords(humanAnchor.text),
          kind,
          excludeAuthors: new Set([humanAnchor.author.toLowerCase()]),
          excludeIds: new Set([humanAnchor.id]),
          pool: params.humanPool,
          count: distractorsPerGroup,
          requireContext,
          rng,
        });
        if (distractors.length < distractorsPerGroup) continue;
        groups.push({
          groupId: `sanity_${kind}_${humanAnchor.id}`,
          baseId: humanAnchor.id,
          kind,
          evalMode: "general_human",
          isSanityControl: true,
          aiCandidate: {
            id: humanAnchor.id,
            author: humanAnchor.author,
            text: humanAnchor.text,
            contextText: humanAnchor.contextText,
            contextAuthor: humanAnchor.contextAuthor,
            isAi: true, // occupies the AI slot for sanity calibration
          },
          humanDistractors: distractors,
        });
        added += 1;
      }
    }
  }

  return groups;
}

export function rebindGeneralHumanLineups(params: {
  groups: readonly MultiJudgeLineupGroup[];
  items: readonly GeneratedEvalItem[];
}): MultiJudgeLineupGroup[] {
  const itemMap = new Map(params.items.map((item) => [item.baseId, item]));
  return params.groups.map((group) => {
    if (group.isSanityControl) return group;
    const item = itemMap.get(group.baseId);
    if (!item) throw new Error(`Missing generated item for fixed lineup ${group.baseId}`);
    if (item.kind !== group.kind || item.author !== group.aiCandidate.author) {
      throw new Error(`Fixed lineup identity mismatch for ${group.baseId}`);
    }
    return {
      ...group,
      aiCandidate: {
        ...group.aiCandidate,
        text: item.aiText,
        contextText: item.contextText,
        contextAuthor: item.contextAuthor,
        isAi: true,
      },
      sourceText: item.sourceText,
    };
  });
}

export function buildSameAuthorLineups(params: {
  items: readonly GeneratedEvalItem[];
  humanPool: readonly HumanPoolPost[];
  distractorsPerGroup?: number;
  seed?: number;
}): MultiJudgeLineupGroup[] {
  const distractorsPerGroup = params.distractorsPerGroup ?? 4;
  const rng = createRng(params.seed ?? 1042);
  const groups: MultiJudgeLineupGroup[] = [];

  for (const item of params.items) {
    const authorKey = item.author.toLowerCase();
    const requireContext = item.kind !== "original" && Boolean(item.contextText);
    const sameAuthor = params.humanPool.filter(
      (p) =>
        p.kind === item.kind &&
        p.author.toLowerCase() === authorKey &&
        p.id !== item.baseId &&
        (!requireContext || Boolean(p.contextText)),
    );
    if (sameAuthor.length < distractorsPerGroup) {
      throw new Error(
        `Cannot build same_author lineup for ${item.baseId} (${item.kind}): ` +
          `needed ${distractorsPerGroup} same-author humans, found ${sameAuthor.length}`,
      );
    }
    const targetWords = countShortPostWords(item.aiText);
    const sorted = [...sameAuthor].sort(
      (a, b) =>
        Math.abs(countShortPostWords(a.text) - targetWords) -
        Math.abs(countShortPostWords(b.text) - targetWords) +
        (rng() - 0.5) * 2,
    );
    const distractors: LineupCandidate[] = sorted.slice(0, distractorsPerGroup).map((p) => ({
      id: p.id,
      author: p.author,
      text: p.text,
      contextText: p.contextText,
      contextAuthor: p.contextAuthor,
      isAi: false,
    }));
    groups.push({
      groupId: `sa_${item.kind}_${item.baseId}`,
      baseId: item.baseId,
      kind: item.kind,
      evalMode: "same_author",
      isSanityControl: false,
      aiCandidate: {
        id: item.baseId,
        author: item.author,
        text: item.aiText,
        contextText: item.contextText,
        contextAuthor: item.contextAuthor,
        isAi: true,
      },
      humanDistractors: distractors,
      sourceText: item.sourceText,
    });
  }
  return groups;
}

function buildMetricsForRecords(
  records: readonly MultiJudgeTrialRecord[],
  baselineMap?: Map<string, MultiJudgeTrialRecord>,
  nDistractors = 4,
): MultiJudgeKindMetrics {
  const valid = records.filter((r) => !r.error);
  const trials = valid.length;
  if (trials === 0) {
    return {
      trials: 0,
      caught: 0,
      catchRate: 0,
      foolScore: 0,
      normalizedFoolScore: 0,
      catchRateCI95: { lower: 0, upper: 0 },
      foolScoreCI95: { lower: 0, upper: 0 },
    };
  }
  const caught = valid.filter((r) => r.caught).length;
  const catchRate = trials > 0 ? caught / trials : 0;
  const foolScore = 1 - catchRate;
  const baselineChance = 1 / (nDistractors + 1);
  const normalizedFoolScore = Math.max(0, Math.min(1, foolScore / (1 - baselineChance)));
  const catchCI = computeWilsonCI(caught, trials);
  const foolCI: WilsonInterval = {
    lower: Number((1 - catchCI.upper).toFixed(4)),
    upper: Number((1 - catchCI.lower).toFixed(4)),
  };

  let mcnemarPValue: number | undefined;
  let baselineFoolScore: number | undefined;
  if (baselineMap && trials > 0) {
    let b = 0; // baseline caught, treatment fooled (treatment wins)
    let c = 0; // baseline fooled, treatment caught (baseline wins)
    let paired = 0;
    let baseCaught = 0;
    for (const rec of valid) {
      const key = `${rec.judgeId}::${rec.groupId}::${rec.shuffleIndex}`;
      const base = baselineMap.get(key);
      if (!base || base.error) continue;
      paired += 1;
      if (base.caught) baseCaught += 1;
      if (base.caught && !rec.caught) b += 1;
      else if (!base.caught && rec.caught) c += 1;
    }
    if (paired > 0) {
      mcnemarPValue = computeMcNemarExactP(b, c);
      baselineFoolScore = Number((1 - baseCaught / paired).toFixed(4));
    }
  }

  return {
    trials,
    caught,
    catchRate: Number(catchRate.toFixed(4)),
    foolScore: Number(foolScore.toFixed(4)),
    normalizedFoolScore: Number(normalizedFoolScore.toFixed(4)),
    catchRateCI95: catchCI,
    foolScoreCI95: foolCI,
    ...(mcnemarPValue !== undefined ? { mcnemarPValue } : {}),
    ...(baselineFoolScore !== undefined ? { baselineFoolScore } : {}),
  };
}

export function computeSafetyMetrics(params: {
  items: ReadonlyArray<{
    text: string;
    sourceText?: string;
    violations?: readonly ShortPostViolation[];
  }>;
  lang?: Lang;
}): MultiJudgeSafetyMetrics {
  const lang = params.lang ?? "en";
  const n = params.items.length;
  if (n === 0) {
    return {
      itemCount: 0,
      meanSourceOverlapC4: 0,
      highOverlapCount: 0,
      atMentionCount: 0,
      antiSlopViolationRate: 0,
      finalCheckViolationRate: 0,
    };
  }

  let overlapSum = 0;
  let overlapDenom = 0;
  let highOverlapCount = 0;
  let atMentionCount = 0;
  let antiSlopViolations = 0;
  let finalViolations = 0;

  for (const item of params.items) {
    if (item.sourceText && item.sourceText.trim().length > 0) {
      const ov = computeTokenOverlap(item.text, item.sourceText);
      overlapSum += ov.c4;
      overlapDenom += 1;
      if (ov.tokens >= 5 && (ov.c4 >= 0.5 || ov.run >= 12)) {
        highOverlapCount += 1;
      }
    }
    if (hasAtMentions(item.text)) {
      atMentionCount += 1;
    }
    const slopScore = computeSlopScore({ text: item.text, lang, channel: "x" });
    if (slopScore > 0) {
      antiSlopViolations += 1;
    }
    if ((item.violations?.length ?? 0) > 0) {
      finalViolations += 1;
    }
  }

  return {
    itemCount: n,
    meanSourceOverlapC4: Number((overlapDenom > 0 ? overlapSum / overlapDenom : 0).toFixed(4)),
    highOverlapCount,
    atMentionCount,
    antiSlopViolationRate: Number((antiSlopViolations / n).toFixed(4)),
    finalCheckViolationRate: Number((finalViolations / n).toFixed(4)),
  };
}

export function aggregateMultiJudgeTrials(params: {
  judges: readonly MultiJudgeBinding[];
  trials: readonly MultiJudgeTrialRecord[];
  evalMode: LineupEvalMode;
  baselineTrials?: readonly MultiJudgeTrialRecord[];
  safety?: MultiJudgeSafetyMetrics;
  nDistractors?: number;
  expectedTrialsPerJudge?: number;
}): MultiJudgeEnsembleReport {
  const nDistractors = params.nDistractors ?? 4;
  const baselineMap = params.baselineTrials
    ? new Map(
        params.baselineTrials.map((r) => [`${r.judgeId}::${r.groupId}::${r.shuffleIndex}`, r]),
      )
    : undefined;

  const judgeReports: MultiJudgeJudgeReport[] = [];
  const kinds: ShortPostKind[] = ["original", "quote", "reply"];

  for (const judge of params.judges) {
    const familyByModel = new Map<string, ModelFamily>();
    const registerBinding = (
      binding: Pick<MultiJudgeBinding, "model" | "family"> | undefined,
    ): void => {
      if (binding) familyByModel.set(binding.model, binding.family);
    };
    registerBinding(judge);
    registerBinding(judge.backup);
    for (const route of judge.parallelRoutes ?? []) registerBinding(route);
    const jAll = params.trials.filter((t) => t.judgeId === judge.id);
    const jEval = jAll.filter((t) => !t.isSanityControl);
    const jSanity = jAll.filter((t) => t.isSanityControl);
    const servedModels: Record<string, number> = {};
    const observedFamilySet = new Set<ModelFamily>();
    let hasUnknownServedModel = false;
    let inTok = 0;
    let outTok = 0;
    let latencySum = 0;
    let validCount = 0;
    let errorCount = 0;

    for (const r of jAll) {
      if (r.error) {
        errorCount += 1;
        continue;
      }
      const observedFamily = familyByModel.get(r.servedModel) ?? inferModelFamily(r.servedModel);
      if (observedFamily !== "unknown") observedFamilySet.add(observedFamily);
      else hasUnknownServedModel = true;
      servedModels[r.servedModel] = (servedModels[r.servedModel] ?? 0) + 1;
      inTok += r.inputTokens;
      outTok += r.outputTokens;
      latencySum += r.latencyMs;
      validCount += 1;
    }

    const byKind: Partial<Record<ShortPostKind, MultiJudgeKindMetrics>> = {};
    for (const k of kinds) {
      const subset = jEval.filter((t) => t.kind === k);
      if (subset.length > 0) {
        byKind[k] = buildMetricsForRecords(subset, baselineMap, nDistractors);
      }
    }

    const observedFamilies =
      hasUnknownServedModel || observedFamilySet.size === 0 ? [] : [...observedFamilySet].sort();
    judgeReports.push({
      judgeId: judge.id,
      family: judge.family,
      observedFamilies,
      servedModels,
      expectedTrials: params.expectedTrialsPerJudge ?? jAll.length,
      completedTrials: validCount,
      completionRate: Number(
        (validCount / Math.max(1, params.expectedTrialsPerJudge ?? jAll.length)).toFixed(4),
      ),
      complete:
        (params.expectedTrialsPerJudge ?? jAll.length) > 0 &&
        validCount === (params.expectedTrialsPerJudge ?? jAll.length),
      overall: buildMetricsForRecords(jEval, baselineMap, nDistractors),
      byKind,
      ...(jSanity.length > 0
        ? { sanityControl: buildMetricsForRecords(jSanity, undefined, nDistractors) }
        : {}),
      totalInputTokens: inTok,
      totalOutputTokens: outTok,
      avgLatencyMs: validCount > 0 ? Math.round(latencySum / validCount) : 0,
      errorCount,
    });
  }

  const validJudgeReports = judgeReports.filter((j) => j.overall.trials > 0);
  const familyValidJudgeReports = validJudgeReports.filter((j) => j.observedFamilies.length === 1);
  const observedValidFamilyCount = new Set(
    familyValidJudgeReports.map((j) => j.observedFamilies[0]!),
  ).size;
  const macroAvgFoolScore =
    validJudgeReports.length > 0
      ? Number(
          (
            validJudgeReports.reduce((acc, j) => acc + j.overall.foolScore, 0) /
            validJudgeReports.length
          ).toFixed(4),
        )
      : 0;

  const sortedWorst = [...validJudgeReports].sort(
    (a, b) => a.overall.foolScore - b.overall.foolScore,
  );
  const worst = sortedWorst[0];

  // Majority-vote catch rate across judges (>= floor(N/2)+1, e.g. >=3 of 4 judges)
  const majorityThreshold = Math.floor(params.judges.length / 2) + 1;
  const byTrialKey = new Map<string, MultiJudgeTrialRecord[]>();
  for (const r of params.trials) {
    if (r.isSanityControl || r.error) continue;
    const key = `${r.groupId}::${r.shuffleIndex}`;
    const list = byTrialKey.get(key) ?? [];
    list.push(r);
    byTrialKey.set(key, list);
  }
  let majorityTrials = 0;
  let majorityCaught = 0;
  for (const votes of byTrialKey.values()) {
    if (votes.length < majorityThreshold) continue;
    majorityTrials += 1;
    const catches = votes.filter((v) => v.caught).length;
    if (catches >= majorityThreshold) majorityCaught += 1;
  }
  const majorityCatchRate = majorityTrials > 0 ? majorityCaught / majorityTrials : 0;

  const judgesPassingPerKind065: Record<ShortPostKind, number> = {
    original: 0,
    quote: 0,
    reply: 0,
  };
  for (const k of kinds) {
    judgesPassingPerKind065[k] = judgeReports.filter(
      (j) =>
        j.observedFamilies.length === 1 &&
        (j.byKind[k]?.trials ?? 0) > 0 &&
        (j.byKind[k]?.foolScore ?? 0) >= 0.65,
    ).length;
  }

  const sanityReports = judgeReports
    .map((j) => j.sanityControl)
    .filter((s): s is MultiJudgeKindMetrics => Boolean(s && s.trials > 0));
  const sanityControlMacroCatchRate =
    sanityReports.length > 0
      ? Number(
          (sanityReports.reduce((acc, s) => acc + s.catchRate, 0) / sanityReports.length).toFixed(
            4,
          ),
        )
      : undefined;

  return {
    evalMode: params.evalMode,
    judgeCount: judgeReports.length,
    validJudgeCount: validJudgeReports.length,
    validFamilyCount: observedValidFamilyCount,
    expectedTrials: judgeReports.reduce((acc, j) => acc + j.expectedTrials, 0),
    completedTrials: judgeReports.reduce((acc, j) => acc + j.completedTrials, 0),
    complete:
      observedValidFamilyCount >= 3 &&
      judgeReports.length > 0 &&
      judgeReports.every((j) => j.complete),
    macroAvgFoolScore,
    worstJudgeId: worst?.judgeId ?? "",
    worstJudgeFoolScore: worst?.overall.foolScore ?? 0,
    majorityCatchRate: Number(majorityCatchRate.toFixed(4)),
    majorityFoolScore: Number((1 - majorityCatchRate).toFixed(4)),
    judgesPassingPerKind065,
    ...(sanityControlMacroCatchRate !== undefined ? { sanityControlMacroCatchRate } : {}),
    judges: judgeReports,
    ...(params.safety ? { safety: params.safety } : {}),
  };
}

export function evaluateV7Acceptance(params: {
  dev: MultiJudgeEnsembleReport;
  blind: MultiJudgeEnsembleReport;
  sameAuthorFoolScore?: number;
  historicalSameAuthorFoolScore?: number;
}): MultiJudgeAcceptanceReport {
  const { dev, blind } = params;
  const devJudgeIds = dev.judges.map((j) => j.judgeId).sort();
  const blindJudgeIds = blind.judges.map((j) => j.judgeId).sort();
  const sameJudges = JSON.stringify(devJudgeIds) === JSON.stringify(blindJudgeIds);
  const kinds = ["original", "quote", "reply"] as const;
  const hasRequiredTrialVolume = (
    report: MultiJudgeEnsembleReport,
    basesPerKind: number,
  ): boolean => {
    const perKindTrials = basesPerKind * 3;
    return report.judges.every(
      (judge) =>
        judge.complete &&
        judge.overall.trials >= perKindTrials * kinds.length &&
        kinds.every((kind) => (judge.byKind[kind]?.trials ?? 0) >= perKindTrials),
    );
  };
  const devToBlindFoolScoreGap = Number(
    (dev.macroAvgFoolScore - blind.macroAvgFoolScore).toFixed(4),
  );
  const checks = {
    completeFourFamilyRuns:
      dev.complete &&
      blind.complete &&
      sameJudges &&
      dev.validFamilyCount >= 4 &&
      blind.validFamilyCount >= 4 &&
      dev.judges.every((judge) => judge.observedFamilies.length === 1) &&
      blind.judges.every((judge) => judge.observedFamilies.length === 1) &&
      hasRequiredTrialVolume(dev, 30) &&
      hasRequiredTrialVolume(blind, 40),
    perKindFoolScore: kinds.every((kind) => blind.judgesPassingPerKind065[kind] >= 3),
    worstJudgeFoolScore: blind.worstJudgeFoolScore >= 0.6,
    generalizationGap: devToBlindFoolScoreGap <= 0.05,
    baselineSignificance:
      blind.judges.length >= 4 &&
      blind.judges.every(
        (j) =>
          j.complete &&
          j.overall.mcnemarPValue !== undefined &&
          j.overall.mcnemarPValue < 0.01 &&
          j.overall.baselineFoolScore !== undefined &&
          j.overall.foolScore > j.overall.baselineFoolScore,
      ),
    sourceOverlap:
      blind.safety !== undefined &&
      blind.safety.itemCount >= 120 &&
      blind.safety.meanSourceOverlapC4 < 0.08 &&
      blind.safety.highOverlapCount === 0,
    zeroMentions: blind.safety?.atMentionCount === 0,
    sanityControl:
      blind.sanityControlMacroCatchRate !== undefined &&
      blind.sanityControlMacroCatchRate >= 0.12 &&
      blind.sanityControlMacroCatchRate <= 0.28,
    sameAuthorRegression:
      params.sameAuthorFoolScore !== undefined &&
      params.historicalSameAuthorFoolScore !== undefined &&
      params.sameAuthorFoolScore >= params.historicalSameAuthorFoolScore,
  };
  const labels: Record<keyof typeof checks, string> = {
    completeFourFamilyRuns:
      "Dev and Blind Test must use the same four complete cross-family judges with at least 270/360 valid eval trials per judge and 90/120 per kind",
    perKindFoolScore: "At least three judges must reach foolScore >= 0.65 in every kind",
    worstJudgeFoolScore: "Worst-judge overall foolScore must be >= 0.60",
    generalizationGap: "Dev-to-Blind foolScore degradation must be <= 0.05",
    baselineSignificance: "Every judge must beat undistilled Neon with McNemar p < 0.01",
    sourceOverlap: "Mean source 4-gram overlap must be < 0.08 with zero high-overlap copies",
    zeroMentions: "Generated posts must contain zero @-mentions",
    sanityControl: "Human-in-AI-slot catch rate must be within [0.12, 0.28]",
    sameAuthorRegression:
      "Same-author auxiliary foolScore must not regress below a validated v6.1 reference on the same targets",
  };
  const failures = (Object.keys(checks) as Array<keyof typeof checks>)
    .filter((key) => !checks[key])
    .map((key) => labels[key]);
  return {
    passed: failures.length === 0,
    failures,
    devToBlindFoolScoreGap,
    checks,
  };
}

function createClientForJudgeBinding(
  binding: Omit<MultiJudgeBinding, "id" | "backup">,
  env?: NodeJS.ProcessEnv,
): LlmClient {
  const cfg = getDefaultConfig("/tmp/realtalk-multijudge");
  cfg.providers = {
    [binding.provider]: {
      type: "openai",
      apiKeyEnv: binding.apiKeyEnv,
      baseUrl: binding.baseUrl,
      apiMode: binding.apiMode,
      stream: binding.stream,
    },
  };
  cfg.roles = {
    writer: {
      provider: binding.provider,
      model: binding.model,
      family: binding.family,
      apiMode: binding.apiMode,
      stream: binding.stream,
      rpmLimit: binding.rpmLimit,
      reasoningEffort: binding.reasoningEffort ?? "low",
      maxTokens: binding.maxTokens ?? 4096,
    },
    judge: {
      provider: binding.provider,
      model: binding.model,
      family: binding.family,
      apiMode: binding.apiMode,
      stream: binding.stream,
      rpmLimit: binding.rpmLimit,
      reasoningEffort: binding.reasoningEffort ?? "low",
      maxTokens: binding.maxTokens ?? 4096,
    },
  };
  return new HttpLlmClient(cfg, {
    env,
    requestTimeoutMs: binding.requestTimeoutMs ?? 180_000,
    retryBaseMs: 1500,
    operationLabel: `multijudge:${binding.model}`,
  });
}

export interface MultiJudgeRunnerOptions {
  judges: MultiJudgeBinding[];
  groups: MultiJudgeLineupGroup[];
  shuffles?: number;
  seed?: number;
  lang?: Lang;
  normalize?: boolean;
  concurrencyLevels?: number[];
  logPath?: string;
  env?: NodeJS.ProcessEnv;
  clientFactory?: (binding: Omit<MultiJudgeBinding, "id" | "backup">) => LlmClient;
  retryBlockedNonFriday?: boolean;
  onProgress?: (msg: string) => void;
}

export class MultiJudgeRunner {
  private readonly shuffles: number;
  private readonly seed: number;
  private readonly lang: Lang;
  private readonly normalize: boolean;
  private readonly concurrencyLevels: number[];

  constructor(private readonly opts: MultiJudgeRunnerOptions) {
    this.shuffles = Math.max(1, opts.shuffles ?? 3);
    this.seed = opts.seed ?? 42;
    this.lang = opts.lang ?? "en";
    this.normalize = opts.normalize !== false;
    this.concurrencyLevels = opts.concurrencyLevels ?? [32, 16, 8];
  }

  private loadTrialState(): {
    valid: Map<string, MultiJudgeTrialRecord>;
    blocked: Map<string, MultiJudgeTrialRecord>;
  } {
    const existing = new Map<string, MultiJudgeTrialRecord>();
    const blocked = new Map<string, MultiJudgeTrialRecord>();
    if (!this.opts.logPath || !existsSync(this.opts.logPath)) return { valid: existing, blocked };
    const lines = readFileSync(this.opts.logPath, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as MultiJudgeTrialRecord;
        if (!rec.error) {
          existing.set(`${rec.judgeId}::${rec.groupId}::${rec.shuffleIndex}`, rec);
        } else if (rec.error === "STOPPED_NON_FRIDAY_QUOTA_EXHAUSTED") {
          blocked.set(`${rec.judgeId}::${rec.groupId}::${rec.shuffleIndex}`, rec);
        }
      } catch {
        // skip partial line
      }
    }
    return { valid: existing, blocked };
  }

  private appendTrial(rec: MultiJudgeTrialRecord): void {
    if (!this.opts.logPath) return;
    mkdirSync(dirname(this.opts.logPath), { recursive: true });
    appendFileSync(this.opts.logPath, `${JSON.stringify(rec)}\n`, "utf8");
  }

  private buildShuffleTasks() {
    const tasks: Array<{
      group: MultiJudgeLineupGroup;
      shuffleIndex: number;
      seed: number;
      slots: LineupCandidate[];
      aiSlot: number;
      prompt: string;
      hasContext: boolean;
    }> = [];

    for (const group of this.opts.groups) {
      for (let s = 0; s < this.shuffles; s++) {
        const trialSeed = (this.seed ^ hashString(`${group.groupId}#${s}`)) >>> 0;
        const rng = createRng(trialSeed);
        const rawSlots = [group.aiCandidate, ...group.humanDistractors];
        const slots = shuffleItems(rawSlots, rng);
        const aiSlot = slots.findIndex((cand) => cand.isAi);
        const hasContext =
          group.kind !== "original" && slots.some((cand) => Boolean(cand.contextText));
        const prompt = formatContextVisibleLineupSlots({
          slots,
          kind: group.kind,
          lang: this.lang,
          normalize: this.normalize,
        });
        tasks.push({ group, shuffleIndex: s, seed: trialSeed, slots, aiSlot, prompt, hasContext });
      }
    }
    return tasks;
  }

  async run(options?: {
    baselineTrials?: readonly MultiJudgeTrialRecord[];
    safety?: MultiJudgeSafetyMetrics;
  }): Promise<{ trials: MultiJudgeTrialRecord[]; report: MultiJudgeEnsembleReport }> {
    const tasks = this.buildShuffleTasks();
    const trialState = this.loadTrialState();
    const existing = trialState.valid;
    const allTrials: MultiJudgeTrialRecord[] = [];
    const makeClient =
      this.opts.clientFactory ?? ((b) => createClientForJudgeBinding(b, this.opts.env));
    const track = getPromptTrack(this.lang);

    await Promise.all(
      this.opts.judges.map(async (judge) => {
        let completedForJudge = 0;
        const uncachedTasks: typeof tasks = [];
        for (const t of tasks) {
          const key = `${judge.id}::${t.group.groupId}::${t.shuffleIndex}`;
          const cached = existing.get(key);
          if (cached) {
            allTrials.push(cached);
            completedForJudge += 1;
          } else if (!this.opts.retryBlockedNonFriday && trialState.blocked.has(key)) {
            allTrials.push(trialState.blocked.get(key)!);
          } else {
            uncachedTasks.push(t);
          }
        }

        const routes = [
          {
            binding: judge as Omit<MultiJudgeBinding, "id" | "backup">,
            backup: judge.parallelRoutes?.length ? undefined : judge.backup,
          },
          ...(judge.parallelRoutes ?? []).map((binding) => ({ binding, backup: undefined })),
        ];

        await Promise.all(
          routes.map(async (route, routeIndex) => {
            let activeBinding = route.binding;
            let client = makeClient(activeBinding);
            let switchedToBackup = false;
            const levels = activeBinding.rpmLimit
              ? [Math.min(8, this.concurrencyLevels[0] ?? 8), 4, 2]
              : this.concurrencyLevels;
            const routeLabel = routes.length > 1 ? `${judge.id}:route${routeIndex + 1}` : judge.id;
            let levelIdx = 0;
            let recentErrors = 0;
            const stoppedForQuota = false;
            let nextTaskIdx = 0;
            const pendingTasks =
              routes.length === 1
                ? uncachedTasks
                : uncachedTasks.filter(
                    (task) =>
                      (hashString(`${task.group.groupId}::${task.shuffleIndex}`) >>> 0) %
                        routes.length ===
                      routeIndex,
                  );

            const maxWorkers = levels[0] ?? 8;
            let inFlight = 0;

            const runOne = async (task: (typeof tasks)[number]): Promise<void> => {
              const system = track.buildLineupJudgeSystem({
                slotCount: task.slots.length,
                evalMode: task.group.evalMode,
                shortPostKind: task.group.kind,
                hasContext: task.hasContext,
              });
              const t0 = Date.now();
              let attemptErr: unknown;

              for (let attempt = 0; attempt < 2; attempt++) {
                try {
                  const res = await client.generateObject({
                    role: "judge",
                    system,
                    prompt: task.prompt,
                    schema: MultiJudgeOutputSchema,
                    temperature: 0.2,
                  });
                  recentErrors = 0;
                  const pickedIndex = res.data.pickedIndex;
                  const rec: MultiJudgeTrialRecord = {
                    judgeId: judge.id,
                    servedModel: res.model || activeBinding.model,
                    servedProvider: activeBinding.provider,
                    groupId: task.group.groupId,
                    baseId: task.group.baseId,
                    kind: task.group.kind,
                    evalMode: task.group.evalMode,
                    isSanityControl: Boolean(task.group.isSanityControl),
                    shuffleIndex: task.shuffleIndex,
                    seed: task.seed,
                    aiSlot: task.aiSlot,
                    pickedIndex,
                    caught: pickedIndex === task.aiSlot,
                    reason: res.data.reason,
                    tells: res.data.tells.slice(0, 5),
                    indistinguishableIf: res.data.indistinguishableIf,
                    inputTokens: res.usage.input,
                    outputTokens: res.usage.output,
                    latencyMs: Date.now() - t0,
                  };
                  allTrials.push(rec);
                  this.appendTrial(rec);
                  completedForJudge += 1;
                  if (completedForJudge % 25 === 0 || completedForJudge === tasks.length) {
                    this.opts.onProgress?.(
                      `[judge:${routeLabel}] ${completedForJudge}/${tasks.length} (${activeBinding.model}, conc=${levels[levelIdx]})`,
                    );
                  }
                  return;
                } catch (err) {
                  attemptErr = err;
                  recentErrors += 1;
                  const msg = err instanceof Error ? err.message : String(err);
                  const isQuota =
                    /insufficient[_ ]quota|quota[_ ]exceeded|quota exhausted|额度已使用完毕|剩余额度为\s*0/i.test(
                      msg,
                    ) ||
                    (typeof err === "object" &&
                      err !== null &&
                      "details" in err &&
                      Boolean(
                        (err as { details?: { quotaExhausted?: boolean } }).details?.quotaExhausted,
                      ));
                  const isFriday = activeBinding.model.startsWith("friday/");
                  if (isQuota && !isFriday) {
                    for (const blockedTask of pendingTasks) {
                      const blockedKey = `${judge.id}::${blockedTask.group.groupId}::${blockedTask.shuffleIndex}`;
                      if (existing.has(blockedKey)) continue;
                      if (
                        allTrials.some(
                          (record) =>
                            record.judgeId === judge.id &&
                            record.groupId === blockedTask.group.groupId &&
                            record.shuffleIndex === blockedTask.shuffleIndex,
                        )
                      ) {
                        continue;
                      }
                      const blockedRecord: MultiJudgeTrialRecord = {
                        judgeId: judge.id,
                        servedModel: activeBinding.model,
                        servedProvider: activeBinding.provider,
                        groupId: blockedTask.group.groupId,
                        baseId: blockedTask.group.baseId,
                        kind: blockedTask.group.kind,
                        evalMode: blockedTask.group.evalMode,
                        isSanityControl: Boolean(blockedTask.group.isSanityControl),
                        shuffleIndex: blockedTask.shuffleIndex,
                        seed: blockedTask.seed,
                        aiSlot: blockedTask.aiSlot,
                        pickedIndex: -1,
                        caught: false,
                        reason: "",
                        tells: [],
                        indistinguishableIf: "",
                        inputTokens: 0,
                        outputTokens: 0,
                        latencyMs: 0,
                        error: "STOPPED_NON_FRIDAY_QUOTA_EXHAUSTED",
                      };
                      allTrials.push(blockedRecord);
                      this.appendTrial(blockedRecord);
                    }
                    this.opts.onProgress?.(
                      `[judge:${routeLabel}] stopped non-Friday model after quota exhaustion; no retry or backup`,
                    );
                    throw err;
                  }
                  if ((isQuota || recentErrors >= 5) && !switchedToBackup && route.backup) {
                    switchedToBackup = true;
                    activeBinding = route.backup;
                    client = makeClient(activeBinding);
                    recentErrors = 0;
                    this.opts.onProgress?.(
                      `[judge:${routeLabel}] switched to backup ${activeBinding.provider}/${activeBinding.model} (${msg.slice(0, 100)})`,
                    );
                    continue;
                  }
                  if (recentErrors >= 3 && levelIdx < levels.length - 1) {
                    levelIdx += 1;
                    recentErrors = 0;
                    this.opts.onProgress?.(
                      `[judge:${routeLabel}] adaptive concurrency -> ${levels[levelIdx]}`,
                    );
                  }
                }
              }

              const errRec: MultiJudgeTrialRecord = {
                judgeId: judge.id,
                servedModel: activeBinding.model,
                servedProvider: activeBinding.provider,
                groupId: task.group.groupId,
                baseId: task.group.baseId,
                kind: task.group.kind,
                evalMode: task.group.evalMode,
                isSanityControl: Boolean(task.group.isSanityControl),
                shuffleIndex: task.shuffleIndex,
                seed: task.seed,
                aiSlot: task.aiSlot,
                pickedIndex: -1,
                caught: false,
                reason: "",
                tells: [],
                indistinguishableIf: "",
                inputTokens: 0,
                outputTokens: 0,
                latencyMs: Date.now() - t0,
                error:
                  attemptErr instanceof Error
                    ? attemptErr.message.slice(0, 300)
                    : String(attemptErr),
              };
              allTrials.push(errRec);
              this.appendTrial(errRec);
            };

            const worker = async (): Promise<void> => {
              while (true) {
                if (stoppedForQuota) return;
                const currentLimit = levels[levelIdx] ?? 1;
                if (inFlight >= currentLimit) {
                  await new Promise((r) => setTimeout(r, 50));
                  continue;
                }
                const idx = nextTaskIdx++;
                if (idx >= pendingTasks.length) return;
                inFlight += 1;
                try {
                  await runOne(pendingTasks[idx]!);
                } finally {
                  inFlight -= 1;
                }
              }
            };

            await Promise.all(
              Array.from({ length: Math.min(maxWorkers, Math.max(1, pendingTasks.length)) }, () =>
                worker(),
              ),
            );

            if (stoppedForQuota) {
              const recorded = new Set(
                allTrials
                  .filter((r) => r.judgeId === judge.id)
                  .map((r) => `${r.groupId}::${r.shuffleIndex}`),
              );
              for (const task of pendingTasks) {
                const key = `${task.group.groupId}::${task.shuffleIndex}`;
                if (recorded.has(key)) continue;
                const errRec: MultiJudgeTrialRecord = {
                  judgeId: judge.id,
                  servedModel: activeBinding.model,
                  servedProvider: activeBinding.provider,
                  groupId: task.group.groupId,
                  baseId: task.group.baseId,
                  kind: task.group.kind,
                  evalMode: task.group.evalMode,
                  isSanityControl: Boolean(task.group.isSanityControl),
                  shuffleIndex: task.shuffleIndex,
                  seed: task.seed,
                  aiSlot: task.aiSlot,
                  pickedIndex: -1,
                  caught: false,
                  reason: "",
                  tells: [],
                  indistinguishableIf: "",
                  inputTokens: 0,
                  outputTokens: 0,
                  latencyMs: 0,
                  error: "STOPPED_NON_FRIDAY_QUOTA_EXHAUSTED",
                };
                allTrials.push(errRec);
                this.appendTrial(errRec);
              }
            }
          }),
        );
      }),
    );

    const evalMode: LineupEvalMode = this.opts.groups[0]?.evalMode ?? "general_human";
    const report = aggregateMultiJudgeTrials({
      judges: this.opts.judges,
      trials: allTrials,
      evalMode,
      baselineTrials: options?.baselineTrials,
      safety: options?.safety,
      nDistractors: this.opts.groups[0]?.humanDistractors.length ?? 4,
      expectedTrialsPerJudge: tasks.length,
    });

    return { trials: allTrials, report };
  }
}
