import type { AntiSlopRule, Channel, Finding, Lang, StyleProfile } from "../schema/index.js";
import { maskProtectedZones, measureTextUnits, restoreProtectedZones } from "../text/index.js";

export const BUILTIN_WHITELIST_TERMS: readonly string[] = [
  "closed-loop control",
  "closed loop control",
  "self-attention",
  "loss landscape",
  "rl loss landscape",
  "reward landscape",
  "optimization landscape",
];

export const BUILTIN_ANTISLOP_RULES: readonly AntiSlopRule[] = [
  // --- Chinese AI-domain rules ---
  {
    id: "zh-slop-buzzwords",
    tier: "global",
    lang: "zh",
    kind: "regex",
    pattern: "(?:赋能|抓手|生态矩阵|范式转移|颠覆性创新|里程碑式突破|形成.{0,12}闭环)",
    maxPerDoc: 0,
    severity: "block",
    fix: {
      type: "llm",
      instruction: "将公关大词替换为具体的工程机制、动作或可验证结果",
    },
  },
  {
    id: "zh-slop-openers",
    tier: "global",
    lang: "zh",
    kind: "regex",
    pattern: "(?:值得注意的是|不可否认的是|总而言之|综上所述|由此可见|毫无疑问|归根结底)[，,：:]?",
    maxPerDoc: 0,
    severity: "block",
    fix: { type: "delete" },
  },
  {
    id: "zh-slop-translationese",
    tier: "global",
    lang: "zh",
    kind: "regex",
    pattern:
      "(?:毋庸置疑|不可小觑|显而易见的是|从某种意义上说|在这个快速变化的时代|让我们一起来看看|接下来我们将深入探讨)[，,：:]?",
    maxPerDoc: 0,
    severity: "block",
    fix: {
      type: "llm",
      instruction: "删去 AI 翻译腔或空洞过渡语，改为作者自然的中文直陈表达",
    },
  },
  {
    id: "zh-struct-sequential-scaffolding",
    tier: "structure",
    lang: "zh",
    channels: ["wechat", "newsletter"],
    kind: "structure",
    pattern: "首先[，,：:][\\s\\S]{10,400}?其次[，,：:][\\s\\S]{10,400}?(?:最后|再次)[，,：:]",
    flags: "g",
    maxPerDoc: 0,
    severity: "warn",
    fix: {
      type: "llm",
      instruction: "打破机械的“首先/其次/最后”公文八股，改为更自然的论点推进",
    },
  },
  {
    id: "zh-slop-metaphors",
    tier: "global",
    lang: "zh",
    kind: "regex",
    pattern: "(?:掀起了新一轮.{0,12}浪潮|揭开了.{0,12}序幕|重塑了.{0,12}格局|堪称一场.{0,12}革命)",
    maxPerDoc: 0,
    severity: "block",
    fix: {
      type: "llm",
      instruction: "删去空洞通稿比喻，直接陈述具体的技术或行业影响",
    },
  },
  {
    id: "zh-struct-not-but",
    tier: "structure",
    lang: "zh",
    kind: "regex",
    pattern: "(?:不是[^，。！？\\n]{1,20}，而是|不仅[^，。！？\\n]{1,20}，更)",
    maxPerDoc: 1,
    severity: "block",
    fix: {
      type: "llm",
      instruction: "超过1次的对称对比套话请改为平实直陈句",
    },
  },
  {
    id: "zh-struct-emoji-card",
    tier: "structure",
    lang: "zh",
    channels: ["wechat", "newsletter"],
    kind: "structure",
    pattern: "(?:^(?:✅|🚀|💡|🔥)\\s*\\*\\*[^*]+\\*\\*[：:][^\\n]*(?:\\n+|$)){3,}",
    flags: "gm",
    maxPerDoc: 0,
    severity: "block",
    fix: {
      type: "llm",
      instruction: "将 AI 清单卡片模板改写为连贯自然段或普通列表",
    },
  },
  {
    id: "zh-punct-cjk-width",
    tier: "global",
    lang: "zh",
    kind: "regex",
    pattern: "(?:\\p{Script=Han}[,;:]|[,;:]\\p{Script=Han})",
    flags: "gu",
    maxPerDoc: 0,
    baselineCalibrated: true,
    severity: "warn",
    fix: { type: "punct", strategy: "cjk-fullwidth" },
  },
  {
    id: "zh-punct-emdash",
    tier: "global",
    lang: "zh",
    kind: "regex",
    pattern: "——",
    maxPer1k: 3.0,
    baselineCalibrated: true,
    severity: "warn",
    fix: { type: "punct", strategy: "emdash-to-comma-or-period" },
  },

  // --- English AI-domain rules ---
  {
    id: "en-slop-vocab",
    tier: "global",
    lang: "en",
    kind: "regex",
    pattern:
      "\\b(?:delve|delves|delved|delving|tapestry|testament|underscore|underscores|paramount|pivotal|meticulous|meticulously|intricate)\\b",
    flags: "gi",
    maxPerDoc: 0,
    severity: "block",
    fix: {
      type: "llm",
      instruction: "Replace generic AI vocabulary with concrete verbs or nouns",
    },
  },
  {
    id: "en-slop-transitions",
    tier: "global",
    lang: "en",
    kind: "regex",
    pattern:
      "(?:It's worth noting that|It is worth noting that|In today's fast-paced world|At the end of the day|In conclusion|Let's dive in)[,:]?\\s*",
    flags: "gi",
    maxPerDoc: 0,
    severity: "block",
    fix: { type: "delete" },
  },
  {
    id: "en-struct-contrast",
    tier: "structure",
    lang: "en",
    kind: "regex",
    pattern:
      "(?:It's not (?:just )?about [^.\\n]{1,60}, it's about|Not only [^.\\n]{1,60}, but also)",
    flags: "gi",
    maxPerDoc: 1,
    severity: "block",
    fix: {
      type: "llm",
      instruction: "Rewrite repetitive symmetrical contrast into direct prose",
    },
  },
  {
    id: "en-punct-emdash",
    tier: "global",
    lang: "en",
    kind: "regex",
    pattern: "—",
    maxPer1k: 3.0,
    baselineCalibrated: true,
    severity: "warn",
    fix: { type: "punct", strategy: "emdash-to-comma-or-period" },
  },
];

export interface ScanAntiSlopOptions {
  text: string;
  lang: Lang;
  channel?: Channel;
  profile?: StyleProfile;
  whitelistTerms?: string[];
  rules?: readonly AntiSlopRule[];
  /** Pass true if `text` already has [[MASK_xxx]] zones masked */
  alreadyMasked?: boolean;
}

export function normalizeCalibratedTerm(term: string, lang: Lang): string {
  const trimmed = term.trim().replace(/[，,：:。.]+$/g, "");
  return lang === "en" ? trimmed.toLowerCase() : trimmed;
}

function getEffectiveMaxPer1k(
  rule: AntiSlopRule,
  lang: Lang,
  profile?: StyleProfile,
): number | undefined {
  if (rule.maxPer1k === undefined) return undefined;
  if (!rule.baselineCalibrated || !profile) return rule.maxPer1k;

  if (rule.id === "en-punct-emdash" && lang === "en" && profile.measurements.en) {
    const stat = profile.measurements.en.punctPer1kWords["—"];
    if (stat) return Math.max(rule.maxPer1k, stat.mean + 1.5 * stat.stdev);
  }
  if (rule.id === "zh-punct-emdash" && lang === "zh" && profile.measurements.zh) {
    const stat = profile.measurements.zh.punctPer1kUnits["——"];
    if (stat) return Math.max(rule.maxPer1k, stat.mean + 1.5 * stat.stdev);
  }
  return rule.maxPer1k;
}

function isWhitelistedContext(
  text: string,
  start: number,
  end: number,
  whitelist: string[],
): boolean {
  const windowStart = Math.max(0, start - 32);
  const windowEnd = Math.min(text.length, end + 32);
  const windowText = text.slice(windowStart, windowEnd).toLowerCase();
  const matched = text.slice(start, end).toLowerCase();

  for (const term of whitelist) {
    const lower = term.toLowerCase();
    if (!lower) continue;
    if (matched === lower || (lower.includes(matched) && windowText.includes(lower))) {
      return true;
    }
  }
  return false;
}

function compileRuleRegex(rule: AntiSlopRule): RegExp {
  const baseFlags = rule.flags ?? "g";
  const flags = baseFlags.includes("g") ? baseFlags : `${baseFlags}g`;
  return new RegExp(rule.pattern, flags);
}

/**
 * Scan prose for anti-slop findings. Protected zones (code/URLs/numbers/flags) are masked before matching.
 */
export function scanAntiSlop(options: ScanAntiSlopOptions): Finding[] {
  const maskedText = options.alreadyMasked
    ? options.text
    : maskProtectedZones(options.text).proseText;
  const rules = options.rules ?? BUILTIN_ANTISLOP_RULES;
  const whitelist = [...BUILTIN_WHITELIST_TERMS, ...(options.whitelistTerms ?? [])];
  const exemptRuleIds = new Set(options.profile?.calibration?.exemptRuleIds ?? []);
  const exemptTerms = new Set(
    (options.profile?.calibration?.exemptTerms ?? []).map((t) =>
      normalizeCalibratedTerm(t, options.lang),
    ),
  );
  const unitMetrics = measureTextUnits(maskedText);
  const scaleUnits =
    options.lang === "zh"
      ? Math.max(unitMetrics.zhEquivalentUnits, 1)
      : Math.max(unitMetrics.latinWords, 1);

  const findings: Finding[] = [];

  for (const rule of rules) {
    if (rule.lang !== "any" && rule.lang !== options.lang) continue;
    if (rule.channels && options.channel && !rule.channels.includes(options.channel)) continue;
    if (exemptRuleIds.has(rule.id)) continue;

    // If author writes mostly halfwidth punctuation in zh, exempt zh-punct-cjk-width
    if (
      rule.id === "zh-punct-cjk-width" &&
      rule.baselineCalibrated &&
      options.profile?.measurements.zh &&
      options.profile.measurements.zh.cjkPunctPurity.mean < 0.5
    ) {
      continue;
    }

    const re = compileRuleRegex(rule);
    const matches: Array<{ text: string; start: number; end: number }> = [];
    for (const m of maskedText.matchAll(re)) {
      if (m.index === undefined) continue;
      const start = m.index;
      const matchedText = m[0];
      const end = start + matchedText.length;
      if (isWhitelistedContext(maskedText, start, end, whitelist)) continue;
      if (
        rule.tier === "global" &&
        exemptTerms.has(normalizeCalibratedTerm(matchedText, options.lang))
      ) {
        continue;
      }
      matches.push({ text: matchedText, start, end });
    }

    if (matches.length === 0) continue;

    const maxPer1k = getEffectiveMaxPer1k(rule, options.lang, options.profile);
    if (maxPer1k !== undefined) {
      const ratePer1k = (matches.length * 1000) / scaleUnits;
      if (ratePer1k <= maxPer1k) continue;
      const allowedCount = Math.floor((maxPer1k * scaleUnits) / 1000);
      for (const hit of matches.slice(allowedCount)) {
        findings.push({
          ruleId: rule.id,
          severity: rule.severity,
          message: `Density exceeds baseline threshold (${ratePer1k.toFixed(1)} > ${maxPer1k.toFixed(1)} / 1k)`,
          matchedText: hit.text,
          startOffset: hit.start,
          endOffset: hit.end,
          autoFixable: rule.fix.type !== "llm",
          fix: rule.fix,
        });
      }
      continue;
    }

    const allowedPerDoc = rule.maxPerDoc ?? 0;
    if (matches.length <= allowedPerDoc) continue;

    for (const hit of matches.slice(allowedPerDoc)) {
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        message: `Matched rule ${rule.id}: "${hit.text}"`,
        matchedText: hit.text,
        startOffset: hit.start,
        endOffset: hit.end,
        autoFixable: rule.fix.type !== "llm",
        fix: rule.fix,
      });
    }
  }

  return findings.sort((a, b) => a.startOffset - b.startOffset);
}

export interface DeterministicFixResult {
  fixedText: string;
  appliedFixesCount: number;
  remainingFindings: Finding[];
}

/**
 * Apply 100% deterministic Top-Edit fixes on already-masked prose text:
 * - Safe deletion of sentence-leading AI openers/transitions
 * - CJK fullwidth punctuation & Pangu spacing normalization
 * - Excess em-dash replacement
 */
export function applyDeterministicFixes(params: {
  text: string;
  lang: Lang;
  channel?: Channel;
  profile?: StyleProfile;
  whitelistTerms?: string[];
}): DeterministicFixResult {
  const masked = maskProtectedZones(params.text);
  let work = masked.proseText;
  let appliedFixesCount = 0;

  const initialFindings = scanAntiSlop({
    text: work,
    lang: params.lang,
    channel: params.channel,
    profile: params.profile,
    whitelistTerms: params.whitelistTerms,
    alreadyMasked: true,
  });

  // 1. Delete / replace auto-fixable lexical rules (reverse offset order)
  const autoLexical = initialFindings
    .filter((f) => f.fix.type === "delete" || f.fix.type === "replace")
    .sort((a, b) => b.startOffset - a.startOffset);

  for (const f of autoLexical) {
    const before = work.slice(0, f.startOffset);
    const after = work.slice(f.endOffset);
    const isLineOrSentenceStart = f.startOffset === 0 || /(?:^|\n|[。！？.!?]\s*)$/.test(before);

    if (f.fix.type === "delete") {
      if (isLineOrSentenceStart) {
        // Capitalize next English letter if needed
        let trimmedAfter = after.replace(/^[ \t]+/, "");
        if (params.lang === "en" && /^[a-z]/.test(trimmedAfter)) {
          trimmedAfter = trimmedAfter.charAt(0).toUpperCase() + trimmedAfter.slice(1);
        }
        work = `${before}${trimmedAfter}`;
        appliedFixesCount += 1;
      }
    } else if (f.fix.type === "replace" && f.fix.with.length > 0) {
      work = `${before}${f.fix.with[0]}${after}`;
      appliedFixesCount += 1;
    }
  }

  // 2. Punctuation normalization for zh
  if (params.lang === "zh") {
    const cjkPurity = params.profile?.measurements.zh?.cjkPunctPurity.mean ?? 1;
    if (cjkPurity >= 0.5) {
      const beforePunct = work;
      work = work
        .replace(/(\p{Script=Han}),/gu, "$1，")
        .replace(/,(\p{Script=Han})/gu, "，$1")
        .replace(/(\p{Script=Han});/gu, "$1；")
        .replace(/;(\p{Script=Han})/gu, "；$1")
        .replace(/(\p{Script=Han}):/gu, "$1：")
        .replace(/:(\p{Script=Han})/gu, "：$1");
      if (work !== beforePunct) appliedFixesCount += 1;
    }

    const panguRate = params.profile?.measurements.zh?.panguSpacingRate.mean ?? 0.8;
    if (panguRate >= 0.6) {
      const beforePangu = work;
      work = work
        .replace(/(\p{Script=Han})([A-Za-z0-9])/gu, "$1 $2")
        .replace(/([A-Za-z0-9])(\p{Script=Han})/gu, "$1 $2")
        .replace(/(\p{Script=Han})(\[\[MASK_\d{3}\]\])/gu, (_m, han: string, tok: string) => {
          const orig = masked.placeholders[tok] ?? "";
          return /^(`|https?:|--|v?\d)/.test(orig) ? `${han} ${tok}` : `${han}${tok}`;
        })
        .replace(/(\[\[MASK_\d{3}\]\])(\p{Script=Han})/gu, (_m, tok: string, han: string) => {
          const orig = masked.placeholders[tok] ?? "";
          return /^(`|https?:|--|v?\d)/.test(orig) ? `${tok} ${han}` : `${tok}${han}`;
        });
      if (work !== beforePangu) appliedFixesCount += 1;
    }
  }

  // 3. Excess em-dash replacement (respecting dynamic threshold)
  const emdashFindings = scanAntiSlop({
    text: work,
    lang: params.lang,
    channel: params.channel,
    profile: params.profile,
    whitelistTerms: params.whitelistTerms,
    alreadyMasked: true,
  }).filter((f) => f.fix.type === "punct" && f.fix.strategy === "emdash-to-comma-or-period");

  if (emdashFindings.length > 0) {
    const replacement = params.lang === "zh" ? "，" : ", ";
    for (const f of [...emdashFindings].sort((a, b) => b.startOffset - a.startOffset)) {
      const before = work.slice(0, f.startOffset).replace(/[ \t]+$/, "");
      const after = work.slice(f.endOffset).replace(/^[ \t]+/, "");
      work = `${before}${replacement}${after}`;
      appliedFixesCount += 1;
    }
  }

  const remainingMaskedFindings = scanAntiSlop({
    text: work,
    lang: params.lang,
    channel: params.channel,
    profile: params.profile,
    whitelistTerms: params.whitelistTerms,
    alreadyMasked: true,
  });

  const restored = restoreProtectedZones(work, masked.placeholders);

  return {
    fixedText: restored,
    appliedFixesCount,
    remainingFindings: remainingMaskedFindings,
  };
}
