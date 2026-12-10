import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { basename, extname, join } from "node:path";
import { Readability } from "@mozilla/readability";
import {
  type Channel,
  type CleaningRemovalStats,
  cleanSingleDocument,
  type CorpusCleanMode,
  type CorpusCleaningConfig,
  computeSimHash64,
  detectLang,
  evaluateProseGate,
  hammingDistance64,
  type IngestReport,
  isHeldOutCluster,
  isSuspiciousTailOrQuoteParagraph,
  type Lang,
  type LlmClient,
  measureTextUnits,
  ngramJaccard,
  type ProseRejectReason,
  RealTalkError,
  type SampleSource,
  segmentSentences,
  sha256,
  stripCrossDocumentBoilerplate,
  tokenizeForFts,
} from "@realtalk/core";
import { parseHTML } from "linkedom";
import mammoth from "mammoth";
import Parser from "rss-parser";
import { extractText as extractPdfText } from "unpdf";
import { z } from "zod";
import type { RealTalkStore } from "../store/index.js";

const MAX_FETCH_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const SUPPORTED_FILE_EXTS = new Set([".md", ".txt", ".html", ".htm", ".docx", ".pdf"]);

export function isPrivateOrReservedIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  const v4Mapped = lower.startsWith("::ffff:") ? lower.slice(7) : lower;

  if (isIP(v4Mapped) === 4) {
    const parts = v4Mapped.split(".").map((p) => Number.parseInt(p, 10));
    const [a, b] = parts;
    if (a === undefined || b === undefined) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  if (isIP(lower) === 6) {
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (
      lower.startsWith("fe80") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb")
    ) {
      return true;
    }
    return false;
  }

  return true;
}

export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RealTalkError("SSRF_BLOCKED", `Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RealTalkError("SSRF_BLOCKED", `Blocked non-HTTP(S) protocol: ${parsed.protocol}`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new RealTalkError("SSRF_BLOCKED", `Blocked private/local hostname: ${host}`);
  }

  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new RealTalkError("SSRF_BLOCKED", `Blocked private/reserved IP: ${host}`);
    }
    return parsed;
  }

  let records: Array<{ address: string }>;
  try {
    records = await lookup(host, { all: true });
  } catch (error) {
    throw new RealTalkError(
      "SSRF_BLOCKED",
      `DNS lookup failed for ${host}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (records.length === 0) {
    throw new RealTalkError("SSRF_BLOCKED", `No DNS records resolved for ${host}`);
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new RealTalkError(
        "SSRF_BLOCKED",
        `Blocked hostname ${host} resolving to private IP ${rec.address}`,
      );
    }
  }

  return parsed;
}

export async function safeFetchText(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ url: URL; text: string; contentType: string }> {
  let currentUrl = await assertSafePublicUrl(rawUrl);
  const maxRedirects = 3;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetchImpl(currentUrl.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "realTalk-corpus-ingestor/0.1 (+https://github.com/Jack-mi/realTalk)",
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new RealTalkError(
          "SSRF_BLOCKED",
          `Redirect without Location header from ${currentUrl}`,
        );
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await assertSafePublicUrl(nextUrl.toString());
      continue;
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${currentUrl}`);
    }

    const contentLenHeader = response.headers.get("content-length");
    if (contentLenHeader && Number(contentLenHeader) > MAX_FETCH_BYTES) {
      throw new Error(`Response exceeded ${MAX_FETCH_BYTES} byte limit`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      return {
        url: currentUrl,
        text: await response.text(),
        contentType: response.headers.get("content-type") ?? "",
      };
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_FETCH_BYTES) {
          await reader.cancel();
          throw new Error(`Response body exceeded ${MAX_FETCH_BYTES} byte limit`);
        }
        chunks.push(value);
      }
    }

    const buf = Buffer.concat(chunks);
    return {
      url: currentUrl,
      text: buf.toString("utf8"),
      contentType: response.headers.get("content-type") ?? "",
    };
  }

  throw new RealTalkError("SSRF_BLOCKED", `Too many redirects fetching ${rawUrl}`);
}

export function extractFromHtml(
  html: string,
  urlStr = "https://example.com",
): {
  title?: string;
  text: string;
} {
  const { document } = parseHTML(html);
  try {
    Object.defineProperty(document, "documentURI", { value: urlStr, configurable: true });
  } catch {
    // Ignore if readonly
  }
  const reader = new Readability(
    document as unknown as ConstructorParameters<typeof Readability>[0],
  );
  const article = reader.parse();
  if (article?.textContent && article.textContent.trim().length > 0) {
    return {
      title: article.title ?? undefined,
      text: article.textContent.trim(),
    };
  }
  const bodyText = document.body?.textContent?.trim() ?? "";
  const titleText = document.title?.trim() || undefined;
  return { title: titleText, text: bodyText };
}

/**
 * Split a document's clean prose into paragraph-aligned chunks:
 * - zh target: 150-600 equivalent units
 * - en target: 100-400 words
 * Never merges across document boundaries.
 */
export function chunkCleanProse(
  cleanText: string,
  docLang: Lang,
): Array<{
  text: string;
  lang: Lang;
  segTokens: string;
}> {
  const rawParas = cleanText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const maxLimit = docLang === "zh" ? 600 : 400;
  const minLimit = docLang === "zh" ? 150 : 100;
  const measureSize = (t: string, l: Lang) =>
    l === "zh" ? measureTextUnits(t).zhEquivalentUnits : measureTextUnits(t).latinWords;

  const normalizedUnits: string[] = [];
  for (const para of rawParas) {
    const pLang = detectLang(para, docLang);
    const pMax = pLang === "zh" ? 600 : 400;
    if (measureSize(para, pLang) <= pMax) {
      normalizedUnits.push(para);
      continue;
    }

    const sents = segmentSentences(para, pLang);
    let buf = "";
    for (const s of sents) {
      const candidate = buf ? (pLang === "zh" ? `${buf}${s}` : `${buf} ${s}`) : s;
      if (measureSize(candidate, pLang) <= pMax) {
        buf = candidate;
      } else {
        if (buf) normalizedUnits.push(buf);
        buf = s;
      }
    }
    if (buf) normalizedUnits.push(buf);
  }

const FORMAL_HEADING_RE =
  /^(?:[一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|第[一二三四五六七八九十\d]+[章节部分]|#{1,3}\s+\S)/;

  const chunks: string[] = [];
  let current = "";
  for (const unit of normalizedUnits) {
    if (!current) {
      current = unit;
      continue;
    }
    const candidate = `${current}\n\n${unit}`;
    const curSize = measureSize(current, docLang);
    const candSize = measureSize(candidate, docLang);
    const startsNewSection = FORMAL_HEADING_RE.test(unit.trim()) && curSize >= 40;
    if (curSize < minLimit && candSize <= maxLimit && !startsNewSection) {
      current = candidate;
    } else {
      chunks.push(current);
      current = unit;
    }
  }
  if (current) chunks.push(current);

  if (chunks.length === 0 && cleanText.trim()) {
    chunks.push(cleanText.trim());
  }

  return chunks.map((text) => {
    const chunkLang = detectLang(text, docLang);
    return {
      text,
      lang: chunkLang,
      segTokens: tokenizeForFts(text, chunkLang),
    };
  });
}

function collectFilesRecursive(targetPath: string): string[] {
  const stat = statSync(targetPath);
  if (stat.isFile()) {
    const ext = extname(targetPath).toLowerCase();
    return SUPPORTED_FILE_EXTS.has(ext) ? [targetPath] : [];
  }
  if (!stat.isDirectory()) return [];

  const out: string[] = [];
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (SUPPORTED_FILE_EXTS.has(ext)) {
        out.push(full);
      }
    }
  }
  return out.sort();
}

function extractLocUrlsFromXml(xml: string): string[] {
  const urls: string[] = [];
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    if (match[1]) urls.push(match[1].trim());
  }
  return urls;
}

async function discoverSiteUrls(
  rootUrl: URL,
  limit: number,
  fetchImpl: typeof fetch,
): Promise<string[]> {
  const origin = rootUrl.origin;
  const discovered: string[] = [];
  const seen = new Set<string>();

  const pushUrl = (u: string) => {
    try {
      const parsed = new URL(u, origin);
      if (parsed.origin !== origin) return;
      if (!["http:", "https:"].includes(parsed.protocol)) return;
      const clean = `${parsed.origin}${parsed.pathname}${parsed.search}`;
      if (seen.has(clean)) return;
      seen.add(clean);
      discovered.push(clean);
    } catch {
      // Ignore malformed link
    }
  };

  // 1. Try /sitemap.xml
  const sitemapUrl = `${origin}/sitemap.xml`;
  try {
    const sm = await safeFetchText(sitemapUrl, fetchImpl);
    const locs = extractLocUrlsFromXml(sm.text);
    const subSitemaps = locs.filter((u) => u.endsWith(".xml"));
    for (const loc of locs) {
      if (!loc.endsWith(".xml")) pushUrl(loc);
      if (discovered.length >= limit) break;
    }
    for (const sub of subSitemaps.slice(0, 5)) {
      if (discovered.length >= limit) break;
      try {
        const subRes = await safeFetchText(sub, fetchImpl);
        for (const loc of extractLocUrlsFromXml(subRes.text)) {
          if (!loc.endsWith(".xml")) pushUrl(loc);
          if (discovered.length >= limit) break;
        }
      } catch {
        // Skip unreadable sub-sitemap
      }
    }
  } catch {
    // Fallback to crawling links from rootUrl
  }

  // 2. Fallback: extract same-origin <a href="..."> from start page
  if (discovered.length === 0) {
    const page = await safeFetchText(rootUrl.toString(), fetchImpl);
    const { document } = parseHTML(page.text);
    const anchors = document.querySelectorAll("a[href]");
    for (const a of anchors) {
      const href = a.getAttribute("href");
      if (!href || href.startsWith("#") || href.startsWith("mailto:")) continue;
      pushUrl(href);
      if (discovered.length >= limit) break;
    }
    if (discovered.length === 0) {
      pushUrl(rootUrl.toString());
    }
  }

  return discovered.slice(0, limit);
}

export interface IngestCandidate {
  sourceType: "file" | "text" | "url" | "rss" | "site";
  sourceRef: string;
  sourceLabel: string;
  title?: string;
  rawText: string;
  channel?: Channel;
}

export interface IngestOptions {
  footerPatterns?: string[];
  cleaning?: CorpusCleaningConfig;
  llmClean?: boolean;
  llm?: LlmClient;
  dryRun?: boolean;
  minChars?: number;
  fetchImpl?: typeof fetch;
}

const LlmCleanDecisionSchema = z.object({
  decisions: z
    .array(
      z.object({
        index: z.number().int(),
        action: z.enum(["keep", "strip_ad", "strip_guest_quote", "strip_news_digest"]),
      }),
    )
    .default([]),
});

async function runLlmSemanticScrub(params: {
  llm: LlmClient;
  text: string;
  lang: Lang;
  authorName?: string;
}): Promise<{
  text: string;
  promoRemoved: number;
  guestRemoved: number;
  newsRemoved: number;
}> {
  const paras = params.text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length < 2) {
    return { text: params.text, promoRemoved: 0, guestRemoved: 0, newsRemoved: 0 };
  }

  const tailStart = Math.max(0, paras.length - 3);
  const flaggedIndices: number[] = [];
  for (let i = 0; i < paras.length; i++) {
    if (isSuspiciousTailOrQuoteParagraph(paras[i]!, i >= tailStart)) {
      flaggedIndices.push(i);
    }
  }
  if (flaggedIndices.length === 0) {
    return { text: params.text, promoRemoved: 0, guestRemoved: 0, newsRemoved: 0 };
  }

  const shortlisted = flaggedIndices.slice(0, 5);
  const candidatesText = shortlisted
    .map((idx) => `[Paragraph ${idx}]\n${paras[idx]!.slice(0, 600)}`)
    .join("\n\n");

  const res = await params.llm.generateObject({
    role: "fast",
    system:
      params.lang === "zh"
        ? `你是语料清洗审核员（corpus noise classifier）。针对作者「${params.authorName ?? "目标作者"}」的待清洗段落，判断每个段落是否属于应剔除噪声：strip_ad（广告软文/课程推广/付费订阅/扫码引流尾注）、strip_guest_quote（大段别人或嘉宾原话、转载引述）、strip_news_digest（纯新闻资讯汇编无个人评论），否则返回 keep。绝不修改正文文字，只做分类决策。返回 JSON：{ decisions: [{ index, action }] }。`
        : `You are a corpus noise classifier for author "${params.authorName ?? "target author"}". Classify each shortlisted paragraph as "keep", "strip_ad" (promos, courses, paid subscription CTAs, sponsor blurbs), "strip_guest_quote" (long verbatim third-party/guest speech), or "strip_news_digest" (pure un-commented news link roundup). Return JSON: { decisions: [{ index, action }] }.`,
    prompt: candidatesText,
    schema: LlmCleanDecisionSchema,
    temperature: 0.1,
  });

  const dropMap = new Map<number, "strip_ad" | "strip_guest_quote" | "strip_news_digest">();
  for (const d of res.data.decisions) {
    if (d.action !== "keep" && shortlisted.includes(d.index)) {
      dropMap.set(d.index, d.action);
    }
  }
  if (dropMap.size === 0 || dropMap.size >= paras.length) {
    return { text: params.text, promoRemoved: 0, guestRemoved: 0, newsRemoved: 0 };
  }

  let promoRemoved = 0;
  let guestRemoved = 0;
  let newsRemoved = 0;
  const kept: string[] = [];
  for (let i = 0; i < paras.length; i++) {
    const act = dropMap.get(i);
    if (!act) {
      kept.push(paras[i]!);
    } else if (act === "strip_ad") {
      promoRemoved += 1;
    } else if (act === "strip_guest_quote") {
      guestRemoved += 1;
    } else {
      newsRemoved += 1;
    }
  }

  return {
    text: kept.join("\n\n").trim(),
    promoRemoved,
    guestRemoved,
    newsRemoved,
  };
}

function emptyCleaningStats(): CleaningRemovalStats {
  return {
    platformChromeLines: 0,
    promoTailBlocks: 0,
    crossDocBoilerplateBlocks: 0,
    guestQuoteBlocks: 0,
    newsRoundupBlocks: 0,
    charsBefore: 0,
    charsAfter: 0,
  };
}

function mergeCleaningStats(target: CleaningRemovalStats, delta: CleaningRemovalStats): void {
  target.platformChromeLines += delta.platformChromeLines;
  target.promoTailBlocks += delta.promoTailBlocks;
  target.crossDocBoilerplateBlocks += delta.crossDocBoilerplateBlocks;
  target.guestQuoteBlocks += delta.guestQuoteBlocks;
  target.newsRoundupBlocks += delta.newsRoundupBlocks;
  target.charsBefore += delta.charsBefore;
  target.charsAfter += delta.charsAfter;
}

export async function ingestSamples(
  store: RealTalkStore,
  styleId: string,
  sources: SampleSource[],
  options: IngestOptions = {},
): Promise<IngestReport> {
  const style = store.requireStyle(styleId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const cleanMode: CorpusCleanMode = options.cleaning?.mode ?? "standard";
  const stripCrossDoc =
    cleanMode !== "off" && (options.cleaning?.stripCrossDocBoilerplate ?? true);
  const cleaningSummary = emptyCleaningStats();

  const report: IngestReport = {
    styleId,
    added: 0,
    heldOutCount: 0,
    skippedDuplicates: 0,
    skippedUnreadable: 0,
    skippedReasons: {},
    cleaningSummary,
  };

  const candidates: IngestCandidate[] = [];

  for (const src of sources) {
    if (src.kind === "text") {
      candidates.push({
        sourceType: "text",
        sourceRef: `inline:${src.title ?? "untitled"}`,
        sourceLabel: src.title ? src.title : "inline-text",
        title: src.title,
        rawText: src.content,
        channel: src.channel,
      });
      continue;
    }

    if (src.kind === "file") {
      let files: string[];
      try {
        files = collectFilesRecursive(src.path);
      } catch {
        report.skippedUnreadable += 1;
        continue;
      }

      if (files.length === 0) {
        report.skippedUnreadable += 1;
        continue;
      }

      for (const filePath of files) {
        try {
          const ext = extname(filePath).toLowerCase();
          if (ext === ".docx") {
            const buffer = readFileSync(filePath);
            const result = await mammoth.extractRawText({ buffer });
            candidates.push({
              sourceType: "file",
              sourceRef: filePath,
              sourceLabel: basename(filePath),
              rawText: result.value,
              channel: src.channel,
            });
          } else if (ext === ".pdf") {
            const buffer = readFileSync(filePath);
            const { text } = await extractPdfText(new Uint8Array(buffer), { mergePages: true });
            candidates.push({
              sourceType: "file",
              sourceRef: filePath,
              sourceLabel: basename(filePath),
              rawText: text,
              channel: src.channel,
            });
          } else if (ext === ".html" || ext === ".htm") {
            const raw = readFileSync(filePath, "utf8");
            const parsed = extractFromHtml(raw);
            candidates.push({
              sourceType: "file",
              sourceRef: filePath,
              sourceLabel: basename(filePath),
              title: parsed.title,
              rawText: parsed.text,
              channel: src.channel,
            });
          } else {
            const raw = readFileSync(filePath, "utf8");
            candidates.push({
              sourceType: "file",
              sourceRef: filePath,
              sourceLabel: basename(filePath),
              rawText: raw,
              channel: src.channel,
            });
          }
        } catch {
          report.skippedUnreadable += 1;
        }
      }
      continue;
    }

    if (src.kind === "url") {
      const fetched = await safeFetchText(src.url, fetchImpl);
      const isHtml =
        fetched.contentType.includes("html") || fetched.text.trimStart().startsWith("<");
      const extracted = isHtml
        ? extractFromHtml(fetched.text, fetched.url.toString())
        : { title: undefined, text: fetched.text };
      const label = extracted.title
        ? `${fetched.url.hostname} - ${extracted.title}`
        : fetched.url.hostname;
      candidates.push({
        sourceType: "url",
        sourceRef: fetched.url.toString(),
        sourceLabel: label,
        title: extracted.title,
        rawText: extracted.text,
        channel: src.channel,
      });
      continue;
    }

    if (src.kind === "rss") {
      const fetchedFeed = await safeFetchText(src.feedUrl, fetchImpl);
      const parser = new Parser();
      const feed = await parser.parseString(fetchedFeed.text);
      const limit = src.limit ?? 50;
      const items = (feed.items ?? []).slice(0, limit);

      for (const item of items) {
        const htmlOrContent =
          (item as Record<string, unknown>)["content:encoded"] ??
          item.content ??
          item.summary ??
          "";
        let text = typeof htmlOrContent === "string" ? htmlOrContent : "";
        if (text.trimStart().startsWith("<")) {
          text = extractFromHtml(text, item.link ?? src.feedUrl).text;
        }
        if (text.trim().length < 50 && item.link) {
          try {
            const full = await safeFetchText(item.link, fetchImpl);
            text = extractFromHtml(full.text, full.url.toString()).text;
          } catch (err) {
            if (err instanceof RealTalkError && err.code === "SSRF_BLOCKED") throw err;
            report.skippedUnreadable += 1;
            continue;
          }
        }
        const host = fetchedFeed.url.hostname;
        candidates.push({
          sourceType: "rss",
          sourceRef: item.link ?? `${src.feedUrl}#${item.guid ?? item.title ?? ""}`,
          sourceLabel: item.title ? `${host} - ${item.title}` : host,
          title: item.title,
          rawText: text,
          channel: src.channel,
        });
      }
      continue;
    }

    if (src.kind === "site") {
      const rootUrl = await assertSafePublicUrl(src.url);
      const limit = src.limit ?? 50;
      const pageUrls = await discoverSiteUrls(rootUrl, limit, fetchImpl);

      for (const pageUrl of pageUrls) {
        if (store.hasDocumentSourceRef(styleId, pageUrl)) {
          report.skippedDuplicates += 1;
          continue;
        }
        try {
          const fetched = await safeFetchText(pageUrl, fetchImpl);
          const extracted = extractFromHtml(fetched.text, fetched.url.toString());
          const label = extracted.title
            ? `${fetched.url.hostname} - ${extracted.title}`
            : fetched.url.hostname;
          candidates.push({
            sourceType: "site",
            sourceRef: fetched.url.toString(),
            sourceLabel: label,
            title: extracted.title,
            rawText: extracted.text,
            channel: src.channel,
          });
        } catch (err) {
          if (err instanceof RealTalkError && err.code === "SSRF_BLOCKED") throw err;
          report.skippedUnreadable += 1;
        }
      }
    }
  }

  const existingRows = store.listDocuments(styleId);
  const existingDocs = existingRows.map((d) => ({
    clusterId: d.clusterId,
    cleanText: d.cleanText,
    lang: d.lang as Lang,
    simhash: computeSimHash64(d.cleanText, d.lang as Lang),
  }));

  interface PreparedCandidate {
    tempId: string;
    cand: IngestCandidate;
    cleanText: string;
    lang: Lang;
    stats: CleaningRemovalStats;
  }

  const prepared: PreparedCandidate[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!;
    const cleaned = cleanSingleDocument(cand.rawText, {
      channel: cand.channel,
      footerPatterns: options.footerPatterns,
      cleaning: options.cleaning,
      authorName: style.name,
    });
    mergeCleaningStats(cleaningSummary, cleaned.stats);

    if (cleaned.rejectedReason) {
      report.skippedReasons[cleaned.rejectedReason] =
        (report.skippedReasons[cleaned.rejectedReason] ?? 0) + 1;
      continue;
    }

    const preVerdict = evaluateProseGate(cleaned.cleanText, { channel: cand.channel });
    if (!preVerdict.accepted) {
      const reason: ProseRejectReason = preVerdict.reason ?? "not-prose";
      report.skippedReasons[reason] = (report.skippedReasons[reason] ?? 0) + 1;
      continue;
    }

    prepared.push({
      tempId: `__new_${i}`,
      cand,
      cleanText: cleaned.cleanText,
      lang: cleaned.lang,
      stats: cleaned.stats,
    });
  }

  // Layer 2: cross-document head/tail boilerplate removal across new + existing corpus docs
  if (stripCrossDoc && prepared.length + existingRows.length >= 5) {
    const combinedItems = [
      ...existingRows.map((d) => ({
        id: d.id,
        cleanText: d.cleanText,
        lang: d.lang as Lang,
        channel: (d.channel as Channel | null) ?? undefined,
      })),
      ...prepared.map((p) => ({
        id: p.tempId,
        cleanText: p.cleanText,
        lang: p.lang,
        channel: p.cand.channel,
      })),
    ];
    const crossRes = stripCrossDocumentBoilerplate(combinedItems);
    cleaningSummary.crossDocBoilerplateBlocks += crossRes.totalRemovedBlocks;

    for (const p of prepared) {
      const nextText = crossRes.cleanedById.get(p.tempId);
      if (nextText) {
        const diff = p.cleanText.length - nextText.length;
        p.cleanText = nextText;
        p.stats.crossDocBoilerplateBlocks += crossRes.removedCountById.get(p.tempId) ?? 0;
        p.stats.charsAfter = nextText.length;
        cleaningSummary.charsAfter = Math.max(0, cleaningSummary.charsAfter - Math.max(0, diff));
      }
    }

    if (!options.dryRun) {
      for (const existing of existingRows) {
        const nextText = crossRes.cleanedById.get(existing.id);
        if (!nextText || nextText === existing.cleanText) continue;
        const lang = existing.lang as Lang;
        const newChunks = chunkCleanProse(nextText, lang).map((ch, idx) => ({
          id: `chk_${existing.id.slice(4)}_${idx}`,
          channel: (existing.channel as Channel | null) ?? null,
          lang: ch.lang,
          isHeldOut: existing.isHeldOut,
          chunkIndex: idx,
          text: ch.text,
          segTokens: ch.segTokens,
        }));
        store.updateDocumentCleanTextAndChunks({
          documentId: existing.id,
          styleId,
          cleanText: nextText,
          contentHash: sha256(nextText),
          unitCount: measureTextUnits(nextText).zhEquivalentUnits,
          chunks: newChunks,
        });
      }
    }
  }

  for (const p of prepared) {
    const { cand } = p;
    let cleanText = p.cleanText;

    // Layer 4: Optional selective LLM semantic scrub on shortlisted suspicious blocks
    if (options.llmClean && options.llm && cand.channel !== "doc") {
      const llmRes = await runLlmSemanticScrub({
        llm: options.llm,
        text: cleanText,
        lang: p.lang,
        authorName: style.name,
      });
      if (llmRes.text !== cleanText) {
        const deltaLen = cleanText.length - llmRes.text.length;
        cleanText = llmRes.text;
        p.stats.promoTailBlocks += llmRes.promoRemoved;
        p.stats.guestQuoteBlocks += llmRes.guestRemoved;
        p.stats.newsRoundupBlocks += llmRes.newsRemoved;
        p.stats.charsAfter = cleanText.length;
        cleaningSummary.promoTailBlocks += llmRes.promoRemoved;
        cleaningSummary.guestQuoteBlocks += llmRes.guestRemoved;
        cleaningSummary.newsRoundupBlocks += llmRes.newsRemoved;
        cleaningSummary.charsAfter = Math.max(
          0,
          cleaningSummary.charsAfter - Math.max(0, deltaLen),
        );
      }
    }

    const verdict = evaluateProseGate(cleanText, { channel: cand.channel });
    if (!verdict.accepted) {
      const reason: ProseRejectReason = verdict.reason ?? "not-prose";
      report.skippedReasons[reason] = (report.skippedReasons[reason] ?? 0) + 1;
      continue;
    }

    if (options.minChars && cleanText.trim().length < options.minChars) {
      report.skippedReasons["too-short"] = (report.skippedReasons["too-short"] ?? 0) + 1;
      continue;
    }

    const contentHash = sha256(cleanText);
    if (store.hasDocumentHash(styleId, contentHash)) {
      report.skippedDuplicates += 1;
      continue;
    }

    const lang = detectLang(cleanText);
    const simhash = computeSimHash64(cleanText, lang);

    let matchedClusterId: string | undefined;
    for (const prev of existingDocs) {
      if (prev.lang !== lang) continue;
      if (
        hammingDistance64(simhash, prev.simhash) <= 6 ||
        ngramJaccard(cleanText, prev.cleanText, lang, 3) >= 0.65
      ) {
        matchedClusterId = prev.clusterId;
        break;
      }
    }

    const clusterId = matchedClusterId ?? `cl_${sha256(`${styleId}:${contentHash}`).slice(0, 12)}`;
    const heldOut = isHeldOutCluster(clusterId);
    const unitCount = measureTextUnits(cleanText).zhEquivalentUnits;

    if (!options.dryRun) {
      const docId = `doc_${randomUUID().slice(0, 12)}`;
      const docChunks = chunkCleanProse(cleanText, lang).map((ch, idx) => ({
        id: `chk_${docId.slice(4)}_${idx}`,
        channel: cand.channel ?? null,
        lang: ch.lang,
        isHeldOut: heldOut ? 1 : 0,
        chunkIndex: idx,
        text: ch.text,
        segTokens: ch.segTokens,
      }));

      store.insertDocumentWithChunks({
        doc: {
          id: docId,
          styleId,
          sourceType: cand.sourceType,
          sourceRef: cand.sourceRef,
          sourceLabel: cand.sourceLabel,
          title: cand.title ?? null,
          contentHash,
          clusterId,
          lang,
          channel: cand.channel ?? null,
          isHeldOut: heldOut ? 1 : 0,
          rawText: cand.rawText,
          cleanText,
          unitCount,
          cleaningMetaJson: JSON.stringify(p.stats),
        },
        chunks: docChunks,
      });
    }

    existingDocs.push({ clusterId, cleanText, lang, simhash });
    report.added += 1;
    if (heldOut) report.heldOutCount += 1;
  }

  const totalRejectedByGate = Object.values(report.skippedReasons).reduce(
    (a, b) => a + (b ?? 0),
    0,
  );
  if (report.added === 0 && report.skippedDuplicates === 0 && totalRejectedByGate > 0) {
    throw new RealTalkError(
      "PROSE_GATE_REJECTED",
      "All candidate documents were rejected by the Prose Gate",
      { skippedReasons: report.skippedReasons },
    );
  }

  return report;
}

export interface RecleanStyleResult {
  styleId: string;
  dryRun: boolean;
  mode: CorpusCleanMode;
  scannedDocs: number;
  updatedDocs: number;
  removedDocs: number;
  summary: CleaningRemovalStats;
  items: Array<{
    documentId: string;
    sourceLabel: string;
    action: "unchanged" | "updated" | "removed";
    reason?: ProseRejectReason;
    charsBefore: number;
    charsAfter: number;
  }>;
}

export async function recleanStyleCorpus(params: {
  store: RealTalkStore;
  styleId: string;
  footerPatterns?: string[];
  cleaning?: CorpusCleaningConfig;
  mode?: CorpusCleanMode;
  llmClean?: boolean;
  llm?: LlmClient;
  dryRun?: boolean;
}): Promise<RecleanStyleResult> {
  const style = params.store.requireStyle(params.styleId);
  const dryRun = Boolean(params.dryRun);
  const effectiveCleaning: CorpusCleaningConfig = {
    ...params.cleaning,
    ...(params.mode ? { mode: params.mode } : {}),
  };
  const mode: CorpusCleanMode = effectiveCleaning.mode ?? "standard";
  const stripCrossDoc =
    mode !== "off" && (effectiveCleaning.stripCrossDocBoilerplate ?? true);

  const docs = params.store.listDocuments(params.styleId);
  const summary = emptyCleaningStats();
  const perDocState = new Map<
    string,
    {
      doc: (typeof docs)[number];
      cleanText: string;
      lang: Lang;
      rejectedReason?: ProseRejectReason;
      stats: CleaningRemovalStats;
    }
  >();

  for (const doc of docs) {
    const sourceText = doc.rawText ?? doc.cleanText;
    const channel = (doc.channel as Channel | null) ?? undefined;
    const cleaned = cleanSingleDocument(sourceText, {
      channel,
      footerPatterns: params.footerPatterns,
      cleaning: effectiveCleaning,
      authorName: style.name,
    });
    mergeCleaningStats(summary, cleaned.stats);
    perDocState.set(doc.id, {
      doc,
      cleanText: cleaned.cleanText,
      lang: cleaned.lang,
      rejectedReason: cleaned.rejectedReason,
      stats: cleaned.stats,
    });
  }

  if (stripCrossDoc) {
    const activeItems = [...perDocState.values()]
      .filter((s) => !s.rejectedReason && s.cleanText.length > 0)
      .map((s) => ({
        id: s.doc.id,
        cleanText: s.cleanText,
        lang: s.lang,
        channel: (s.doc.channel as Channel | null) ?? undefined,
      }));
    const crossRes = stripCrossDocumentBoilerplate(activeItems);
    summary.crossDocBoilerplateBlocks += crossRes.totalRemovedBlocks;
    for (const [docId, nextText] of crossRes.cleanedById.entries()) {
      const state = perDocState.get(docId);
      if (!state) continue;
      const diff = state.cleanText.length - nextText.length;
      state.cleanText = nextText;
      state.stats.crossDocBoilerplateBlocks += crossRes.removedCountById.get(docId) ?? 0;
      state.stats.charsAfter = nextText.length;
      summary.charsAfter = Math.max(0, summary.charsAfter - Math.max(0, diff));
    }
  }

  let updatedDocs = 0;
  let removedDocs = 0;
  const items: RecleanStyleResult["items"] = [];

  for (const state of perDocState.values()) {
    const channel = (state.doc.channel as Channel | null) ?? undefined;
    if (!state.rejectedReason && params.llmClean && params.llm && channel !== "doc") {
      const llmRes = await runLlmSemanticScrub({
        llm: params.llm,
        text: state.cleanText,
        lang: state.lang,
        authorName: style.name,
      });
      if (llmRes.text !== state.cleanText) {
        const diff = state.cleanText.length - llmRes.text.length;
        state.cleanText = llmRes.text;
        state.stats.promoTailBlocks += llmRes.promoRemoved;
        state.stats.guestQuoteBlocks += llmRes.guestRemoved;
        state.stats.newsRoundupBlocks += llmRes.newsRemoved;
        state.stats.charsAfter = llmRes.text.length;
        summary.promoTailBlocks += llmRes.promoRemoved;
        summary.guestQuoteBlocks += llmRes.guestRemoved;
        summary.newsRoundupBlocks += llmRes.newsRemoved;
        summary.charsAfter = Math.max(0, summary.charsAfter - Math.max(0, diff));
      }
    }

    if (!state.rejectedReason) {
      const verdict = evaluateProseGate(state.cleanText, { channel });
      if (!verdict.accepted) {
        state.rejectedReason = verdict.reason ?? "not-prose";
      }
    }

    if (state.rejectedReason) {
      removedDocs += 1;
      items.push({
        documentId: state.doc.id,
        sourceLabel: state.doc.sourceLabel,
        action: "removed",
        reason: state.rejectedReason,
        charsBefore: state.doc.cleanText.length,
        charsAfter: 0,
      });
      if (!dryRun) {
        params.store.deleteDocumentAndFts(state.doc.id);
      }
      continue;
    }

    if (state.cleanText !== state.doc.cleanText) {
      updatedDocs += 1;
      items.push({
        documentId: state.doc.id,
        sourceLabel: state.doc.sourceLabel,
        action: "updated",
        charsBefore: state.doc.cleanText.length,
        charsAfter: state.cleanText.length,
      });
      if (!dryRun) {
        const newChunks = chunkCleanProse(state.cleanText, state.lang).map((ch, idx) => ({
          id: `chk_${state.doc.id.slice(4)}_${idx}`,
          channel: (state.doc.channel as Channel | null) ?? null,
          lang: ch.lang,
          isHeldOut: state.doc.isHeldOut,
          chunkIndex: idx,
          text: ch.text,
          segTokens: ch.segTokens,
        }));
        params.store.updateDocumentCleanTextAndChunks({
          documentId: state.doc.id,
          styleId: params.styleId,
          cleanText: state.cleanText,
          contentHash: sha256(state.cleanText),
          unitCount: measureTextUnits(state.cleanText).zhEquivalentUnits,
          cleaningMetaJson: JSON.stringify(state.stats),
          chunks: newChunks,
        });
      }
    } else {
      items.push({
        documentId: state.doc.id,
        sourceLabel: state.doc.sourceLabel,
        action: "unchanged",
        charsBefore: state.doc.cleanText.length,
        charsAfter: state.cleanText.length,
      });
    }
  }

  return {
    styleId: params.styleId,
    dryRun,
    mode,
    scannedDocs: docs.length,
    updatedDocs,
    removedDocs,
    summary,
    items,
  };
}
