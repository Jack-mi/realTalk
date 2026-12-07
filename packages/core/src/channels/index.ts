import twitterText from "twitter-text";
import type {
  Channel,
  ChannelSpec,
  FormattedChannelDraft,
  Lang,
  StyleProfile,
} from "../schema/index.js";
import { countGraphemes, detectLang, measureTextUnits, segmentSentences } from "../text/index.js";

export const CHANNEL_SPECS: Record<Channel, ChannelSpec> = {
  x: {
    channel: "x",
    allowMarkdown: false,
    maxBodyWeight: 280,
    splitThread: true,
    threadTargetRange: [220, 270],
    hashtagRange: [0, 2],
    systemNotes:
      "Plain text only (no Markdown syntax or bullet lists). Match the author's actual post length, opening cadence, and closing habits from the StyleProfile and exemplars rather than forcing a generic thread-hook template. Preserve exact model names, numbers, and links; limit hashtags to 0-2 (0 if the author rarely uses hashtags).",
  },
  newsletter: {
    channel: "newsletter",
    allowMarkdown: true,
    maxDigestChars: 100,
    recommendedRange: { min: 800, max: 2500, unit: "word" },
    splitThread: false,
    systemNotes:
      "Follow the author's StyleProfile structure, length distribution, and formatting habits. Never insert fabricated link placeholders like [source link] or (source-url). Only use headings, lists, or links if supported by the brief/profile and natural for this author. End the way the author actually ends — never append a synthetic summary or marketing CTA.",
  },
  xiaohongshu: {
    channel: "xiaohongshu",
    allowMarkdown: false,
    maxTitleChars: 20,
    maxBodyWeight: 1000,
    recommendedRange: { min: 300, max: 750, unit: "char" },
    splitThread: false,
    hashtagRange: [3, 6],
    systemNotes:
      "Plain text only (no Markdown syntax). Produce 3 punchy hook titles (<= 20 Unicode grapheme clusters each). Keep paragraphs ultra-short (1-3 sentences separated by blank lines), match author emoji baseline density, avoid AI card templates, and finish with 3-6 #topic tags.",
  },
  wechat: {
    channel: "wechat",
    allowMarkdown: true,
    maxTitleChars: 30,
    maxDigestChars: 120,
    recommendedRange: { min: 1500, max: 4500, unit: "char" },
    splitThread: false,
    maxBoldSentenceRate: 0.08,
    systemNotes:
      "Clean Markdown following the author's StyleProfile structure, paragraph rhythm, and length distribution. Never invent <!-- 图：... --> placeholders, fabricated links, or synthetic summary headings. Keep **bold** sentences <= 8% (or lower if the author rarely bolds). End the way the author actually ends — never append hollow elevation, generic rhetorical questions, or like/share CTAs.",
  },
  doc: {
    channel: "doc",
    allowMarkdown: true,
    splitThread: false,
    systemNotes:
      "Formal structured document (Markdown or plain structured sections). Match the author's real hierarchical numbering (e.g. 一、/（一）/1. or ##), citation style, statutory/financial terminology, perspective, and closing conventions from StyleProfile without forcing social-media hooks or arbitrary length caps.",
  },
};

export function getChannelSpec(channel: Channel): ChannelSpec {
  return CHANNEL_SPECS[channel];
}

/**
 * Strip Markdown syntax cleanly for plain-text channels (X, Xiaohongshu)
 * while preserving fenced/inline code contents as plain text.
 */
export function stripMarkdownToPlainText(markdown: string): string {
  let out = markdown.replace(/\r\n/g, "\n");
  // Remove HTML comments (e.g. <!-- 图：... -->)
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  // Unwrap code fences while keeping code text
  out = out.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, "$1");
  // Remove heading markers
  out = out.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  // Remove blockquote markers
  out = out.replace(/^\s{0,3}>\s?/gm, "");
  // Convert markdown links [label](url) -> label (url) or label if same
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) =>
    label.includes(url) ? label : `${label} ${url}`,
  );
  // Remove bold/italic/strikethrough/inline code markers
  out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
  out = out.replace(/__([^_]+)__/g, "$1");
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
  out = out.replace(/(?<!_)_([^_\n]+)_(?!_)/g, "$1");
  out = out.replace(/~~([^~]+)~~/g, "$1");
  out = out.replace(/`([^`\n]+)`/g, "$1");
  // Collapse excessive blank lines
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Normalize both AI drafts and held-out scraped excerpts into an identical plain-text
 * surface form before Blind Lineup evaluation so the judge evaluates voice/substance
 * rather than raw Markdown tokens or scraped page boilerplate.
 */
export function normalizeForLineup(text: string, lang?: Lang): string {
  const effectiveLang = lang ?? detectLang(text);
  let out = text.replace(/\r\n/g, "\n");
  // Normalize typographic curly quotes/apostrophes to straight ASCII so Unicode quote style never leaks
  out = out.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  // Convert markdown links [label](url) -> label (strip raw URL syntax symmetrically)
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  out = stripMarkdownToPlainText(out);
  // Normalize list markers (- / * / •) to plain sentences/lines without markdown list syntax
  out = out.replace(/^[ \t]*[-*•]\s+/gm, "");
  // Strip common scraped blog/feed/WeChat standalone metadata lines
  const lines = out.split("\n").filter((line) => {
    const t = line.trim();
    if (!t) return true;
    // Standalone English date lines like "16th November 2026", "Nov 16, 2026", "2026-11-16"
    if (
      /^(?:posted(?:\s+on)?\s+)?(?:\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?),?\s+\d{4}\.?$/i.test(
        t,
      )
    ) {
      return false;
    }
    if (/^(?:posted(?:\s+on)?\s+)?\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?Z?)?$/i.test(t)) {
      return false;
    }
    // Standalone scraped nav/share/subscribe or formal-doc PDF pagination boilerplate
    if (
      /^(?:subscribe|share this post|read more|next post|previous post|comments|permalink|tags?:|page\s+\d+(?:\s+of\s+\d+)?|confidential|draft)$/i.test(
        t,
      )
    ) {
      return false;
    }
    if (/^(?:[-—–]\s*\d+\s*[-—–]|\d+\s*\/\s*\d+)$/.test(t)) {
      return false;
    }
    if (effectiveLang === "zh") {
      if (
        /^(?:第\s*\d+\s*页(?:\s*[/共]\s*第?\s*\d+\s*页)?|机密|内部资料|仅供内部参考)$/.test(t)
      ) {
        return false;
      }
      // Chinese date/timestamp lines like "2026年12月7日", "2026年12月7日 20:00", "2026年12月7日 20:30 发表于北京"
      if (
        /^(?:发布于|发表于|写于|更新于)?\s*\d{4}年\d{1,2}月\d{1,2}日(?:\s+\d{1,2}:\d{2})?(?:\s*(?:发表于|发布于)\S+)?$/.test(
          t,
        )
      ) {
        return false;
      }
      if (/^(?:发表于|发布于|收录于合集|以下文章来源于|转载自|来源[：:]|作者[：:]|编辑[：:]|原创\s+\S+)/.test(t) && t.length <= 40) {
        return false;
      }
      // Common WeChat / Zhihu / Chinese blog footer boilerplate and image placeholders
      if (
        /^(?:原创|点击蓝字关注.*|阅读原文|喜欢作者|赞赏|在看|转发|分享|收藏|往期推荐|往期精选|关注公众号.*|长按(?:识别)?二维码.*|扫码关注.*|\[?图片\]?|End\.?|—\s*END\s*—|完)$/i.test(
          t,
        )
      ) {
        return false;
      }
    }
    return true;
  });
  return lines
    .join("\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function getTwitterWeightedLength(text: string): number {
  return twitterText.parseTweet(text).weightedLength;
}

/**
 * Split plain text into X tweets honoring `twitter-text` 280 weighted-char cap
 * and targeting 220-270 weighted chars per tweet.
 */
export function splitIntoTweets(plainText: string): {
  tweets: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const targetMax = 270;
  const hardMax = 280;

  if (getTwitterWeightedLength(plainText) <= hardMax) {
    return { tweets: [plainText.trim()], warnings };
  }

  const paragraphs = plainText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const tweets: string[] = [];
  let current = "";

  const pushCurrent = () => {
    if (current.trim()) {
      tweets.push(current.trim());
      current = "";
    }
  };

  for (const para of paragraphs) {
    const candidate = current ? `${current}\n\n${para}` : para;
    if (getTwitterWeightedLength(candidate) <= targetMax) {
      current = candidate;
      continue;
    }

    if (getTwitterWeightedLength(para) <= hardMax) {
      pushCurrent();
      current = para;
      continue;
    }

    // Paragraph exceeds 280; split at sentence boundaries
    pushCurrent();
    const lang = measureTextUnits(para).cjkShare >= 0.25 ? "zh" : "en";
    const sentences = segmentSentences(para, lang);
    for (const sent of sentences) {
      const sentWeight = getTwitterWeightedLength(sent);
      if (sentWeight > hardMax) {
        pushCurrent();
        warnings.push(
          `Single sentence exceeds X 280 weighted-char limit (${sentWeight}): "${sent.slice(0, 40)}..."`,
        );
        tweets.push(sent);
        continue;
      }

      const next = current ? `${current} ${sent}` : sent;
      if (getTwitterWeightedLength(next) <= targetMax) {
        current = next;
      } else {
        pushCurrent();
        current = sent;
      }
    }
  }

  pushCurrent();

  for (let i = 0; i < tweets.length; i++) {
    const w = getTwitterWeightedLength(tweets[i]!);
    if (w > hardMax) {
      warnings.push(`Tweet #${i + 1} exceeds 280 weighted chars (${w}).`);
    }
  }

  return { tweets, warnings };
}

export interface FormatChannelInput {
  channel: Channel;
  rawText: string;
  titleOptions?: string[];
  subtitleOrDigest?: string;
  profile?: StyleProfile;
}

export function formatForChannel(input: FormatChannelInput): FormattedChannelDraft {
  const spec = CHANNEL_SPECS[input.channel];
  const warnings: string[] = [];

  if (input.channel === "x") {
    const plain = stripMarkdownToPlainText(input.rawText);
    const split = splitIntoTweets(plain);
    warnings.push(...split.warnings);

    const hashMatches = plain.match(/#[\p{L}\p{N}_-]+/gu) ?? [];
    if (hashMatches.length > 2) {
      warnings.push(`X recommends 0-2 hashtags; found ${hashMatches.length}.`);
    }

    return {
      channel: "x",
      rawText: plain,
      tweets: split.tweets,
      warnings,
    };
  }

  if (input.channel === "xiaohongshu") {
    const plain = stripMarkdownToPlainText(input.rawText);
    const bodyGraphemes = countGraphemes(plain);
    if (spec.maxBodyWeight && bodyGraphemes > spec.maxBodyWeight) {
      warnings.push(`Xiaohongshu body exceeds ${spec.maxBodyWeight} graphemes (${bodyGraphemes}).`);
    }

    const titleOptions = (input.titleOptions ?? []).map((t) => t.trim()).filter(Boolean);
    for (const title of titleOptions) {
      const g = countGraphemes(title);
      if (spec.maxTitleChars && g > spec.maxTitleChars) {
        warnings.push(
          `Xiaohongshu title exceeds ${spec.maxTitleChars} graphemes (${g}): "${title}"`,
        );
      }
    }

    const hashMatches = plain.match(/#[\p{L}\p{N}_-]+/gu) ?? [];
    if (hashMatches.length < 3 || hashMatches.length > 6) {
      warnings.push(`Xiaohongshu recommends 3-6 #hashtags; found ${hashMatches.length}.`);
    }

    return {
      channel: "xiaohongshu",
      rawText: plain,
      titleOptions: titleOptions.length > 0 ? titleOptions : undefined,
      warnings,
    };
  }

  if (input.channel === "wechat") {
    const cleaned = input.rawText.replace(/\r\n/g, "\n").trim();
    const lines = cleaned.split("\n").filter((l) => l.trim().length > 0);
    const normalizedForBoldCount = cleaned.replace(/([。！？.!?]+)\*\*/g, "**$1");
    const sentences = segmentSentences(normalizedForBoldCount, "zh");
    const boldSentences = sentences.filter((s) => /\*\*[^*]+\*\*/.test(s)).length;
    const boldRate = sentences.length > 0 ? boldSentences / sentences.length : 0;

    if (spec.maxBoldSentenceRate && boldRate > spec.maxBoldSentenceRate) {
      warnings.push(
        `WeChat bold sentence rate ${(boldRate * 100).toFixed(1)}% exceeds ${spec.maxBoldSentenceRate * 100}% (${boldSentences}/${sentences.length}).`,
      );
    }

    const titleOptions = (input.titleOptions ?? []).map((t) => t.trim()).filter(Boolean);
    for (const title of titleOptions) {
      if (spec.maxTitleChars && countGraphemes(title) > spec.maxTitleChars) {
        warnings.push(`WeChat title exceeds ${spec.maxTitleChars} chars: "${title}"`);
      }
    }

    if (
      input.subtitleOrDigest &&
      spec.maxDigestChars &&
      countGraphemes(input.subtitleOrDigest) > spec.maxDigestChars
    ) {
      warnings.push(`WeChat digest exceeds ${spec.maxDigestChars} chars.`);
    }

    if (lines.length === 0) {
      warnings.push("Empty WeChat draft.");
    }

    return {
      channel: "wechat",
      rawText: cleaned,
      titleOptions: titleOptions.length > 0 ? titleOptions : undefined,
      subtitleOrDigest: input.subtitleOrDigest,
      warnings,
    };
  }

  if (input.channel === "doc") {
    const cleaned = input.rawText.replace(/\r\n/g, "\n").trim();
    if (!cleaned) {
      warnings.push("Empty doc draft.");
    }
    return {
      channel: "doc",
      rawText: cleaned,
      titleOptions:
        input.titleOptions && input.titleOptions.length > 0 ? input.titleOptions : undefined,
      subtitleOrDigest: input.subtitleOrDigest,
      warnings,
    };
  }

  // newsletter
  const cleaned = input.rawText.replace(/\r\n/g, "\n").trim();
  const unitInfo = measureTextUnits(cleaned);
  if (unitInfo.cjkShare < 0.25 && spec.recommendedRange) {
    if (unitInfo.latinWords < spec.recommendedRange.min) {
      warnings.push(
        `Newsletter draft is shorter than recommended ${spec.recommendedRange.min} words (${unitInfo.latinWords}).`,
      );
    }
  }
  if (
    input.subtitleOrDigest &&
    spec.maxDigestChars &&
    countGraphemes(input.subtitleOrDigest) > spec.maxDigestChars
  ) {
    warnings.push(`Newsletter subtitle exceeds ${spec.maxDigestChars} chars.`);
  }

  return {
    channel: "newsletter",
    rawText: cleaned,
    titleOptions:
      input.titleOptions && input.titleOptions.length > 0 ? input.titleOptions : undefined,
    subtitleOrDigest: input.subtitleOrDigest,
    warnings,
  };
}
