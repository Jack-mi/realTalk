import twitterText from "twitter-text";
import type { Channel, ChannelSpec, FormattedChannelDraft, StyleProfile } from "../schema/index.js";
import { countGraphemes, measureTextUnits, segmentSentences } from "../text/index.js";

export const CHANNEL_SPECS: Record<Channel, ChannelSpec> = {
  x: {
    channel: "x",
    allowMarkdown: false,
    maxBodyWeight: 280,
    splitThread: true,
    threadTargetRange: [220, 270],
    hashtagRange: [0, 2],
    systemNotes:
      "Open with a sharp thesis, counter-intuitive metric, or pointed question. Strip all Markdown. Keep each tweet self-contained and retweetable within 220-270 twitter-text weighted chars (max 280). Preserve exact model names and benchmark numbers; limit hashtags to 0-2.",
  },
  newsletter: {
    channel: "newsletter",
    allowMarkdown: true,
    maxDigestChars: 100,
    recommendedRange: { min: 800, max: 2500, unit: "word" },
    splitThread: false,
    systemNotes:
      "Standard Markdown. Start with a concrete incident or personal experiment rather than an encyclopedia definition. Use ## subheadings to advance the argument, include inline source placeholders where appropriate, and end with the author’s natural CTA.",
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
      "Clean standard Markdown compatible with md2wechat. Enter the core tension or benchmark result within 3-5 sentences. Use ## headings for scannability, mark image slots as <!-- 图：... -->, cap **bold** sentences at <= 8% of total sentences, and end with a thoughtful question without begging for likes/shares.",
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
      rawText: split.tweets.join("\n\n"),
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
