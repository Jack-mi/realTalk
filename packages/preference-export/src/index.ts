import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type PreferencePair, RealTalkError } from "@realtalk/core";
import type { RealTalkStore } from "@realtalk/engine";

export interface ExportPreferencesOptions {
  styleId: string;
  outPath?: string;
  includeObservations?: boolean;
  includeVerifyRetries?: boolean;
}

export interface ExportPreferencesResult {
  styleId: string;
  count: number;
  observationCount: number;
  verifyRetryCount: number;
  jsonl: string;
  outPath?: string;
}

/**
 * Export DPO / ORPO / TRL compatible `{ prompt, chosen, rejected, metadata }` JSONL pairs
 * from human edit observations and rejected `--verify` retry drafts.
 */
export function exportPreferencesJsonl(
  store: RealTalkStore,
  options: ExportPreferencesOptions,
): ExportPreferencesResult {
  const style = store.requireStyle(options.styleId);
  const pairs: PreferencePair[] = [];
  let observationCount = 0;
  let verifyRetryCount = 0;

  if (options.includeObservations !== false) {
    const obsList = store.listObservations(options.styleId, false);
    for (const obs of obsList) {
      if (obs.originalText.trim() === obs.finalText.trim()) continue;
      pairs.push({
        prompt: `Write/edit a ${obs.channel} (${obs.lang}) post in the voice of "${style.name}" (${style.id}).`,
        chosen: obs.finalText,
        rejected: obs.originalText,
        metadata: {
          styleId: options.styleId,
          channel: obs.channel,
          lang: obs.lang,
          source: "observation",
        },
      });
      observationCount += 1;
    }
  }

  if (options.includeVerifyRetries !== false) {
    // Group drafts by sessionId + channel where multiple attempts exist with differing foolScores
    const drafts = store.listDraftsByStyle(options.styleId);
    const byKey = new Map<string, typeof drafts>();
    for (const d of drafts) {
      const key = `${d.channel}`;
      const list = byKey.get(key) ?? [];
      list.push(d);
      byKey.set(key, list);
    }

    for (const [channel, group] of byKey.entries()) {
      const scored = group.filter((d) => d.report.lineup?.foolScore !== undefined);
      if (scored.length < 2) continue;
      scored.sort((a, b) => (b.report.lineup?.foolScore ?? 0) - (a.report.lineup?.foolScore ?? 0));
      const best = scored[0]!;
      const worst = scored[scored.length - 1]!;
      const bestScore = best.report.lineup?.foolScore ?? 0;
      const worstScore = worst.report.lineup?.foolScore ?? 0;
      if (bestScore > worstScore && best.formatted.rawText !== worst.formatted.rawText) {
        pairs.push({
          prompt: `Draft a ${channel} post in the voice of "${style.name}" (${style.id}).`,
          chosen: best.formatted.rawText,
          rejected: worst.formatted.rawText,
          metadata: {
            styleId: options.styleId,
            channel: best.channel,
            lang: /[\p{Script=Han}]/u.test(best.formatted.rawText) ? "zh" : "en",
            source: "verify_retry",
          },
        });
        verifyRetryCount += 1;
      }
    }
  }

  if (pairs.length === 0) {
    throw new RealTalkError(
      "CORPUS_INSUFFICIENT",
      `No preference pairs found for style "${options.styleId}". Record human edits with \`rt learn record\` first.`,
    );
  }

  const jsonl = `${pairs.map((p) => JSON.stringify(p)).join("\n")}\n`;
  if (options.outPath) {
    mkdirSync(dirname(options.outPath), { recursive: true });
    writeFileSync(options.outPath, jsonl, "utf8");
  }

  return {
    styleId: options.styleId,
    count: pairs.length,
    observationCount,
    verifyRetryCount,
    jsonl,
    outPath: options.outPath,
  };
}
