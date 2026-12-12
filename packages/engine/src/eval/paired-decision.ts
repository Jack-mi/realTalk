import type { MultiJudgeTrialRecord, ShortPostKind } from "@realtalk/core";
import { computeMcNemarExactP } from "./multi-judge.js";

export interface PairedComparisonSummary {
  pairedTrials: number;
  referenceCatchRate: number;
  treatmentCatchRate: number;
  /** Positive means the treatment arm is caught less often, i.e. more human-like. */
  deltaPp: number;
  refOnly: number;
  trtOnly: number;
  mcnemarP: number;
}

export interface PairedClusterBootstrap {
  bases: number;
  ciLowPp: number;
  ciHighPp: number;
  pValue: number;
}

export interface PairedKindDecision extends PairedComparisonSummary {
  cluster: PairedClusterBootstrap;
}

export interface PairedJudgeDecision {
  judgeId: string;
  overall: PairedComparisonSummary;
  byKind: Record<ShortPostKind, PairedComparisonSummary>;
  sanity: PairedComparisonSummary;
}

export type PairedVerdict = "improved" | "regressed" | "no measurable change";

export interface PooledPairedDecision {
  alpha: number;
  bootstraps: number;
  pairedTrials: number;
  judges: string[];
  pooledOverall: PairedKindDecision;
  pooledByKind: Record<ShortPostKind, PairedKindDecision>;
  perJudge: PairedJudgeDecision[];
  verdict: Record<ShortPostKind, PairedVerdict>;
  decisionRule: string;
}

export interface PooledPairedDecisionParams {
  treatmentTrials: readonly MultiJudgeTrialRecord[];
  referenceTrials: readonly MultiJudgeTrialRecord[];
  alpha?: number;
  bootstraps?: number;
  seed?: number;
}

const KINDS: readonly ShortPostKind[] = ["original", "quote", "reply"];

const trialKey = (record: MultiJudgeTrialRecord): string =>
  `${record.judgeId}::${record.groupId}::${record.shuffleIndex}`;

const isValid = (record: MultiJudgeTrialRecord | undefined): record is MultiJudgeTrialRecord =>
  Boolean(record) && !record!.error && typeof record!.caught === "boolean";

/**
 * Last valid record per trial key. An appended error record never replaces an earlier valid record,
 * which is exactly how `MultiJudgeRunner.loadTrialState` resumes an appended JSONL log: only
 * error-free records count as completed trials.
 */
const lastWins = (records: readonly MultiJudgeTrialRecord[]): Map<string, MultiJudgeTrialRecord> => {
  const map = new Map<string, MultiJudgeTrialRecord>();
  for (const record of records) {
    if (!isValid(record)) continue;
    map.set(trialKey(record), record);
  }
  return map;
};

interface PairedRow {
  trt: MultiJudgeTrialRecord;
  ref: MultiJudgeTrialRecord;
}

const summarize = (rows: readonly PairedRow[]): PairedComparisonSummary => {
  const n = rows.length;
  const trtCaught = rows.filter((row) => row.trt.caught).length;
  const refCaught = rows.filter((row) => row.ref.caught).length;
  const refOnly = rows.filter((row) => row.ref.caught && !row.trt.caught).length;
  const trtOnly = rows.filter((row) => row.trt.caught && !row.ref.caught).length;
  return {
    pairedTrials: n,
    referenceCatchRate: n > 0 ? refCaught / n : 0,
    treatmentCatchRate: n > 0 ? trtCaught / n : 0,
    deltaPp: n > 0 ? ((refCaught - trtCaught) / n) * 100 : 0,
    refOnly,
    trtOnly,
    mcnemarP: computeMcNemarExactP(refOnly, trtOnly),
  };
};

/**
 * Base-level cluster bootstrap. Trials inside one base share the same draft and the same human
 * distractors, so pooling them as independent observations overstates significance; resampling
 * whole bases keeps the correlation inside the resampling unit.
 */
const clusterBootstrap = (
  rows: readonly PairedRow[],
  alpha: number,
  bootstraps: number,
  seed: number,
): PairedClusterBootstrap => {
  const byBase = new Map<string, { n: number; trt: number; ref: number }>();
  for (const row of rows) {
    const entry = byBase.get(row.trt.baseId) ?? { n: 0, trt: 0, ref: 0 };
    entry.n += 1;
    if (row.trt.caught) entry.trt += 1;
    if (row.ref.caught) entry.ref += 1;
    byBase.set(row.trt.baseId, entry);
  }
  const bases = [...byBase.values()];
  if (bases.length === 0) return { bases: 0, ciLowPp: 0, ciHighPp: 0, pValue: 1 };

  let state = seed >>> 0;
  const rand = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };

  const diffs: number[] = [];
  for (let b = 0; b < bootstraps; b += 1) {
    let n = 0;
    let trt = 0;
    let ref = 0;
    for (let i = 0; i < bases.length; i += 1) {
      const pick = bases[Math.floor(rand() * bases.length)]!;
      n += pick.n;
      trt += pick.trt;
      ref += pick.ref;
    }
    diffs.push(n > 0 ? ((ref - trt) / n) * 100 : 0);
  }
  diffs.sort((a, b) => a - b);
  const lowIndex = Math.floor((alpha / 2) * bootstraps);
  const highIndex = Math.min(bootstraps - 1, Math.floor((1 - alpha / 2) * bootstraps));
  const below = diffs.filter((value) => value <= 0).length / bootstraps;
  const above = diffs.filter((value) => value >= 0).length / bootstraps;
  return {
    bases: bases.length,
    ciLowPp: diffs[lowIndex] ?? 0,
    ciHighPp: diffs[highIndex] ?? 0,
    pValue: Math.min(1, 2 * Math.min(below, above)),
  };
};

/**
 * Paired decision between two arms evaluated on the same lineups.
 *
 * Trials pair on `judgeId::groupId::shuffleIndex`; records carrying an `error` are excluded and a
 * later record for the same key replaces an earlier one, matching the runner's resume semantics.
 * The primary criterion is the pooled per-kind result with the cluster bootstrap; the per-judge
 * table is reported for transparency and must not decide whether an iteration is kept, because a
 * single judge has far too little power at the Dev design size.
 */
export function computePooledPairedDecision(
  params: PooledPairedDecisionParams,
): PooledPairedDecision {
  const alpha = params.alpha ?? 0.05;
  const bootstraps = Math.max(1, Math.floor(params.bootstraps ?? 2000));
  const seed = params.seed ?? 20261212;

  const treatment = lastWins(params.treatmentTrials);
  const reference = lastWins(params.referenceTrials);

  const pairs: PairedRow[] = [];
  for (const [key, trt] of treatment) {
    if (!isValid(trt)) continue;
    const ref = reference.get(key);
    if (!isValid(ref)) continue;
    pairs.push({ trt, ref });
  }

  const evalRows = pairs.filter((row) => !row.trt.isSanityControl);
  const sanityRows = pairs.filter((row) => row.trt.isSanityControl);
  const judges = [...new Set(evalRows.map((row) => row.trt.judgeId))].sort();

  const withCluster = (rows: readonly PairedRow[]): PairedKindDecision => ({
    ...summarize(rows),
    cluster: clusterBootstrap(rows, alpha, bootstraps, seed),
  });

  const pooledByKind = Object.fromEntries(
    KINDS.map((kind) => [kind, withCluster(evalRows.filter((row) => row.trt.kind === kind))]),
  ) as Record<ShortPostKind, PairedKindDecision>;
  const pooledOverall = withCluster(evalRows);

  const perJudge: PairedJudgeDecision[] = judges.map((judgeId) => ({
    judgeId,
    overall: summarize(evalRows.filter((row) => row.trt.judgeId === judgeId)),
    byKind: Object.fromEntries(
      KINDS.map((kind) => [
        kind,
        summarize(evalRows.filter((row) => row.trt.judgeId === judgeId && row.trt.kind === kind)),
      ]),
    ) as Record<ShortPostKind, PairedComparisonSummary>,
    sanity: summarize(sanityRows.filter((row) => row.trt.judgeId === judgeId)),
  }));

  const verdict = Object.fromEntries(
    KINDS.map((kind) => {
      const stats = pooledByKind[kind];
      const significant = stats.cluster.pValue < alpha;
      const verdictValue: PairedVerdict = !significant
        ? "no measurable change"
        : stats.deltaPp > 0
          ? "improved"
          : "regressed";
      return [kind, verdictValue];
    }),
  ) as Record<ShortPostKind, PairedVerdict>;

  return {
    alpha,
    bootstraps,
    pairedTrials: pairs.length,
    judges,
    pooledOverall,
    pooledByKind,
    perJudge,
    verdict,
    decisionRule:
      "Keep an iteration only on the pooled per-kind result (cluster bootstrap p < alpha and a positive delta); never on per-judge significance alone.",
  };
}

export function formatPooledPairedDecision(decision: PooledPairedDecision): string {
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
  const lines: string[] = [];
  lines.push(
    `Pooled paired decision (paired trials=${decision.pairedTrials}, judges=${decision.judges.join(", ") || "none"}, alpha=${decision.alpha})`,
  );
  lines.push(
    `  Overall: reference ${pct(decision.pooledOverall.referenceCatchRate)} -> treatment ${pct(decision.pooledOverall.treatmentCatchRate)} (delta ${decision.pooledOverall.deltaPp.toFixed(1)}pp, McNemar p ${decision.pooledOverall.mcnemarP.toFixed(4)}, cluster p ${decision.pooledOverall.cluster.pValue.toFixed(4)})`,
  );
  for (const kind of KINDS) {
    const stats = decision.pooledByKind[kind];
    lines.push(
      `  ${kind}: ${pct(stats.referenceCatchRate)} -> ${pct(stats.treatmentCatchRate)} (delta ${stats.deltaPp.toFixed(1)}pp, McNemar p ${stats.mcnemarP.toFixed(4)}, cluster p ${stats.cluster.pValue.toFixed(4)}, CI [${stats.cluster.ciLowPp.toFixed(1)}, ${stats.cluster.ciHighPp.toFixed(1)}]pp, ${stats.cluster.bases} bases) -> ${decision.verdict[kind]}`,
    );
  }
  lines.push(`  Rule: ${decision.decisionRule}`);
  return lines.join("\n");
}
