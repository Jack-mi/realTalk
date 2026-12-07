import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  isActive: integer("is_active").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

export const savedPrompts = sqliteTable("saved_prompts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  template: text("template").notNull(),
  defaultChannelsJson: text("default_channels_json").notNull(),
  isBuiltin: integer("is_builtin").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

export const usageLogs = sqliteTable("usage_logs", {
  id: text("id").primaryKey(),
  operation: text("operation").notNull(),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
  estimatedCostUsd: real("estimated_cost_usd").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

export const styles = sqliteTable("styles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  isSelf: integer("is_self").notNull().default(0),
  activeProfileId: text("active_profile_id"),
  workspaceId: text("workspace_id").notNull().default("default"),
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
  rawText: text("raw_text"),
  cleanText: text("clean_text").notNull(),
  unitCount: integer("unit_count").notNull(),
  cleaningMetaJson: text("cleaning_meta_json"),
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

export const chunkEmbeddings = sqliteTable("chunk_embeddings", {
  chunkId: text("chunk_id")
    .primaryKey()
    .references(() => chunks.id, { onDelete: "cascade" }),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  embeddingModel: text("embedding_model").notNull(),
  dimensions: integer("dimensions").notNull(),
  vectorJson: text("vector_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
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
  anglesJson: text("angles_json"),
  selectedAngleId: text("selected_angle_id"),
  refinementHistoryJson: text("refinement_history_json"),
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
  profileVersion: integer("profile_version"),
  avgFoolScore: real("avg_fool_score").notNull(),
  avgSlopRate: real("avg_slop_rate").notNull(),
  avgRubricScore: real("avg_rubric_score"),
  detailsJson: text("details_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const observations = sqliteTable("observations", {
  id: text("id").primaryKey(),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  draftId: text("draft_id"),
  channel: text("channel").notNull(),
  lang: text("lang").notNull(),
  originalText: text("original_text").notNull(),
  finalText: text("final_text").notNull(),
  diffSummary: text("diff_summary").notNull(),
  caughtReasonsJson: text("caught_reasons_json").notNull(),
  processed: integer("processed").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

export const compiledArtifacts = sqliteTable("compiled_artifacts", {
  id: text("id").primaryKey(),
  styleId: text("style_id")
    .notNull()
    .references(() => styles.id, { onDelete: "cascade" }),
  agentName: text("agent_name").notNull(),
  modelId: text("model_id").notNull(),
  optimizer: text("optimizer").notNull(),
  artifactJson: text("artifact_json").notNull(),
  baselineScore: real("baseline_score").notNull(),
  compiledScore: real("compiled_score").notNull(),
  createdAt: integer("created_at").notNull(),
});
