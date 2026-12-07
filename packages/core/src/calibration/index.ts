import { BUILTIN_ANTISLOP_RULES, normalizeCalibratedTerm } from "../antislop/index.js";
import type {
  EnMeasurements,
  Lang,
  StyleCalibration,
  StylePerspective,
  StyleRegister,
  ZhMeasurements,
} from "../schema/index.js";
import { detectLang, maskProtectedZones } from "../text/index.js";

const ZH_NON_ENTITY_BEN_WORDS = new Set([
  "本来",
  "本身",
  "本次",
  "本地",
  "本意",
  "本能",
  "本质",
  "本职",
  "本科",
  "本轮",
  "本季",
  "本年",
  "本周",
  "本月",
  "本日",
  "本期",
  "本案",
  "本人",
  "本末",
  "本体",
  "本当",
]);

const ZH_PRONOUN_STOPWORDS = new Set([
  "我",
  "我们",
  "咱",
  "咱们",
  "你",
  "你们",
  "他",
  "她",
  "它",
  "他们",
  "她们",
  "它们",
  "大家",
  "众人",
  "别人",
  "他人",
  "有人",
  "很多人",
  "不少人",
  "许多人",
  "作者",
  "原作者",
  "一般",
  "通常",
  "往往",
]);

const ZH_ENTITY_SELF_PREFIX_RE =
  /(?:^|[，。！？；：\n\s、（）「」『』“”])(本[\p{Script=Han}]{1,2}?)(?=(?:认为|指出|表示|建议|恳请|提请|主张|定义|要求|聚焦|实现|公告|采用|规定|系|在|为|对|将|继续|的|，|。|；|：|\s|$))/gu;
const ZH_STANCE_ACTOR_RE =
  /(?:^|[，。！？；：\n\s])([\p{Script=Han}]{2,4})(?=认为|指出|表示|建议|恳请|提请|主张)/gu;
const ZH_BIMAO_RE = /笔者/g;

const EN_INSTITUTIONAL_SELF_RE =
  /\b(?:this (?:report|paper|brief|document|memo|proposal|study|policy|specification)|the (?:company|firm|organization|institution|team|committee|board|management|group|panel|office|department))\b/gi;

const ZH_FORMAL_SECTION_RE =
  /^(?:[一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|第[一二三四五六七八九十百千\d]+[章节部分条款]|\d+\.\d+\s+\S)/m;
const EN_FORMAL_SECTION_RE =
  /^(?:Section\s+\d+|Article\s+\d+|Clause\s+\d+|Item\s+\d+(?:\.\d+)?|\d+\.\d+\s+[A-Z])/im;

export interface CalibrateCorpusDoc {
  cleanText: string;
  lang?: string;
  channel?: string | null;
}

export interface CalibrateStyleOptions {
  docs: CalibrateCorpusDoc[];
  measurements?: { zh?: ZhMeasurements; en?: EnMeasurements };
  overrideRegister?: "auto" | StyleRegister;
}

export interface CalibratedStyleResult {
  register: StyleRegister;
  perspective: StylePerspective;
  calibration: StyleCalibration;
}

function meetsFrequencyThreshold(hitDocs: number, totalHits: number, docTotal: number): boolean {
  if (docTotal <= 0) return false;
  return (hitDocs >= 2 && hitDocs / docTotal >= 0.15) || (hitDocs >= 2 && totalHits >= 3);
}

/**
 * Deterministically calibrate Anti-Slop exemptions, valid author perspective,
 * and writing register strictly from non-held-out training documents using
 * purely domain-agnostic structural, lexical, and stylometric signals.
 */
export function calibrateStyleFromCorpus(options: CalibrateStyleOptions): CalibratedStyleResult {
  const { docs, measurements, overrideRegister = "auto" } = options;
  const totalDocs = docs.length;
  if (totalDocs === 0) {
    return {
      register: overrideRegister === "formal_doc" ? "formal_doc" : "editorial",
      perspective: "first_person",
      calibration: {
        exemptRuleIds: [],
        exemptTerms: [],
        allowedSelfReferences: [],
        detectedConventions: [],
      },
    };
  }

  const ruleDocHits = new Map<string, Set<number>>();
  const ruleTotalHits = new Map<string, number>();
  const termDocHits = new Map<
    string,
    { lang: Lang; display: string; docs: Set<number>; total: number }
  >();

  const zhDocsCount = docs.filter((d) => (d.lang ?? detectLang(d.cleanText)) === "zh").length;
  const enDocsCount = totalDocs - zhDocsCount;

  const selfRefDocHits = new Map<string, { docs: Set<number>; total: number; lang: Lang }>();
  let zhFirstPersonTotal = 0;
  let zhInstTotal = 0;
  let enFirstPersonTotal = 0;
  let enInstTotal = 0;
  let formalSectionDocs = 0;
  let docChannelCount = 0;

  docs.forEach((doc, idx) => {
    const lang: Lang =
      doc.lang === "zh" || doc.lang === "en" ? doc.lang : detectLang(doc.cleanText);
    if (doc.channel === "doc") docChannelCount += 1;

    const maskedText = maskProtectedZones(doc.cleanText).proseText;

    // 1. Scan all built-in anti-slop rules across channels to detect corpus-native conventions
    for (const rule of BUILTIN_ANTISLOP_RULES) {
      if (rule.lang !== "any" && rule.lang !== lang) continue;
      if (rule.fix.type === "punct") continue;

      const baseFlags = rule.flags ?? "g";
      const flags = baseFlags.includes("g") ? baseFlags : `${baseFlags}g`;
      const re = new RegExp(rule.pattern, flags);
      const matches = [...maskedText.matchAll(re)];
      if (matches.length === 0) continue;

      const rSet = ruleDocHits.get(rule.id) ?? new Set<number>();
      rSet.add(idx);
      ruleDocHits.set(rule.id, rSet);
      ruleTotalHits.set(rule.id, (ruleTotalHits.get(rule.id) ?? 0) + matches.length);

      if (rule.tier === "global") {
        for (const m of matches) {
          const norm = normalizeCalibratedTerm(m[0], lang);
          if (!norm) continue;
          const key = `${lang}:${norm}`;
          const entry = termDocHits.get(key) ?? {
            lang,
            display: norm,
            docs: new Set<number>(),
            total: 0,
          };
          entry.docs.add(idx);
          entry.total += 1;
          termDocHits.set(key, entry);
        }
      }
    }

    // 2. Domain-agnostic perspective & self-reference detection
    if (lang === "zh") {
      const fpMatches = doc.cleanText.match(/我们|咱|我/g);
      zhFirstPersonTotal += fpMatches ? fpMatches.length : 0;

      const docRefs = new Map<string, number>();
      for (const m of doc.cleanText.matchAll(ZH_ENTITY_SELF_PREFIX_RE)) {
        const w = m[1];
        if (!w || ZH_NON_ENTITY_BEN_WORDS.has(w)) continue;
        docRefs.set(w, (docRefs.get(w) ?? 0) + 1);
      }
      for (const m of doc.cleanText.matchAll(ZH_STANCE_ACTOR_RE)) {
        const actor = m[1]?.trim();
        if (!actor || ZH_PRONOUN_STOPWORDS.has(actor)) continue;
        // Skip generic fragments like "该观点" or trailing verbs
        if (/^(?:该|此|上述|以上|上述各)/.test(actor)) continue;
        docRefs.set(actor, (docRefs.get(actor) ?? 0) + 1);
      }
      const bimaoMatches = doc.cleanText.match(ZH_BIMAO_RE);
      if (bimaoMatches && bimaoMatches.length > 0) {
        docRefs.set("笔者", (docRefs.get("笔者") ?? 0) + bimaoMatches.length);
      }

      for (const [ref, count] of docRefs.entries()) {
        if (ref !== "笔者") zhInstTotal += count;
        const entry = selfRefDocHits.get(ref) ?? { docs: new Set<number>(), total: 0, lang: "zh" };
        entry.docs.add(idx);
        entry.total += count;
        selfRefDocHits.set(ref, entry);
      }

      if (ZH_FORMAL_SECTION_RE.test(doc.cleanText)) formalSectionDocs += 1;
    } else {
      const fpMatches = doc.cleanText.match(/\b(?:i|we|my|our|me|us)\b/gi);
      enFirstPersonTotal += fpMatches ? fpMatches.length : 0;

      for (const m of doc.cleanText.matchAll(EN_INSTITUTIONAL_SELF_RE)) {
        const raw = m[0];
        const norm = raw.toLowerCase();
        enInstTotal += 1;
        const entry = selfRefDocHits.get(norm) ?? {
          docs: new Set<number>(),
          total: 0,
          lang: "en",
        };
        entry.docs.add(idx);
        entry.total += 1;
        selfRefDocHits.set(norm, entry);
      }

      if (EN_FORMAL_SECTION_RE.test(doc.cleanText)) formalSectionDocs += 1;
    }
  });

  // Collect term-level exemptions first (fine-grained)
  const exemptTerms: string[] = [];
  for (const entry of termDocHits.values()) {
    const langTotal = entry.lang === "zh" ? zhDocsCount : enDocsCount;
    if (meetsFrequencyThreshold(entry.docs.size, entry.total, langTotal)) {
      exemptTerms.push(entry.display);
    }
  }

  // Collect structure-level rule exemptions
  const exemptRuleIds: string[] = [];
  for (const rule of BUILTIN_ANTISLOP_RULES) {
    if (rule.tier !== "structure") continue;
    const hitDocs = ruleDocHits.get(rule.id)?.size ?? 0;
    const hitTotal = ruleTotalHits.get(rule.id) ?? 0;
    const langTotal =
      rule.lang === "zh" ? zhDocsCount : rule.lang === "en" ? enDocsCount : totalDocs;
    if (meetsFrequencyThreshold(hitDocs, hitTotal, langTotal)) {
      exemptRuleIds.push(rule.id);
    }
  }

  // Collect valid recurring self-references
  const allowedSelfReferences: string[] = [];
  for (const [term, info] of selfRefDocHits.entries()) {
    const langTotal = info.lang === "zh" ? zhDocsCount : enDocsCount;
    if (meetsFrequencyThreshold(info.docs.size, info.total, langTotal)) {
      allowedSelfReferences.push(term);
    }
  }

  const nonBimaoRefs = allowedSelfReferences.filter((r) => r !== "笔者");
  const primaryIsZh = zhDocsCount >= enDocsCount;
  const instDominates = primaryIsZh
    ? zhInstTotal > 0 && zhInstTotal >= zhFirstPersonTotal && nonBimaoRefs.length > 0
    : enInstTotal > 0 && enInstTotal >= enFirstPersonTotal && nonBimaoRefs.length > 0;

  let perspective: StylePerspective = "first_person";
  if (instDominates) {
    perspective = "institutional";
  } else if (
    primaryIsZh &&
    measurements?.zh &&
    measurements.zh.pronounRates.firstPerson.mean < 1.5 &&
    zhFirstPersonTotal === 0
  ) {
    perspective = nonBimaoRefs.length > 0 ? "institutional" : "third_person";
  } else if (
    !primaryIsZh &&
    measurements?.en &&
    measurements.en.pronounRates.firstPerson.mean < 2.0 &&
    measurements.en.pronounRates.thirdPerson.mean > measurements.en.pronounRates.firstPerson.mean
  ) {
    perspective = nonBimaoRefs.length > 0 ? "institutional" : "third_person";
  }

  // Score register signals using purely domain-agnostic metrics & structure
  const conventions: string[] = [];
  let formalScore = 0;

  if (docChannelCount / totalDocs >= 0.5) {
    formalScore += 2;
    conventions.push(`主渠道标记为通用正式文档 doc (${docChannelCount}/${totalDocs})`);
  }

  if (perspective === "institutional" || nonBimaoRefs.length > 0) {
    formalScore += 1;
    conventions.push(`机构/客体自称视角 (${allowedSelfReferences.join("、") || perspective})`);
  }

  if (formalSectionDocs / totalDocs >= 0.3) {
    formalScore += 1;
    conventions.push(`高频规范层级编号/条款结构 (${formalSectionDocs}/${totalDocs} 篇)`);
  }

  if (primaryIsZh && measurements?.zh) {
    const z = measurements.zh;
    if (
      z.modalParticlesPer1k.mean < 1.0 &&
      z.colloquialConnectorsPer1k.mean < 1.0 &&
      z.emojiPer1kUnits.mean === 0 &&
      z.cjkPunctPurity.mean >= 0.85
    ) {
      formalScore += 1;
      conventions.push("零语气词、低口语连接词、零 Emoji、高全角标点规范度");
    }
  } else if (!primaryIsZh && measurements?.en) {
    const e = measurements.en;
    if (e.contractionRate.mean < 0.05 && e.emojiPer1kWords.mean === 0) {
      formalScore += 1;
      conventions.push("极低缩写率与零 Emoji 的正式书面语域");
    }
  }

  const register: StyleRegister =
    overrideRegister !== "auto" ? overrideRegister : formalScore >= 2 ? "formal_doc" : "editorial";

  if (exemptTerms.length > 0) {
    conventions.push(`词条级豁免: ${exemptTerms.join("、")}`);
  }
  if (exemptRuleIds.length > 0) {
    conventions.push(`结构规则豁免: ${exemptRuleIds.join(", ")}`);
  }

  return {
    register,
    perspective,
    calibration: {
      exemptRuleIds,
      exemptTerms,
      allowedSelfReferences,
      detectedConventions: conventions,
    },
  };
}
