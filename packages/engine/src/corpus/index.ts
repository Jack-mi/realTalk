import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { basename, extname, join } from "node:path";
import { Readability } from "@mozilla/readability";
import {
  type Channel,
  computeSimHash64,
  detectLang,
  evaluateProseGate,
  extractCleanProse,
  hammingDistance64,
  type IngestReport,
  isHeldOutCluster,
  type Lang,
  measureTextUnits,
  ngramJaccard,
  type ProseRejectReason,
  RealTalkError,
  type SampleSource,
  segmentSentences,
  sha256,
  tokenizeForFts,
} from "@realtalk/core";
import { parseHTML } from "linkedom";
import mammoth from "mammoth";
import Parser from "rss-parser";
import { extractText as extractPdfText } from "unpdf";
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
  fetchImpl?: typeof fetch;
}

export async function ingestSamples(
  store: RealTalkStore,
  styleId: string,
  sources: SampleSource[],
  options: IngestOptions = {},
): Promise<IngestReport> {
  store.requireStyle(styleId);
  const fetchImpl = options.fetchImpl ?? fetch;

  const report: IngestReport = {
    styleId,
    added: 0,
    heldOutCount: 0,
    skippedDuplicates: 0,
    skippedUnreadable: 0,
    skippedReasons: {},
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

  const existingDocs = store.listDocuments(styleId).map((d) => ({
    clusterId: d.clusterId,
    cleanText: d.cleanText,
    lang: d.lang as Lang,
    simhash: computeSimHash64(d.cleanText, d.lang as Lang),
  }));

  for (const cand of candidates) {
    const preserveFormal = cand.channel === "doc";
    const cleanText = extractCleanProse(cand.rawText, options.footerPatterns, {
      preserveBlockquotes: preserveFormal,
      preserveTables: preserveFormal,
    });
    const verdict = evaluateProseGate(cleanText, { channel: cand.channel });
    if (!verdict.accepted) {
      const reason: ProseRejectReason = verdict.reason ?? "not-prose";
      report.skippedReasons[reason] = (report.skippedReasons[reason] ?? 0) + 1;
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
        cleanText,
        unitCount,
      },
      chunks: docChunks,
    });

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
