import type {
  Channel,
  CleaningRemovalStats,
  CorpusCleaningConfig,
  Lang,
  ProseRejectReason,
} from "../schema/index.js";
import {
  computeSimHash64,
  detectLang,
  extractCleanProse,
  hammingDistance64,
  measureTextUnits,
  ngramJaccard,
} from "../text/index.js";

export interface StripPlatformChromeResult {
  text: string;
  removedLines: number;
}

const ZH_PROMO_HEADING_RE =
  /^#{1,4}\s*(?:往期推荐|往期精选|课程推荐|课程介绍|好物推荐|特别优惠|推广|广告|商务合作|加入社群|知识星球|联系我们|关于作者|关注我们|交流群|福利领取)/;
const EN_PROMO_HEADING_RE =
  /^#{1,4}\s*(?:sponsored(?:\s+by)?|advertisement|partner\s+content|about\s+the\s+author|upgrade\s+to\s+paid|subscribe|more\s+from|upcoming\s+cohort|recommended\s+courses?)/i;

const ZH_PROMO_SIGNAL_RES: RegExp[] = [
  /(?:扫码|长按.*二维码|识别二维码|微信扫一扫)/,
  /(?:课程|训练营|公开课|私教|专栏课|小报童|知识星球|付费社群|会员群)/,
  /(?:限时优惠|早鸟价|优惠券|优惠码|立减|折扣|免费领取|原价.*现价)/,
  /(?:回复关键词|点击下方|阅读原文|添加微信|加微信号|vx[：:]|微信[：:]|私信领|立即报名|立即购买)/i,
  /(?:商务合作|投放|广告合作|推广链接|返佣)/,
];

const EN_PROMO_SIGNAL_RES: RegExp[] = [
  /\b(?:upgrade to paid|become a paid subscriber|paid subscription|subscribe now|sign up for our newsletter)\b/i,
  /\b(?:sponsored by|this issue is brought to you by|in partnership with|partner spotlight)\b/i,
  /\b(?:promo code|discount code|coupon|special offer|early bird|enroll now|join our cohort|check out our course)\b/i,
  /\b(?:affiliate link|commission|refer a friend|follow us on)\b/i,
  /https?:\/\/\S+|\[[^\]]+\]\(https?:\/\/[^)]+\)/i,
];

const BOILERPLATE_CUE_RE =
  /(?:https?:\/\/\S+|@\w{2,}|扫码|二维码|关注|订阅|公众号|阅读原文|往期|课程|训练营|星球|社群|赞助|版权|转载|免责声明|vx[：:]|微信|subscribe|paid|sponsor|upgrade|copyright|unsubscribe|newsletter|share\s+this|promo|discount|cohort|©)/i;

const GUEST_REPOST_HEADER_RE =
  /^(?:以下文章来源于|转载自|本文经授权转载自|Guest\s+post\s+by|Originally\s+published\s+by|Reposted\s+from|嘉宾(?:分享|口述|访谈)[：:]?)/im;

const SPEAKER_LINE_RE =
  /^\s*(?:[-*•]\s*)?([\p{Script=Han}]{1,8}|[A-Z][A-Za-z .'-]{0,20}|Q|A)\s*[：:]\s*(\S[\s\S]*)$/u;

const NON_SPEAKER_LABEL_RE =
  /^(?:注意|提示|总结|结论|注|附|说明|步骤|要点|背景|原因|结果|方案|参考|示例|例如|问题|答案|核心|重点|方法|策略|目标|现状|风险|建议|原则|特点|优势|缺点|局限|Note|Tip|Warning|Summary|Conclusion|Example|Step\s*\d*|TL;DR|PS|Update|Edit|Input|Output|Status|Result|Reason)$/i;

const NEWS_HEADING_RE =
  /^(?:#{1,4}\s*)?(?:(?:今日|本周|每日|每周|最新|早报|晚报)\s*)?(?:AI\s*)?(?:资讯|快讯|新闻|动态|速览|简报|热点){1,2}(?:汇编|汇总|速递|精选)?$|^#{1,4}\s*(?:News\s+Roundup|Weekly\s+Links|Quick\s+Links|Daily\s+Digest|In\s+the\s+News|What\s+We're\s+Reading)/i;

const FIRST_PERSON_MARKER_RE = /(?:我|我们|咱|笔者|\bI\b|\bwe\b|\bmy\b|\bour\b)/;

/**
 * Strip common scraped metadata, pagination marks, nav boilerplate, and platform chrome lines
 * symmetrically usable during both ingestion (`cleanSingleDocument`) and Blind Lineup normalization.
 */
export function stripPlatformBoilerplateLines(
  text: string,
  lang?: Lang,
): StripPlatformChromeResult {
  const effectiveLang = lang ?? detectLang(text);
  let removedLines = 0;

  const lines = text.split("\n").filter((line) => {
    const t = line.trim();
    if (!t) return true;

    // Standalone English date lines ("16th November 2026", "Nov 16, 2026", "2026-11-16")
    if (
      /^(?:posted(?:\s+on)?\s+)?(?:\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?),?\s+\d{4}\.?$/i.test(
        t,
      ) ||
      /^(?:posted(?:\s+on)?\s+)?\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?Z?)?$/i.test(t)
    ) {
      removedLines += 1;
      return false;
    }

    // Standalone English scraped nav/share/subscribe or formal-doc PDF pagination boilerplate
    if (
      /^(?:subscribe(?:\s+now)?|share this post|read more|next post|previous post|comments|permalink|tags?:|page\s+\d+(?:\s+of\s+\d+)?|confidential|draft|table of contents)$/i.test(
        t,
      ) ||
      /^(?:[-—–]\s*\d+\s*[-—–]|\d+\s*\/\s*\d+)$/.test(t) ||
      /^\[\[_?TOC_?\]\]$/i.test(t)
    ) {
      removedLines += 1;
      return false;
    }

    if (effectiveLang === "zh") {
      if (
        /^(?:第\s*\d+\s*页(?:\s*[/共]\s*第?\s*\d+\s*页)?|机密|内部资料|仅供内部参考)$/.test(t) ||
        /^(?:发布于|发表于|写于|更新于|编辑于)?\s*\d{4}[年-]\d{1,2}[月-]\d{1,2}日?(?:\s+\d{1,2}:\d{2})?(?:\s*(?:发表于|发布于)\S+)?$/.test(
          t,
        ) ||
        (/^(?:发表于|发布于|收录于合集|以下文章来源于|转载自|来源[：:]|作者[：:]|编辑[：:]|原文作者[：:]|原创\s+\S+)/.test(
          t,
        ) &&
          t.length <= 45) ||
        /^(?:原创|点击蓝字关注.*|阅读原文|喜欢作者|赞赏|在看|转发|分享|收藏|往期推荐|往期精选|关注公众号.*|关注并星标.*|设为星标.*|长按(?:识别)?二维码.*|扫码关注.*|谢邀[。.]?|以上[。.]?|禁止转载.*|\[?图片\]?|End\.?|—\s*END\s*—|完)$/i.test(
          t,
        )
      ) {
        removedLines += 1;
        return false;
      }
    }

    return true;
  });

  return {
    text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    removedLines,
  };
}

function stripXChannelNoise(raw: string): {
  text: string;
  removedLines: number;
  rejectedReason?: ProseRejectReason;
} {
  let text = raw.replace(/\r\n/g, "\n").trim();
  let removedLines = 0;

  // Reject pure retweet posts immediately
  if (/^RT\s+@\w+/i.test(text)) {
    return { text: "", removedLines: 1, rejectedReason: "retweet" };
  }

  // Strip leading reply handle chains ("@alice @bob Hello")
  const beforeReply = text;
  text = text.replace(/^(?:@[A-Za-z0-9_]{1,30}\s+)+/gm, "");
  if (text !== beforeReply) removedLines += 1;

  // Strip thread numbering markers at start or end ("1/8 ", "(2/10) ", "🧵", "👇")
  const beforeThread = text;
  text = text
    .replace(/^\s*(?:\(\d+\/\d+\)|\d+\/\d+)\s+/gm, "")
    .replace(/(?:🧵|👇)+\s*$/gm, "");
  if (text !== beforeThread) removedLines += 1;

  // Strip bare URLs (e.g. https://t.co/xyz)
  const beforeUrls = text;
  text = text.replace(/https?:\/\/\S+/gi, "");
  if (text !== beforeUrls) removedLines += 1;

  // Collapse leftover whitespace lines
  const cleaned = text
    .split("\n")
    .map((l) => l.replace(/[ \t]{2,}/g, " ").trim())
    .filter(Boolean)
    .join("\n\n")
    .trim();

  return { text: cleaned, removedLines };
}

function stripXiaohongshuTagWall(text: string): { text: string; removedLines: number } {
  const lines = text.split("\n");
  let removedLines = 0;

  // Trim trailing decorative dividers & hashtag walls
  while (lines.length > 0) {
    const last = (lines[lines.length - 1] ?? "").trim();
    if (!last) {
      lines.pop();
      continue;
    }
    const tags = last.match(/#[^\s#]+/g) ?? [];
    const nonTagText = last.replace(/#[^\s#]+/g, "").trim();
    const isTagWall = tags.length >= 3 && nonTagText.length <= tags.length * 2;
    const isDivider = /^[-=*_~—–✨🌟🔥💡👇📌\s]{3,}$/.test(last);
    if (isTagWall || isDivider) {
      lines.pop();
      removedLines += 1;
    } else {
      break;
    }
  }

  return { text: lines.join("\n").trim(), removedLines };
}

function countPromoSignals(block: string, lang: Lang): number {
  const res = lang === "zh" ? ZH_PROMO_SIGNAL_RES : EN_PROMO_SIGNAL_RES;
  let score = 0;
  for (const re of res) {
    if (re.test(block)) score += 1;
  }
  return score;
}

function filterPromoTailBlocks(
  paragraphs: string[],
  lang: Lang,
  strict: boolean,
): { paragraphs: string[]; removedCount: number } {
  if (paragraphs.length < 2) return { paragraphs, removedCount: 0 };

  const totalChars = paragraphs.reduce((acc, p) => acc + p.length, 0);
  let cumulative = 0;
  const startChars = paragraphs.map((p) => {
    const pos = cumulative;
    cumulative += p.length;
    return pos;
  });

  // Check explicit promo section heading in trailing half (or any section >= 1 on 2-3 para posts)
  for (let i = 1; i < paragraphs.length; i++) {
    const p = paragraphs[i]!;
    const relPos = (startChars[i] ?? 0) / Math.max(totalChars, 1);
    if (paragraphs.length >= 4 && relPos < 0.45) continue;
    const firstLine = p.split("\n")[0]?.trim() ?? "";
    if (ZH_PROMO_HEADING_RE.test(firstLine) || EN_PROMO_HEADING_RE.test(firstLine)) {
      return {
        paragraphs: paragraphs.slice(0, i),
        removedCount: paragraphs.length - i,
      };
    }
  }

  // Otherwise inspect the trailing 1-3 blocks (preserving at least paragraph 0)
  // so a short P.S./comment prompt after a promo block does not shield the promo block.
  const threshold = strict ? 1 : 2;
  const tailWindowStart = Math.max(1, paragraphs.length - 3);
  const removeIndices = new Set<number>();
  for (let idx = tailWindowStart; idx < paragraphs.length; idx++) {
    const relPos = (startChars[idx] ?? 0) / Math.max(totalChars, 1);
    if (paragraphs.length >= 4 && relPos < 0.45) continue;
    const tail = paragraphs[idx]!;
    const pLang = detectLang(tail, lang);
    const sigCount = countPromoSignals(tail, pLang);
    if (sigCount >= threshold) {
      removeIndices.add(idx);
    }
  }

  if (removeIndices.size === 0) {
    return { paragraphs: [...paragraphs], removedCount: 0 };
  }

  const kept = paragraphs.filter((_, idx) => !removeIndices.has(idx));
  return { paragraphs: kept, removedCount: removeIndices.size };
}

function matchesAuthorSpeaker(speaker: string, authorNames: string[]): boolean {
  const normSpeaker = speaker.trim().toLowerCase();
  if (!normSpeaker) return false;
  if (normSpeaker === "q" && authorNames.some((a) => a.toLowerCase() === "q")) return true;
  for (const name of authorNames) {
    const n = name.trim().toLowerCase();
    if (!n) continue;
    if (normSpeaker === n || (n.length >= 2 && normSpeaker.includes(n))) return true;
  }
  return false;
}

function filterGuestQuotesAndInterviews(
  paragraphs: string[],
  lang: Lang,
  authorNames: string[],
  strict: boolean,
): {
  paragraphs: string[];
  removedCount: number;
  rejectedReason?: ProseRejectReason;
} {
  // 1. Detect multi-turn interview/dialogue transcripts
  let speakerTurns = 0;
  const speakerParsed: Array<{ idx: number; speaker?: string; utterance?: string }> = [];
  const distinctSpeakers = new Set<string>();

  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i]!;
    const m = p.match(SPEAKER_LINE_RE);
    if (m && m[1] && !NON_SPEAKER_LABEL_RE.test(m[1].trim())) {
      const spk = m[1].trim();
      speakerTurns += 1;
      distinctSpeakers.add(spk);
      speakerParsed.push({ idx: i, speaker: spk, utterance: m[2]?.trim() ?? "" });
    } else {
      speakerParsed.push({ idx: i });
    }
  }

  if (speakerTurns >= 3 && distinctSpeakers.size >= 2) {
    const authorTurns = speakerParsed.filter(
      (s) => s.speaker && matchesAuthorSpeaker(s.speaker, authorNames),
    );
    if (authorTurns.length === 0) {
      return {
        paragraphs: [],
        removedCount: paragraphs.length,
        rejectedReason: "guest-or-interview",
      };
    }
    const keptAuthorParas = authorTurns
      .map((s) => s.utterance ?? "")
      .filter((u) => u.length > 0);
    return {
      paragraphs: keptAuthorParas,
      removedCount: paragraphs.length - keptAuthorParas.length,
    };
  }

  // 2. Strip long non-blockquote direct quotes ("..." / “...” / 「...」) & intro-prefixed verbatim guest quotes
  const quoteShareThreshold = strict ? 0.55 : 0.65;
  const minUnits = lang === "zh" ? 80 : 40;
  const kept: string[] = [];
  let removedCount = 0;

  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i]!;
    const prev = i > 0 ? paragraphs[i - 1]! : "";
    const prevIntroducesQuote =
      /(?:原话如下|原文如下|全文如下|以下为.{1,15}原话|Full quote below|Here is what .{1,30} wrote)/i.test(
        prev,
      );

    const quotedSpans = p.match(/(?:“[^”]{10,}”|「[^」]{10,}」|"[^"]{20,}")/g) ?? [];
    const quotedChars = quotedSpans.reduce((acc, s) => acc + s.length, 0);
    const quoteRatio = p.length === 0 ? 0 : quotedChars / p.length;

    const u = measureTextUnits(p);
    const size = lang === "zh" ? u.zhEquivalentUnits : u.latinWords;

    const isGuestSpeech =
      (quoteRatio >= quoteShareThreshold && size >= minUnits) ||
      (prevIntroducesQuote && quoteRatio >= 0.45 && size >= 40);

    if (isGuestSpeech) {
      removedCount += 1;
    } else {
      kept.push(p);
    }
  }

  return { paragraphs: kept, removedCount };
}

function isNewsRoundupBlock(block: string): boolean {
  const lines = block
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;

  // Case A: Explicit news roundup section header followed by list without first-person voice
  if (NEWS_HEADING_RE.test(lines[0]!) && !FIRST_PERSON_MARKER_RE.test(block)) {
    const listLines = lines.slice(1).filter((l) => /^(?:[-*•+]|\d+[.)])\s+/.test(l));
    if (listLines.length >= 2) return true;
  }

  // Case B: High-density link-dump / news bulletin list (>= 4 bullets, >= 60% links/bullet headers, short items, 0 first-person)
  const bulletLines = lines.filter((l) => /^(?:[-*•+]|\d+[.)])\s+/.test(l));
  if (bulletLines.length < 4 || bulletLines.length / lines.length < 0.7) {
    return false;
  }
  if (FIRST_PERSON_MARKER_RE.test(block)) {
    return false;
  }

  let linkOrHeadlineCount = 0;
  let totalItemUnits = 0;
  for (const item of bulletLines) {
    const hasLinkOrHeadline =
      /https?:\/\/\S+|\[[^\]]+\]\([^)]+\)|【(?:快讯|新闻|动态|资讯|热点|早报)】/.test(item);
    if (hasLinkOrHeadline) linkOrHeadlineCount += 1;
    const itemLang = detectLang(item);
    const m = measureTextUnits(item);
    totalItemUnits += itemLang === "zh" ? m.zhEquivalentUnits : m.latinWords;
  }

  const avgItemUnits = totalItemUnits / bulletLines.length;
  const linkRatio = linkOrHeadlineCount / bulletLines.length;
  return linkRatio >= 0.6 && avgItemUnits <= 75;
}

function filterNewsRoundups(paragraphs: string[]): {
  paragraphs: string[];
  removedCount: number;
} {
  const kept: string[] = [];
  let removedCount = 0;

  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i]!;
    const trimmed = p.trim();

    // Check standalone roundup heading followed by a list paragraph
    if (NEWS_HEADING_RE.test(trimmed) && i + 1 < paragraphs.length) {
      const next = paragraphs[i + 1]!;
      const nextLines = next.split("\n").filter((l) => l.trim().length > 0);
      const nextBullets = nextLines.filter((l) => /^(?:[-*•+]|\d+[.)])\s+/.test(l.trim()));
      if (nextBullets.length >= 3 && !FIRST_PERSON_MARKER_RE.test(next)) {
        removedCount += 2;
        i += 1;
        continue;
      }
    }

    if (isNewsRoundupBlock(p)) {
      removedCount += 1;
    } else {
      kept.push(p);
    }
  }

  return { paragraphs: kept, removedCount };
}

export interface CleanSingleDocumentOptions {
  channel?: Channel;
  footerPatterns?: string[];
  cleaning?: CorpusCleaningConfig;
  authorName?: string;
}

export interface CleanSingleDocumentResult {
  cleanText: string;
  lang: Lang;
  rejectedReason?: ProseRejectReason;
  stats: CleaningRemovalStats;
}

/**
 * Corpus Cleaning 2.0 (Layers 1 + 3):
 * - Mode "off": preserves exact 1.0 extractCleanProse behavior.
 * - Mode "standard" | "strict": strips platform chrome, reposts/retweets, promo/course tails,
 *   unmarked long guest quotes/interviews, and pure news roundup lists while preserving link-blog commentary.
 */
export function cleanSingleDocument(
  rawText: string,
  options: CleanSingleDocumentOptions = {},
): CleanSingleDocumentResult {
  const mode = options.cleaning?.mode ?? "standard";
  const charsBefore = rawText.length;

  if (mode === "off") {
    const preserveFormal = options.channel === "doc";
    const cleanText = extractCleanProse(rawText, options.footerPatterns ?? [], {
      preserveBlockquotes: preserveFormal,
      preserveTables: preserveFormal,
    });
    return {
      cleanText,
      lang: detectLang(cleanText),
      stats: {
        platformChromeLines: 0,
        promoTailBlocks: 0,
        crossDocBoilerplateBlocks: 0,
        guestQuoteBlocks: 0,
        newsRoundupBlocks: 0,
        charsBefore,
        charsAfter: cleanText.length,
      },
    };
  }

  const strict = mode === "strict";
  const stripPlatformChrome = options.cleaning?.stripPlatformChrome ?? true;
  const stripPromoTails = options.cleaning?.stripPromoTails ?? true;
  const stripGuestQuotes = options.cleaning?.stripGuestQuotes ?? true;
  const stripNewsRoundups = options.cleaning?.stripNewsRoundups ?? true;

  let working = rawText.replace(/\r\n/g, "\n");
  let platformChromeLines = 0;

  // Reject explicit reposts on non-doc editorial channels before stripping headers
  if (stripGuestQuotes && options.channel !== "doc" && GUEST_REPOST_HEADER_RE.test(working)) {
    const headerMatch = working.match(GUEST_REPOST_HEADER_RE);
    const headerPos = headerMatch?.index ?? -1;
    if (headerPos >= 0 && headerPos < 250) {
      return {
        cleanText: "",
        lang: detectLang(working),
        rejectedReason: "guest-or-interview",
        stats: {
          platformChromeLines: 0,
          promoTailBlocks: 0,
          crossDocBoilerplateBlocks: 0,
          guestQuoteBlocks: 1,
          newsRoundupBlocks: 0,
          charsBefore,
          charsAfter: 0,
        },
      };
    }
  }

  if (stripPlatformChrome) {
    // Strip GitHub README shields/badges and [TOC] before markdown link unwrapping
    working = working.replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "");

    if (options.channel === "x") {
      const xRes = stripXChannelNoise(working);
      platformChromeLines += xRes.removedLines;
      if (xRes.rejectedReason) {
        return {
          cleanText: "",
          lang: detectLang(rawText),
          rejectedReason: xRes.rejectedReason,
          stats: {
            platformChromeLines,
            promoTailBlocks: 0,
            crossDocBoilerplateBlocks: 0,
            guestQuoteBlocks: 0,
            newsRoundupBlocks: 0,
            charsBefore,
            charsAfter: 0,
          },
        };
      }
      working = xRes.text;
    }

    if (options.channel === "xiaohongshu") {
      const xhsRes = stripXiaohongshuTagWall(working);
      platformChromeLines += xhsRes.removedLines;
      working = xhsRes.text;
    }
  }

  const preserveFormal = options.channel === "doc";
  let promoTailBlocks = 0;
  let guestQuoteBlocks = 0;
  let newsRoundupBlocks = 0;

  // Run news-roundup detection BEFORE extractCleanProse unwraps Markdown link URLs
  if (!preserveFormal && stripNewsRoundups && working.trim().length > 0) {
    const rawParas = working
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const newsRes = filterNewsRoundups(rawParas);
    newsRoundupBlocks += newsRes.removedCount;
    if (newsRes.paragraphs.length === 0 && newsRes.removedCount > 0) {
      return {
        cleanText: "",
        lang: detectLang(rawText),
        rejectedReason: "news-roundup",
        stats: {
          platformChromeLines,
          promoTailBlocks: 0,
          crossDocBoilerplateBlocks: 0,
          guestQuoteBlocks: 0,
          newsRoundupBlocks,
          charsBefore,
          charsAfter: 0,
        },
      };
    }
    working = newsRes.paragraphs.join("\n\n");
  }

  working = extractCleanProse(working, options.footerPatterns ?? [], {
    preserveBlockquotes: preserveFormal,
    preserveTables: preserveFormal,
  });

  if (stripPlatformChrome) {
    const lineRes = stripPlatformBoilerplateLines(working);
    working = lineRes.text;
    platformChromeLines += lineRes.removedLines;
  }

  const lang = detectLang(working);

  if (!preserveFormal && working.length > 0) {
    let paragraphs = working
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    if (stripPromoTails && paragraphs.length >= 2) {
      const promoRes = filterPromoTailBlocks(paragraphs, lang, strict);
      paragraphs = promoRes.paragraphs;
      promoTailBlocks += promoRes.removedCount;
    }

    if (stripGuestQuotes && paragraphs.length >= 1) {
      const authorNames = [
        ...(options.authorName ? [options.authorName] : []),
        ...(options.cleaning?.authorAliases ?? []),
      ];
      const guestRes = filterGuestQuotesAndInterviews(paragraphs, lang, authorNames, strict);
      guestQuoteBlocks += guestRes.removedCount;
      if (guestRes.rejectedReason) {
        return {
          cleanText: "",
          lang,
          rejectedReason: guestRes.rejectedReason,
          stats: {
            platformChromeLines,
            promoTailBlocks,
            crossDocBoilerplateBlocks: 0,
            guestQuoteBlocks,
            newsRoundupBlocks,
            charsBefore,
            charsAfter: 0,
          },
        };
      }
      paragraphs = guestRes.paragraphs;
    }

    working = paragraphs.join("\n\n").trim();
  }

  return {
    cleanText: working,
    lang,
    stats: {
      platformChromeLines,
      promoTailBlocks,
      crossDocBoilerplateBlocks: 0,
      guestQuoteBlocks,
      newsRoundupBlocks,
      charsBefore,
      charsAfter: working.length,
    },
  };
}

function normalizeBoilerplatePara(para: string): string {
  return para
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\d+(?:[.,:/-]\d+)*/g, "<num>")
    .replace(/[\s\p{P}\p{S}]+/gu, " ")
    .trim();
}

export interface CrossDocBoilerplateItem {
  id: string;
  cleanText: string;
  lang: Lang;
  channel?: Channel | null;
}

export interface CrossDocBoilerplateResult {
  cleanedById: Map<string, string>;
  removedCountById: Map<string, number>;
  totalRemovedBlocks: number;
}

interface EdgeCandidate {
  docId: string;
  paraIndex: number;
  position: "head" | "tail";
  rawPara: string;
  normText: string;
  lang: Lang;
  simhash: bigint;
}

/**
 * Layer 2: Automatically strip cross-document repeated head/tail boilerplate blocks
 * (e.g. recurring course promotions, newsletter subscribe boxes, copyright/CTA footers)
 * while safely protecting genuine short prose paragraphs.
 */
export function stripCrossDocumentBoilerplate(
  docs: CrossDocBoilerplateItem[],
): CrossDocBoilerplateResult {
  const cleanedById = new Map<string, string>();
  const removedCountById = new Map<string, number>();

  const nonDocItems = docs.filter((d) => d.channel !== "doc" && d.cleanText.trim().length > 0);
  if (nonDocItems.length < 5) {
    return { cleanedById, removedCountById, totalRemovedBlocks: 0 };
  }

  const docParagraphs = new Map<string, string[]>();
  const edgeCandidates: EdgeCandidate[] = [];

  for (const item of nonDocItems) {
    const paras = item.cleanText
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    docParagraphs.set(item.id, paras);
    if (paras.length < 2) continue;

    // Inspect up to first 2 head paragraphs and last 3 tail paragraphs
    const seenIdx = new Set<number>();
    const addCandidate = (idx: number, position: "head" | "tail") => {
      if (idx < 0 || idx >= paras.length || seenIdx.has(idx)) return;
      seenIdx.add(idx);
      const rawPara = paras[idx]!;
      const pLang = detectLang(rawPara, item.lang);
      const units = measureTextUnits(rawPara);
      const size = pLang === "zh" ? units.zhEquivalentUnits : units.latinWords;
      if (size < (pLang === "zh" ? 12 : 6)) return;
      const normText = normalizeBoilerplatePara(rawPara);
      if (!normText) return;
      edgeCandidates.push({
        docId: item.id,
        paraIndex: idx,
        position,
        rawPara,
        normText,
        lang: pLang,
        simhash: computeSimHash64(normText, pLang),
      });
    };

    addCandidate(0, "head");
    if (paras.length >= 4) addCandidate(1, "head");
    addCandidate(paras.length - 1, "tail");
    if (paras.length >= 3) addCandidate(paras.length - 2, "tail");
    if (paras.length >= 5) addCandidate(paras.length - 3, "tail");
  }

  // Cluster near-duplicate edge blocks by (position, lang)
  interface EdgeCluster {
    position: "head" | "tail";
    lang: Lang;
    repNorm: string;
    repSimhash: bigint;
    hasCue: boolean;
    members: EdgeCandidate[];
    docIds: Set<string>;
  }

  const clusters: EdgeCluster[] = [];
  for (const cand of edgeCandidates) {
    let matched: EdgeCluster | undefined;
    for (const cl of clusters) {
      if (cl.position !== cand.position || cl.lang !== cand.lang) continue;
      if (
        cl.repNorm === cand.normText ||
        (hammingDistance64(cl.repSimhash, cand.simhash) <= 5 &&
          ngramJaccard(cl.repNorm, cand.normText, cand.lang, 3) >= 0.65)
      ) {
        matched = cl;
        break;
      }
    }
    const cue = BOILERPLATE_CUE_RE.test(cand.rawPara);
    if (matched) {
      matched.members.push(cand);
      matched.docIds.add(cand.docId);
      if (cue) matched.hasCue = true;
    } else {
      clusters.push({
        position: cand.position,
        lang: cand.lang,
        repNorm: cand.normText,
        repSimhash: cand.simhash,
        hasCue: cue,
        members: [cand],
        docIds: new Set([cand.docId]),
      });
    }
  }

  const removalIndicesByDoc = new Map<string, Set<number>>();
  const docCount = nonDocItems.length;

  for (const cl of clusters) {
    const ratio = cl.docIds.size / docCount;
    // Require boilerplate cue at >=25% (>=3 docs), or strict >=40% (>=4 docs) when cue-less
    const qualifies = cl.hasCue
      ? cl.docIds.size >= 3 && ratio >= 0.25
      : cl.docIds.size >= 4 && ratio >= 0.4;
    if (!qualifies) continue;

    for (const m of cl.members) {
      const paras = docParagraphs.get(m.docId) ?? [];
      // Safety floor: if no explicit cue and doc has <= 2 paragraphs, protect real short closing prose
      if (!cl.hasCue && paras.length <= 2) continue;

      const remainingChars = paras.reduce(
        (acc, p, idx) => (idx === m.paraIndex ? acc : acc + p.length),
        0,
      );
      const origChars = paras.reduce((acc, p) => acc + p.length, 0);
      if (origChars === 0 || remainingChars / origChars < 0.4) continue;

      const set = removalIndicesByDoc.get(m.docId) ?? new Set<number>();
      set.add(m.paraIndex);
      removalIndicesByDoc.set(m.docId, set);
    }
  }

  let totalRemovedBlocks = 0;
  for (const [docId, removeSet] of removalIndicesByDoc.entries()) {
    if (removeSet.size === 0) continue;
    const paras = docParagraphs.get(docId) ?? [];
    const filtered = paras.filter((_, idx) => !removeSet.has(idx));
    if (filtered.length === 0) continue;
    const nextText = filtered.join("\n\n").trim();
    cleanedById.set(docId, nextText);
    removedCountById.set(docId, removeSet.size);
    totalRemovedBlocks += removeSet.size;
  }

  return { cleanedById, removedCountById, totalRemovedBlocks };
}

/**
 * Helper used by Layer 4 (`--llm-clean`) to shortlist only borderline/suspicious paragraphs
 * so normal prose never triggers unnecessary LLM calls.
 */
export function isSuspiciousTailOrQuoteParagraph(para: string, isTailRegion: boolean): boolean {
  if (isTailRegion && BOILERPLATE_CUE_RE.test(para)) return true;
  if (/^(?:以下为|转载自|Guest post|Originally published)/i.test(para.trim())) return true;
  const quotedChars = (para.match(/(?:“[^”]+”|「[^」]+」|"[^"]+")/g) ?? []).reduce(
    (acc, m) => acc + m.length,
    0,
  );
  return para.length >= 60 && quotedChars / para.length >= 0.4;
}
