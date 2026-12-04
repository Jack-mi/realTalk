# 07 · 核心包 TypeScript 接口规范

本文档定义 `realTalk` 全部公开类型与服务接口，作为后续 W1–W4 实现与测试的唯一接口真源（Single Source of Truth）。

> 所有代码块均按 `strict: true` 组织，与精简后的 2 核心包架构（`@realtalk/core` + `@realtalk/engine`）完全对应。

---

## 1. 基础域、配置与错误模型（`@realtalk/core`）

```ts
export type Lang = 'zh' | 'en';
export type Channel = 'x' | 'newsletter' | 'xiaohongshu' | 'wechat';
export type AgentRole = 'writer' | 'fast' | 'judge';
export type ModelFamily = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'qwen' | 'unknown';

export interface ProviderConfig {
  type: 'anthropic' | 'openai' | 'google-gemini' | 'openai-compatible';
  apiKeyEnv: string;
  baseUrl?: string;
}

export interface ModelBinding {
  provider: string;
  model: string;
  family?: ModelFamily;
  temperature?: number;
}

export interface RealTalkConfig {
  dataDir: string;
  providers: Record<string, ProviderConfig>;
  roles: {
    writer: ModelBinding;
    fast?: ModelBinding;   // optional; falls back to writer
    judge?: ModelBinding;  // optional; falls back to writer with judgeSameFamily=true
  };
  eval: {
    requireCrossFamilyJudge: boolean;
    passThreshold: number;            // default: 0.50
    lineupDistractors: number;        // default: 4
    lineupShuffles: number;           // default: 3
    verbatimThresholdZhUnits: number; // default: 15
    verbatimThresholdEnWords: number; // default: 8
  };
  limits: {
    maxInterviewRounds: number;       // default: 1
    maxRewriteAttempts: number;       // default: 2
    channelConcurrency: number;       // default: 2
  };
  corpus?: {
    footerPatterns?: string[];
  };
  antislop?: {
    whitelistTerms?: string[];
  };
}

export type ErrorCode =
  | 'CONFIG_MISSING_PROVIDER'
  | 'STYLE_NOT_FOUND'
  | 'CORPUS_INSUFFICIENT'
  | 'PROSE_GATE_REJECTED'
  | 'SESSION_NOT_FOUND'
  | 'INVALID_STATE'
  | 'SSRF_BLOCKED'
  | 'LLM_RATE_LIMITED'
  | 'VALIDATION_ERROR';

export interface RealTalkErrorPayload {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}
```

---

## 2. 双语 Stylometry 与 StyleProfile（`@realtalk/core`）

```ts
export interface StatValue {
  mean: number;
  stdev: number;
}

export interface SentenceStats extends StatValue {
  p50: number;
  p90: number;
}

export interface ZhMeasurements {
  docCount: number;
  totalUnits: number;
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
  formal_casual: number;          // 1 .. 10
  technical_accessible: number;   // 1 .. 10
  serious_playful: number;        // 1 .. 10
  concise_elaborate: number;      // 1 .. 10
  reserved_expressive: number;    // 1 .. 10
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
  provenance: {
    corpusDocs: number;
    heldOutDocs: number;
    confidence: 'high' | 'medium' | 'low';
    builtAt: string;
    extractorModel: string;
  };
}
```

---

## 3. 语料清洗、检索、Anti-slop 与渠道（`@realtalk/core` & `@realtalk/engine`）

```ts
export type ProseRejectReason = 'binary' | 'not-prose' | 'unsegmented' | 'too-short';

export interface ProseVerdict {
  accepted: boolean;
  reason?: ProseRejectReason;
}

export interface MaskedDocument {
  proseText: string;
  placeholders: Record<string, string>; // e.g. { "[[MASK_001]]": "[fenced code block]" }
}

export type SampleSource =
  | { kind: 'file'; path: string; channel?: Channel }
  | { kind: 'text'; title?: string; content: string; channel?: Channel }
  | { kind: 'url'; url: string; channel?: Channel }
  | { kind: 'rss'; feedUrl: string; limit?: number; channel?: Channel };

export interface IngestReport {
  styleId: string;
  added: number;
  heldOutCount: number;
  skippedDuplicates: number;
  skippedUnreadable: number;
  skippedReasons: Partial<Record<ProseRejectReason, number>>;
}

export interface RetrievedExemplar {
  chunkId: string;
  documentId: string;
  sourceLabel: string; // basename or domain+title only
  channel?: Channel;
  lang: Lang;
  text: string;
  score: number;
  fallbackChannel: boolean;
}

export type AntiSlopFix =
  | { type: 'delete' }
  | { type: 'replace'; with: string[] }
  | { type: 'punct'; strategy: 'emdash-to-comma-or-period' | 'cjk-fullwidth' | 'pangu-spacing' }
  | { type: 'llm'; instruction: string };

export interface AntiSlopRule {
  id: string;
  tier: 'global' | 'structure';
  lang: Lang | 'any';
  channels?: Channel[];
  kind: 'word' | 'phrase' | 'regex' | 'structure';
  pattern: string;
  flags?: string;
  maxPer1k?: number;
  maxPerDoc?: number;
  baselineCalibrated?: boolean;
  severity: 'block' | 'warn';
  fix: AntiSlopFix;
}

export interface Finding {
  ruleId: string;
  severity: 'block' | 'warn';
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
  recommendedRange?: { min: number; max: number; unit: 'char' | 'word' };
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
```

---

## 4. LLM 抽象、Agent 契约、评估与编排接口（`@realtalk/engine`）

```ts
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
}

export interface AttachmentInput {
  name: string;
  mimeType: string;
  content: string;
}

export interface InterviewQuestion {
  id: string;
  target: 'agent' | 'user';
  text: string;
  suggestedAction?: string;
}

export interface InterviewAnswer {
  questionId: string;
  answer: string;
}

export interface MasterBrief {
  thesis: string;
  targetAudience: string;
  keyEvidence: string[];
  stance: string;
  constraints: string[];
}

export interface AgentWriterInput {
  brief: MasterBrief;
  profile: StyleProfile;
  exemplars: RetrievedExemplar[];
  channelSpec: ChannelSpec;
  retryFeedback?: string[];
}

export interface AgentCriticOutput {
  issues: string[];
  revisedDraft: string;
}

export interface GenerateRequest {
  prompt: string;
  styleId: string;
  channels: Channel[];
  mode: 'interactive' | 'instant';
  verify?: boolean;
  force?: boolean;
  attachments?: AttachmentInput[];
  sessionId?: string;
}

export interface SessionRespondRequest {
  sessionId: string;
  answers: InterviewAnswer[];
  force?: boolean;
}

export interface PersonalizeRequest {
  text: string;
  styleId: string;
  channel: Channel;
  verify?: boolean;
}

export interface HumanizeRequest {
  text: string;
  lang?: Lang;
  channel?: Channel;
  styleId?: string;
}

export interface QualityReport {
  lineup?: {
    foolScore: number;
    nDistractors: number;
    shuffles: number;
    caughtReasons: string[];
  };
  stylometricDistance: number;
  slopHits: Finding[];
  verbatim: {
    maxNgram: number;
    unit: 'char' | 'word';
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
      status: 'needs_input';
      sessionId: string;
      questions: InterviewQuestion[];
    }
  | {
      status: 'complete';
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
  baselineAvgFoolScore?: number;
  realTalkAvgFoolScore: number;
  avgSlopPer1k: number;
  avgStylometricDistance: number;
  verbatimFlaggedCount: number;
  fidelityPassRate?: number;
}

export interface BlindLineupJudge {
  evaluate(params: {
    draftText: string;
    styleId: string;
    lang: Lang;
    channel: Channel;
    excludeDocumentIds?: string[];
    shuffles?: number;
  }): Promise<{ report?: QualityReport['lineup']; warnings: string[]; judgeSameFamily: boolean }>;
}

export interface RetrievalService {
  search(params: {
    styleId: string;
    query: string;
    lang: Lang;
    channel?: Channel;
    limit?: number;
    maxTokenBudget?: number;
  }): Promise<RetrievedExemplar[]>;
}
```
