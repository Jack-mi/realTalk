import { z } from "zod";

export type Lang = "zh" | "en";
export const LangSchema = z.enum(["zh", "en"]);

export type Channel = "x" | "newsletter" | "xiaohongshu" | "wechat" | "doc";
export const ChannelSchema = z.enum(["x", "newsletter", "xiaohongshu", "wechat", "doc"]);

export type StyleRegister = "editorial" | "formal_doc";
export const StyleRegisterSchema = z.enum(["editorial", "formal_doc"]);

export type StylePerspective = "first_person" | "institutional" | "third_person";
export const StylePerspectiveSchema = z.enum(["first_person", "institutional", "third_person"]);

export type ShortPostKind = "original" | "quote" | "reply";
export const ShortPostKindSchema = z.enum(["original", "quote", "reply"]);

export type StyleSynthesisMode = "single_author" | "general_human";
export const StyleSynthesisModeSchema = z.enum(["single_author", "general_human"]);

export type LineupEvalMode = "same_author" | "general_human";
export const LineupEvalModeSchema = z.enum(["same_author", "general_human"]);

export interface CorpusSurfaceRates {
  emoji: number;
  emoji_opener: number;
  exclamation: number;
  hashtag: number;
  period_end: number;
  multi_paragraph: number;
  lowercase_start: number;
  n: number;
}

export interface SurfaceAllowances {
  emoji_max: number;
  emoji_opener_allowed: boolean;
  exclamation_max: number;
  hashtags_max: number;
  period_end_allowed?: boolean;
  multi_paragraph_allowed?: boolean;
  lowercase_start_preferred?: boolean;
  corpus_rates?: CorpusSurfaceRates;
  exemplar_counts: {
    emoji: number;
    emoji_opener: number;
    exclamation: number;
    hashtag: number;
    period_end: number;
    multi_paragraph: number;
    lowercase_start: number;
    of: number;
  };
  rule: string;
  at_mentions_allowed: false;
}

export interface ShortPostGroundingPack {
  source_specifics: string[];
  author_specifics: string[];
  specifics: string[];
  author_posts: Array<{ id?: string; kind?: string; text: string }>;
  context_text?: string;
}

export interface ShortPostPromptContext {
  kind: ShortPostKind;
  synthesisMode?: StyleSynthesisMode;
  allowances?: SurfaceAllowances;
  groundingPack?: ShortPostGroundingPack;
  contextText?: string;
  sourceWords?: number;
  hardMaxWords?: number;
  targetLengthRange?: { min: number; target: number; max: number };
}

export interface StyleCalibration {
  exemptRuleIds: string[];
  exemptTerms: string[];
  allowedSelfReferences: string[];
  detectedConventions?: string[];
}

export type AgentRole = "writer" | "critic" | "fast" | "judge";
export const AgentRoleSchema = z.enum(["writer", "critic", "fast", "judge"]);

export type ModelFamily =
  | "anthropic"
  | "openai"
  | "google"
  | "deepseek"
  | "qwen"
  | "moonshot"
  | "zhipu"
  | "minimax"
  | "meta"
  | "unknown";
export const ModelFamilySchema = z.enum([
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "qwen",
  "moonshot",
  "zhipu",
  "minimax",
  "meta",
  "unknown",
]);

export interface ProviderConfig {
  type: "openai" | "google-gemini" | "openrouter";
  apiKeyEnv: string;
  baseUrl?: string;
  apiMode?: "chat" | "responses";
  stream?: boolean;
}

export const ProviderConfigSchema = z.object({
  type: z.enum(["openai", "google-gemini", "openrouter"]),
  apiKeyEnv: z.string().min(1),
  baseUrl: z.string().url().optional(),
  apiMode: z.enum(["chat", "responses"]).optional(),
  stream: z.boolean().optional(),
});

export interface ModelBinding {
  provider: string;
  model: string;
  family?: ModelFamily;
  apiMode?: "chat" | "responses";
  stream?: boolean;
  rpmLimit?: number;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
}

export const ModelBindingSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  family: ModelFamilySchema.optional(),
  apiMode: z.enum(["chat", "responses"]).optional(),
  stream: z.boolean().optional(),
  rpmLimit: z.number().int().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).optional(),
  reasoningEffort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
});

export type CorpusCleanMode = "standard" | "strict" | "off";

export interface CorpusCleaningConfig {
  mode?: CorpusCleanMode;
  stripPlatformChrome?: boolean;
  stripCrossDocBoilerplate?: boolean;
  stripPromoTails?: boolean;
  stripGuestQuotes?: boolean;
  stripNewsRoundups?: boolean;
  authorAliases?: string[];
}

export interface CleaningRemovalStats {
  platformChromeLines: number;
  promoTailBlocks: number;
  crossDocBoilerplateBlocks: number;
  guestQuoteBlocks: number;
  newsRoundupBlocks: number;
  charsBefore: number;
  charsAfter: number;
}

export interface RealTalkConfig {
  dataDir: string;
  providers: Record<string, ProviderConfig>;
  roles: {
    writer: ModelBinding;
    critic?: ModelBinding;
    fast?: ModelBinding;
    judge?: ModelBinding;
    judgeSecondary?: ModelBinding;
  };
  embedding?: {
    provider: string;
    model: string;
    dimensions?: number;
  };
  pricing?: Record<string, { inputPer1M: number; outputPer1M: number }>;
  eval: {
    requireCrossFamilyJudge: boolean;
    requireCrossFamilyCritic: boolean;
    strictCrossFamily: boolean;
    passThreshold: number;
    lineupDistractors: number;
    lineupShuffles: number;
    maxVerifyAttempts: number;
    concurrency: number;
    normalizeLineupText: boolean;
    verbatimThresholdZhUnits: number;
    verbatimThresholdEnWords: number;
  };
  limits: {
    maxInterviewRounds: number;
    maxRewriteAttempts: number;
    maxCriticRevisions: number;
    channelConcurrency: number;
  };
  corpus?: {
    footerPatterns?: string[];
    cleaning?: CorpusCleaningConfig;
  };
  antislop?: {
    whitelistTerms?: string[];
  };
}

export const RealTalkConfigSchema = z.object({
  dataDir: z.string().min(1).default("~/.realtalk"),
  providers: z.record(z.string(), ProviderConfigSchema).default({}),
  roles: z.object({
    writer: ModelBindingSchema,
    critic: ModelBindingSchema.optional(),
    fast: ModelBindingSchema.optional(),
    judge: ModelBindingSchema.optional(),
    judgeSecondary: ModelBindingSchema.optional(),
  }),
  embedding: z
    .object({
      provider: z.string().min(1),
      model: z.string().min(1),
      dimensions: z.number().int().min(32).max(4096).optional(),
    })
    .optional(),
  pricing: z
    .record(
      z.string(),
      z.object({
        inputPer1M: z.number().min(0),
        outputPer1M: z.number().min(0),
      }),
    )
    .optional(),
  eval: z
    .object({
      requireCrossFamilyJudge: z.boolean().default(true),
      requireCrossFamilyCritic: z.boolean().default(true),
      strictCrossFamily: z.boolean().default(false),
      passThreshold: z.number().min(0).max(1).default(0.5),
      lineupDistractors: z.number().int().min(2).max(10).default(4),
      lineupShuffles: z.number().int().min(1).max(10).default(3),
      maxVerifyAttempts: z.number().int().min(1).max(5).default(1),
      concurrency: z.number().int().min(1).max(16).default(6),
      normalizeLineupText: z.boolean().default(true),
      verbatimThresholdZhUnits: z.number().int().min(5).default(15),
      verbatimThresholdEnWords: z.number().int().min(3).default(8),
    })
    .default({
      requireCrossFamilyJudge: true,
      requireCrossFamilyCritic: true,
      strictCrossFamily: false,
      passThreshold: 0.5,
      lineupDistractors: 4,
      lineupShuffles: 3,
      maxVerifyAttempts: 1,
      concurrency: 6,
      normalizeLineupText: true,
      verbatimThresholdZhUnits: 15,
      verbatimThresholdEnWords: 8,
    }),
  limits: z
    .object({
      maxInterviewRounds: z.number().int().min(0).max(5).default(1),
      maxRewriteAttempts: z.number().int().min(1).max(5).default(2),
      maxCriticRevisions: z.number().int().min(1).max(3).default(2),
      channelConcurrency: z.number().int().min(1).max(8).default(2),
    })
    .default({
      maxInterviewRounds: 1,
      maxRewriteAttempts: 2,
      maxCriticRevisions: 2,
      channelConcurrency: 2,
    }),
  corpus: z
    .object({
      footerPatterns: z.array(z.string()).optional(),
      cleaning: z
        .object({
          mode: z.enum(["standard", "strict", "off"]).optional(),
          stripPlatformChrome: z.boolean().optional(),
          stripCrossDocBoilerplate: z.boolean().optional(),
          stripPromoTails: z.boolean().optional(),
          stripGuestQuotes: z.boolean().optional(),
          stripNewsRoundups: z.boolean().optional(),
          authorAliases: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  antislop: z
    .object({
      whitelistTerms: z.array(z.string()).optional(),
    })
    .optional(),
});

export type ErrorCode =
  | "CONFIG_MISSING_PROVIDER"
  | "STYLE_NOT_FOUND"
  | "CORPUS_INSUFFICIENT"
  | "PROSE_GATE_REJECTED"
  | "SESSION_NOT_FOUND"
  | "INVALID_STATE"
  | "SSRF_BLOCKED"
  | "LLM_RATE_LIMITED"
  | "VALIDATION_ERROR";

export interface RealTalkErrorPayload {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export class RealTalkError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RealTalkError";
    this.code = code;
    this.details = details;
  }

  toPayload(): RealTalkErrorPayload {
    return this.details
      ? { code: this.code, message: this.message, details: this.details }
      : { code: this.code, message: this.message };
  }
}

export interface StatValue {
  mean: number;
  stdev: number;
}

export interface SentenceStats extends StatValue {
  p50: number;
  p90: number;
}

export const StatValueSchema = z.object({
  mean: z.number(),
  stdev: z.number(),
});

export const SentenceStatsSchema = StatValueSchema.extend({
  p50: z.number(),
  p90: z.number(),
});

export interface DocLengthStats {
  mean: number;
  p25: number;
  p50: number;
  p75: number;
}

export interface StructuralRates {
  subheadingRate: number;
  listRate: number;
  codeBlockRate: number;
}

export interface StructuralFingerprint {
  archetypes: string[];
  antiPatterns: string[];
  closingHabits: string[];
}

export interface ZhMeasurements {
  docCount: number;
  totalUnits: number;
  docLengthUnits?: DocLengthStats;
  paragraphsPerDoc?: DocLengthStats;
  structuralRates?: StructuralRates;
  sentenceLenUnits: SentenceStats;
  paragraphLenSentences: StatValue & { oneSentenceParaRate: number };
  punctPer1kUnits: Record<string, StatValue>;
  cjkPunctPurity: StatValue;
  panguSpacingRate: StatValue;
  modalParticlesPer1k: StatValue;
  colloquialConnectorsPer1k: StatValue;
  questionRate: StatValue;
  exclamationRate: StatValue;
  pronounRates: { firstPerson: StatValue; secondPerson: StatValue };
  englishMixPer100Units: StatValue;
  emojiPer1kUnits: StatValue;
}

export interface EnMeasurements {
  docCount: number;
  totalWords: number;
  docLengthWords?: DocLengthStats;
  paragraphsPerDoc?: DocLengthStats;
  structuralRates?: StructuralRates;
  sentenceLenWords: SentenceStats;
  paragraphLenSentences: StatValue & { oneSentenceParaRate: number };
  punctPer1kWords: Record<string, StatValue>;
  contractionRate: StatValue;
  questionRate: StatValue;
  exclamationRate: StatValue;
  pronounRates: { firstPerson: StatValue; secondPerson: StatValue; thirdPerson: StatValue };
  emojiPer1kWords: StatValue;
}

export interface MeasurementsBundle {
  zh?: ZhMeasurements;
  en?: EnMeasurements;
  candidates: {
    signaturePhrases: { text: string; lang: Lang; docFreq: number }[];
    openers: string[];
    closers: string[];
  };
}

export interface VoiceDimensions {
  formal_casual: number;
  technical_accessible: number;
  serious_playful: number;
  concise_elaborate: number;
  reserved_expressive: number;
}

export const VoiceDimensionsSchema = z.object({
  formal_casual: z.number().min(1).max(10),
  technical_accessible: z.number().min(1).max(10),
  serious_playful: z.number().min(1).max(10),
  concise_elaborate: z.number().min(1).max(10),
  reserved_expressive: z.number().min(1).max(10),
});

export interface ChannelStyleOverride {
  channel: Channel;
  docCount: number;
  sentenceLenMean?: number;
  docLengthStats?: DocLengthStats;
  hooks: string[];
  closers: string[];
  toneNotes: string;
}

export interface LearnedStyleRule {
  id: string;
  priority: "P0" | "P1" | "P2";
  rule: string;
  rationale: string;
  status: "active" | "pending" | "rejected";
  sourceObservationIds: string[];
  createdAt: string;
}

export interface StyleProfile {
  id: string;
  version: number;
  author: {
    name: string;
    isSelf: boolean;
  };
  languages: Lang[];
  measurements: {
    zh?: ZhMeasurements;
    en?: EnMeasurements;
  };
  voice: VoiceDimensions;
  lexicon: {
    signature: string[];
    preferred: string[];
    avoid: string[];
  };
  templates: {
    hooks: string[];
    transitions: string[];
    closers: string[];
    argumentMoves: string[];
  };
  styleGuideMarkdown: string;
  register?: StyleRegister;
  perspective?: StylePerspective;
  synthesisMode?: StyleSynthesisMode;
  calibration?: StyleCalibration;
  structuralFingerprint?: StructuralFingerprint;
  channelOverrides?: Partial<Record<Channel, ChannelStyleOverride>>;
  learnedRules?: LearnedStyleRule[];
  zeroUsageAvoid?: string[];
  provenance: {
    corpusDocs: number;
    heldOutDocs: number;
    confidence: "high" | "medium" | "low";
    builtAt: string;
    extractorModel: string;
  };
}

export type ProseRejectReason =
  | "binary"
  | "not-prose"
  | "unsegmented"
  | "too-short"
  | "retweet"
  | "guest-or-interview"
  | "news-roundup";

export interface ProseVerdict {
  accepted: boolean;
  reason?: ProseRejectReason;
}

export interface MaskedDocument {
  proseText: string;
  placeholders: Record<string, string>;
}

export type SampleSource =
  | { kind: "file"; path: string; channel?: Channel }
  | { kind: "text"; title?: string; content: string; channel?: Channel }
  | { kind: "url"; url: string; channel?: Channel }
  | { kind: "rss"; feedUrl: string; limit?: number; channel?: Channel }
  | { kind: "site"; url: string; limit?: number; channel?: Channel };

export interface IngestReport {
  styleId: string;
  added: number;
  heldOutCount: number;
  skippedDuplicates: number;
  skippedUnreadable: number;
  skippedReasons: Partial<Record<ProseRejectReason, number>>;
  cleaningSummary?: CleaningRemovalStats;
}

export interface RetrievedExemplar {
  chunkId: string;
  documentId: string;
  sourceLabel: string;
  channel?: Channel;
  lang: Lang;
  text: string;
  score: number;
  fallbackChannel: boolean;
}

export type AntiSlopFix =
  | { type: "delete" }
  | { type: "replace"; with: string[] }
  | { type: "punct"; strategy: "emdash-to-comma-or-period" | "cjk-fullwidth" | "pangu-spacing" }
  | { type: "llm"; instruction: string };

export interface AntiSlopRule {
  id: string;
  tier: "global" | "structure";
  lang: Lang | "any";
  channels?: Channel[];
  kind: "word" | "phrase" | "regex" | "structure";
  pattern: string;
  flags?: string;
  maxPer1k?: number;
  maxPerDoc?: number;
  baselineCalibrated?: boolean;
  severity: "block" | "warn";
  fix: AntiSlopFix;
}

export interface Finding {
  ruleId: string;
  severity: "block" | "warn";
  message: string;
  matchedText: string;
  startOffset: number;
  endOffset: number;
  autoFixable: boolean;
  fix: AntiSlopFix;
}

export interface ChannelSpec {
  channel: Channel;
  allowMarkdown: boolean;
  maxTitleChars?: number;
  maxDigestChars?: number;
  maxBodyWeight?: number;
  recommendedRange?: { min: number; max: number; unit: "char" | "word" };
  splitThread: boolean;
  threadTargetRange?: [number, number];
  hashtagRange?: [number, number];
  maxBoldSentenceRate?: number;
  systemNotes: string;
}

export interface FormattedChannelDraft {
  channel: Channel;
  rawText: string;
  titleOptions?: string[];
  subtitleOrDigest?: string;
  tweets?: string[];
  warnings: string[];
}

export interface TokenUsage {
  input: number;
  output: number;
}

export interface LlmGenerateParams<T> {
  role: AgentRole;
  system: string;
  prompt: string;
  schema?: { parse(raw: unknown): T };
  temperature?: number;
}

export interface LlmResult<T> {
  data: T;
  text: string;
  model: string;
  family: ModelFamily;
  usage: TokenUsage;
}

export interface LlmClient {
  generateText(params: LlmGenerateParams<string>): Promise<LlmResult<string>>;
  generateObject<T>(params: LlmGenerateParams<T>): Promise<LlmResult<T>>;
  embed?(texts: string[]): Promise<number[][]>;
}

export interface BlindLineupJudge {
  evaluate(params: {
    draftText: string;
    styleId: string;
    lang: Lang;
    channel: Channel;
    excludeDocumentIds?: string[];
    shuffles?: number;
  }): Promise<{ report?: QualityReport["lineup"]; warnings: string[]; judgeSameFamily: boolean }>;
}

export interface RetrievalService {
  search(params: {
    styleId: string;
    query: string;
    lang: Lang;
    channel?: Channel;
    limit?: number;
    maxTokenBudget?: number;
    targetLength?: number;
    cohesiveStyle?: boolean;
    shortPostKind?: ShortPostKind;
  }): Promise<RetrievedExemplar[]>;
}

export interface AttachmentInput {
  name: string;
  mimeType: string;
  content: string;
}

export interface InterviewQuestion {
  id: string;
  target: "agent" | "user";
  text: string;
  suggestedAction?: string;
}

export const InterviewQuestionSchema = z.object({
  id: z.string().min(1),
  target: z.enum(["agent", "user"]),
  text: z.string().min(1),
  suggestedAction: z.string().optional(),
});

export interface InterviewAnswer {
  questionId: string;
  answer: string;
}

export const InterviewAnswerSchema = z.object({
  questionId: z.string().min(1),
  answer: z.string(),
});

export interface MasterBrief {
  thesis: string;
  targetAudience: string;
  keyEvidence: string[];
  stance: string;
  constraints: string[];
  concreteFacts?: string[];
  primaryQuotes?: string[];
  artifacts?: string[];
  replyMove?: string;
  replyTrigger?: string;
  replyTone?: string;
}

export const MasterBriefSchema = z.object({
  thesis: z.string().min(1),
  targetAudience: z.string().min(1),
  keyEvidence: z.array(z.string()).default([]),
  stance: z.string().min(1),
  constraints: z.array(z.string()).default([]),
  concreteFacts: z.array(z.string()).default([]),
  primaryQuotes: z.array(z.string()).default([]),
  artifacts: z.array(z.string()).default([]),
  replyMove: z.string().optional(),
  replyTrigger: z.string().optional(),
  replyTone: z.string().optional(),
});

export interface AngleOption {
  id: string;
  title: string;
  angle: string;
  hook: string;
  outline: string[];
  whyItFitsAuthor: string;
}

export const AngleOptionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  angle: z.string().min(1),
  hook: z.string().min(1),
  outline: z.array(z.string().min(1)).min(2),
  whyItFitsAuthor: z.string().min(1),
});

export interface AgentWriterInput {
  brief: MasterBrief;
  profile: StyleProfile;
  exemplars: RetrievedExemplar[];
  channelSpec: ChannelSpec;
  selectedAngle?: AngleOption;
  retryFeedback?: string[];
  variantIndex?: number;
  targetLength?: number;
  targetLengthRange?: { min: number; target: number; max: number };
  shortPost?: ShortPostPromptContext;
}

export interface AgentCriticFlaggedSpan {
  quote: string;
  issue: string;
  instruction?: string;
}

export interface AgentCriticOutput {
  issues: string[];
  flaggedSpans?: AgentCriticFlaggedSpan[];
  revisedDraft: string;
}

export const AgentCriticFlaggedSpanSchema = z.object({
  quote: z.string(),
  issue: z.string(),
  instruction: z.string().optional(),
});

export const AgentCriticOutputSchema = z.object({
  issues: z.array(z.string()),
  flaggedSpans: z.array(AgentCriticFlaggedSpanSchema).default([]),
  revisedDraft: z.string().min(1),
});

export interface GenerateRequest {
  prompt: string;
  styleId: string;
  channels: Channel[];
  mode: "interactive" | "instant";
  verify?: boolean;
  force?: boolean;
  useAngles?: boolean;
  numDrafts?: number;
  promptTemplate?: string;
  workspaceId?: string;
  attachments?: AttachmentInput[];
  sessionId?: string;
  postKind?: ShortPostKind;
  quotedPost?: string;
}

export const GenerateRequestSchema = z.object({
  prompt: z.string().min(1),
  styleId: z.string().min(1),
  channels: z.array(ChannelSchema).min(1),
  mode: z.enum(["interactive", "instant"]).default("instant"),
  verify: z.boolean().optional(),
  force: z.boolean().optional(),
  useAngles: z.boolean().optional(),
  numDrafts: z.number().int().min(1).max(3).optional(),
  promptTemplate: z.string().optional(),
  workspaceId: z.string().optional(),
  attachments: z
    .array(
      z.object({
        name: z.string(),
        mimeType: z.string(),
        content: z.string(),
      }),
    )
    .optional(),
  sessionId: z.string().optional(),
  postKind: ShortPostKindSchema.optional(),
  quotedPost: z.string().optional(),
});

export interface SessionRespondRequest {
  sessionId: string;
  answers: InterviewAnswer[];
  selectedAngleId?: string;
  force?: boolean;
}

export const SessionRespondRequestSchema = z.object({
  sessionId: z.string().min(1),
  answers: z.array(InterviewAnswerSchema).default([]),
  selectedAngleId: z.string().optional(),
  force: z.boolean().optional(),
});

export interface RefineRequest {
  sessionId: string;
  instruction: string;
  channel?: Channel;
  draftId?: string;
}

export const RefineRequestSchema = z.object({
  sessionId: z.string().min(1),
  instruction: z.string().min(1),
  channel: ChannelSchema.optional(),
  draftId: z.string().optional(),
});

export interface PersonalizeRequest {
  text: string;
  styleId: string;
  channel: Channel;
  verify?: boolean;
}

export const PersonalizeRequestSchema = z.object({
  text: z.string().min(1),
  styleId: z.string().min(1),
  channel: ChannelSchema,
  verify: z.boolean().optional(),
});

export interface HumanizeRequest {
  text: string;
  lang?: Lang;
  channel?: Channel;
  styleId?: string;
}

export const HumanizeRequestSchema = z.object({
  text: z.string().min(1),
  lang: LangSchema.optional(),
  channel: ChannelSchema.optional(),
  styleId: z.string().optional(),
});

export interface RubricScores {
  voiceAuthenticity: number;
  argumentDepth: number;
  antiSlopCleanliness: number;
  channelFit: number;
  concreteSpecificity: number;
  openingHook: number;
  overall: number;
  overall6: number;
  dimensionNotes: Record<string, string>;
  topFixes: string[];
  notes: string;
}

export interface LineupTell {
  dimension: string;
  quote: string;
  why: string;
  severity: "fatal" | "major" | "minor";
}

export interface QualityReport {
  lineup?: {
    foolScore: number;
    nDistractors: number;
    shuffles: number;
    caughtReasons: string[];
    tells?: LineupTell[];
    indistinguishableIf?: string;
    draftLength?: number;
    distractorLengths?: number[];
  };
  secondaryLineup?: {
    foolScore: number;
    nDistractors: number;
    shuffles: number;
    caughtReasons: string[];
  };
  rubric?: RubricScores;
  stylometricDistance: number;
  slopHits: Finding[];
  slopScore?: number;
  verbatim: {
    maxNgram: number;
    unit: "char" | "word";
    threshold: number;
    flagged: boolean;
    matchedSource?: string;
  };
  fidelity?: {
    passed: boolean;
    missingFacts: string[];
    addedHallucinations: string[];
  };
  warnings: string[];
  judgeSameFamily: boolean;
  criticSameFamily?: boolean;
  criticStatus?: "PASS" | "REVISED" | "SKIP";
  criticRounds?: number;
  criticRemainingIssues?: string[];
  rolesUsed?: Partial<
    Record<
      AgentRole,
      {
        provider: string;
        model: string;
        family: ModelFamily;
      }
    >
  >;
}

export interface DraftOutput {
  id: string;
  channel: Channel;
  attempt: number;
  formatted: FormattedChannelDraft;
  report: QualityReport;
  tokenUsage: TokenUsage;
}

export type GenerateResponse =
  | {
      status: "needs_input";
      sessionId: string;
      questions: InterviewQuestion[];
    }
  | {
      status: "needs_angle";
      sessionId: string;
      brief: MasterBrief;
      angles: AngleOption[];
    }
  | {
      status: "complete";
      sessionId: string;
      drafts: DraftOutput[];
    };

export interface PersonalizeResponse {
  draftId: string;
  rewritten: FormattedChannelDraft;
  deviations: string[];
  report: QualityReport;
}

export interface HumanizeResponse {
  cleaned: FormattedChannelDraft;
  appliedFixesCount: number;
  remainingFindings: Finding[];
}

export interface EvalDatasetItem {
  id: string;
  sourceDocumentId: string;
  lang: Lang;
  channel: Channel;
  brief: MasterBrief;
  realText: string;
}

export interface EvalRunReport {
  runId: string;
  datasetId: string;
  modelId: string;
  profileVersion?: number;
  baselineAvgFoolScore?: number;
  realTalkAvgFoolScore: number;
  avgSlopPer1k: number;
  avgStylometricDistance: number;
  avgRubricScore?: number;
  verbatimFlaggedCount: number;
  fidelityPassRate?: number;
}

export interface ObservationRecord {
  id: string;
  styleId: string;
  draftId?: string;
  channel: Channel;
  lang: Lang;
  originalText: string;
  finalText: string;
  diffSummary: string;
  caughtReasons: string[];
  processed: boolean;
  createdAt: number;
}

export interface CompiledArtifact {
  id: string;
  styleId: string;
  agentName: "writer" | "critic";
  modelId: string;
  optimizer: "mipro" | "gepa";
  instruction: string;
  demos: Array<{ input: Record<string, unknown>; output: Record<string, unknown> }>;
  baselineScore: number;
  compiledScore: number;
  createdAt: number;
}

export interface PreferencePair {
  prompt: string;
  chosen: string;
  rejected: string;
  metadata: {
    styleId: string;
    channel: Channel;
    lang: Lang;
    source: "observation" | "verify_retry";
  };
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  isActive: boolean;
  createdAt: number;
}

export interface SavedPromptInfo {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  template: string;
  defaultChannels: Channel[];
  isBuiltin: boolean;
  updatedAt: number;
}

export interface UsageSummary {
  days: number;
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCostUsd: number;
  byModel: Array<{
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  }>;
}

export interface ShortPostFixtureItem {
  id: string;
  groupId?: string;
  author: string;
  lang: Lang;
  split: "train" | "eval" | "creator_holdout";
  kind?: ShortPostKind;
  spark: string;
  humanText: string;
  aiDistractors?: string[];
  sourcePost?: string;
  contextAuthor?: string;
}

export interface ShortPostFixture {
  version: string;
  name: string;
  description?: string;
  thresholds?: {
    minFoolScore?: number;
    maxAvgSlopPer1k?: number;
    maxAvgSlopScore?: number;
    maxAvgStylometricDistance?: number;
    minRubricOverall?: number;
  };
  styleSamples: Array<{
    id: string;
    author: string;
    lang: Lang;
    split: "train" | "held_out";
    text: string;
  }>;
  evalItems: ShortPostFixtureItem[];
}

export interface ShortPostEvalItemReport {
  id: string;
  author: string;
  draftText: string;
  foolScore?: number;
  baselineFoolScore?: number;
  rubricOverall?: number;
  slopHitsCount: number;
  slopPer1k: number;
  slopScore: number;
  stylometricDistance: number;
  criticStatus?: "PASS" | "REVISED" | "SKIP";
  criticRounds?: number;
  caughtReasons: string[];
}

export interface ShortPostEvalReport {
  fixtureName: string;
  fixtureVersion: string;
  styleId: string;
  seed: number;
  itemCount: number;
  realTalkAvgFoolScore: number;
  baselineAvgFoolScore?: number;
  avgRubricScore?: number;
  avgSlopPer1k: number;
  avgSlopScore: number;
  antiSlopHitRate: number;
  avgStylometricDistance: number;
  passed: boolean;
  regressions: string[];
  rolesUsed: Partial<Record<AgentRole, { provider: string; model: string; family: ModelFamily }>>;
  items: ShortPostEvalItemReport[];
}

export interface ReplyDraftRequest {
  sourcePost: string;
  sourceAuthor?: string;
  styleId: string;
  angleHint?: string;
  watchContext?: string;
  verify?: boolean;
  allowSameFamily?: boolean;
}

export interface ReplyDraftResponse {
  status: "pending_approval" | "skipped";
  approvalRequired: true;
  autoPosted: false;
  draftId: string;
  replyText: string;
  wordCount: number;
  criticStatus: "PASS" | "REVISED" | "SKIP";
  criticRounds: number;
  remainingIssues: string[];
  report: QualityReport;
}

export interface LineupCandidate {
  id?: string;
  author?: string;
  text: string;
  contextText?: string;
  contextAuthor?: string;
  isAi: boolean;
}

export interface MultiJudgeLineupGroup {
  groupId: string;
  baseId: string;
  kind: ShortPostKind;
  evalMode: LineupEvalMode;
  isSanityControl?: boolean;
  aiCandidate: LineupCandidate;
  humanDistractors: LineupCandidate[];
  sourceText?: string;
}

export interface MultiJudgeBinding {
  id: string;
  provider: string;
  model: string;
  family: ModelFamily;
  baseUrl: string;
  apiKeyEnv: string;
  apiMode: "chat" | "responses";
  stream?: boolean;
  rpmLimit?: number;
  requestTimeoutMs?: number;
  reasoningEffort?: "low" | "medium" | "high";
  maxTokens?: number;
  backup?: Omit<MultiJudgeBinding, "id" | "backup">;
  parallelRoutes?: Array<Omit<MultiJudgeBinding, "id" | "backup" | "parallelRoutes">>;
}

export interface MultiJudgeTrialRecord {
  judgeId: string;
  servedModel: string;
  servedProvider: string;
  groupId: string;
  baseId: string;
  kind: ShortPostKind;
  evalMode: LineupEvalMode;
  isSanityControl: boolean;
  shuffleIndex: number;
  seed: number;
  aiSlot: number;
  pickedIndex: number;
  caught: boolean;
  reason: string;
  tells: LineupTell[];
  indistinguishableIf: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  error?: string;
}

export interface WilsonInterval {
  lower: number;
  upper: number;
}

export interface MultiJudgeKindMetrics {
  trials: number;
  caught: number;
  catchRate: number;
  foolScore: number;
  normalizedFoolScore: number;
  catchRateCI95: WilsonInterval;
  foolScoreCI95: WilsonInterval;
  mcnemarPValue?: number;
  baselineFoolScore?: number;
}

export interface MultiJudgeJudgeReport {
  judgeId: string;
  family: ModelFamily;
  observedFamilies: ModelFamily[];
  servedModels: Record<string, number>;
  expectedTrials: number;
  completedTrials: number;
  completionRate: number;
  complete: boolean;
  overall: MultiJudgeKindMetrics;
  byKind: Partial<Record<ShortPostKind, MultiJudgeKindMetrics>>;
  sanityControl?: MultiJudgeKindMetrics;
  totalInputTokens: number;
  totalOutputTokens: number;
  avgLatencyMs: number;
  errorCount: number;
}

export interface MultiJudgeSafetyMetrics {
  itemCount: number;
  meanSourceOverlapC4: number;
  highOverlapCount: number;
  atMentionCount: number;
  antiSlopViolationRate: number;
  finalCheckViolationRate: number;
}

export interface MultiJudgeEnsembleReport {
  evalMode: LineupEvalMode;
  judgeCount: number;
  validJudgeCount: number;
  validFamilyCount: number;
  expectedTrials: number;
  completedTrials: number;
  complete: boolean;
  macroAvgFoolScore: number;
  worstJudgeId: string;
  worstJudgeFoolScore: number;
  majorityCatchRate: number;
  majorityFoolScore: number;
  judgesPassingPerKind065: Record<ShortPostKind, number>;
  sanityControlMacroCatchRate?: number;
  judges: MultiJudgeJudgeReport[];
  safety?: MultiJudgeSafetyMetrics;
}

export interface MultiJudgeAcceptanceReport {
  passed: boolean;
  failures: string[];
  devToBlindFoolScoreGap: number;
  checks: {
    completeFourFamilyRuns: boolean;
    perKindFoolScore: boolean;
    worstJudgeFoolScore: boolean;
    generalizationGap: boolean;
    baselineSignificance: boolean;
    sourceOverlap: boolean;
    zeroMentions: boolean;
    sanityControl: boolean;
    sameAuthorRegression: boolean;
  };
}
