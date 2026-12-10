import { describe, expect, it } from "vitest";
import {
  checkShortPost,
  computeSurfaceAllowances,
  extractCleanSpecificsForPack,
  rankShortPostVariants,
  type ShortPostCheckContext,
  stripAtMentions,
} from "../src/index.js";

const PLAIN_EXEMPLARS = [
  { text: "dropped p95 latency from 42ms to 3ms on sqlite-vec" },
  { text: "plain float32 scan beat hnsw on 14k rows" },
  { text: "cut batch size to 32 and gpu mem stayed flat" },
  { text: "no retries needed once keepalive stopped stalling" },
];

function makeCtx(overrides: Partial<ShortPostCheckContext> = {}): ShortPostCheckContext {
  return {
    kind: "original",
    briefJson: JSON.stringify({
      thesis: "plain float32 scan cut latency from 42ms to 3ms on 14k rows",
      concreteFacts: ["sqlite-vec", "14k", "42ms", "3ms", "float32"],
      artifacts: ["sqlite-vec"],
    }),
    source:
      "swapped sqlite-vec for a float32 scan on 14k rows and latency dropped from 42ms to 3ms",
    pack: {
      source_specifics: ["sqlite-vec", "float32", "14k", "42ms", "3ms"],
      author_specifics: ["node:http"],
      specifics: ["sqlite-vec", "float32", "14k", "42ms", "3ms", "node:http"],
      author_posts: [{ text: "switched from undici to node:http for local calls" }],
    },
    ...overrides,
  };
}

describe("shortpost v6.1 deterministic checks", () => {
  it("computes surface allowances using >=2 of 4 rule and kind overrides", () => {
    const origAllow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    expect(origAllow.emoji_max).toBe(0);
    expect(origAllow.emoji_opener_allowed).toBe(false);
    expect(origAllow.exclamation_max).toBe(0);
    expect(origAllow.hashtags_max).toBe(0);
    expect(origAllow.at_mentions_allowed).toBe(false);
    expect(origAllow.period_end_allowed).toBeUndefined();

    const expressive = [
      { text: "🚀 shipped v2! #ai." },
      { text: "🔥 tested v3! #dev." },
      { text: "plain one" },
      { text: "plain two" },
    ];
    const replyAllow = computeSurfaceAllowances(expressive, "reply");
    expect(replyAllow.emoji_max).toBe(2);
    expect(replyAllow.emoji_opener_allowed).toBe(true);
    expect(replyAllow.exclamation_max).toBe(1);
    expect(replyAllow.hashtags_max).toBe(1);
    expect(replyAllow.period_end_allowed).toBe(true);
    expect(replyAllow.multi_paragraph_allowed).toBe(false);

    const quoteAllowSingle = computeSurfaceAllowances(
      [{ text: "a\n\nb" }, { text: "c\n\nd" }, { text: "e" }, { text: "f" }],
      "quote",
      "single paragraph commentary",
    );
    expect(quoteAllowSingle.multi_paragraph_allowed).toBe(false);

    const quoteAllowMulti = computeSurfaceAllowances(
      PLAIN_EXEMPLARS,
      "quote",
      "para one\n\npara two",
    );
    expect(quoteAllowMulti.multi_paragraph_allowed).toBe(true);
  });

  it("flags emoji, emoji_opener, exclamation, hashtag, cta, hype, and passes when clean", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    const ctx = makeCtx();

    const dirty = checkShortPost(
      "🎯 incredible float32 scan on 14k rows! try it today #ai #ml",
      allow,
      ctx,
    );
    const rules = dirty.map((v) => v.rule);
    expect(rules).toContain("emoji_opener");
    expect(rules).toContain("emoji");
    expect(rules).toContain("exclamation");
    expect(rules).toContain("hashtag");
    expect(rules).toContain("cta");
    expect(rules).toContain("hype");

    const clean = checkShortPost(
      "float32 scan on 14k rows dropped latency from 42ms to 3ms without sqlite-vec",
      allow,
      ctx,
    );
    expect(clean).toEqual([]);
  });

  it("bans @-mentions and strips them cleanly", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    const ctx = makeCtx();
    const flagged = checkShortPost("@alice float32 scan on 14k rows beat @bob setup", allow, ctx);
    expect(flagged.some((v) => v.rule === "at_mention")).toBe(true);
    expect(stripAtMentions("@alice float32 scan on 14k rows beat @bob setup")).toBe(
      "float32 scan on 14k rows beat bob setup",
    );
    expect(stripAtMentions("email foo@bar.com works with @handle")).toBe(
      "email foo@bar.com works with handle",
    );
  });

  it("enforces v6.1 trailing period (including multi-para & >120 chars <=45 words) and unwarranted multi-para", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    const ctx = makeCtx();

    const longishShortPeriod =
      "paragraph one on sqlite-vec and float32 over 14k rows\n\n" +
      "paragraph two showing query time dropped from 42ms down to 3ms when running the flat scan locally.";
    const viol = checkShortPost(longishShortPeriod, allow, ctx);
    const rules = viol.map((v) => v.rule);
    expect(rules).toContain("v6_1_trailing_period");
    expect(rules).toContain("v6_1_unwarranted_multi_para");

    const multiSourceCtx = makeCtx({
      source: "swapped sqlite-vec on 14k rows.\n\nlatency fell from 42ms to 3ms.",
    });
    expect(checkShortPost(longishShortPeriod, allow, multiSourceCtx)).toEqual([]);
  });

  it("enforces oxford3 list, abstract buzzword, vague consensus, marketing, decorative emoji, second-person, gerund, parallel", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    const ctx = makeCtx();

    const viol1 = checkShortPost(
      "You can build faster workflows, infra, and guardrails with float32 on 14k rows — it is now live 🚀",
      allow,
      ctx,
    ).map((v) => v.rule);
    expect(viol1).toContain("v6_second_person_opener");
    expect(viol1).toContain("v6_1_oxford3_list");
    expect(viol1).toContain("v6_1_abstract_buzzword");
    expect(viol1).toContain("v6_marketing");
    expect(viol1).toContain("v6_decorative_emoji");

    const viol2 = checkShortPost(
      "Running float32 on 14k rows is awesome and teams usually prefer whether you're solo or huge",
      allow,
      ctx,
    ).map((v) => v.rule);
    expect(viol2).toContain("v6_gerund_opener");
    expect(viol2).toContain("v6_1_vague_consensus");
    expect(viol2).toContain("v6_hedged_parallel");
  });

  it("enforces quote and reply rules (length, restates_quoted_post, authority, forecast, facts, generic_you, benefit, explains, self_restate)", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "quote", "short reaction");
    const quoteCtx = makeCtx({
      kind: "quote",
      source: "wild that a plain float32 scan beat hnsw on 14k rows",
      context:
        "We benchmarked HNSW against flat float32 scans across 14k rows and saw latency drop.",
      pack: {
        source_specifics: ["float32", "14k"],
        author_specifics: [],
        specifics: ["float32", "14k"],
        author_posts: [],
        context_text:
          "We benchmarked HNSW against flat float32 scans across 14k rows and saw latency drop.",
      },
    });

    const restated = checkShortPost(
      "From what I've seen, benchmarking HNSW against flat float32 scans across 14k rows makes things a lot faster when you need speed. That means it is the new standard going forward. 1 2 3.",
      allow,
      quoteCtx,
    ).map((v) => v.rule);
    expect(restated).toContain("length");
    expect(restated).toContain("period_end");
    expect(restated).toContain("invented_authority");
    expect(restated).toContain("closing_forecast");
    expect(restated).toContain("too_many_facts");
    expect(restated).toContain("generic_you");
    expect(restated).toContain("abstract_benefit");
    expect(restated).toContain("explaining_second_sentence");

    const restateOnly = checkShortPost(
      "benchmarking HNSW against flat float32 scans across 14k rows and saw latency drop",
      allow,
      quoteCtx,
    ).map((v) => v.rule);
    expect(restateOnly).toContain("restates_quoted_post");

    const selfRestateCtx = makeCtx({
      kind: "quote",
      source: "float32 scan wins for small 14k row indexes here.\nreally clean result overall",
      context: "Unrelated benchmark.",
    });
    const allowMulti = computeSurfaceAllowances(PLAIN_EXEMPLARS, "quote", "line one.\n\nline two.");
    const selfViol = checkShortPost(
      "float32 scan wins for small 14k row indexes.\nfloat32 scan wins for small 14k indexes too",
      allowMulti,
      selfRestateCtx,
    ).map((v) => v.rule);
    expect(selfViol).toContain("self_restatement");
  });

  it("enforces grounding checks: ungrounded specifics, missing concrete anchor, and entity repeat >=3", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    const ctx = makeCtx();

    const ungrounded = checkShortPost(
      "Qwen3 on Modal cut float32 latency to 99ms on 14k rows",
      allow,
      ctx,
    );
    const uRule = ungrounded.find((v) => v.rule === "v6_ungrounded_specific");
    expect(uRule?.flags).toEqual(expect.arrayContaining(["Qwen3", "Modal", "99ms"]));

    const missingAnchor = checkShortPost(
      "the flat scan cut latency a lot on small tables",
      allow,
      ctx,
    );
    expect(missingAnchor.map((v) => v.rule)).toContain("v6_1_missing_concrete_anchor");

    const repeated = checkShortPost(
      "float32 beat hnsw because float32 stays cached and float32 needs zero index on 14k rows",
      allow,
      ctx,
    );
    expect(repeated.map((v) => v.rule)).toContain("v6_1_entity_repeat");
  });

  it("detects near-verbatim source_overlap", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    const ctx = makeCtx();
    const copied = checkShortPost(ctx.source, allow, ctx);
    expect(copied.map((v) => v.rule)).toContain("source_overlap");
  });

  it("ranks variants by violations -> criticStatus -> contextOverlapC3 -> |words - target| -> variant", () => {
    const ranked = rankShortPostVariants(
      [
        {
          variant: 1,
          criticStatus: "PASS" as const,
          violations: [{ rule: "x", quote: "", issue: "x" }],
          contextOverlapC3: 0,
          words: 12,
        },
        {
          variant: 2,
          criticStatus: "REVISED" as const,
          violations: [],
          contextOverlapC3: 0.1,
          words: 10,
        },
        {
          variant: 3,
          criticStatus: "PASS" as const,
          violations: [],
          contextOverlapC3: 0.2,
          words: 10,
        },
        {
          variant: 4,
          criticStatus: "PASS" as const,
          violations: [],
          contextOverlapC3: 0.1,
          words: 15,
        },
        {
          variant: 5,
          criticStatus: "PASS" as const,
          violations: [],
          contextOverlapC3: 0.1,
          words: 11,
        },
      ],
      10,
    );
    expect(ranked.map((r) => r.variant)).toEqual([5, 4, 3, 2, 1]);
  });

  it("extracts sanitized specifics for grounding packs", () => {
    const specs = extractCleanSpecificsForPack(
      "Running sqliteVec with $42k budget and 3.5ms p95 on Claude Code.",
      true,
    );
    expect(specs).toContain("sqliteVec");
    expect(specs).toContain("$42k");
    expect(specs).toContain("3.5ms");
    expect(specs).toContain("Claude");
    expect(specs).toContain("Code");
  });
});
