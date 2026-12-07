import { createHash } from "node:crypto";
import type {
  Channel,
  Lang,
  MaskedDocument,
  ProseVerdict,
  StylePerspective,
} from "../schema/index.js";

const HAN_RE = /\p{Script=Han}/gu;
const LATIN_WORD_RE = /[A-Za-z][A-Za-z0-9'_-]*/g;
const SEMANTIC_CHAR_RE = /[\p{Script=Han}\p{L}\p{N}]/gu;

function hasControlOrReplacementChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127 ||
      code === 0xfffd
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strip leading YAML frontmatter (`--- ... ---`).
 */
export function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return normalized;
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) return normalized;
  return normalized.slice(endIdx + 5).trimStart();
}

export interface ExtractCleanProseOptions {
  preserveBlockquotes?: boolean;
  preserveTables?: boolean;
}

/**
 * Extract clean prose for corpus ingestion and stylometry by removing non-prose blocks:
 * fenced code, inline code, images/base64, optional markdown tables/blockquotes, reference sections,
 * and configured footer patterns.
 */
export function extractCleanProse(
  raw: string,
  footerPatterns: string[] = [],
  options: ExtractCleanProseOptions = {},
): string {
  let text = stripFrontmatter(raw);

  // 1. Remove fenced code blocks
  text = text.replace(/```[\s\S]*?```/g, "\n");
  text = text.replace(/~~~[\s\S]*?~~~/g, "\n");

  // 2. Remove references section at end
  text = text.replace(
    /\n#{1,6}\s*(?:References|Bibliography|参考资料|参考文献|延伸阅读)\s*\n[\s\S]*$/i,
    "",
  );

  // 3. Apply configured footer patterns
  for (const pattern of footerPatterns) {
    try {
      const re = new RegExp(pattern, "gim");
      text = text.replace(re, "");
    } catch {
      // Ignore invalid user regex patterns safely
    }
  }

  // 4. Remove markdown images & base64 data URIs
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  text = text.replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/g, "");

  // 5. Filter or unwrap markdown blockquotes and tables line-by-line
  const lines = text.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.startsWith(">")) {
      if (options.preserveBlockquotes) {
        kept.push(line.replace(/^\s*>\s?/, ""));
      }
      continue;
    }
    const isTableSep = /^\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)*\s*\|?$/.test(trimmed);
    const isTableRow = /^\|.*\|$/.test(trimmed);
    if (isTableRow || isTableSep) {
      if (options.preserveTables) {
        kept.push(line);
      }
      continue;
    }
    kept.push(line);
  }
  text = kept.join("\n");

  // 6. Remove inline code spans so code syntax does not skew prose punctuation
  text = text.replace(/`[^`\n]+`/g, "");

  // 7. Unwrap markdown links `[label](url)` -> `label`
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");

  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Full-masking before Top-Edit or VoiceRewriter: preserves fenced code, inline code,
 * blockquotes, tables, images/base64, references/footers, URLs, CLI flags, and numeric literals.
 */
export function maskProtectedZones(raw: string, footerPatterns: string[] = []): MaskedDocument {
  const placeholders: Record<string, string> = {};
  let counter = 0;

  const allocToken = (original: string): string => {
    let token: string;
    do {
      counter += 1;
      token = `[[MASK_${String(counter).padStart(3, "0")}]]`;
    } while (raw.includes(token) || token in placeholders);
    placeholders[token] = original;
    return token;
  };

  let text = raw.replace(/\r\n/g, "\n");

  // 1. Fenced code blocks
  text = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (m) => allocToken(m));

  // 2. References section
  text = text.replace(
    /(\n#{1,6}\s*(?:References|Bibliography|参考资料|参考文献)\s*\n[\s\S]*$)/i,
    (m) => allocToken(m),
  );

  // 3. Footer patterns
  for (const pattern of footerPatterns) {
    try {
      const re = new RegExp(pattern, "gim");
      text = text.replace(re, (m) => (m ? allocToken(m) : m));
    } catch {
      // Ignore malformed pattern
    }
  }

  // 4. Images & base64
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, (m) => allocToken(m));
  text = text.replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/g, (m) => allocToken(m));

  // 5. Blockquotes (contiguous lines starting with >)
  text = text.replace(/(?:^>.*(?:\n|$))+/gm, (m) => allocToken(m));

  // 6. Markdown tables (contiguous |...| lines)
  text = text.replace(/(?:^\|.*\|(?:\n|$)){2,}/gm, (m) => allocToken(m));

  // 7. Inline code
  text = text.replace(/`[^`\n]+`/g, (m) => allocToken(m));

  // 8. URLs
  text = text.replace(/https?:\/\/[^\s)>\]]+/g, (m) => allocToken(m));

  // 9. CLI flags (--flag-name or --flag=val)
  text = text.replace(/(?<![\w-])--[a-zA-Z0-9][a-zA-Z0-9-]*(?:=[^\s]+)?/g, (m) => allocToken(m));

  // 10. Numeric ratios, timestamps, decimals, thousands, versions (e.g. 16:9, 12:30, 3.14, 1,024ms, v2.5.1)
  text = text.replace(/(?<![A-Za-z0-9_])v?\d+(?:[:.,]\d+)+(?:-[a-zA-Z0-9.]+)?/g, (m) =>
    allocToken(m),
  );

  return { proseText: text, placeholders };
}

/**
 * Restore all `[[MASK_xxx]]` tokens back to their exact original content.
 */
export function restoreProtectedZones(text: string, placeholders: Record<string, string>): string {
  let restored = text;
  for (const [token, original] of Object.entries(placeholders)) {
    restored = restored.split(token).join(original);
  }
  return restored;
}

export interface TextUnitMetrics {
  hanChars: number;
  latinWords: number;
  /** Chinese-equivalent units: 1 Han char = 1, 1 Latin word = 2 */
  zhEquivalentUnits: number;
  cjkShare: number;
}

export function measureTextUnits(text: string): TextUnitMetrics {
  const hanMatches = text.match(HAN_RE);
  const latinMatches = text.match(LATIN_WORD_RE);
  const hanChars = hanMatches ? hanMatches.length : 0;
  const latinWords = latinMatches ? latinMatches.length : 0;
  const zhEquivalentUnits = hanChars + latinWords * 2;
  const cjkShare = zhEquivalentUnits === 0 ? 0 : hanChars / zhEquivalentUnits;
  return { hanChars, latinWords, zhEquivalentUnits, cjkShare };
}

/**
 * Route prose into `'zh' | 'en'` using equivalent-unit CJK ratio (>= 25% -> zh, < 5% -> en).
 */
export function detectLang(text: string, fallback: Lang = "en"): Lang {
  const metrics = measureTextUnits(text);
  if (metrics.zhEquivalentUnits === 0) return fallback;
  if (metrics.cjkShare >= 0.25) return "zh";
  if (metrics.cjkShare < 0.05) return "en";
  return metrics.hanChars >= 10 ? "zh" : "en";
}

const ABBREVIATIONS = [
  "e.g.",
  "i.e.",
  "etc.",
  "vs.",
  "Dr.",
  "Mr.",
  "Ms.",
  "Prof.",
  "Fig.",
  "et al.",
  "U.S.",
  "U.K.",
];

/**
 * Segment text into sentences using `Intl.Segmenter` while protecting abbreviations,
 * decimals/versions, and treating linebreaks / list boundaries as sentence breaks.
 */
export function segmentSentences(text: string, lang: Lang): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];

  const protectedMap = new Map<string, string>();
  let idx = 0;
  const protect = (val: string): string => {
    const key = `__SEG_${idx++}__`;
    protectedMap.set(key, val);
    return key;
  };

  let prepared = cleaned.replace(/\r\n/g, "\n");
  // Protect version numbers and decimal numbers like 3.14, v2.5.1
  prepared = prepared.replace(/\bv?\d+(?:\.\d+)+/g, (m) => protect(m));
  // Protect known abbreviations
  for (const abbr of ABBREVIATIONS) {
    const escaped = abbr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    prepared = prepared.replace(new RegExp(escaped, "gi"), (m) => protect(m));
  }

  const restore = (s: string): string => {
    let out = s;
    for (const [k, v] of protectedMap.entries()) {
      out = out.split(k).join(v);
    }
    return out;
  };

  // Split by newlines/list items first so newline-only X/Xiaohongshu posts are segmented properly
  const blocks = prepared
    .split(/\n+/)
    .map((b) => b.replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, "").trim())
    .filter((b) => b.length > 0);

  const segmenter = new Intl.Segmenter(lang === "zh" ? "zh-CN" : "en", {
    granularity: "sentence",
  });

  const sentences: string[] = [];
  for (const block of blocks) {
    for (const seg of segmenter.segment(block)) {
      const s = restore(seg.segment).trim();
      if (s.length > 0) {
        sentences.push(s);
      }
    }
  }
  return sentences;
}

/**
 * Count Unicode grapheme clusters via `Intl.Segmenter` (used for Xiaohongshu title/body limits).
 */
export function countGraphemes(text: string): number {
  const segmenter = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
  let count = 0;
  for (const _ of segmenter.segment(text)) {
    count += 1;
  }
  return count;
}

/**
 * Pre-tokenize text for SQLite FTS5 `unicode61` so 2-char Chinese AI words and short acronyms match.
 */
export function tokenizeForFts(text: string, lang?: Lang): string {
  const effectiveLang = lang ?? detectLang(text);
  const segmenter = new Intl.Segmenter(effectiveLang === "zh" ? "zh-CN" : "en", {
    granularity: "word",
  });

  const tokens: string[] = [];
  for (const seg of segmenter.segment(text)) {
    if (!seg.isWordLike) continue;
    const tok = seg.segment.trim().toLowerCase();
    if (!tok) continue;
    tokens.push(tok);
  }
  return tokens.join(" ");
}

/**
 * 4-Gate Prose Filter calibrated for AI technical writing across zh & en.
 */
export function evaluateProseGate(text: string, options: { channel?: Channel } = {}): ProseVerdict {
  // Gate 1: binary / replacement char check
  if (hasControlOrReplacementChar(text)) {
    return { accepted: false, reason: "binary" };
  }

  // Gate 2: semantic ratio check
  const nonWhitespace = text.replace(/\s+/g, "");
  if (nonWhitespace.length === 0) {
    return { accepted: false, reason: "too-short" };
  }
  const semanticMatches = nonWhitespace.match(SEMANTIC_CHAR_RE);
  const semanticCount = semanticMatches ? semanticMatches.length : 0;
  if (semanticCount / nonWhitespace.length < 0.55) {
    return { accepted: false, reason: "not-prose" };
  }

  const lang = detectLang(text);
  const metrics = measureTextUnits(text);
  const sentences = segmentSentences(text, lang);

  // Gate 3: unsegmented check
  if (sentences.length > 0) {
    if (lang === "zh") {
      const avgUnits = metrics.zhEquivalentUnits / sentences.length;
      if (avgUnits > 120) {
        return { accepted: false, reason: "unsegmented" };
      }
    } else {
      const avgWords = metrics.latinWords / sentences.length;
      if (avgWords > 80) {
        return { accepted: false, reason: "unsegmented" };
      }
    }
  }

  // Gate 4: too-short check (with X exception)
  const isX = options.channel === "x";
  if (lang === "zh") {
    const minUnits = isX ? 15 : 50;
    if (metrics.zhEquivalentUnits < minUnits) {
      return { accepted: false, reason: "too-short" };
    }
  } else {
    const minWords = isX ? 6 : 15;
    if (metrics.latinWords < minWords) {
      return { accepted: false, reason: "too-short" };
    }
  }

  return { accepted: true };
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function fnv1a64(input: string): bigint {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash;
}

/**
 * Compute 64-bit SimHash over word/character 3-shingles for near-duplicate clustering.
 */
export function computeSimHash64(text: string, lang?: Lang): bigint {
  const effectiveLang = lang ?? detectLang(text);
  const tokens = tokenizeForFts(text, effectiveLang).split(/\s+/).filter(Boolean);
  const features: string[] = [];

  if (tokens.length < 3) {
    features.push(...tokens);
  } else {
    for (let i = 0; i <= tokens.length - 3; i++) {
      features.push(`${tokens[i]}_${tokens[i + 1]}_${tokens[i + 2]}`);
    }
  }

  const bits = new Array<number>(64).fill(0);
  for (const feat of features) {
    const h = fnv1a64(feat);
    for (let b = 0; b < 64; b++) {
      if ((h >> BigInt(b)) & 1n) {
        bits[b] = (bits[b] ?? 0) + 1;
      } else {
        bits[b] = (bits[b] ?? 0) - 1;
      }
    }
  }

  let simhash = 0n;
  for (let b = 0; b < 64; b++) {
    if ((bits[b] ?? 0) > 0) {
      simhash |= 1n << BigInt(b);
    }
  }
  return simhash;
}

export function hammingDistance64(a: bigint, b: bigint): number {
  let x = a ^ b;
  let count = 0;
  while (x > 0n) {
    x &= x - 1n;
    count += 1;
  }
  return count;
}

export function ngramJaccard(textA: string, textB: string, lang?: Lang, n = 3): number {
  const tokA = tokenizeForFts(textA, lang).split(/\s+/).filter(Boolean);
  const tokB = tokenizeForFts(textB, lang).split(/\s+/).filter(Boolean);

  const toShingles = (toks: string[]): Set<string> => {
    const set = new Set<string>();
    if (toks.length < n) {
      if (toks.length > 0) set.add(toks.join(" "));
      return set;
    }
    for (let i = 0; i <= toks.length - n; i++) {
      set.add(toks.slice(i, i + n).join(" "));
    }
    return set;
  };

  const setA = toShingles(tokA);
  const setB = toShingles(tokB);
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const s of setA) {
    if (setB.has(s)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Deterministic 20% held-out assignment per cluster_id.
 */
export function isHeldOutCluster(clusterId: string): boolean {
  const digest = sha256(clusterId);
  return Number.parseInt(digest.slice(0, 8), 16) % 5 === 0;
}

function normalizeForVerbatim(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_#>[\]()]/g, " ")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function toVerbatimUnits(text: string, lang: Lang): string[] {
  const norm = normalizeForVerbatim(text);
  if (!norm) return [];
  if (lang === "en") {
    return norm.split(" ").filter(Boolean);
  }
  // For zh: each Han character = 1 unit, each Latin/digit word = 1 token (counted as 2 units for length threshold or 1 unit per char? Spec says "15 汉字当量", so split Han into single chars and Latin words into tokens with weight 2)
  const units: string[] = [];
  for (const part of norm.split(" ")) {
    if (!part) continue;
    let buf = "";
    for (const ch of part) {
      if (/\p{Script=Han}/u.test(ch)) {
        if (buf) {
          units.push(buf);
          buf = "";
        }
        units.push(ch);
      } else {
        buf += ch;
      }
    }
    if (buf) units.push(buf);
  }
  return units;
}

function unitWeight(unit: string): number {
  return /\p{Script=Han}/u.test(unit) ? 1 : 2;
}

export interface VerbatimCheckResult {
  maxNgram: number;
  unit: "char" | "word";
  threshold: number;
  flagged: boolean;
  matchedSource?: string;
}

/**
 * Verbatim overlap check between draft and corpus documents, excluding terms/n-grams
 * that were already provided in `excludeContextText` (e.g. MasterBrief or personalize input).
 */
export function checkVerbatimOverlap(params: {
  draftText: string;
  corpusDocs: Array<{ sourceLabel: string; cleanText: string }>;
  lang: Lang;
  excludeContextText?: string;
  thresholdZhUnits?: number;
  thresholdEnWords?: number;
}): VerbatimCheckResult {
  const threshold =
    params.lang === "zh" ? (params.thresholdZhUnits ?? 15) : (params.thresholdEnWords ?? 8);
  const unit: "char" | "word" = params.lang === "zh" ? "char" : "word";

  const draftUnits = toVerbatimUnits(params.draftText, params.lang);
  if (draftUnits.length === 0) {
    return { maxNgram: 0, unit, threshold, flagged: false };
  }

  const excludedContextUnits = params.excludeContextText
    ? toVerbatimUnits(params.excludeContextText, params.lang)
    : [];
  const excludedWindows = new Set<string>();
  const minCheckWindow = params.lang === "zh" ? 5 : 4;
  for (let i = 0; i <= excludedContextUnits.length - minCheckWindow; i++) {
    excludedWindows.add(excludedContextUnits.slice(i, i + minCheckWindow).join("\u0001"));
  }

  let bestWeight = 0;
  let bestSource: string | undefined;

  for (const doc of params.corpusDocs) {
    const docUnits = toVerbatimUnits(doc.cleanText, params.lang);
    if (docUnits.length === 0) continue;

    // DP longest common contiguous slice with weight
    const prev = new Array<number>(docUnits.length + 1).fill(0);
    const prevLen = new Array<number>(docUnits.length + 1).fill(0);

    for (let i = 1; i <= draftUnits.length; i++) {
      const u = draftUnits[i - 1]!;
      const w = params.lang === "zh" ? unitWeight(u) : 1;
      for (let j = docUnits.length; j >= 1; j--) {
        if (u === docUnits[j - 1]) {
          const newWeight = (prev[j - 1] ?? 0) + w;
          const newLen = (prevLen[j - 1] ?? 0) + 1;
          prev[j] = newWeight;
          prevLen[j] = newLen;

          if (newWeight > bestWeight) {
            // Check if this span is covered by excludedContextText
            const spanTokens = draftUnits.slice(i - newLen, i);
            let coveredByContext = false;
            if (excludedWindows.size > 0 && spanTokens.length >= minCheckWindow) {
              // If any full window of minCheckWindow is in excludedWindows, check if majority is from brief
              let hits = 0;
              const totalWindows = spanTokens.length - minCheckWindow + 1;
              for (let k = 0; k < totalWindows; k++) {
                if (excludedWindows.has(spanTokens.slice(k, k + minCheckWindow).join("\u0001"))) {
                  hits += 1;
                }
              }
              if (hits === totalWindows) coveredByContext = true;
            }
            if (!coveredByContext) {
              bestWeight = newWeight;
              bestSource = doc.sourceLabel;
            }
          }
        } else {
          prev[j] = 0;
          prevLen[j] = 0;
        }
      }
    }
  }

  return {
    maxNgram: bestWeight,
    unit,
    threshold,
    flagged: bestWeight >= threshold,
    matchedSource: bestWeight >= threshold ? bestSource : undefined,
  };
}

const EN_THIRD_PERSON_ATTRIBUTION_PATTERNS: Array<{
  label: string;
  re: RegExp;
  tier: "always" | "editorial_only";
}> = [
  { label: "the author", re: /\bthe author\b/i, tier: "always" },
  {
    label: "the post/article",
    re: /\bthe (post|article|piece|essay|blog post)\b/i,
    tier: "editorial_only",
  },
  {
    label: "the claim/observation/premise",
    re: /\bthe (stated |central |underlying )?(claim|observation|premise|argument|proposal|thesis|point) (is|was)\b/i,
    tier: "always",
  },
  { label: "according to", re: /\baccording to the author\b/i, tier: "always" },
  { label: "the human", re: /\bthe human\b/i, tier: "always" },
];

const ZH_THIRD_PERSON_ATTRIBUTION_PATTERNS: Array<{
  label: string;
  re: RegExp;
  tier: "always" | "editorial_only" | "bimao";
}> = [
  {
    label: "作者认为/指出",
    re: /(?:作者|原作者)(?:认为|指出|提到|表示|强调|提出|分析|总结)/,
    tier: "always",
  },
  {
    label: "本文/文章指出",
    re: /(?:本文|这篇文章|文章|该文)(?:认为|指出|提到|探讨|介绍|分析|总结|强调)/,
    tier: "editorial_only",
  },
  {
    label: "该观点/结论认为",
    re: /(?:该观点|核心观点|上述观点|这一结论)(?:认为|指出|表明|是)/,
    tier: "always",
  },
  {
    label: "据作者称",
    re: /(?:据作者|按照作者的说法|在作者看来)/,
    tier: "always",
  },
  {
    label: "笔者认为/指出",
    re: /笔者(?:认为|指出|发现|总结)/,
    tier: "bimao",
  },
];

export interface FindThirdPersonAttributionOptions {
  lang?: Lang;
  /** Exempt "笔者" when the author's own corpus genuinely uses it. */
  allowBimao?: boolean;
  /** Author perspective from StyleProfile; institutional/third_person exempts Layer-2 editorial phrasing. */
  perspective?: StylePerspective;
  /** Valid corpus self-references (e.g. ["辩护人", "本公司", "本文"]). */
  allowedSelfReferences?: string[];
}

export function findThirdPersonAttributions(
  text: string,
  options: FindThirdPersonAttributionOptions = {},
): string[] {
  const lang = options.lang ?? detectLang(text);
  const perspective = options.perspective ?? "first_person";
  const allowedRefs = options.allowedSelfReferences ?? [];
  const allowBimao = Boolean(options.allowBimao) || allowedRefs.some((r) => r.includes("笔者"));
  const found: string[] = [];

  if (lang === "zh") {
    const allowSelfDocRef =
      perspective !== "first_person" ||
      allowedRefs.some((r) => ["本文", "本报告", "本意见"].some((k) => r.includes(k)));
    for (const { label, re, tier } of ZH_THIRD_PERSON_ATTRIBUTION_PATTERNS) {
      if (tier === "bimao" && allowBimao) continue;
      if (tier === "editorial_only" && allowSelfDocRef) continue;
      const matches = text.match(new RegExp(re.source, "g"));
      if (matches && matches.length > 0) {
        found.push(`${label} ×${matches.length}`);
      }
    }
    return found;
  }

  const allowEnEditorialRef =
    perspective !== "first_person" ||
    allowedRefs.some((r) => /\b(?:this report|this paper|this brief)\b/i.test(r));
  for (const { label, re, tier } of EN_THIRD_PERSON_ATTRIBUTION_PATTERNS) {
    if (tier === "editorial_only" && allowEnEditorialRef) continue;
    const matches = text.match(new RegExp(re.source, "gi"));
    if (matches && matches.length > 0) {
      found.push(`${label} ×${matches.length}`);
    }
  }
  return found;
}
