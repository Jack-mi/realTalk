import {
  type Channel,
  type Lang,
  type RetrievalService,
  type RetrievedExemplar,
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

export class SqliteRetrievalService implements RetrievalService {
  constructor(private readonly store: RealTalkStore) {}

  async search(params: {
    styleId: string;
    query: string;
    lang: Lang;
    channel?: Channel;
    limit?: number;
    maxTokenBudget?: number;
  }): Promise<RetrievedExemplar[]> {
    this.store.requireStyle(params.styleId);
    const limit = params.limit ?? 4;
    const maxTokenBudget = params.maxTokenBudget ?? 2400;
    const ftsQuery = buildFtsOrQuery(params.query, params.lang);

    const picked: RetrievedExemplar[] = [];
    const seenDocIds = new Set<string>();
    let usedTokens = 0;

    const pushRow = (row: RawSearchRow, fallbackChannel: boolean): boolean => {
      if (seenDocIds.has(row.documentId)) return false;
      const cost = estimateTokens(row.text);
      if (picked.length > 0 && usedTokens + cost > maxTokenBudget) return false;
      seenDocIds.add(row.documentId);
      usedTokens += cost;
      picked.push({
        chunkId: row.chunkId,
        documentId: row.documentId,
        sourceLabel: row.sourceLabel,
        channel: (row.channel as Channel | null) ?? undefined,
        lang: row.lang as Lang,
        text: row.text,
        // SQLite FTS5 bm25() returns negative scores where lower (more negative) = better
        score: Math.abs(row.bm25Score),
        fallbackChannel,
      });
      return true;
    };

    if (ftsQuery) {
      // 1. Same channel + same lang + is_held_out = 0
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
          .all(ftsQuery, params.styleId, params.lang, params.channel, limit * 3) as RawSearchRow[];

        for (const r of channelRows) {
          pushRow(r, false);
          if (picked.length >= limit) break;
        }
      }

      // 2. Widen across channels if no channel specified or < min(2, limit) hits
      const widenThreshold = params.channel ? Math.min(2, limit) : limit;
      if (picked.length < widenThreshold || (!params.channel && picked.length < limit)) {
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
          .all(ftsQuery, params.styleId, params.lang, limit * 4) as RawSearchRow[];

        for (const r of crossRows) {
          pushRow(r, Boolean(params.channel && r.channel !== params.channel));
          if (picked.length >= limit) break;
        }
      }
    }

    // 3. Fallback when FTS5 query had zero matches (novel topic)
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
        pushRow(r, Boolean(params.channel && r.channel !== params.channel));
        if (picked.length >= limit) break;
      }
    }

    return picked;
  }
}
