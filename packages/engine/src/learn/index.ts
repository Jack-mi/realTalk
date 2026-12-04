import { randomUUID } from "node:crypto";
import {
  type Channel,
  detectLang,
  type Lang,
  type LearnedStyleRule,
  type LlmClient,
  type ObservationRecord,
  RealTalkError,
  type StyleProfile,
} from "@realtalk/core";
import { z } from "zod";
import { getOrBuildProfile } from "../profile/index.js";
import type { RealTalkStore } from "../store/index.js";

const ExtractedRulesSchema = z.object({
  rules: z
    .array(
      z.object({
        priority: z.enum(["P0", "P1", "P2"]),
        rule: z.string().min(1),
        rationale: z.string().min(1),
        avoidLexicon: z.array(z.string()).default([]),
        preferLexicon: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

export function summarizeTextDiff(originalText: string, finalText: string): string {
  const origLines = originalText
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const finalLines = finalText
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const origSet = new Set(origLines);
  const finalSet = new Set(finalLines);

  const removed = origLines.filter((l) => !finalSet.has(l)).slice(0, 6);
  const added = finalLines.filter((l) => !origSet.has(l)).slice(0, 6);

  const parts: string[] = [];
  if (removed.length > 0) {
    parts.push(`REMOVED:\n${removed.map((l) => `- ${l}`).join("\n")}`);
  }
  if (added.length > 0) {
    parts.push(`ADDED:\n${added.map((l) => `+ ${l}`).join("\n")}`);
  }
  if (parts.length === 0) {
    return `Minor inline edits (len ${originalText.length} -> ${finalText.length})`;
  }
  return parts.join("\n\n");
}

export function recordObservation(
  store: RealTalkStore,
  input: {
    draftId?: string;
    styleId?: string;
    channel?: Channel;
    lang?: Lang;
    originalText?: string;
    finalText: string;
  },
): ObservationRecord {
  let styleId = input.styleId;
  let channel = input.channel;
  let originalText = input.originalText;
  let caughtReasons: string[] = [];

  if (input.draftId) {
    const draft = store.getDraft(input.draftId);
    if (!draft) {
      throw new RealTalkError("VALIDATION_ERROR", `Draft "${input.draftId}" not found`);
    }
    styleId = styleId ?? draft.styleId;
    channel = channel ?? draft.channel;
    originalText = originalText ?? draft.formatted.rawText;
    caughtReasons = [
      ...(draft.report.lineup?.caughtReasons ?? []),
      ...(draft.report.secondaryLineup?.caughtReasons ?? []),
    ];
  }

  if (!styleId || !originalText) {
    throw new RealTalkError(
      "VALIDATION_ERROR",
      "Provide either --draft <draftId> or both --style <styleId> and --original <file>",
    );
  }

  store.requireStyle(styleId);
  const effectiveChannel = channel ?? "wechat";
  const effectiveLang = input.lang ?? detectLang(input.finalText);
  const diffSummary = summarizeTextDiff(originalText, input.finalText);

  return store.saveObservation({
    styleId,
    draftId: input.draftId,
    channel: effectiveChannel,
    lang: effectiveLang,
    originalText,
    finalText: input.finalText,
    diffSummary,
    caughtReasons,
  });
}

export async function improveStyleFromObservations(params: {
  store: RealTalkStore;
  llm: LlmClient;
  styleId: string;
  autoApprove?: boolean;
}): Promise<{
  profile: StyleProfile;
  newRules: LearnedStyleRule[];
  processedObservationIds: string[];
}> {
  params.store.requireStyle(params.styleId);
  const pendingObs = params.store.listObservations(params.styleId, true);
  if (pendingObs.length === 0) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `No unprocessed observations found for style "${params.styleId}". Run \`rt learn record\` first.`,
    );
  }

  const profile = await getOrBuildProfile(params.store, params.llm, params.styleId);
  const obsDigest = pendingObs
    .map(
      (o, idx) =>
        `[Obs ${idx + 1} | ${o.id} | ${o.channel}/${o.lang}]\n${o.diffSummary}\nCaught reasons: ${o.caughtReasons.join("; ") || "none"}`,
    )
    .join("\n\n---\n\n");

  const extracted = await params.llm.generateObject({
    role: "writer",
    system: [
      "You are an editorial taste distillation engine.",
      "Compare AI original drafts against human final published edits (and judge caughtReasons) to distill concrete, actionable writing rules.",
      "Classify each rule priority:",
      "- P0: clear deterministic word bans or mandatory formatting constraints",
      "- P1: structural, tonal, or argument-order preferences worth surfacing for approval",
      "- P2: subtle low-confidence observations",
      "Return JSON: { rules: [{ priority: 'P0'|'P1'|'P2', rule, rationale, avoidLexicon: [], preferLexicon: [] }] }.",
    ].join("\n"),
    prompt: `CURRENT STYLE GUIDE:\n${profile.styleGuideMarkdown}\n\nOBSERVATIONS:\n${obsDigest}`,
    schema: ExtractedRulesSchema,
    temperature: 0.2,
  });

  const nowIso = new Date().toISOString();
  const obsIds = pendingObs.map((o) => o.id);
  const newAvoid = new Set(profile.lexicon.avoid);
  const newPrefer = new Set(profile.lexicon.preferred);

  const newRules: LearnedStyleRule[] = extracted.data.rules.map((r) => {
    const autoActivate = r.priority === "P0" || Boolean(params.autoApprove);
    if (autoActivate) {
      for (const w of r.avoidLexicon) newAvoid.add(w);
      for (const w of r.preferLexicon) newPrefer.add(w);
    }
    return {
      id: `rule_${randomUUID().slice(0, 8)}`,
      priority: r.priority,
      rule: r.rule,
      rationale: r.rationale,
      status: autoActivate ? "active" : "pending",
      sourceObservationIds: obsIds,
      createdAt: nowIso,
    };
  });

  const activeAdditions = newRules
    .filter((r) => r.status === "active")
    .map((r) => `- [${r.priority}] ${r.rule}`);

  const updatedGuide =
    activeAdditions.length > 0
      ? `${profile.styleGuideMarkdown.trim()}\n\n### Learned Rules\n${activeAdditions.join("\n")}`
      : profile.styleGuideMarkdown;

  const updatedProfile: StyleProfile = {
    ...profile,
    lexicon: {
      ...profile.lexicon,
      avoid: [...newAvoid],
      preferred: [...newPrefer],
    },
    styleGuideMarkdown: updatedGuide,
    learnedRules: [...(profile.learnedRules ?? []), ...newRules],
  };

  const saved = params.store.saveProfileVersion(params.styleId, updatedProfile, extracted.model);
  params.store.markObservationsProcessed(obsIds);

  return {
    profile: JSON.parse(saved.profileJson) as StyleProfile,
    newRules,
    processedObservationIds: obsIds,
  };
}

export function setLearnedRuleStatus(params: {
  store: RealTalkStore;
  styleId: string;
  ruleId: string;
  status: "active" | "rejected";
}): StyleProfile {
  const profile = params.store.getActiveProfile(params.styleId);
  if (!profile) {
    throw new RealTalkError("STYLE_NOT_FOUND", `No active profile for "${params.styleId}"`);
  }
  const rules = profile.learnedRules ?? [];
  const target = rules.find((r) => r.id === params.ruleId);
  if (!target) {
    throw new RealTalkError(
      "VALIDATION_ERROR",
      `Learned rule "${params.ruleId}" not found on style "${params.styleId}"`,
    );
  }

  const updatedRules = rules.map((r) =>
    r.id === params.ruleId ? { ...r, status: params.status } : r,
  );
  const activeNotes = updatedRules
    .filter((r) => r.status === "active")
    .map((r) => `- [${r.priority}] ${r.rule}`);

  const baseGuide = profile.styleGuideMarkdown.replace(/\n\n### Learned Rules[\s\S]*$/, "").trim();
  const updatedGuide =
    activeNotes.length > 0
      ? `${baseGuide}\n\n### Learned Rules\n${activeNotes.join("\n")}`
      : baseGuide;

  const nextProfile: StyleProfile = {
    ...profile,
    learnedRules: updatedRules,
    styleGuideMarkdown: updatedGuide,
  };
  const saved = params.store.saveProfileVersion(
    params.styleId,
    nextProfile,
    profile.provenance.extractorModel,
  );
  return JSON.parse(saved.profileJson) as StyleProfile;
}
