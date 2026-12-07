import type {
  DocLengthStats,
  EnMeasurements,
  Lang,
  MeasurementsBundle,
  SentenceStats,
  StatValue,
  StructuralRates,
  ZhMeasurements,
} from "../schema/index.js";
import { detectLang, measureTextUnits, segmentSentences, tokenizeForFts } from "../text/index.js";

const HAN_RE = /\p{Script=Han}/gu;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;

const ZH_MODAL_PARTICLES = ["吧", "呢", "啊", "嘛", "呀", "哈"];
const ZH_COLLOQUIAL_CONNECTORS = ["其实", "就是", "所以", "不过", "说白了", "说实话"];
const ZH_FIRST_PERSON = ["我们", "笔者", "我"];
const ZH_SECOND_PERSON = ["大家", "各位", "你们", "你"];

const EN_CONTRACTIONS_RE =
  /\b(?:i'm|i've|i'll|i'd|you're|you've|you'll|you'd|we're|we've|we'll|we'd|they're|they've|they'll|they'd|it's|that's|there's|here's|what's|who's|don't|doesn't|didn't|can't|couldn't|won't|wouldn't|shouldn't|isn't|aren't|wasn't|weren't|hasn't|haven't|hadn't|let's)\b/gi;
const EN_EXPANDED_RE =
  /\b(?:i am|i have|i will|you are|you have|you will|we are|we have|we will|they are|they have|they will|it is|that is|there is|here is|do not|does not|did not|cannot|can not|could not|will not|would not|should not|is not|are not|was not|were not|has not|have not|had not|let us)\b/gi;

const EN_FIRST_PERSON_RE = /\b(?:i|we|my|our|me|us)\b/gi;
const EN_SECOND_PERSON_RE = /\b(?:you|your|yours)\b/gi;
const EN_THIRD_PERSON_RE = /\b(?:he|she|they|them|their|his|her)\b/gi;

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function stdev(values: number[], avg?: number): number {
  if (values.length <= 1) return 0;
  const m = avg ?? mean(values);
  let sumSq = 0;
  for (const v of values) {
    const d = v - m;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / values.length);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo] ?? 0;
  const frac = idx - lo;
  return (sorted[lo] ?? 0) * (1 - frac) + (sorted[hi] ?? 0) * frac;
}

function toStat(values: number[]): StatValue {
  const m = mean(values);
  return { mean: m, stdev: stdev(values, m) };
}

function toSentenceStats(values: number[]): SentenceStats {
  const sorted = [...values].sort((a, b) => a - b);
  const m = mean(sorted);
  return {
    mean: m,
    stdev: stdev(sorted, m),
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
  };
}

export function computeDocLengthStats(lengths: number[]): DocLengthStats {
  const sorted = [...lengths].filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  return {
    mean: mean(sorted),
    p25: percentile(sorted, 0.25),
    p50: percentile(sorted, 0.5),
    p75: percentile(sorted, 0.75),
  };
}

export function computeStructuralRates(texts: string[]): StructuralRates {
  if (texts.length === 0) {
    return { subheadingRate: 0, listRate: 0, codeBlockRate: 0 };
  }
  let subheadings = 0;
  let lists = 0;
  let codeBlocks = 0;
  for (const t of texts) {
    if (/^\s{0,3}#{1,6}\s+\S/m.test(t)) subheadings += 1;
    if (/^\s{0,3}(?:[-*•]|\d+\.)\s+\S/m.test(t)) lists += 1;
    if (/```[\s\S]*?```/.test(t)) codeBlocks += 1;
  }
  return {
    subheadingRate: subheadings / texts.length,
    listRate: lists / texts.length,
    codeBlockRate: codeBlocks / texts.length,
  };
}

function countOccurrences(text: string, terms: string[]): number {
  let count = 0;
  // Sort longest-first so multi-char tokens like 我们 / 说白了 match before 我
  const sorted = [...terms].sort((a, b) => b.length - a.length);
  let cursor = text;
  for (const term of sorted) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matches = cursor.match(new RegExp(escaped, "g"));
    if (matches) {
      count += matches.length;
      cursor = cursor.replace(new RegExp(escaped, "g"), " ");
    }
  }
  return count;
}

function countRegex(text: string, re: RegExp): number {
  const cloned = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  const matches = text.match(cloned);
  return matches ? matches.length : 0;
}

export interface ZhDocScalarMetrics {
  units: number;
  sentenceUnits: number[];
  paraSentenceCounts: number[];
  oneSentenceParaRate: number;
  punctPer1k: Record<string, number>;
  cjkPunctPurity: number;
  panguSpacingRate: number;
  modalParticlesPer1k: number;
  colloquialConnectorsPer1k: number;
  questionRate: number;
  exclamationRate: number;
  firstPersonPer1k: number;
  secondPersonPer1k: number;
  englishMixPer100Units: number;
  emojiPer1kUnits: number;
}

const ZH_PUNCT_KEYS = ["，", "。", "！", "？", "；", "：", "……", "——", "“”", "「」"] as const;

/**
 * Strip Markdown table separator lines (`| --- | --- |`) and flatten pipe delimiters
 * so Markdown table syntax does not skew punctuation purity or sentence length metrics.
 */
export function stripTableMarkupForStylometry(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const cleaned: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)*\s*\|?$/.test(trimmed)) continue;
    if (/^\|.*\|$/.test(trimmed)) {
      cleaned.push(
        trimmed
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .replace(/\s*\|\s*/g, " ")
          .trim(),
      );
      continue;
    }
    cleaned.push(line);
  }
  return cleaned.join("\n");
}

export function extractZhDocMetrics(text: string): ZhDocScalarMetrics {
  const cleanText = stripTableMarkupForStylometry(text);
  const unitInfo = measureTextUnits(cleanText);
  const units = Math.max(unitInfo.zhEquivalentUnits, 1);
  const scale1k = 1000 / units;

  const paragraphs = cleanText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const effectiveParagraphs =
    paragraphs.length > 0
      ? paragraphs
      : cleanText
          .split(/\n+/)
          .map((p) => p.trim())
          .filter(Boolean);

  const sentenceUnits: number[] = [];
  const paraSentenceCounts: number[] = [];
  let questionCount = 0;
  let exclamationCount = 0;
  let oneSentenceParas = 0;

  for (const para of effectiveParagraphs) {
    const sents = segmentSentences(para, "zh");
    const cnt = sents.length;
    if (cnt > 0) {
      paraSentenceCounts.push(cnt);
      if (cnt === 1) oneSentenceParas += 1;
    }
    for (const s of sents) {
      sentenceUnits.push(measureTextUnits(s).zhEquivalentUnits);
      if (/[？?]\s*$/.test(s)) questionCount += 1;
      if (/[！!]\s*$/.test(s)) exclamationCount += 1;
    }
  }

  const totalSentences = Math.max(sentenceUnits.length, 1);

  const punctCounts: Record<string, number> = {
    "，": countRegex(cleanText, /，/g),
    "。": countRegex(cleanText, /。/g),
    "！": countRegex(cleanText, /！/g),
    "？": countRegex(cleanText, /？/g),
    "；": countRegex(cleanText, /；/g),
    "：": countRegex(cleanText, /：/g),
    "……": countRegex(cleanText, /……|\.{3,}/g),
    "——": countRegex(cleanText, /——|--/g),
    "“”": countRegex(cleanText, /[“”]/g),
    "「」": countRegex(cleanText, /[「」]/g),
  };

  const punctPer1k: Record<string, number> = {};
  for (const k of ZH_PUNCT_KEYS) {
    punctPer1k[k] = (punctCounts[k] ?? 0) * scale1k;
  }

  const fullwidthPunct = countRegex(cleanText, /[，。！？；：、“”‘’「」『』（）【】《》……——]/g);
  const halfwidthPunct = countRegex(cleanText, /[,.;:!?()[\]"']/g);
  const totalPunct = fullwidthPunct + halfwidthPunct;
  const cjkPunctPurity = totalPunct === 0 ? 1 : fullwidthPunct / totalPunct;

  // Pangu spacing rate at CJK-ASCII boundaries
  const spacedBoundaries =
    countRegex(cleanText, /\p{Script=Han} +[A-Za-z0-9]/gu) +
    countRegex(cleanText, /[A-Za-z0-9] +\p{Script=Han}/gu);
  const unspacedBoundaries =
    countRegex(cleanText, /\p{Script=Han}[A-Za-z0-9]/gu) +
    countRegex(cleanText, /[A-Za-z0-9]\p{Script=Han}/gu);
  const totalBoundaries = spacedBoundaries + unspacedBoundaries;
  const panguSpacingRate = totalBoundaries === 0 ? 1 : spacedBoundaries / totalBoundaries;

  // Modal particles at clause/sentence ends or whitespace boundaries
  const modalHits = countRegex(
    cleanText,
    new RegExp(`(?:${ZH_MODAL_PARTICLES.join("|")})(?=[，。！？；：,.!?\\s]|$)`, "g"),
  );
  const connectorHits = countOccurrences(cleanText, ZH_COLLOQUIAL_CONNECTORS);
  const firstPersonHits = countOccurrences(cleanText, ZH_FIRST_PERSON);
  const secondPersonHits = countOccurrences(cleanText, ZH_SECOND_PERSON);
  const emojiHits = countRegex(cleanText, EMOJI_RE);

  return {
    units: unitInfo.zhEquivalentUnits,
    sentenceUnits,
    paraSentenceCounts,
    oneSentenceParaRate:
      paraSentenceCounts.length === 0 ? 0 : oneSentenceParas / paraSentenceCounts.length,
    punctPer1k,
    cjkPunctPurity,
    panguSpacingRate,
    modalParticlesPer1k: modalHits * scale1k,
    colloquialConnectorsPer1k: connectorHits * scale1k,
    questionRate: questionCount / totalSentences,
    exclamationRate: exclamationCount / totalSentences,
    firstPersonPer1k: firstPersonHits * scale1k,
    secondPersonPer1k: secondPersonHits * scale1k,
    englishMixPer100Units: (unitInfo.latinWords * 100) / units,
    emojiPer1kUnits: emojiHits * scale1k,
  };
}

export function computeZhMeasurements(texts: string[]): ZhMeasurements {
  const docs = texts.map(extractZhDocMetrics);
  const allSentenceUnits = docs.flatMap((d) => d.sentenceUnits);
  const allParaSentenceCounts = docs.flatMap((d) => d.paraSentenceCounts);
  const paraStat = toStat(allParaSentenceCounts);

  const punctPer1kUnits: Record<string, StatValue> = {};
  for (const key of ZH_PUNCT_KEYS) {
    punctPer1kUnits[key] = toStat(docs.map((d) => d.punctPer1k[key] ?? 0));
  }

  return {
    docCount: docs.length,
    totalUnits: docs.reduce((acc, d) => acc + d.units, 0),
    docLengthUnits: computeDocLengthStats(docs.map((d) => d.units)),
    paragraphsPerDoc: computeDocLengthStats(docs.map((d) => Math.max(d.paraSentenceCounts.length, 1))),
    structuralRates: computeStructuralRates(texts),
    sentenceLenUnits: toSentenceStats(allSentenceUnits),
    paragraphLenSentences: {
      mean: paraStat.mean,
      stdev: paraStat.stdev,
      oneSentenceParaRate: mean(docs.map((d) => d.oneSentenceParaRate)),
    },
    punctPer1kUnits,
    cjkPunctPurity: toStat(docs.map((d) => d.cjkPunctPurity)),
    panguSpacingRate: toStat(docs.map((d) => d.panguSpacingRate)),
    modalParticlesPer1k: toStat(docs.map((d) => d.modalParticlesPer1k)),
    colloquialConnectorsPer1k: toStat(docs.map((d) => d.colloquialConnectorsPer1k)),
    questionRate: toStat(docs.map((d) => d.questionRate)),
    exclamationRate: toStat(docs.map((d) => d.exclamationRate)),
    pronounRates: {
      firstPerson: toStat(docs.map((d) => d.firstPersonPer1k)),
      secondPerson: toStat(docs.map((d) => d.secondPersonPer1k)),
    },
    englishMixPer100Units: toStat(docs.map((d) => d.englishMixPer100Units)),
    emojiPer1kUnits: toStat(docs.map((d) => d.emojiPer1kUnits)),
  };
}

export interface EnDocScalarMetrics {
  words: number;
  sentenceWords: number[];
  paraSentenceCounts: number[];
  oneSentenceParaRate: number;
  punctPer1k: Record<string, number>;
  contractionRate: number;
  questionRate: number;
  exclamationRate: number;
  firstPersonPer1k: number;
  secondPersonPer1k: number;
  thirdPersonPer1k: number;
  emojiPer1kWords: number;
}

const EN_PUNCT_KEYS = [",", ";", ":", "—", "()", "!", "?", "..."] as const;

export function extractEnDocMetrics(text: string): EnDocScalarMetrics {
  const cleanText = stripTableMarkupForStylometry(text);
  const unitInfo = measureTextUnits(cleanText);
  const words = Math.max(unitInfo.latinWords, 1);
  const scale1k = 1000 / words;

  const paragraphs = cleanText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const effectiveParagraphs =
    paragraphs.length > 0
      ? paragraphs
      : cleanText
          .split(/\n+/)
          .map((p) => p.trim())
          .filter(Boolean);

  const sentenceWords: number[] = [];
  const paraSentenceCounts: number[] = [];
  let questionCount = 0;
  let exclamationCount = 0;
  let oneSentenceParas = 0;

  for (const para of effectiveParagraphs) {
    const sents = segmentSentences(para, "en");
    const cnt = sents.length;
    if (cnt > 0) {
      paraSentenceCounts.push(cnt);
      if (cnt === 1) oneSentenceParas += 1;
    }
    for (const s of sents) {
      sentenceWords.push(measureTextUnits(s).latinWords);
      if (/\?\s*$/.test(s)) questionCount += 1;
      if (/!\s*$/.test(s)) exclamationCount += 1;
    }
  }

  const totalSentences = Math.max(sentenceWords.length, 1);

  const punctCounts: Record<string, number> = {
    ",": countRegex(cleanText, /,/g),
    ";": countRegex(cleanText, /;/g),
    ":": countRegex(cleanText, /:/g),
    "—": countRegex(cleanText, /—|--/g),
    "()": countRegex(cleanText, /\([^)]*\)/g),
    "!": countRegex(cleanText, /!/g),
    "?": countRegex(cleanText, /\?/g),
    "...": countRegex(cleanText, /\.{3}|…/g),
  };

  const punctPer1k: Record<string, number> = {};
  for (const k of EN_PUNCT_KEYS) {
    punctPer1k[k] = (punctCounts[k] ?? 0) * scale1k;
  }

  const contractions = countRegex(cleanText, EN_CONTRACTIONS_RE);
  const expanded = countRegex(cleanText, EN_EXPANDED_RE);
  const contractionOpportunities = contractions + expanded;
  const contractionRate =
    contractionOpportunities === 0 ? 0 : contractions / contractionOpportunities;

  return {
    words: unitInfo.latinWords,
    sentenceWords,
    paraSentenceCounts,
    oneSentenceParaRate:
      paraSentenceCounts.length === 0 ? 0 : oneSentenceParas / paraSentenceCounts.length,
    punctPer1k,
    contractionRate,
    questionRate: questionCount / totalSentences,
    exclamationRate: exclamationCount / totalSentences,
    firstPersonPer1k: countRegex(cleanText, EN_FIRST_PERSON_RE) * scale1k,
    secondPersonPer1k: countRegex(cleanText, EN_SECOND_PERSON_RE) * scale1k,
    thirdPersonPer1k: countRegex(cleanText, EN_THIRD_PERSON_RE) * scale1k,
    emojiPer1kWords: countRegex(cleanText, EMOJI_RE) * scale1k,
  };
}

export function computeEnMeasurements(texts: string[]): EnMeasurements {
  const docs = texts.map(extractEnDocMetrics);
  const allSentenceWords = docs.flatMap((d) => d.sentenceWords);
  const allParaSentenceCounts = docs.flatMap((d) => d.paraSentenceCounts);
  const paraStat = toStat(allParaSentenceCounts);

  const punctPer1kWords: Record<string, StatValue> = {};
  for (const key of EN_PUNCT_KEYS) {
    punctPer1kWords[key] = toStat(docs.map((d) => d.punctPer1k[key] ?? 0));
  }

  return {
    docCount: docs.length,
    totalWords: docs.reduce((acc, d) => acc + d.words, 0),
    docLengthWords: computeDocLengthStats(docs.map((d) => d.words)),
    paragraphsPerDoc: computeDocLengthStats(docs.map((d) => Math.max(d.paraSentenceCounts.length, 1))),
    structuralRates: computeStructuralRates(texts),
    sentenceLenWords: toSentenceStats(allSentenceWords),
    paragraphLenSentences: {
      mean: paraStat.mean,
      stdev: paraStat.stdev,
      oneSentenceParaRate: mean(docs.map((d) => d.oneSentenceParaRate)),
    },
    punctPer1kWords,
    contractionRate: toStat(docs.map((d) => d.contractionRate)),
    questionRate: toStat(docs.map((d) => d.questionRate)),
    exclamationRate: toStat(docs.map((d) => d.exclamationRate)),
    pronounRates: {
      firstPerson: toStat(docs.map((d) => d.firstPersonPer1k)),
      secondPerson: toStat(docs.map((d) => d.secondPersonPer1k)),
      thirdPerson: toStat(docs.map((d) => d.thirdPersonPer1k)),
    },
    emojiPer1kWords: toStat(docs.map((d) => d.emojiPer1kWords)),
  };
}

/**
 * Extract recurring signature phrases (docFreq >= 3, or >= 2 for tiny corpus),
 * openers, and closers across documents.
 */
export function extractBundleCandidates(
  docs: Array<{ text: string; lang: Lang }>,
): MeasurementsBundle["candidates"] {
  const phraseDocFreq = new Map<string, { lang: Lang; docs: Set<number> }>();
  const openerCounts = new Map<string, number>();
  const closerCounts = new Map<string, number>();

  docs.forEach((doc, docIdx) => {
    const tokens = tokenizeForFts(doc.text, doc.lang).split(/\s+/).filter(Boolean);
    const minN = doc.lang === "zh" ? 2 : 2;
    const maxN = doc.lang === "zh" ? 4 : 3;

    for (let n = minN; n <= maxN; n++) {
      for (let i = 0; i <= tokens.length - n; i++) {
        const phrase =
          doc.lang === "zh" ? tokens.slice(i, i + n).join("") : tokens.slice(i, i + n).join(" ");
        if (phrase.length < 3) continue;
        // Skip purely numeric phrases
        if (/^\d+$/.test(phrase)) continue;
        const entry = phraseDocFreq.get(phrase) ?? { lang: doc.lang, docs: new Set<number>() };
        entry.docs.add(docIdx);
        phraseDocFreq.set(phrase, entry);
      }
    }

    const sents = segmentSentences(doc.text, doc.lang);
    const first = sents[0]?.trim();
    const last = sents[sents.length - 1]?.trim();
    if (first && first.length <= 140) {
      openerCounts.set(first, (openerCounts.get(first) ?? 0) + 1);
    }
    if (last && last.length <= 140) {
      closerCounts.set(last, (closerCounts.get(last) ?? 0) + 1);
    }
  });

  const minDocFreq = docs.length >= 6 ? 3 : 2;
  const signaturePhrases = [...phraseDocFreq.entries()]
    .filter(([, v]) => v.docs.size >= minDocFreq)
    .map(([text, v]) => ({ text, lang: v.lang, docFreq: v.docs.size }))
    .sort((a, b) => b.docFreq - a.docFreq || b.text.length - a.text.length)
    .slice(0, 30);

  const openers = [...openerCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([t]) => t);

  const closers = [...closerCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([t]) => t);

  return { signaturePhrases, openers, closers };
}

export function computeMeasurementsBundle(
  docs: Array<{ text: string; lang?: Lang }>,
): MeasurementsBundle {
  const tagged = docs.map((d) => ({
    text: d.text,
    lang: d.lang ?? detectLang(d.text),
  }));

  const zhTexts = tagged.filter((d) => d.lang === "zh").map((d) => d.text);
  const enTexts = tagged.filter((d) => d.lang === "en").map((d) => d.text);

  return {
    zh: zhTexts.length > 0 ? computeZhMeasurements(zhTexts) : undefined,
    en: enTexts.length > 0 ? computeEnMeasurements(enTexts) : undefined,
    candidates: extractBundleCandidates(tagged),
  };
}

interface DimensionSample {
  observed: number;
  baseline: StatValue;
  epsilon: number;
  isParagraphDim?: boolean;
}

/**
 * Compute truncated average |z|-score distance against author's same-language baseline.
 */
export function computeStylometricDistance(params: {
  draftText: string;
  lang: Lang;
  measurements: { zh?: ZhMeasurements; en?: EnMeasurements };
}): number {
  const { draftText, lang, measurements } = params;
  const dims: DimensionSample[] = [];

  if (lang === "zh") {
    const base = measurements.zh;
    if (!base) return 0;
    const d = extractZhDocMetrics(draftText);
    const shortDraft = d.sentenceUnits.length < 3;

    dims.push(
      { observed: mean(d.sentenceUnits), baseline: base.sentenceLenUnits, epsilon: 1.0 },
      {
        observed: mean(d.paraSentenceCounts),
        baseline: base.paragraphLenSentences,
        epsilon: 1.0,
        isParagraphDim: true,
      },
      {
        observed: d.oneSentenceParaRate,
        baseline: { mean: base.paragraphLenSentences.oneSentenceParaRate, stdev: 0.15 },
        epsilon: 0.05,
        isParagraphDim: true,
      },
      { observed: d.cjkPunctPurity, baseline: base.cjkPunctPurity, epsilon: 0.05 },
      { observed: d.panguSpacingRate, baseline: base.panguSpacingRate, epsilon: 0.05 },
      { observed: d.modalParticlesPer1k, baseline: base.modalParticlesPer1k, epsilon: 0.5 },
      {
        observed: d.colloquialConnectorsPer1k,
        baseline: base.colloquialConnectorsPer1k,
        epsilon: 0.5,
      },
      { observed: d.questionRate, baseline: base.questionRate, epsilon: 0.05 },
      { observed: d.exclamationRate, baseline: base.exclamationRate, epsilon: 0.05 },
      { observed: d.firstPersonPer1k, baseline: base.pronounRates.firstPerson, epsilon: 0.5 },
      { observed: d.secondPersonPer1k, baseline: base.pronounRates.secondPerson, epsilon: 0.5 },
      { observed: d.englishMixPer100Units, baseline: base.englishMixPer100Units, epsilon: 0.5 },
      { observed: d.emojiPer1kUnits, baseline: base.emojiPer1kUnits, epsilon: 0.5 },
      {
        observed: d.punctPer1k["——"] ?? 0,
        baseline: base.punctPer1kUnits["——"] ?? { mean: 0, stdev: 0 },
        epsilon: 0.5,
      },
    );

    const active = shortDraft ? dims.filter((x) => !x.isParagraphDim) : dims;
    if (active.length === 0) return 0;
    let totalZ = 0;
    for (const item of active) {
      const s = Math.max(item.baseline.stdev, item.epsilon);
      const z = Math.min(Math.abs(item.observed - item.baseline.mean) / s, 5.0);
      totalZ += Number.isFinite(z) ? z : 0;
    }
    return totalZ / active.length;
  }

  const base = measurements.en;
  if (!base) return 0;
  const d = extractEnDocMetrics(draftText);
  const shortDraft = d.sentenceWords.length < 3;

  dims.push(
    { observed: mean(d.sentenceWords), baseline: base.sentenceLenWords, epsilon: 1.0 },
    {
      observed: mean(d.paraSentenceCounts),
      baseline: base.paragraphLenSentences,
      epsilon: 1.0,
      isParagraphDim: true,
    },
    {
      observed: d.oneSentenceParaRate,
      baseline: { mean: base.paragraphLenSentences.oneSentenceParaRate, stdev: 0.15 },
      epsilon: 0.05,
      isParagraphDim: true,
    },
    { observed: d.contractionRate, baseline: base.contractionRate, epsilon: 0.05 },
    { observed: d.questionRate, baseline: base.questionRate, epsilon: 0.05 },
    { observed: d.exclamationRate, baseline: base.exclamationRate, epsilon: 0.05 },
    { observed: d.firstPersonPer1k, baseline: base.pronounRates.firstPerson, epsilon: 0.5 },
    { observed: d.secondPersonPer1k, baseline: base.pronounRates.secondPerson, epsilon: 0.5 },
    { observed: d.thirdPersonPer1k, baseline: base.pronounRates.thirdPerson, epsilon: 0.5 },
    { observed: d.emojiPer1kWords, baseline: base.emojiPer1kWords, epsilon: 0.5 },
    {
      observed: d.punctPer1k["—"] ?? 0,
      baseline: base.punctPer1kWords["—"] ?? { mean: 0, stdev: 0 },
      epsilon: 0.5,
    },
  );

  const active = shortDraft ? dims.filter((x) => !x.isParagraphDim) : dims;
  if (active.length === 0) return 0;
  let totalZ = 0;
  for (const item of active) {
    const s = Math.max(item.baseline.stdev, item.epsilon);
    const z = Math.min(Math.abs(item.observed - item.baseline.mean) / s, 5.0);
    totalZ += Number.isFinite(z) ? z : 0;
  }
  return totalZ / active.length;
}

export { HAN_RE };
