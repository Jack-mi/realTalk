import {
  type Channel,
  countShortPostWords,
  endsWithPeriod,
  isMultiParagraph,
  type Lang,
  type LlmClient,
  measureTextUnits,
  type RealTalkConfig,
  type ReplyLengthBucket,
  type RetrievalService,
  type RetrievedExemplar,
  type ShortPostKind,
  startsWithLowercase,
  tokenizeForFts,
} from "@realtalk/core";
import type { RealTalkStore } from "../store/index.js";

interface RawSearchRow {
  chunkId: string;
  documentId: string;
  sourceLabel: string;
  channel: string | null;
  lang: string;
  text: string;
  bm25Score: number;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.5);
}

function buildFtsOrQuery(query: string, lang: Lang): string {
  const tokens = tokenizeForFts(query, lang)
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length >= 1);

  const unique = [...new Set(tokens)].slice(0, 24);
  if (unique.length === 0) return "";
  return unique.map((t) => `"${t}"`).join(" OR ");
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    magA += va * va;
    magB += vb * vb;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

function textBagSimilarity(a: string, b: string, lang: Lang): number {
  const setA = new Set(tokenizeForFts(a, lang).split(/\s+/).filter(Boolean));
  const setB = new Set(tokenizeForFts(b, lang).split(/\s+/).filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  return inter / (setA.size + setB.size - inter);
}

type ShortPostLengthBucket = "short" | "medium" | "long";

export function classifyShortPostLengthBucket(words: number): ShortPostLengthBucket {
  if (words <= 20) return "short";
  if (words <= 55) return "medium";
  return "long";
}

export function classifyReplyLengthBucket(words: number): ReplyLengthBucket {
  if (words <= 10) return "ultra_short";
  if (words <= 22) return "regular";
  return "expanded";
}

function extractExemplarStyleSignature(
  text: string,
  shortPostKind?: ShortPostKind,
): {
  bucket: ShortPostLengthBucket | ReplyLengthBucket;
  startsLower: boolean;
  multiPara: boolean;
  endsPeriod: boolean;
  hasQuestion: boolean;
  hasExclamation: boolean;
  isPunchyFragment: boolean;
} {
  const words = countShortPostWords(text);
  const trimmed = text.trim();
  return {
    bucket:
      shortPostKind === "reply"
        ? classifyReplyLengthBucket(words)
        : classifyShortPostLengthBucket(words),
    startsLower: startsWithLowercase(text),
    multiPara: isMultiParagraph(text),
    endsPeriod: endsWithPeriod(text),
    hasQuestion: trimmed.includes("?"),
    hasExclamation: trimmed.includes("!"),
    isPunchyFragment: words <= 10 && !isMultiParagraph(text) && !endsWithPeriod(text),
  };
}

function extractAuthorKey(sourceLabel: string): string | undefined {
  const match = sourceLabel.match(/^([a-z0-9_]+)__/i) ?? sourceLabel.match(/^@?([a-z0-9_]+):/i);
  return match?.[1]?.toLowerCase();
}

function computeStyleCohesionBonus(
  anchor: ReturnType<typeof extractExemplarStyleSignature>,
  cand: ReturnType<typeof extractExemplarStyleSignature>,
  shortPostKind?: ShortPostKind,
): number {
  if (shortPostKind === "reply") {
    let score = 0;
    if (anchor.bucket === cand.bucket) score += 0.42;
    if (anchor.startsLower === cand.startsLower) score += 0.2;
    if (anchor.multiPara === cand.multiPara) score += 0.14;
    if (anchor.endsPeriod === cand.endsPeriod) score += 0.08;
    if (anchor.hasQuestion === cand.hasQuestion) score += 0.06;
    if (anchor.hasExclamation === cand.hasExclamation) score += 0.05;
    if (anchor.isPunchyFragment === cand.isPunchyFragment) score += 0.05;
    return score;
  }
  let score = 0;
  if (anchor.bucket === cand.bucket) score += 0.45;
  if (anchor.startsLower === cand.startsLower) score += 0.25;
  if (anchor.multiPara === cand.multiPara) score += 0.2;
  if (anchor.endsPeriod === cand.endsPeriod) score += 0.1;
  return score;
}
/**
 * Index all non-held-out chunks for a style into `chunk_embeddings` + `chunks_vec`.
 */
export async function indexStyleEmbeddings(params: {
  store: RealTalkStore;
  llm: LlmClient;
  styleId: string;
  embeddingModel: string;
  batchSize?: number;
}): Promise<{ indexed: number; dimensions: number }> {
  params.store.requireStyle(params.styleId);
  if (!params.llm.embed) {
    return { indexed: 0, dimensions: 0 };
  }

  const allChunks = params.store.listChunks(params.styleId, { isHeldOut: false });
  const existing = new Set(
    params.store.listChunkEmbeddings(params.styleId, params.embeddingModel).map((e) => e.chunkId),
  );
  const pending = allChunks.filter((c) => !existing.has(c.id));
  if (pending.length === 0) {
    const anyExisting = params.store.listChunkEmbeddings(params.styleId, params.embeddingModel)[0];
    return { indexed: 0, dimensions: anyExisting?.dimensions ?? 0 };
  }

  const batchSize = params.batchSize ?? 32;
  let totalIndexed = 0;
  let dims = 0;

  for (let i = 0; i < pending.length; i += batchSize) {
    const slice = pending.slice(i, i + batchSize);
    const vectors = await params.llm.embed(slice.map((c) => c.text));
    const records = slice
      .map((c, idx) => ({
        chunkId: c.id,
        styleId: params.styleId,
        embeddingModel: params.embeddingModel,
        vector: vectors[idx] ?? [],
      }))
      .filter((r) => r.vector.length > 0);
    if (records.length > 0) {
      dims = records[0]!.vector.length;
      params.store.upsertChunkEmbeddings(records);
      totalIndexed += records.length;
    }
  }

  return { indexed: totalIndexed, dimensions: dims };
}

export class SqliteRetrievalService implements RetrievalService {
  constructor(
    private readonly store: RealTalkStore,
    private readonly options: { llm?: LlmClient; config?: RealTalkConfig } = {},
  ) {}

  async search(params: {
    styleId: string;
    query: string;
    lang: Lang;
    channel?: Channel;
    limit?: number;
    maxTokenBudget?: number;
    targetLength?: number;
    cohesiveStyle?: boolean;
    shortPostKind?: ShortPostKind;
  }): Promise<RetrievedExemplar[]> {
    this.store.requireStyle(params.styleId);
    const limit = params.limit ?? 5;
    const maxTokenBudget = params.maxTokenBudget ?? 3600;
    const ftsQuery = buildFtsOrQuery(params.query, params.lang);

    // 1. Gather BM25 candidates (same channel first, then cross-channel)
    const bm25Candidates: Array<{ row: RawSearchRow; fallbackChannel: boolean }> = [];
    if (ftsQuery) {
      if (params.channel) {
        const channelRows = this.store.sqlite
          .prepare(
            `SELECT
              c.id AS chunkId,
              c.document_id AS documentId,
              d.source_label AS sourceLabel,
              c.channel AS channel,
              c.lang AS lang,
              c.text AS text,
              bm25(chunks_fts) AS bm25Score
            FROM chunks_fts
            JOIN chunks c ON c.id = chunks_fts.chunk_id
            JOIN documents d ON d.id = c.document_id
            WHERE chunks_fts MATCH ?
              AND c.style_id = ?
              AND c.is_held_out = 0
              AND c.lang = ?
              AND c.channel = ?
            ORDER BY bm25(chunks_fts)
            LIMIT ?`,
          )
          .all(ftsQuery, params.styleId, params.lang, params.channel, limit * 5) as RawSearchRow[];

        for (const row of channelRows) {
          bm25Candidates.push({ row, fallbackChannel: false });
        }
      }

      const crossRows = this.store.sqlite
        .prepare(
          `SELECT
            c.id AS chunkId,
            c.document_id AS documentId,
            d.source_label AS sourceLabel,
            c.channel AS channel,
            c.lang AS lang,
            c.text AS text,
            bm25(chunks_fts) AS bm25Score
          FROM chunks_fts
          JOIN chunks c ON c.id = chunks_fts.chunk_id
          JOIN documents d ON d.id = c.document_id
          WHERE chunks_fts MATCH ?
            AND c.style_id = ?
            AND c.is_held_out = 0
            AND c.lang = ?
          ORDER BY bm25(chunks_fts)
          LIMIT ?`,
        )
        .all(ftsQuery, params.styleId, params.lang, limit * 6) as RawSearchRow[];

      const seenBm25 = new Set(bm25Candidates.map((x) => x.row.chunkId));
      for (const row of crossRows) {
        if (seenBm25.has(row.chunkId)) continue;
        bm25Candidates.push({
          row,
          fallbackChannel: Boolean(params.channel && row.channel !== params.channel),
        });
      }
    }

    // 2. Gather Vector candidates if embedding model + stored vectors exist
    const embModel = this.options.config?.embedding?.model;
    const llmEmbed = this.options.llm?.embed?.bind(this.options.llm);
    const vectorMap = new Map<string, number[]>();
    const vecRanked: Array<{ row: RawSearchRow; sim: number; fallbackChannel: boolean }> = [];

    if (embModel && llmEmbed) {
      const storedEmbeddings = this.store.listChunkEmbeddings(params.styleId, embModel);
      if (storedEmbeddings.length > 0) {
        const [queryVec] = await llmEmbed([params.query]);
        if (queryVec && queryVec.length > 0) {
          for (const e of storedEmbeddings) vectorMap.set(e.chunkId, e.vector);

          // Load eligible non-held-out chunks metadata
          const eligibleRows = this.store.sqlite
            .prepare(
              `SELECT
                c.id AS chunkId,
                c.document_id AS documentId,
                d.source_label AS sourceLabel,
                c.channel AS channel,
                c.lang AS lang,
                c.text AS text,
                0.0 AS bm25Score
              FROM chunks c
              JOIN documents d ON d.id = c.document_id
              WHERE c.style_id = ?
                AND c.is_held_out = 0
                AND c.lang = ?`,
            )
            .all(params.styleId, params.lang) as RawSearchRow[];

          for (const row of eligibleRows) {
            const vec = vectorMap.get(row.chunkId);
            if (!vec) continue;
            const sim = cosineSimilarity(queryVec, vec);
            vecRanked.push({
              row,
              sim,
              fallbackChannel: Boolean(params.channel && row.channel !== params.channel),
            });
          }
          vecRanked.sort((a, b) => {
            if (params.channel) {
              const aMatch = a.row.channel === params.channel ? 0 : 1;
              const bMatch = b.row.channel === params.channel ? 0 : 1;
              if (aMatch !== bMatch && Math.abs(b.sim - a.sim) < 0.08) {
                return aMatch - bMatch;
              }
            }
            return b.sim - a.sim;
          });
        }
      }
    }

    // 3. Reciprocal Rank Fusion (RRF, k=60) + Maximal Marginal Relevance (MMR, lambda=0.7)
    const candidatePool = new Map<
      string,
      { row: RawSearchRow; rrfScore: number; fallbackChannel: boolean }
    >();
    const rrfK = 60;

    bm25Candidates.forEach((item, rank) => {
      const prev = candidatePool.get(item.row.chunkId);
      const boost = item.fallbackChannel ? 0.9 : 1.0;
      const contrib = boost / (rrfK + rank + 1);
      if (prev) {
        prev.rrfScore += contrib;
      } else {
        candidatePool.set(item.row.chunkId, {
          row: item.row,
          rrfScore: contrib,
          fallbackChannel: item.fallbackChannel,
        });
      }
    });

    vecRanked.slice(0, limit * 6).forEach((item, rank) => {
      const prev = candidatePool.get(item.row.chunkId);
      const boost = item.fallbackChannel ? 0.9 : 1.0;
      const contrib = boost / (rrfK + rank + 1);
      if (prev) {
        prev.rrfScore += contrib;
      } else {
        candidatePool.set(item.row.chunkId, {
          row: item.row,
          rrfScore: contrib,
          fallbackChannel: item.fallbackChannel,
        });
      }
    });

    // Apply soft length-affinity boost when targetLength is specified
    if (params.targetLength && params.targetLength > 0) {
      const targetBucket = params.cohesiveStyle
        ? params.shortPostKind === "reply"
            ? params.targetLength <= 10
              ? "ultra_short"
              : "regular"
          : classifyShortPostLengthBucket(params.targetLength)
        : undefined;
      for (const entry of candidatePool.values()) {
        const m = measureTextUnits(entry.row.text);
        const len = params.lang === "zh" ? m.zhEquivalentUnits : m.latinWords;
        const ratio = Math.max(len, 1) / params.targetLength;
        const logDist = Math.abs(Math.log(ratio));
        // Gentle boost (up to +15%) for exemplars matching the target post's length regime
        const affinity = 1 + (params.cohesiveStyle ? 0.35 : 0.15) * Math.exp(-logDist * logDist);
        const entryBucket =
          params.shortPostKind === "reply"
            ? classifyReplyLengthBucket(countShortPostWords(entry.row.text))
            : classifyShortPostLengthBucket(countShortPostWords(entry.row.text));
        const bucketBoost =
          targetBucket && entryBucket === targetBucket ? 1.25 : 1.0;
        entry.rrfScore *= affinity * bucketBoost;
      }
    }

    const pool = [...candidatePool.values()].sort((a, b) => b.rrfScore - a.rrfScore);
    const picked: RetrievedExemplar[] = [];
    const seenDocIds = new Set<string>();
    const seenAuthors = new Set<string>();
    let usedTokens = 0;

    if (pool.length > 0) {
      const maxRrf = pool[0]!.rrfScore || 1;
      const remaining = [...pool];
      const lambda = 0.7;
      let anchorSig: ReturnType<typeof extractExemplarStyleSignature> | undefined;

      while (remaining.length > 0 && picked.length < limit) {
        let bestIdx = -1;
        let bestMmr = -Infinity;

        for (let i = 0; i < remaining.length; i++) {
          const cand = remaining[i]!;
          if (seenDocIds.has(cand.row.documentId)) continue;

          const rel = cand.rrfScore / maxRrf;
          let maxRedundancy = 0;
          const candVec = vectorMap.get(cand.row.chunkId);
          for (const chosen of picked) {
            const chosenVec = vectorMap.get(chosen.chunkId);
            const sim =
              candVec && chosenVec
                ? cosineSimilarity(candVec, chosenVec)
                : textBagSimilarity(cand.row.text, chosen.text, params.lang);
            if (sim > maxRedundancy) maxRedundancy = sim;
          }
          let mmr = lambda * rel - (1 - lambda) * maxRedundancy;
          if (params.cohesiveStyle && anchorSig) {
            const candSig = extractExemplarStyleSignature(cand.row.text, params.shortPostKind);
            const cohesion = computeStyleCohesionBonus(anchorSig, candSig, params.shortPostKind);
            const candAuthor = extractAuthorKey(cand.row.sourceLabel);
            const authorDiversityPenalty = candAuthor && seenAuthors.has(candAuthor) ? 0.12 : 0;
            mmr = 0.45 * rel + 0.4 * cohesion - 0.15 * maxRedundancy - authorDiversityPenalty;
          }
          if (mmr > bestMmr) {
            bestMmr = mmr;
            bestIdx = i;
          }
        }

        if (bestIdx === -1) break;
        const chosen = remaining.splice(bestIdx, 1)[0]!;
        const cost = estimateTokens(chosen.row.text);
        if (picked.length > 0 && usedTokens + cost > maxTokenBudget) continue;

        seenDocIds.add(chosen.row.documentId);
        const chosenAuthor = extractAuthorKey(chosen.row.sourceLabel);
        if (chosenAuthor) seenAuthors.add(chosenAuthor);
        if (params.cohesiveStyle && !anchorSig) {
          anchorSig = extractExemplarStyleSignature(chosen.row.text, params.shortPostKind);
        }
        usedTokens += cost;
        picked.push({
          chunkId: chosen.row.chunkId,
          documentId: chosen.row.documentId,
          sourceLabel: chosen.row.sourceLabel,
          channel: (chosen.row.channel as Channel | null) ?? undefined,
          lang: chosen.row.lang as Lang,
          text: chosen.row.text,
          score: chosen.rrfScore,
          fallbackChannel: chosen.fallbackChannel,
        });
      }
    }

    // 4. Cold-start fallback when both BM25 and Vector returned 0 matches
    if (picked.length === 0) {
      const fallbackRows = this.store.sqlite
        .prepare(
          `SELECT
            c.id AS chunkId,
            c.document_id AS documentId,
            d.source_label AS sourceLabel,
            c.channel AS channel,
            c.lang AS lang,
            c.text AS text,
            0.0 AS bm25Score
          FROM chunks c
          JOIN documents d ON d.id = c.document_id
          WHERE c.style_id = ?
            AND c.is_held_out = 0
            AND c.lang = ?
          ORDER BY
            CASE WHEN ? IS NOT NULL AND c.channel = ? THEN 0 ELSE 1 END,
            d.created_at DESC,
            c.chunk_index ASC
          LIMIT ?`,
        )
        .all(
          params.styleId,
          params.lang,
          params.channel ?? null,
          params.channel ?? null,
          limit * 3,
        ) as RawSearchRow[];

      for (const r of fallbackRows) {
        if (seenDocIds.has(r.documentId)) continue;
        const cost = estimateTokens(r.text);
        if (picked.length > 0 && usedTokens + cost > maxTokenBudget) continue;
        seenDocIds.add(r.documentId);
        usedTokens += cost;
        picked.push({
          chunkId: r.chunkId,
          documentId: r.documentId,
          sourceLabel: r.sourceLabel,
          channel: (r.channel as Channel | null) ?? undefined,
          lang: r.lang as Lang,
          text: r.text,
          score: 0,
          fallbackChannel: Boolean(params.channel && r.channel !== params.channel),
        });
        if (picked.length >= limit) break;
      }
    }

    return picked;
  }
}
