import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type AngleOption,
  type Channel,
  type CompiledArtifact,
  type DraftOutput,
  type EvalDatasetItem,
  type EvalRunReport,
  type FormattedChannelDraft,
  type GenerateRequest,
  type InterviewAnswer,
  type InterviewQuestion,
  type Lang,
  type MasterBrief,
  type ObservationRecord,
  type QualityReport,
  RealTalkError,
  type SavedPromptInfo,
  type StyleProfile,
  type TokenUsage,
  type UsageSummary,
  type WorkspaceInfo,
} from "@realtalk/core";
import Database from "better-sqlite3";
import { and, desc, eq, gte } from "drizzle-orm";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import * as schema from "./schema.js";

export type StyleRow = typeof schema.styles.$inferSelect;
export type DocumentRow = typeof schema.documents.$inferSelect;
export type ChunkRow = typeof schema.chunks.$inferSelect;
export type ProfileVersionRow = typeof schema.profileVersions.$inferSelect;
export type SessionRow = typeof schema.sessions.$inferSelect;
export type DraftRow = typeof schema.drafts.$inferSelect;
export type EvalDatasetRow = typeof schema.evalDatasets.$inferSelect;
export type EvalRunRow = typeof schema.evalRuns.$inferSelect;

const BUILTIN_PROMPTS: Array<{
  name: string;
  description: string;
  template: string;
  defaultChannels: Channel[];
}> = [
  {
    name: "paper-breakdown",
    description: "AI 论文深度拆解（问题定义、核心方法、消融实验与工程局限）",
    template:
      "拆解论文《{{topic}}》：讲清楚它到底解决了什么真问题、核心机制与已有方案的本质差异、关键实验数字及工程落地边界。",
    defaultChannels: ["wechat", "newsletter"],
  },
  {
    name: "model-eval",
    description: "新模型 / 新工具横向实测横评",
    template:
      "基于一手实测对比 {{topic}}：给出具体测试任务、延迟/成本/准确度对照，不写空泛赞美，直接给出适用场景与不推荐场景。",
    defaultChannels: ["x", "wechat"],
  },
  {
    name: "weekly-digest",
    description: "AI 工程周报 / 信息流精选点评",
    template:
      "整理本周 {{topic}} 相关技术动态：按“值得跟进 / 过度炒作”筛选核心事件，每条给出 2-3 句辣评与工程影响判断。",
    defaultChannels: ["newsletter"],
  },
  {
    name: "pr-to-thread",
    description: "从代码变更 / PR / Benchmark 生成传播向 Thread",
    template:
      "基于本次改动 {{topic}} 写一条技术传播内容：开头直接抛核心优化前后数字对比，拆解关键改动点与踩坑结论。",
    defaultChannels: ["x", "xiaohongshu"],
  },
];

export function slugifyStyleName(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii && /^[a-z0-9-]+$/.test(ascii)) {
    return ascii;
  }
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
  readonly vecEnabled: boolean;
  private vecTableDims?: number;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.sqlite = new Database(dbPath);
    this.sqlite.pragma("journal_mode = WAL");
    this.sqlite.pragma("foreign_keys = ON");
    this.sqlite.pragma("busy_timeout = 5000");

    let vecLoaded = false;
    try {
      sqliteVec.load(this.sqlite);
      vecLoaded = true;
    } catch {
      vecLoaded = false;
    }
    this.vecEnabled = vecLoaded;

    this.db = drizzle(this.sqlite, { schema });
    this.migrate();
    this.seedDefaults();
  }

  private ensureColumn(table: string, column: string, ddlType: string): void {
    const cols = this.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === column)) {
      this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
    }
  }

  private migrate(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS saved_prompts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        template TEXT NOT NULL,
        default_channels_json TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_logs (
        id TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS styles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_self INTEGER NOT NULL DEFAULT 0,
        active_profile_id TEXT,
        workspace_id TEXT NOT NULL DEFAULT 'default',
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
        raw_text TEXT,
        clean_text TEXT NOT NULL,
        unit_count INTEGER NOT NULL,
        cleaning_meta_json TEXT,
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

      CREATE TABLE IF NOT EXISTS chunk_embeddings (
        chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        embedding_model TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_style_model
        ON chunk_embeddings(style_id, embedding_model, dimensions);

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
        angles_json TEXT,
        selected_angle_id TEXT,
        refinement_history_json TEXT,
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
        profile_version INTEGER,
        avg_fool_score REAL NOT NULL,
        avg_slop_rate REAL NOT NULL,
        avg_rubric_score REAL,
        details_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS observations (
        id TEXT PRIMARY KEY,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        draft_id TEXT,
        channel TEXT NOT NULL,
        lang TEXT NOT NULL,
        original_text TEXT NOT NULL,
        final_text TEXT NOT NULL,
        diff_summary TEXT NOT NULL,
        caught_reasons_json TEXT NOT NULL,
        processed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS compiled_artifacts (
        id TEXT PRIMARY KEY,
        style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
        agent_name TEXT NOT NULL,
        model_id TEXT NOT NULL,
        optimizer TEXT NOT NULL,
        artifact_json TEXT NOT NULL,
        baseline_score REAL NOT NULL,
        compiled_score REAL NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_compiled_artifacts_lookup
        ON compiled_artifacts(style_id, agent_name, model_id);
    `);

    this.ensureColumn("styles", "workspace_id", "TEXT NOT NULL DEFAULT 'default'");
    this.ensureColumn("documents", "raw_text", "TEXT");
    this.ensureColumn("documents", "cleaning_meta_json", "TEXT");
    this.ensureColumn("sessions", "angles_json", "TEXT");
    this.ensureColumn("sessions", "selected_angle_id", "TEXT");
    this.ensureColumn("sessions", "refinement_history_json", "TEXT");
    this.ensureColumn("eval_runs", "profile_version", "INTEGER");
    this.ensureColumn("eval_runs", "avg_rubric_score", "REAL");
  }

  private seedDefaults(): void {
    const existingDefault = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, "default"))
      .get();
    if (!existingDefault) {
      this.db
        .insert(schema.workspaces)
        .values({
          id: "default",
          name: "Default Workspace",
          isActive: 1,
          createdAt: Date.now(),
        })
        .run();
    }

    const existingPrompts = this.db.select().from(schema.savedPrompts).all();
    if (existingPrompts.length === 0) {
      const now = Date.now();
      for (const p of BUILTIN_PROMPTS) {
        this.db
          .insert(schema.savedPrompts)
          .values({
            id: `pr_builtin_${p.name}`,
            workspaceId: "default",
            name: p.name,
            description: p.description,
            template: p.template,
            defaultChannelsJson: JSON.stringify(p.defaultChannels),
            isBuiltin: 1,
            updatedAt: now,
          })
          .run();
      }
    }
  }

  close(): void {
    this.sqlite.close();
  }

  // --- Workspaces & Saved Prompts & Usage ---

  listWorkspaces(): WorkspaceInfo[] {
    return this.db
      .select()
      .from(schema.workspaces)
      .all()
      .map((w) => ({
        id: w.id,
        name: w.name,
        isActive: Boolean(w.isActive),
        createdAt: w.createdAt,
      }));
  }

  getActiveWorkspace(): WorkspaceInfo {
    const active = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.isActive, 1))
      .get();
    if (active) {
      return {
        id: active.id,
        name: active.name,
        isActive: true,
        createdAt: active.createdAt,
      };
    }
    return { id: "default", name: "Default Workspace", isActive: true, createdAt: Date.now() };
  }

  createWorkspace(input: { id?: string; name: string }): WorkspaceInfo {
    const id = input.id ? slugifyStyleName(input.id) : slugifyStyleName(input.name);
    const existing = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, id))
      .get();
    if (existing) {
      throw new RealTalkError("VALIDATION_ERROR", `Workspace "${id}" already exists`);
    }
    const now = Date.now();
    this.db
      .insert(schema.workspaces)
      .values({ id, name: input.name.trim(), isActive: 0, createdAt: now })
      .run();
    return { id, name: input.name.trim(), isActive: false, createdAt: now };
  }

  useWorkspace(workspaceId: string): WorkspaceInfo {
    const target = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspaceId))
      .get();
    if (!target) {
      throw new RealTalkError("VALIDATION_ERROR", `Workspace "${workspaceId}" not found`);
    }
    const tx = this.sqlite.transaction(() => {
      this.db.update(schema.workspaces).set({ isActive: 0 }).run();
      this.db
        .update(schema.workspaces)
        .set({ isActive: 1 })
        .where(eq(schema.workspaces.id, workspaceId))
        .run();
    });
    tx();
    return {
      id: target.id,
      name: target.name,
      isActive: true,
      createdAt: target.createdAt,
    };
  }

  listSavedPrompts(workspaceId?: string): SavedPromptInfo[] {
    const activeWs = workspaceId ?? this.getActiveWorkspace().id;
    const rows = this.db.select().from(schema.savedPrompts).all();
    const byName = new Map<string, SavedPromptInfo>();
    for (const r of rows) {
      if (r.workspaceId !== "default" && r.workspaceId !== activeWs) continue;
      const item: SavedPromptInfo = {
        id: r.id,
        workspaceId: r.workspaceId,
        name: r.name,
        description: r.description,
        template: r.template,
        defaultChannels: JSON.parse(r.defaultChannelsJson) as Channel[],
        isBuiltin: Boolean(r.isBuiltin),
        updatedAt: r.updatedAt,
      };
      const prev = byName.get(r.name);
      if (!prev || r.workspaceId === activeWs || !item.isBuiltin) {
        byName.set(r.name, item);
      }
    }
    return [...byName.values()];
  }

  getSavedPrompt(name: string, workspaceId?: string): SavedPromptInfo | undefined {
    return this.listSavedPrompts(workspaceId).find((p) => p.name === name);
  }

  savePrompt(input: {
    name: string;
    description: string;
    template: string;
    defaultChannels?: Channel[];
    workspaceId?: string;
  }): SavedPromptInfo {
    const workspaceId = input.workspaceId ?? this.getActiveWorkspace().id;
    const existing = this.db
      .select()
      .from(schema.savedPrompts)
      .where(
        and(
          eq(schema.savedPrompts.workspaceId, workspaceId),
          eq(schema.savedPrompts.name, input.name),
          eq(schema.savedPrompts.isBuiltin, 0),
        ),
      )
      .get();

    const now = Date.now();
    const channels = input.defaultChannels ?? ["wechat"];
    if (existing) {
      this.db
        .update(schema.savedPrompts)
        .set({
          description: input.description,
          template: input.template,
          defaultChannelsJson: JSON.stringify(channels),
          updatedAt: now,
        })
        .where(eq(schema.savedPrompts.id, existing.id))
        .run();
      return {
        id: existing.id,
        workspaceId,
        name: input.name,
        description: input.description,
        template: input.template,
        defaultChannels: channels,
        isBuiltin: false,
        updatedAt: now,
      };
    }

    const id = `pr_${randomUUID().slice(0, 10)}`;
    this.db
      .insert(schema.savedPrompts)
      .values({
        id,
        workspaceId,
        name: input.name,
        description: input.description,
        template: input.template,
        defaultChannelsJson: JSON.stringify(channels),
        isBuiltin: 0,
        updatedAt: now,
      })
      .run();
    return {
      id,
      workspaceId,
      name: input.name,
      description: input.description,
      template: input.template,
      defaultChannels: channels,
      isBuiltin: false,
      updatedAt: now,
    };
  }

  removeSavedPrompt(name: string, workspaceId?: string): boolean {
    const ws = workspaceId ?? this.getActiveWorkspace().id;
    const row = this.db
      .select()
      .from(schema.savedPrompts)
      .where(
        and(
          eq(schema.savedPrompts.workspaceId, ws),
          eq(schema.savedPrompts.name, name),
          eq(schema.savedPrompts.isBuiltin, 0),
        ),
      )
      .get();
    if (!row) return false;
    this.db.delete(schema.savedPrompts).where(eq(schema.savedPrompts.id, row.id)).run();
    return true;
  }

  logUsage(entry: {
    operation: string;
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd?: number;
  }): void {
    this.db
      .insert(schema.usageLogs)
      .values({
        id: `usg_${randomUUID().slice(0, 12)}`,
        operation: entry.operation,
        provider: entry.provider,
        model: entry.model,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        estimatedCostUsd: entry.estimatedCostUsd ?? 0,
        createdAt: Date.now(),
      })
      .run();
  }

  getUsageSummary(days = 30): UsageSummary {
    const since = Date.now() - days * 86_400_000;
    const rows = this.db
      .select()
      .from(schema.usageLogs)
      .where(gte(schema.usageLogs.createdAt, since))
      .all();

    const byModelMap = new Map<
      string,
      {
        model: string;
        calls: number;
        inputTokens: number;
        outputTokens: number;
        estimatedCostUsd: number;
      }
    >();

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let estimatedCostUsd = 0;

    for (const r of rows) {
      totalInputTokens += r.inputTokens;
      totalOutputTokens += r.outputTokens;
      estimatedCostUsd += r.estimatedCostUsd;
      const prev = byModelMap.get(r.model) ?? {
        model: r.model,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
      };
      prev.calls += 1;
      prev.inputTokens += r.inputTokens;
      prev.outputTokens += r.outputTokens;
      prev.estimatedCostUsd += r.estimatedCostUsd;
      byModelMap.set(r.model, prev);
    }

    return {
      days,
      totalCalls: rows.length,
      totalInputTokens,
      totalOutputTokens,
      estimatedCostUsd,
      byModel: [...byModelMap.values()],
    };
  }

  // --- Styles ---

  createStyle(input: {
    id?: string;
    name: string;
    isSelf?: boolean;
    workspaceId?: string;
  }): StyleRow {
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
      workspaceId: input.workspaceId ?? this.getActiveWorkspace().id,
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

  listStyles(workspaceId?: string): StyleRow[] {
    if (workspaceId) {
      return this.db
        .select()
        .from(schema.styles)
        .where(eq(schema.styles.workspaceId, workspaceId))
        .orderBy(desc(schema.styles.createdAt))
        .all();
    }
    return this.db.select().from(schema.styles).orderBy(desc(schema.styles.createdAt)).all();
  }

  // --- Documents, Chunks & Vector Embeddings ---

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

  hasDocumentSourceRef(styleId: string, sourceRef: string): boolean {
    const found = this.db
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(and(eq(schema.documents.styleId, styleId), eq(schema.documents.sourceRef, sourceRef)))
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
    doc: Omit<DocumentRow, "createdAt" | "rawText" | "cleaningMetaJson"> & {
      rawText?: string | null;
      cleaningMetaJson?: string | null;
    };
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
        .values({
          ...params.doc,
          rawText: params.doc.rawText ?? null,
          cleaningMetaJson: params.doc.cleaningMetaJson ?? null,
          createdAt: now,
        })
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

  updateDocumentCleanTextAndChunks(params: {
    documentId: string;
    styleId: string;
    cleanText: string;
    contentHash: string;
    unitCount: number;
    cleaningMetaJson?: string | null;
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
    const tx = this.sqlite.transaction(() => {
      this.sqlite
        .prepare("DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)")
        .run(params.documentId);
      this.db.delete(schema.chunks).where(eq(schema.chunks.documentId, params.documentId)).run();

      this.db
        .update(schema.documents)
        .set({
          cleanText: params.cleanText,
          contentHash: params.contentHash,
          unitCount: params.unitCount,
          ...(params.cleaningMetaJson !== undefined
            ? { cleaningMetaJson: params.cleaningMetaJson }
            : {}),
        })
        .where(eq(schema.documents.id, params.documentId))
        .run();

      const insertFts = this.sqlite.prepare(
        "INSERT INTO chunks_fts(seg_tokens, chunk_id, style_id) VALUES (?, ?, ?)",
      );
      for (const ch of params.chunks) {
        this.db
          .insert(schema.chunks)
          .values({
            id: ch.id,
            documentId: params.documentId,
            styleId: params.styleId,
            channel: ch.channel,
            lang: ch.lang,
            isHeldOut: ch.isHeldOut,
            chunkIndex: ch.chunkIndex,
            text: ch.text,
            segTokens: ch.segTokens,
          })
          .run();
        insertFts.run(ch.segTokens, ch.id, params.styleId);
      }
    });
    tx();
  }

  deleteDocumentAndFts(documentId: string): void {
    const tx = this.sqlite.transaction(() => {
      this.sqlite
        .prepare("DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)")
        .run(documentId);
      this.db.delete(schema.documents).where(eq(schema.documents.id, documentId)).run();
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

  ensureVecTable(dimensions: number): boolean {
    if (!this.vecEnabled) return false;
    if (this.vecTableDims === dimensions) return true;
    try {
      const existing = this.sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chunks_vec'")
        .get() as { sql?: string } | undefined;
      if (existing?.sql && !existing.sql.includes(`float[${dimensions}]`)) {
        this.sqlite.exec("DROP TABLE IF EXISTS chunks_vec");
      }
      this.sqlite.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
          chunk_id TEXT PRIMARY KEY,
          style_id TEXT PARTITION KEY,
          embedding float[${dimensions}]
        )
      `);
      this.vecTableDims = dimensions;
      return true;
    } catch {
      return false;
    }
  }

  upsertChunkEmbeddings(
    items: Array<{
      chunkId: string;
      styleId: string;
      embeddingModel: string;
      vector: number[];
    }>,
  ): void {
    if (items.length === 0) return;
    const dims = items[0]!.vector.length;
    const hasVec = this.ensureVecTable(dims);
    const now = Date.now();

    const tx = this.sqlite.transaction(() => {
      const upsertStmt = this.sqlite.prepare(
        `INSERT INTO chunk_embeddings(chunk_id, style_id, embedding_model, dimensions, vector_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chunk_id) DO UPDATE SET
           embedding_model = excluded.embedding_model,
           dimensions = excluded.dimensions,
           vector_json = excluded.vector_json,
           updated_at = excluded.updated_at`,
      );

      const delVec = hasVec
        ? this.sqlite.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?")
        : undefined;
      const insVec = hasVec
        ? this.sqlite.prepare(
            "INSERT INTO chunks_vec(chunk_id, style_id, embedding) VALUES (?, ?, ?)",
          )
        : undefined;

      for (const item of items) {
        upsertStmt.run(
          item.chunkId,
          item.styleId,
          item.embeddingModel,
          item.vector.length,
          JSON.stringify(item.vector),
          now,
        );
        if (delVec && insVec && item.vector.length === dims) {
          delVec.run(item.chunkId);
          insVec.run(item.chunkId, item.styleId, new Float32Array(item.vector));
        }
      }
    });
    tx();
  }

  listChunkEmbeddings(
    styleId: string,
    embeddingModel?: string,
  ): Array<{
    chunkId: string;
    embeddingModel: string;
    dimensions: number;
    vector: number[];
  }> {
    const rows = embeddingModel
      ? this.db
          .select()
          .from(schema.chunkEmbeddings)
          .where(
            and(
              eq(schema.chunkEmbeddings.styleId, styleId),
              eq(schema.chunkEmbeddings.embeddingModel, embeddingModel),
            ),
          )
          .all()
      : this.db
          .select()
          .from(schema.chunkEmbeddings)
          .where(eq(schema.chunkEmbeddings.styleId, styleId))
          .all();

    return rows.map((r) => ({
      chunkId: r.chunkId,
      embeddingModel: r.embeddingModel,
      dimensions: r.dimensions,
      vector: JSON.parse(r.vectorJson) as number[],
    }));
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

  listProfileVersions(styleId: string): Array<{
    id: string;
    version: number;
    extractorModel: string;
    createdAt: number;
    profile: StyleProfile;
  }> {
    this.requireStyle(styleId);
    const rows = this.db
      .select()
      .from(schema.profileVersions)
      .where(eq(schema.profileVersions.styleId, styleId))
      .orderBy(desc(schema.profileVersions.version))
      .all();
    return rows.map((r) => ({
      id: r.id,
      version: r.version,
      extractorModel: r.extractorModel,
      createdAt: r.createdAt,
      profile: JSON.parse(r.profileJson) as StyleProfile,
    }));
  }

  rollbackProfile(styleId: string, targetVersion?: number): StyleProfile {
    const style = this.requireStyle(styleId);
    const versions = this.listProfileVersions(styleId);
    if (versions.length === 0) {
      throw new RealTalkError("CORPUS_INSUFFICIENT", `No profile versions exist for "${styleId}"`);
    }

    const chosen = targetVersion
      ? versions.find((v) => v.version === targetVersion)
      : versions.find((v) => v.id !== style.activeProfileId);

    if (!chosen) {
      throw new RealTalkError(
        "VALIDATION_ERROR",
        targetVersion
          ? `Profile version v${targetVersion} not found for "${styleId}"`
          : `No previous profile version available to rollback for "${styleId}"`,
      );
    }

    this.db
      .update(schema.styles)
      .set({ activeProfileId: chosen.id })
      .where(eq(schema.styles.id, styleId))
      .run();
    return chosen.profile;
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
      anglesJson: null,
      selectedAngleId: null,
      refinementHistoryJson: null,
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
      angles?: AngleOption[];
      selectedAngleId?: string;
      refinementHistory?: Array<{ instruction: string; channel?: Channel; timestamp: number }>;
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
    if (patch.angles !== undefined) values.anglesJson = JSON.stringify(patch.angles);
    if (patch.selectedAngleId !== undefined) values.selectedAngleId = patch.selectedAngleId;
    if (patch.refinementHistory !== undefined) {
      values.refinementHistoryJson = JSON.stringify(patch.refinementHistory);
    }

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

  getDraft(draftId: string): (DraftOutput & { styleId: string; sessionId?: string }) | undefined {
    const r = this.db.select().from(schema.drafts).where(eq(schema.drafts.id, draftId)).get();
    if (!r) return undefined;
    return {
      id: r.id,
      styleId: r.styleId,
      sessionId: r.sessionId ?? undefined,
      channel: r.channel as Channel,
      attempt: r.attempt,
      formatted: JSON.parse(r.formattedJson) as FormattedChannelDraft,
      report: JSON.parse(r.reportJson) as QualityReport,
      tokenUsage: JSON.parse(r.tokenUsageJson) as TokenUsage,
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

  listDraftsByStyle(styleId: string): DraftOutput[] {
    const rows = this.db
      .select()
      .from(schema.drafts)
      .where(eq(schema.drafts.styleId, styleId))
      .orderBy(desc(schema.drafts.createdAt))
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

  getEvalDatasetById(
    datasetId: string,
    styleId?: string,
  ): { id: string; styleId: string; items: EvalDatasetItem[] } | undefined {
    const row = this.db
      .select()
      .from(schema.evalDatasets)
      .where(
        styleId
          ? and(eq(schema.evalDatasets.id, datasetId), eq(schema.evalDatasets.styleId, styleId))
          : eq(schema.evalDatasets.id, datasetId),
      )
      .get();
    if (!row) return undefined;
    return { id: row.id, styleId: row.styleId, items: JSON.parse(row.itemsJson) as EvalDatasetItem[] };
  }

  saveEvalRun(report: EvalRunReport, details: unknown): EvalRunRow {
    const row: EvalRunRow = {
      id: report.runId,
      datasetId: report.datasetId,
      modelId: report.modelId,
      profileVersion: report.profileVersion ?? null,
      avgFoolScore: report.realTalkAvgFoolScore,
      avgSlopRate: report.avgSlopPer1k,
      avgRubricScore: report.avgRubricScore ?? null,
      detailsJson: JSON.stringify(details),
      createdAt: Date.now(),
    };
    this.db.insert(schema.evalRuns).values(row).run();
    return row;
  }

  listEvalRuns(styleId: string): Array<EvalRunReport & { createdAt: number; details: unknown }> {
    const datasets = this.db
      .select()
      .from(schema.evalDatasets)
      .where(eq(schema.evalDatasets.styleId, styleId))
      .all();
    const dsIds = new Set(datasets.map((d) => d.id));
    if (dsIds.size === 0) return [];

    const runs = this.db
      .select()
      .from(schema.evalRuns)
      .orderBy(schema.evalRuns.createdAt)
      .all()
      .filter((r) => dsIds.has(r.datasetId));

    return runs.map((r) => {
      const details = JSON.parse(r.detailsJson) as {
        report?: Partial<EvalRunReport>;
        items?: unknown;
      };
      return {
        runId: r.id,
        datasetId: r.datasetId,
        modelId: r.modelId,
        profileVersion: r.profileVersion ?? undefined,
        baselineAvgFoolScore: details.report?.baselineAvgFoolScore,
        realTalkAvgFoolScore: r.avgFoolScore,
        avgSlopPer1k: r.avgSlopRate,
        avgStylometricDistance: details.report?.avgStylometricDistance ?? 0,
        avgRubricScore: r.avgRubricScore ?? details.report?.avgRubricScore,
        verbatimFlaggedCount: details.report?.verbatimFlaggedCount ?? 0,
        createdAt: r.createdAt,
        details,
      };
    });
  }

  // --- Observations & Compiled Artifacts ---

  saveObservation(
    input: Omit<ObservationRecord, "id" | "processed" | "createdAt">,
  ): ObservationRecord {
    const record: ObservationRecord = {
      id: `obs_${randomUUID().slice(0, 12)}`,
      ...input,
      processed: false,
      createdAt: Date.now(),
    };
    this.db
      .insert(schema.observations)
      .values({
        id: record.id,
        styleId: record.styleId,
        draftId: record.draftId ?? null,
        channel: record.channel,
        lang: record.lang,
        originalText: record.originalText,
        finalText: record.finalText,
        diffSummary: record.diffSummary,
        caughtReasonsJson: JSON.stringify(record.caughtReasons),
        processed: 0,
        createdAt: record.createdAt,
      })
      .run();
    return record;
  }

  listObservations(styleId: string, onlyUnprocessed = false): ObservationRecord[] {
    const rows = onlyUnprocessed
      ? this.db
          .select()
          .from(schema.observations)
          .where(
            and(eq(schema.observations.styleId, styleId), eq(schema.observations.processed, 0)),
          )
          .orderBy(schema.observations.createdAt)
          .all()
      : this.db
          .select()
          .from(schema.observations)
          .where(eq(schema.observations.styleId, styleId))
          .orderBy(desc(schema.observations.createdAt))
          .all();

    return rows.map((r) => ({
      id: r.id,
      styleId: r.styleId,
      draftId: r.draftId ?? undefined,
      channel: r.channel as Channel,
      lang: r.lang as Lang,
      originalText: r.originalText,
      finalText: r.finalText,
      diffSummary: r.diffSummary,
      caughtReasons: JSON.parse(r.caughtReasonsJson) as string[],
      processed: Boolean(r.processed),
      createdAt: r.createdAt,
    }));
  }

  markObservationsProcessed(ids: string[]): void {
    for (const id of ids) {
      this.db
        .update(schema.observations)
        .set({ processed: 1 })
        .where(eq(schema.observations.id, id))
        .run();
    }
  }

  saveCompiledArtifact(artifact: Omit<CompiledArtifact, "id" | "createdAt">): CompiledArtifact {
    const full: CompiledArtifact = {
      id: `cmp_${randomUUID().slice(0, 12)}`,
      ...artifact,
      createdAt: Date.now(),
    };
    this.sqlite
      .prepare(
        `INSERT INTO compiled_artifacts(id, style_id, agent_name, model_id, optimizer, artifact_json, baseline_score, compiled_score, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(style_id, agent_name, model_id) DO UPDATE SET
           optimizer = excluded.optimizer,
           artifact_json = excluded.artifact_json,
           baseline_score = excluded.baseline_score,
           compiled_score = excluded.compiled_score,
           created_at = excluded.created_at`,
      )
      .run(
        full.id,
        full.styleId,
        full.agentName,
        full.modelId,
        full.optimizer,
        JSON.stringify({ instruction: full.instruction, demos: full.demos }),
        full.baselineScore,
        full.compiledScore,
        full.createdAt,
      );
    return full;
  }

  getCompiledArtifact(
    styleId: string,
    agentName: "writer" | "critic",
    modelId: string,
  ): CompiledArtifact | undefined {
    const row = this.db
      .select()
      .from(schema.compiledArtifacts)
      .where(
        and(
          eq(schema.compiledArtifacts.styleId, styleId),
          eq(schema.compiledArtifacts.agentName, agentName),
          eq(schema.compiledArtifacts.modelId, modelId),
        ),
      )
      .get();
    if (!row) return undefined;
    const payload = JSON.parse(row.artifactJson) as {
      instruction: string;
      demos: CompiledArtifact["demos"];
    };
    return {
      id: row.id,
      styleId: row.styleId,
      agentName: row.agentName as "writer" | "critic",
      modelId: row.modelId,
      optimizer: row.optimizer as "mipro" | "gepa",
      instruction: payload.instruction,
      demos: payload.demos,
      baselineScore: row.baselineScore,
      compiledScore: row.compiledScore,
      createdAt: row.createdAt,
    };
  }
}

export { schema };
