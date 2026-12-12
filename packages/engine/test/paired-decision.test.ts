import type { MultiJudgeTrialRecord, ShortPostKind } from "@realtalk/core";
import { describe, expect, it } from "vitest";
import {
  computePooledPairedDecision,
  formatPooledPairedDecision,
} from "../src/eval/paired-decision.js";

const trial = (params: {
  judgeId: string;
  baseId: string;
  kind?: ShortPostKind;
  shuffleIndex?: number;
  caught: boolean;
  error?: string;
  isSanityControl?: boolean;
  groupId?: string;
}): MultiJudgeTrialRecord => ({
  judgeId: params.judgeId,
  servedModel: `${params.judgeId}/model`,
  servedProvider: "friday",
  groupId: params.groupId ?? `gh_${params.kind ?? "original"}_${params.baseId}`,
  baseId: params.baseId,
  kind: params.kind ?? "original",
  evalMode: "general_human",
  isSanityControl: params.isSanityControl ?? false,
  shuffleIndex: params.shuffleIndex ?? 0,
  seed: 1,
  aiSlot: 0,
  pickedIndex: params.caught ? 0 : 1,
  caught: params.caught,
  reason: "",
  tells: [],
  indistinguishableIf: "",
  inputTokens: 0,
  outputTokens: 0,
  latencyMs: 0,
  ...(params.error ? { error: params.error } : {}),
});

const buildArm = (
  caughtFor: (baseIndex: number, shuffle: number) => boolean,
  options: { bases?: number; shuffles?: number; judgeId?: string; kind?: ShortPostKind } = {},
): MultiJudgeTrialRecord[] => {
  const bases = options.bases ?? 30;
  const shuffles = options.shuffles ?? 3;
  const records: MultiJudgeTrialRecord[] = [];
  for (let b = 0; b < bases; b += 1) {
    for (let s = 0; s < shuffles; s += 1) {
      records.push(
        trial({
          judgeId: options.judgeId ?? "gpt",
          baseId: `base_${b}`,
          kind: options.kind ?? "original",
          shuffleIndex: s,
          caught: caughtFor(b, s),
        }),
      );
    }
  }
  return records;
};

describe("computePooledPairedDecision", () => {
  it("reports an improved verdict when the treatment arm is caught far less often", () => {
    const reference = buildArm(() => true);
    const treatment = buildArm(() => false);
    const decision = computePooledPairedDecision({
      treatmentTrials: treatment,
      referenceTrials: reference,
      bootstraps: 500,
    });

    expect(decision.pairedTrials).toBe(90);
    expect(decision.judges).toEqual(["gpt"]);
    expect(decision.pooledOverall.referenceCatchRate).toBe(1);
    expect(decision.pooledOverall.treatmentCatchRate).toBe(0);
    expect(decision.pooledOverall.deltaPp).toBe(100);
    expect(decision.pooledOverall.refOnly).toBe(90);
    expect(decision.pooledOverall.trtOnly).toBe(0);
    expect(decision.pooledOverall.mcnemarP).toBeLessThan(0.001);
    expect(decision.pooledOverall.cluster.pValue).toBeLessThan(0.05);
    expect(decision.verdict.original).toBe("improved");
    expect(decision.verdict.quote).toBe("no measurable change");
    expect(decision.verdict.reply).toBe("no measurable change");
  });

  it("reports a regressed verdict when the treatment arm is caught more often", () => {
    const decision = computePooledPairedDecision({
      treatmentTrials: buildArm(() => true),
      referenceTrials: buildArm(() => false),
      bootstraps: 500,
    });
    expect(decision.pooledOverall.deltaPp).toBe(-100);
    expect(decision.verdict.original).toBe("regressed");
  });

  it("calls a symmetric difference no measurable change", () => {
    const decision = computePooledPairedDecision({
      treatmentTrials: buildArm((b) => b % 2 === 0),
      referenceTrials: buildArm((b) => b % 2 === 1),
      bootstraps: 500,
    });
    expect(decision.pooledOverall.deltaPp).toBe(0);
    expect(decision.pooledOverall.refOnly).toBe(45);
    expect(decision.pooledOverall.trtOnly).toBe(45);
    expect(decision.pooledOverall.cluster.pValue).toBe(1);
    expect(decision.verdict.original).toBe("no measurable change");
  });

  it("excludes error records and keeps the last record per trial key", () => {
    const reference = buildArm(() => true, { bases: 4, shuffles: 1 });
    const treatment = buildArm(() => false, { bases: 4, shuffles: 1 });
    // An errored retry for base_0 must not replace the earlier valid record, matching the
    // runner's resume semantics where only error-free records count as completed trials.
    treatment.push(
      trial({ judgeId: "gpt", baseId: "base_0", shuffleIndex: 0, caught: true, error: "HTTP 429" }),
    );
    // A later valid reference record for base_1 replaces the earlier one.
    reference.push(trial({ judgeId: "gpt", baseId: "base_1", shuffleIndex: 0, caught: false }));

    const decision = computePooledPairedDecision({
      treatmentTrials: treatment,
      referenceTrials: reference,
      bootstraps: 200,
    });

    expect(decision.pairedTrials).toBe(4);
    expect(decision.pooledOverall.refOnly).toBe(3);
    expect(decision.pooledOverall.trtOnly).toBe(0);
  });

  it("ignores trials that exist in only one arm, such as extra shuffles", () => {
    const reference = buildArm(() => true, { bases: 6, shuffles: 3 });
    const treatment = buildArm(() => false, { bases: 6, shuffles: 3 });
    treatment.push(...buildArm(() => false, { bases: 6, shuffles: 5 }).filter((r) => r.shuffleIndex >= 3));

    const decision = computePooledPairedDecision({
      treatmentTrials: treatment,
      referenceTrials: reference,
      bootstraps: 200,
    });
    expect(decision.pairedTrials).toBe(18);
  });

  it("keeps sanity-control trials out of the pooled statistics but reports them per judge", () => {
    const reference = [
      ...buildArm(() => true, { bases: 6, shuffles: 1 }),
      trial({ judgeId: "gpt", baseId: "sanity_1", shuffleIndex: 0, caught: true, isSanityControl: true }),
    ];
    const treatment = [
      ...buildArm(() => false, { bases: 6, shuffles: 1 }),
      trial({ judgeId: "gpt", baseId: "sanity_1", shuffleIndex: 0, caught: false, isSanityControl: true }),
    ];

    const decision = computePooledPairedDecision({
      treatmentTrials: treatment,
      referenceTrials: reference,
      bootstraps: 200,
    });

    expect(decision.pooledOverall.pairedTrials).toBe(6);
    expect(decision.perJudge[0]?.sanity.pairedTrials).toBe(1);
    expect(decision.perJudge[0]?.sanity.referenceCatchRate).toBe(1);
    expect(decision.perJudge[0]?.sanity.treatmentCatchRate).toBe(0);
  });

  it("is deterministic for a fixed seed and formats a readable summary", () => {
    const reference = buildArm((b) => b % 3 !== 0);
    const treatment = buildArm((b) => b % 2 === 0);
    const first = computePooledPairedDecision({
      treatmentTrials: treatment,
      referenceTrials: reference,
      bootstraps: 300,
      seed: 7,
    });
    const second = computePooledPairedDecision({
      treatmentTrials: treatment,
      referenceTrials: reference,
      bootstraps: 300,
      seed: 7,
    });
    expect(first.pooledOverall.cluster).toEqual(second.pooledOverall.cluster);

    const text = formatPooledPairedDecision(first);
    expect(text).toContain("Pooled paired decision");
    expect(text).toContain("original:");
    expect(text).toContain("Rule:");
  });

  it("returns zeroed statistics for empty input", () => {
    const decision = computePooledPairedDecision({ treatmentTrials: [], referenceTrials: [] });
    expect(decision.pairedTrials).toBe(0);
    expect(decision.judges).toEqual([]);
    expect(decision.pooledOverall.deltaPp).toBe(0);
    expect(decision.pooledOverall.cluster.pValue).toBe(1);
    expect(decision.verdict.original).toBe("no measurable change");
  });
});
