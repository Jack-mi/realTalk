import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const styles = sqliteTable("styles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  isSelf: integer("is_self").notNull().default(0),
  activeProfileId: text("active_profile_id"),
  createdAt: integer("created_at").notNull(),
});

export const documents = sqliteTable("documents", {
  id: text("id").primaryKey(),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  sourceType: text("source_type").notNull(),
  sourceRef: text("source_ref").notNull(),
  sourceLabel: text("source_label").notNull(),
  title: text("title"),
  contentHash: text("content_hash").notNull(),
  clusterId: text("cluster_id").notNull(),
  lang: text("lang").notNull(),
  channel: text("channel"),
  isHeldOut: integer("is_held_out").notNull().default(0),
  cleanText: text("clean_text").notNull(),
  unitCount: integer("unit_count").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const chunks = sqliteTable("chunks", {
  id: text("id").primaryKey(),
  documentId: text("document_id")
    .notNull()
    .references(() => documents.id, { onDelete: "cascade" }),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  channel: text("channel"),
  lang: text("lang").notNull(),
  isHeldOut: integer("is_held_out").notNull().default(0),
  chunkIndex: integer("chunk_index").notNull(),
  text: text("text").notNull(),
  segTokens: text("seg_tokens").notNull(),
});

export const profileVersions = sqliteTable("profile_versions", {
  id: text("id").primaryKey(),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  profileJson: text("profile_json").notNull(),
  extractorModel: text("extractor_model").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  mode: text("mode").notNull(),
  state: text("state").notNull(),
  interviewRound: integer("interview_round").notNull().default(0),
  requestJson: text("request_json").notNull(),
  masterBriefJson: text("master_brief_json"),
  questionsJson: text("questions_json"),
  answersJson: text("answers_json"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const drafts = sqliteTable("drafts", {
  id: text("id").primaryKey(),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  sessionId: text("session_id").references(() => sessions.id, { onDelete: "set null" }),
  kind: text("kind").notNull(),
  channel: text("channel").notNull(),
  attempt: integer("attempt").notNull().default(1),
  formattedJson: text("formatted_json").notNull(),
  reportJson: text("report_json").notNull(),
  tokenUsageJson: text("token_usage_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const evalDatasets = sqliteTable("eval_datasets", {
  id: text("id").primaryKey(),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  itemsJson: text("items_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const evalRuns = sqliteTable("eval_runs", {
  id: text("id").primaryKey(),
  datasetId: text("dataset_id")
    .notNull()
    .references(() => evalDatasets.id, { onDelete: "cascade" }),
  modelId: text("model_id").notNull(),
  avgFoolScore: real("avg_fool_score").notNull(),
  avgSlopRate: real("avg_slop_rate").notNull(),
  detailsJson: text("details_json").notNull(),
  createdAt: integer("created_at").notNull(),
});
