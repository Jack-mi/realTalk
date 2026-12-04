import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type Channel,
  type DraftOutput,
  type EvalDatasetItem,
  type EvalRunReport,
  type FormattedChannelDraft,
  type GenerateRequest,
  type InterviewAnswer,
  type InterviewQuestion,
  type Lang,
  type MasterBrief,
  type QualityReport,
  RealTalkError,
  type StyleProfile,
  type TokenUsage,
} from "@realtalk/core";
import Database from "better-sqlite3";
import { and, desc, eq } from "drizzle-orm";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type StyleRow = typeof schema.styles.$inferSelect;
export type DocumentRow = typeof schema.documents.$inferSelect;
export type ChunkRow = typeof schema.chunks.$inferSelect;
export type ProfileVersionRow = typeof schema.profileVersions.$inferSelect;
export type SessionRow = typeof schema.sessions.$inferSelect;
export type DraftRow = typeof schema.drafts.$inferSelect;
export type EvalDatasetRow = typeof schema.evalDatasets.$inferSelect;
export type EvalRunRow = typeof schema.evalRuns.$inferSelect;

export function slugifyStyleName(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii && /^[a-z0-9-]+$/.test(ascii)) {
    return ascii;
  }
  // Keep readable slug if ASCII chars exist, else deterministic short hash
  const cleanAscii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const suffix = randomUUID().slice(0, 6);
  return cleanAscii ? `${cleanAscii}-${suffix}` : `style-${suffix}`;
}

export class RealTalkStore {
  readonly sqlite: Database.Database;
  readonly db: BetterSQLite3Database<typeof schema>;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.sqlite = new Database(dbPath);
    this.sqlite.pragma("journal_mode = WAL");
    this.sqlite.pragma("foreign_keys = ON");
    this.sqlite.pragma("busy_timeout = 5000");

    this.db = drizzle(this.sqlite, { schema });
    this.migrate();
  }

  private migrate(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS styles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_self INTEGER NOT NULL DEFAULT 0,
        active_profile_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        source_type TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        source_label TEXT NOT NULL,
        title TEXT,
        content_hash TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        lang TEXT NOT NULL,
        channel TEXT,
        is_held_out INTEGER NOT NULL DEFAULT 0,
        clean_text TEXT NOT NULL,
        unit_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_documents_style_heldout_lang
        ON documents(style_id, is_held_out, lang);
      CREATE INDEX IF NOT EXISTS idx_documents_hash
        ON documents(style_id, content_hash);

      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        channel TEXT,
        lang TEXT NOT NULL,
        is_held_out INTEGER NOT NULL DEFAULT 0,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        seg_tokens TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_style_heldout_lang
        ON chunks(style_id, is_held_out, lang, channel);

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        seg_tokens,
        chunk_id UNINDEXED,
        style_id UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 0'
      );

      CREATE TABLE IF NOT EXISTS profile_versions (
        id TEXT PRIMARY KEY,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        profile_json TEXT NOT NULL,
        extractor_model TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_profile_versions_style
        ON profile_versions(style_id, version DESC);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        state TEXT NOT NULL,
        interview_round INTEGER NOT NULL DEFAULT 0,
        request_json TEXT NOT NULL,
        master_brief_json TEXT,
        questions_json TEXT,
        answers_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        channel TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        formatted_json TEXT NOT NULL,
        report_json TEXT NOT NULL,
        token_usage_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eval_datasets (
        id TEXT PRIMARY KEY,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        items_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eval_runs (
        id TEXT PRIMARY KEY,
        dataset_id TEXT NOT NULL REFERENCES eval_datasets(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        avg_fool_score REAL NOT NULL,
        avg_slop_rate REAL NOT NULL,
        details_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.sqlite.close();
  }

  // --- Styles ---

  createStyle(input: { id?: string; name: string; isSelf?: boolean }): StyleRow {
    const id = input.id ? slugifyStyleName(input.id) : slugifyStyleName(input.name);
    const existing = this.getStyle(id);
    if (existing) {
      throw new RealTalkError("VALIDATION_ERROR", `Style with id "${id}" already exists`);
    }
    const row: StyleRow = {
      id,
      name: input.name.trim(),
      isSelf: input.isSelf ? 1 : 0,
      activeProfileId: null,
      createdAt: Date.now(),
    };
    this.db.insert(schema.styles).values(row).run();
    return row;
  }

  getStyle(styleId: string): StyleRow | undefined {
    return this.db.select().from(schema.styles).where(eq(schema.styles.id, styleId)).get();
  }

  requireStyle(styleId: string): StyleRow {
    const row = this.getStyle(styleId);
    if (!row) {
      throw new RealTalkError("STYLE_NOT_FOUND", `Style "${styleId}" not found`);
    }
    return row;
  }

  listStyles(): StyleRow[] {
    return this.db.select().from(schema.styles).orderBy(desc(schema.styles.createdAt)).all();
  }

  // --- Documents & Chunks ---

  hasDocumentHash(styleId: string, contentHash: string): boolean {
    const found = this.db
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(
        and(eq(schema.documents.styleId, styleId), eq(schema.documents.contentHash, contentHash)),
      )
      .get();
    return Boolean(found);
  }

  listDocuments(
    styleId: string,
    filter?: { isHeldOut?: boolean; lang?: Lang; channel?: Channel },
  ): DocumentRow[] {
    const conditions = [eq(schema.documents.styleId, styleId)];
    if (filter?.isHeldOut !== undefined) {
      conditions.push(eq(schema.documents.isHeldOut, filter.isHeldOut ? 1 : 0));
    }
    if (filter?.lang !== undefined) {
      conditions.push(eq(schema.documents.lang, filter.lang));
    }
    if (filter?.channel !== undefined) {
      conditions.push(eq(schema.documents.channel, filter.channel));
    }
    return this.db
      .select()
      .from(schema.documents)
      .where(and(...conditions))
      .all();
  }

  insertDocumentWithChunks(params: {
    doc: Omit<DocumentRow, "createdAt">;
    chunks: Array<{
      id: string;
      channel: Channel | null;
      lang: Lang;
      isHeldOut: number;
      chunkIndex: number;
      text: string;
      segTokens: string;
    }>;
  }): void {
    const now = Date.now();
    const tx = this.sqlite.transaction(() => {
      this.db
        .insert(schema.documents)
        .values({ ...params.doc, createdAt: now })
        .run();

      const insertFts = this.sqlite.prepare(
        "INSERT INTO chunks_fts(seg_tokens, chunk_id, style_id) VALUES (?, ?, ?)",
      );

      for (const ch of params.chunks) {
        this.db
          .insert(schema.chunks)
          .values({
            id: ch.id,
            documentId: params.doc.id,
            styleId: params.doc.styleId,
            channel: ch.channel,
            lang: ch.lang,
            isHeldOut: ch.isHeldOut,
            chunkIndex: ch.chunkIndex,
            text: ch.text,
            segTokens: ch.segTokens,
          })
          .run();

        insertFts.run(ch.segTokens, ch.id, params.doc.styleId);
      }
    });
    tx();
  }

  listChunks(
    styleId: string,
    filter?: { isHeldOut?: boolean; lang?: Lang; channel?: Channel },
  ): ChunkRow[] {
    const conditions = [eq(schema.chunks.styleId, styleId)];
    if (filter?.isHeldOut !== undefined) {
      conditions.push(eq(schema.chunks.isHeldOut, filter.isHeldOut ? 1 : 0));
    }
    if (filter?.lang !== undefined) {
      conditions.push(eq(schema.chunks.lang, filter.lang));
    }
    if (filter?.channel !== undefined) {
      conditions.push(eq(schema.chunks.channel, filter.channel));
    }
    return this.db
      .select()
      .from(schema.chunks)
      .where(and(...conditions))
      .all();
  }

  // --- Profiles ---

  saveProfileVersion(
    styleId: string,
    profile: StyleProfile,
    extractorModel: string,
  ): ProfileVersionRow {
    const existing = this.db
      .select({ version: schema.profileVersions.version })
      .from(schema.profileVersions)
      .where(eq(schema.profileVersions.styleId, styleId))
      .orderBy(desc(schema.profileVersions.version))
      .get();

    const nextVersion = (existing?.version ?? 0) + 1;
    const versionedProfile: StyleProfile = { ...profile, version: nextVersion };
    const id = `prof_${randomUUID().slice(0, 12)}`;
    const row: ProfileVersionRow = {
      id,
      styleId,
      version: nextVersion,
      profileJson: JSON.stringify(versionedProfile),
      extractorModel,
      createdAt: Date.now(),
    };

    const tx = this.sqlite.transaction(() => {
      this.db.insert(schema.profileVersions).values(row).run();
      this.db
        .update(schema.styles)
        .set({ activeProfileId: id })
        .where(eq(schema.styles.id, styleId))
        .run();
    });
    tx();

    return row;
  }

  getActiveProfile(styleId: string): StyleProfile | undefined {
    const style = this.getStyle(styleId);
    if (!style) return undefined;

    if (style.activeProfileId) {
      const row = this.db
        .select()
        .from(schema.profileVersions)
        .where(eq(schema.profileVersions.id, style.activeProfileId))
        .get();
      if (row) return JSON.parse(row.profileJson) as StyleProfile;
    }

    const latest = this.db
      .select()
      .from(schema.profileVersions)
      .where(eq(schema.profileVersions.styleId, styleId))
      .orderBy(desc(schema.profileVersions.version))
      .get();
    return latest ? (JSON.parse(latest.profileJson) as StyleProfile) : undefined;
  }

  // --- Sessions & Drafts ---

  createSession(input: {
    id?: string;
    styleId: string;
    mode: "interactive" | "instant";
    state: string;
    request: GenerateRequest;
  }): SessionRow {
    const now = Date.now();
    const row: SessionRow = {
      id: input.id ?? `sess_${randomUUID().slice(0, 12)}`,
      styleId: input.styleId,
      mode: input.mode,
      state: input.state,
      interviewRound: 0,
      requestJson: JSON.stringify(input.request),
      masterBriefJson: null,
      questionsJson: null,
      answersJson: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(schema.sessions).values(row).run();
    return row;
  }

  getSession(sessionId: string): SessionRow | undefined {
    return this.db.select().from(schema.sessions).where(eq(schema.sessions.id, sessionId)).get();
  }

  requireSession(sessionId: string): SessionRow {
    const row = this.getSession(sessionId);
    if (!row) {
      throw new RealTalkError("SESSION_NOT_FOUND", `Session "${sessionId}" not found`);
    }
    return row;
  }

  updateSession(
    sessionId: string,
    patch: {
      state?: string;
      interviewRound?: number;
      masterBrief?: MasterBrief;
      questions?: InterviewQuestion[];
      answers?: InterviewAnswer[];
    },
  ): void {
    const values: Partial<typeof schema.sessions.$inferInsert> = {
      updatedAt: Date.now(),
    };
    if (patch.state !== undefined) values.state = patch.state;
    if (patch.interviewRound !== undefined) values.interviewRound = patch.interviewRound;
    if (patch.masterBrief !== undefined) values.masterBriefJson = JSON.stringify(patch.masterBrief);
    if (patch.questions !== undefined) values.questionsJson = JSON.stringify(patch.questions);
    if (patch.answers !== undefined) values.answersJson = JSON.stringify(patch.answers);

    this.db.update(schema.sessions).set(values).where(eq(schema.sessions.id, sessionId)).run();
  }

  saveDraft(input: {
    id?: string;
    styleId: string;
    sessionId?: string;
    kind: "generate" | "personalize";
    channel: Channel;
    attempt: number;
    formatted: FormattedChannelDraft;
    report: QualityReport;
    tokenUsage: TokenUsage;
  }): DraftOutput {
    const id = input.id ?? `dr_${randomUUID().slice(0, 12)}`;
    const row: typeof schema.drafts.$inferInsert = {
      id,
      styleId: input.styleId,
      sessionId: input.sessionId ?? null,
      kind: input.kind,
      channel: input.channel,
      attempt: input.attempt,
      formattedJson: JSON.stringify(input.formatted),
      reportJson: JSON.stringify(input.report),
      tokenUsageJson: JSON.stringify(input.tokenUsage),
      createdAt: Date.now(),
    };
    this.db.insert(schema.drafts).values(row).run();

    return {
      id,
      channel: input.channel,
      attempt: input.attempt,
      formatted: input.formatted,
      report: input.report,
      tokenUsage: input.tokenUsage,
    };
  }

  listDraftsBySession(sessionId: string): DraftOutput[] {
    const rows = this.db
      .select()
      .from(schema.drafts)
      .where(eq(schema.drafts.sessionId, sessionId))
      .all();
    return rows.map((r) => ({
      id: r.id,
      channel: r.channel as Channel,
      attempt: r.attempt,
      formatted: JSON.parse(r.formattedJson) as FormattedChannelDraft,
      report: JSON.parse(r.reportJson) as QualityReport,
      tokenUsage: JSON.parse(r.tokenUsageJson) as TokenUsage,
    }));
  }

  // --- Eval Datasets & Runs ---

  saveEvalDataset(styleId: string, items: EvalDatasetItem[]): EvalDatasetRow {
    const row: EvalDatasetRow = {
      id: `ds_${randomUUID().slice(0, 12)}`,
      styleId,
      itemsJson: JSON.stringify(items),
      createdAt: Date.now(),
    };
    this.db.insert(schema.evalDatasets).values(row).run();
    return row;
  }

  getLatestEvalDataset(styleId: string): { id: string; items: EvalDatasetItem[] } | undefined {
    const row = this.db
      .select()
      .from(schema.evalDatasets)
      .where(eq(schema.evalDatasets.styleId, styleId))
      .orderBy(desc(schema.evalDatasets.createdAt))
      .get();
    if (!row) return undefined;
    return { id: row.id, items: JSON.parse(row.itemsJson) as EvalDatasetItem[] };
  }

  saveEvalRun(report: EvalRunReport, details: unknown): EvalRunRow {
    const row: EvalRunRow = {
      id: report.runId,
      datasetId: report.datasetId,
      modelId: report.modelId,
      avgFoolScore: report.realTalkAvgFoolScore,
      avgSlopRate: report.avgSlopPer1k,
      detailsJson: JSON.stringify(details),
      createdAt: Date.now(),
    };
    this.db.insert(schema.evalRuns).values(row).run();
    return row;
  }
}

export { schema };
