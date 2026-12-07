import type { Lang } from "@realtalk/core";
import { EN_PROMPT_TRACK } from "./en.js";
import type { PromptTrack } from "./types.js";
import { ZH_PROMPT_TRACK } from "./zh.js";

export type { PromptRegisterContext, PromptTrack } from "./types.js";
export { EN_PROMPT_TRACK } from "./en.js";
export { ZH_PROMPT_TRACK } from "./zh.js";

/**
 * Resolve the dedicated language-native prompt track (`zh` vs `en`).
 * English keeps the verified V3 (0.708) track untouched; Chinese uses a native Chinese track.
 */
export function getPromptTrack(lang: Lang): PromptTrack {
  return lang === "zh" ? ZH_PROMPT_TRACK : EN_PROMPT_TRACK;
}
