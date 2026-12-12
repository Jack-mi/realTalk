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

  it("requires corroboration for a lone hype adjective or a lone conversational call to action", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "original");
    const ctx = makeCtx();

    // A single hype adjective in an otherwise plain post is ordinary human phrasing.
    const loneHype = checkShortPost(
      "the float32 scan on 14k rows is incredible for local latency",
      allow,
      ctx,
    );
    expect(loneHype.map((v) => v.rule)).not.toContain("hype");

    // A single conversational ask is ordinary human phrasing too.
    const loneCta = checkShortPost(
      "swapped sqlite-vec for a float32 scan on 14k rows, try it on your own data",
      allow,
      ctx,
    );
    expect(loneCta.map((v) => v.rule)).not.toContain("cta");

    // Two distinct promotional signal types corroborate each other.
    const both = checkShortPost(
      "incredible float32 scan on 14k rows, try it on your own data",
      allow,
      ctx,
    );
    const bothRules = both.map((v) => v.rule);
    expect(bothRules).toContain("hype");
    expect(bothRules).toContain("cta");

    // Promotional formatting is a second signal type as well.
    const promo = checkShortPost("🚀 incredible float32 scan on 14k rows #ai", allow, ctx);
    expect(promo.map((v) => v.rule)).toContain("hype");

    // Stacked hype is a tell on its own.
    const stacked = checkShortPost("incredible and amazing float32 scan on 14k rows", allow, ctx);
    expect(stacked.map((v) => v.rule)).toContain("hype");

    // A lone promotional call to action still needs a second signal type.
    const lonePromoCta = checkShortPost(
      "float32 scan on 14k rows cut latency to 3ms, sign up for the benchmark",
      allow,
      ctx,
    );
    expect(lonePromoCta.map((v) => v.rule)).not.toContain("cta");

    // Source-relationship rules must not promote a lone weak style signal.
    const copiedSource = checkShortPost(
      "swapped sqlite-vec for a float32 scan on 14k rows and latency dropped from 42ms to 3ms",
      allow,
      ctx,
    );
    expect(copiedSource.map((v) => v.rule)).not.toContain("hype");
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

  it("supports general_human mode without source-layout mirroring and enforces universal pragmatics + anti-slop tie-break", () => {
    const lowerSinglePara = [
      { text: "funny how every cache bug disappears right when you add logging" },
      { text: "spent two hours chasing a typo in a shell script" },
      { text: "nothing beats a clean diff on a friday afternoon" },
      { text: "still surprised how fast plain sqlite reads are" },
    ];
    const allow = computeSurfaceAllowances(lowerSinglePara, "quote", "Para one.\n\nPara two.", {
      synthesisMode: "general_human",
    });
    // Must NOT mirror multi-paragraph source layout in general_human mode
    expect(allow.multi_paragraph_allowed).toBe(false);
    expect(allow.period_end_allowed).toBe(false);
    expect(allow.lowercase_start_preferred).toBe(true);

    const quoteCtx = makeCtx({
      kind: "quote",
      synthesisMode: "general_human",
      source: "sqlite reads beat every remote cache here",
      context: "We replaced Redis with local SQLite reads on 14k rows.",
      maxWordsOverride: 25,
      pack: {
        source_specifics: ["sqlite", "14k"],
        author_specifics: [],
        specifics: ["sqlite", "14k", "Redis"],
        author_posts: [],
        context_text: "We replaced Redis with local SQLite reads on 14k rows.",
      },
    });
    const quoteViol = checkShortPost(
      "Great point! At the end of the day sqlite beats Redis every single time.",
      allow,
      quoteCtx,
    ).map((v) => v.rule);
    expect(quoteViol).toContain("v7_quote_praise_opener");
    expect(quoteViol).toContain("v7_slogan_closer");
    expect(quoteViol).toContain("v6_1_trailing_period");

    const replyCtx = makeCtx({
      kind: "reply",
      synthesisMode: "general_human",
      source: "local sqlite is fast enough for small tables",
      context: "Should I run Redis for a 14k row lookup table?",
      maxWordsOverride: 25,
      pack: {
        source_specifics: ["sqlite", "14k"],
        author_specifics: [],
        specifics: ["sqlite", "14k", "Redis"],
        author_posts: [],
        context_text: "Should I run Redis for a 14k row lookup table?",
      },
    });
    const replyViol = checkShortPost(
      "Great question! Thanks for sharing, happy to help with sqlite on 14k rows",
      allow,
      replyCtx,
    ).map((v) => v.rule);
    expect(replyViol).toContain("v7_reply_support_script");

    // Original length cap enforced in general_human mode when maxWordsOverride is provided
    const origCapCtx = makeCtx({
      kind: "original",
      synthesisMode: "general_human",
      maxWordsOverride: 10,
    });
    const origTooLong = checkShortPost(
      "one two three four five six seven eight nine ten eleven twelve float32",
      allow,
      origCapCtx,
    ).map((v) => v.rule);
    expect(origTooLong).toContain("length");

    // Anti-slop tie-breaker beats variant order when distance to targetWords ties
    const ranked = rankShortPostVariants(
      [
        { variant: 1, criticStatus: "PASS" as const, violations: [], words: 12, slopScore: 22 },
        { variant: 2, criticStatus: "PASS" as const, violations: [], words: 12, slopScore: 0 },
      ],
      12,
    );
    expect(ranked[0]?.variant).toBe(2);
  });
});

describe("shortpost v7 R3 deterministic signals", () => {
  const QUOTED = "We just shipped claude4 and k3.1 at the same price";
  const PARENT = "Thinking about moving my agent loop onto claude4 and k3.1";

  const quoteCtx = (overrides: Partial<ShortPostCheckContext> = {}): ShortPostCheckContext =>
    makeCtx({
      kind: "quote",
      synthesisMode: "general_human",
      source: "two models landed at the same price today",
      context: QUOTED,
      maxWordsOverride: 40,
      pack: {
        source_specifics: ["claude4", "k3.1"],
        author_specifics: [],
        specifics: ["claude4", "k3.1"],
        author_posts: [],
        context_text: QUOTED,
      },
      ...overrides,
    });

  const replyCtx = (overrides: Partial<ShortPostCheckContext> = {}): ShortPostCheckContext =>
    makeCtx({
      kind: "reply",
      synthesisMode: "general_human",
      source: "agent loop runtime choice",
      context: PARENT,
      maxWordsOverride: 40,
      pack: {
        source_specifics: ["claude4", "k3.1"],
        author_specifics: [],
        specifics: ["claude4", "k3.1"],
        author_posts: [],
        context_text: PARENT,
      },
      ...overrides,
    });

  const quoteAllow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "quote");
  const replyAllow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "reply");

  it("flags a quoted announcement turned into a procedure only with an imperative opener and 2+ reused identifiers", () => {
    const fired = checkShortPost(
      "Try claude4 against k3.1 on your own repo",
      quoteAllow,
      quoteCtx(),
    ).map((v) => v.rule);
    expect(fired).toContain("r3_quote_cta_checklist");
    expect(fired).toContain("r3_context_identifier_reuse");

    const oneIdentifier = checkShortPost(
      "Try claude4 on your own repo",
      quoteAllow,
      quoteCtx(),
    ).map((v) => v.rule);
    expect(oneIdentifier).not.toContain("r3_quote_cta_checklist");
    expect(oneIdentifier).not.toContain("r3_context_identifier_reuse");

    const noImperative = checkShortPost(
      "claude4 and k3.1 are the same price now",
      quoteAllow,
      quoteCtx(),
    ).map((v) => v.rule);
    expect(noImperative).not.toContain("r3_quote_cta_checklist");
    expect(noImperative).toContain("r3_context_identifier_reuse");
  });

  it("flags an invented first-hand anecdote opener on quote posts only", () => {
    const quoteFired = checkShortPost(
      "I ran claude4 through k3.1 last week and it held up",
      quoteAllow,
      quoteCtx(),
    ).map((v) => v.rule);
    expect(quoteFired).toContain("r3_quote_firsthand_anecdote");

    const noOpener = checkShortPost(
      "the pricing is the whole story here",
      quoteAllow,
      quoteCtx(),
    ).map((v) => v.rule);
    expect(noOpener).not.toContain("r3_quote_firsthand_anecdote");

    const originalFired = checkShortPost(
      "I ran claude4 through k3.1 last week",
      computeSurfaceAllowances(PLAIN_EXEMPLARS, "original"),
      makeCtx({ kind: "original", synthesisMode: "general_human" }),
    ).map((v) => v.rule);
    expect(originalFired).not.toContain("r3_quote_firsthand_anecdote");
  });

  it("flags the empathy-then-reassurance script only when both halves are present", () => {
    const both = checkShortPost(
      "man that's rough. doesn't have to be that way though",
      replyAllow,
      replyCtx(),
    ).map((v) => v.rule);
    expect(both).toContain("r3_reply_empathy_script");

    const condolenceOnly = checkShortPost("man that's rough", replyAllow, replyCtx()).map(
      (v) => v.rule,
    );
    expect(condolenceOnly).not.toContain("r3_reply_empathy_script");

    const reassuranceOnly = checkShortPost(
      "doesn't have to be that way though",
      replyAllow,
      replyCtx(),
    ).map((v) => v.rule);
    expect(reassuranceOnly).not.toContain("r3_reply_empathy_script");
  });

  it("flags stock solution framing and blanket enthusiasm on replies", () => {
    const stock = checkShortPost(
      "that's what APIs are for. you can already wire up whatever you want",
      replyAllow,
      replyCtx(),
    ).map((v) => v.rule);
    expect(stock).toContain("r3_reply_stock_solution");

    const blanket = checkShortPost(
      "the soundtrack alone is reason enough to love it",
      replyAllow,
      replyCtx(),
    ).map((v) => v.rule);
    expect(blanket).toContain("r3_reply_blanket_enthusiasm");

    const clean = checkShortPost(
      "the loop already retries twice, so the extra latency is the real cost",
      replyAllow,
      replyCtx(),
    ).map((v) => v.rule);
    expect(clean).not.toContain("r3_reply_stock_solution");
    expect(clean).not.toContain("r3_reply_blanket_enthusiasm");
    expect(clean).not.toContain("r3_reply_empathy_script");
  });

  it("flags context identifier reuse on replies and falls back to ctx.context when the pack has none", () => {
    const withPack = checkShortPost(
      "claude4 and k3.1 both choke on the same tool call",
      replyAllow,
      replyCtx(),
    ).map((v) => v.rule);
    expect(withPack).toContain("r3_context_identifier_reuse");

    const withoutPack = checkShortPost(
      "claude4 and k3.1 both choke on the same tool call",
      replyAllow,
      replyCtx({
        pack: {
          source_specifics: ["claude4", "k3.1"],
          author_specifics: [],
          specifics: ["claude4", "k3.1"],
          author_posts: [],
        },
      }),
    ).map((v) => v.rule);
    expect(withoutPack).toContain("r3_context_identifier_reuse");

    const noContext = checkShortPost(
      "claude4 and k3.1 both choke on the same tool call",
      replyAllow,
      replyCtx({
        context: undefined,
        pack: {
          source_specifics: ["claude4", "k3.1"],
          author_specifics: [],
          specifics: ["claude4", "k3.1"],
          author_posts: [],
        },
      }),
    ).map((v) => v.rule);
    expect(noContext).not.toContain("r3_context_identifier_reuse");
  });

  it("keeps the R3 signals off the v6.1 rule set", () => {
    const v61 = checkShortPost(
      "man that's rough. doesn't have to be that way though",
      replyAllow,
      makeCtx({
        kind: "reply",
        source: "agent loop runtime choice",
        context: PARENT,
        maxWordsOverride: 40,
      }),
    ).map((v) => v.rule);
    expect(v61).not.toContain("r3_reply_empathy_script");
    expect(v61).not.toContain("r3_context_identifier_reuse");
  });
});
