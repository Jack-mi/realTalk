import type {
  Channel,
  ChannelSpec,
  CompiledArtifact,
  DocLengthStats,
  Lang,
  LineupEvalMode,
  ShortPostKind,
  StylePerspective,
  StyleRegister,
  StyleSynthesisMode,
} from "@realtalk/core";

export interface PromptRegisterContext {
  register?: StyleRegister;
  perspective?: StylePerspective;
  synthesisMode?: StyleSynthesisMode;
  allowedSelfReferences?: string[];
  shortPostKind?: ShortPostKind;
}

export interface PromptTrack {
  readonly lang: Lang;

  buildProfileSynthesizeSystem(ctx?: PromptRegisterContext): string;
  buildProfileMapPrompt(params: {
    authorName: string;
    batchIndex: number;
    batchCount: number;
    excerptsText: string;
  }): string;
  buildProfileReducePrompt(params: {
    authorName: string;
    batchCount: number;
    bundleJson: string;
    batchSummariesJson: string;
  }): string;
  buildChannelOverrideSystem(): string;
  buildChannelOverridePrompt(params: {
    authorName: string;
    channel: Channel;
    sampleCount: number;
    sentenceLenMean: number;
    docLengthStats: DocLengthStats;
    sampleSnippets: string;
  }): string;

  buildBriefExtractorSystem(ctx?: PromptRegisterContext): string;
  buildGeneralHumanShortPostBriefExtractorSystem(kind: ShortPostKind): string;

  buildWriterSystem(params: { channelSpec: ChannelSpec } & PromptRegisterContext): string;
  buildWriterLengthInstruction(params: {
    targetLengthRange?: { min: number; target: number; max: number };
    targetLength?: number;
  }): string;
  buildThirdPersonRewritePrompt(
    params: {
      originalPrompt: string;
      rejectedDraft: string;
      attributions: string[];
    } & PromptRegisterContext,
  ): string;

  buildVoiceRewriterSystem(params: { channelSpec: ChannelSpec } & PromptRegisterContext): string;

  buildCriticSystem(
    params: { channelSpec: ChannelSpec; compiled?: CompiledArtifact } & PromptRegisterContext,
  ): string;
  buildSpanRewriterSystem(params: { channelSpec: ChannelSpec } & PromptRegisterContext): string;
  buildParagraphMismatchAlert(params: {
    draftParas: number;
    p25: number;
    p50: number;
    p75: number;
  }): string;

  buildTopEditorSystem(): string;

  buildLineupJudgeSystem(
    params: {
      slotCount: number;
      evalMode?: LineupEvalMode;
      hasContext?: boolean;
    } & PromptRegisterContext,
  ): string;
  buildRubricSystem(ctx?: PromptRegisterContext): string;
  buildFidelitySystem(): string;
}
