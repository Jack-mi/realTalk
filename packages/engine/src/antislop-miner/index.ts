import {
  type AntiSlopRule,
  BUILTIN_WHITELIST_TERMS,
  type Lang,
  type LlmClient,
  tokenizeForFts,
} from "@realtalk/core";

const DEFAULT_MINING_PROMPTS_ZH = [
  "总结 2026 年大模型推理优化的三大核心趋势，300 字左右。",
  "写一段关于 AI Agent 在代码工程中落地的思考与挑战，300 字左右。",
  "点评一下最近开源社区对长上下文模型评测的争议，300 字左右。",
];

const DEFAULT_MINING_PROMPTS_EN = [
  "Summarize three core trends in LLM inference optimization in 2026 in ~250 words.",
  "Write a 250-word commentary on AI agents in production software engineering.",
  "Discuss recent open-source debates on long-context model evaluation in ~250 words.",
];

function extractNgrams(text: string, lang: Lang): Map<string, number> {
  const tokens = tokenizeForFts(text, lang).split(/\s+/).filter(Boolean);
  const counts = new Map<string, number>();

  for (let n = 1; n <= 3; n++) {
    for (let i = 0; i <= tokens.length - n; i++) {
      const gram =
        lang === "zh" ? tokens.slice(i, i + n).join("") : tokens.slice(i, i + n).join(" ");
      if (gram.length < (lang === "zh" ? 2 : 4)) continue;
      if (/^\d+$/.test(gram)) continue;
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
  }
  return counts;
}

export interface MinedSlopCandidate {
  ngram: string;
  llmCount: number;
  refCount: number;
  overRepresentationRatio: number;
  rule: AntiSlopRule;
}

export async function mineAntiSlopRules(params: {
  llm: LlmClient;
  referenceDocs: string[];
  lang: Lang;
  topicPrompts?: string[];
  whitelistTerms?: string[];
  maxCandidates?: number;
}): Promise<{
  candidates: MinedSlopCandidate[];
  llmSampleCount: number;
  referenceDocCount: number;
}> {
  const prompts =
    params.topicPrompts && params.topicPrompts.length > 0
      ? params.topicPrompts
      : params.lang === "zh"
        ? DEFAULT_MINING_PROMPTS_ZH
        : DEFAULT_MINING_PROMPTS_EN;

  const llmOutputs: string[] = [];
  for (const p of prompts) {
    const res = await params.llm.generateText({
      role: "writer",
      system: "You are a helpful AI writer.",
      prompt: p,
      temperature: 0.7,
    });
    llmOutputs.push(res.text);
  }

  const llmCounts = new Map<string, number>();
  let llmTotal = 0;
  for (const out of llmOutputs) {
    const map = extractNgrams(out, params.lang);
    for (const [k, v] of map.entries()) {
      llmCounts.set(k, (llmCounts.get(k) ?? 0) + v);
      llmTotal += v;
    }
  }

  const refCounts = new Map<string, number>();
  let refTotal = 0;
  for (const ref of params.referenceDocs) {
    const map = extractNgrams(ref, params.lang);
    for (const [k, v] of map.entries()) {
      refCounts.set(k, (refCounts.get(k) ?? 0) + v);
      refTotal += v;
    }
  }

  const whitelist = new Set(
    [...BUILTIN_WHITELIST_TERMS, ...(params.whitelistTerms ?? [])].map((t) => t.toLowerCase()),
  );

  const candidates: MinedSlopCandidate[] = [];
  const safeLlmTotal = Math.max(llmTotal, 1);
  const safeRefTotal = Math.max(refTotal, 1);

  for (const [ngram, llmCount] of llmCounts.entries()) {
    if (llmCount < 2) continue;
    if (whitelist.has(ngram.toLowerCase())) continue;

    const refCount = refCounts.get(ngram) ?? 0;
    const llmRate = (llmCount + 0.5) / (safeLlmTotal + 1);
    const refDenom = refCount === 0 ? Math.max(safeRefTotal, safeLlmTotal) : safeRefTotal;
    const refRate = (refCount + 0.5) / (refDenom + 1);
    const ratio = llmRate / refRate;

    if (ratio < 2.0) continue;

    const slug = ngram
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24);

    candidates.push({
      ngram,
      llmCount,
      refCount,
      overRepresentationRatio: ratio,
      rule: {
        id: `mined-${params.lang}-${slug || "phrase"}`,
        tier: "global",
        lang: params.lang,
        kind: "phrase",
        pattern: ngram.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        maxPerDoc: 0,
        severity: "warn",
        fix: {
          type: "llm",
          instruction: `Replace over-represented AI phrase "${ngram}" with concrete, author-specific phrasing.`,
        },
      },
    });
  }

  candidates.sort((a, b) => b.overRepresentationRatio - a.overRepresentationRatio);
  return {
    candidates: candidates.slice(0, params.maxCandidates ?? 25),
    llmSampleCount: llmOutputs.length,
    referenceDocCount: params.referenceDocs.length,
  };
}
