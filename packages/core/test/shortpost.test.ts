import { describe, expect, it } from "vitest";
import {
  checkShortPost,
  computeSurfaceAllowances,
  type CorpusSurfaceRates,
  extractCleanSpecificsForPack,
  type MasterBrief,
  rankShortPostVariants,
  resolveReplyTargetLengthRange,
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

  it("resolves reply 3-bucket length ranges purely from MasterBrief signals without sourceText", () => {
    const makeBrief = (overrides: Partial<MasterBrief> = {}): MasterBrief => ({
      thesis: "sqlite handles small lookups fine",
      targetAudience: "X readers",
      keyEvidence: [],
      stance: "blunt skepticism",
      constraints: [],
      concreteFacts: [],
      primaryQuotes: [],
      artifacts: [],
      ...overrides,
    });

    const ultra = resolveReplyTargetLengthRange(makeBrief());
    expect(ultra.bucket).toBe("ultra_short");
    expect(ultra.range).toEqual({ min: 5, target: 8, max: 12 });

    const punchy = resolveReplyTargetLengthRange(
      makeBrief({
        thesis:
          "The proposed pricing structure still punishes small weekend hobby teams who barely hit ten requests a day",
        keyEvidence: ["free tier drops from 10k to 500 calls after March"],
        concreteFacts: ["10k", "500", "March", "Hobby"],
        replyMove: "dry pushback",
        replyTone: "blunt",
      }),
    );
    expect(punchy.bucket).toBe("ultra_short");

    const regular = resolveReplyTargetLengthRange(
      makeBrief({
        thesis:
          "Running sqlite locally works well until multiple worker processes contend on write locks during nightly batch imports",
        keyEvidence: [
          "WAL mode reduces reader stalls under moderate concurrency",
          "heavy bulk writes still serialize behind one writer lock",
        ],
        concreteFacts: ["WAL", "SQLite"],
      }),
    );
    expect(regular.bucket).toBe("regular");
    expect(regular.range).toEqual({ min: 8, target: 13, max: 22 });

    const expanded = resolveReplyTargetLengthRange(
      makeBrief({
        thesis:
          "Switching the telemetry queue from Kafka to Postgres took three migrations and exposed subtle consumer offset bugs",
        keyEvidence: [
          "batch consumers stalled whenever vacuum ran on the hot partition",
          "adding SKIP LOCKED removed lock contention across 16 workers",
          "tail latency dropped from 420ms to 38ms after partitioning by day",
        ],
        concreteFacts: ["Kafka", "Postgres", "SKIP LOCKED", "420ms", "38ms"],
      }),
    );
    expect(expanded.bucket).toBe("expanded");
    expect(expanded.range).toEqual({ min: 12, target: 20, max: 28 });
  });

  it("ranks variants with range-aware distance before slop and target tie-breaking", () => {
    const range = { min: 5, target: 8, max: 12 };
    const ranked = rankShortPostVariants(
      [
        { variant: 1, criticStatus: "PASS" as const, violations: [], words: 8, slopScore: 18 },
        { variant: 2, criticStatus: "PASS" as const, violations: [], words: 11, slopScore: 0 },
        { variant: 3, criticStatus: "PASS" as const, violations: [], words: 16, slopScore: 0 },
      ],
      range,
    );
    // Variant 2 is inside [5, 12] with 0 slop, beating variant 1 (higher slop) and variant 3 (outside range)
    expect(ranked.map((r) => r.variant)).toEqual([1, 2, 3]);
  });

  it("blends corpus surface rates in general_human mode while keeping lowercase_start exemplar-only and ignoring corpusRates in single_author", () => {
    const corpusRates: CorpusSurfaceRates = {
      emoji: 0.076,
      emoji_opener: 0.02,
      exclamation: 0.141,
      hashtag: 0.01,
      period_end: 0.35,
      multi_paragraph: 0.099,
      lowercase_start: 0.45,
      n: 304,
    };
    const upperPlain = [
      { text: "Dropped latency to 3ms" },
      { text: "Float32 scan beat HNSW" },
      { text: "Cut batch size to 32" },
      { text: "No retries needed anymore" },
    ];
    const blended = computeSurfaceAllowances(upperPlain, "reply", "", {
      synthesisMode: "general_human",
      corpusRates,
    });
    expect(blended.emoji_max).toBe(1);
    expect(blended.emoji_opener_allowed).toBe(false);
    expect(blended.exclamation_max).toBe(1);
    expect(blended.hashtags_max).toBe(0);
    expect(blended.period_end_allowed).toBe(false);
    expect(blended.multi_paragraph_allowed).toBe(false);
    expect(blended.lowercase_start_preferred).toBe(false);
    expect(blended.corpus_rates).toEqual(corpusRates);

    const singleAuthor = computeSurfaceAllowances(upperPlain, "reply", "One paragraph", {
      synthesisMode: "single_author",
      corpusRates,
    });
    expect(singleAuthor.emoji_max).toBe(0);
    expect(singleAuthor.exclamation_max).toBe(0);
    expect(singleAuthor.multi_paragraph_allowed).toBe(false);
    expect(singleAuthor.corpus_rates).toBeUndefined();
  });

  it("applies the 4 reply R3 deterministic rules only to general_human replies and leaves original/quote/single_author untouched", () => {
    const allow = computeSurfaceAllowances(PLAIN_EXEMPLARS, "reply", "", {
      synthesisMode: "general_human",
    });
    const replyCtx = makeCtx({
      kind: "reply",
      synthesisMode: "general_human",
      source: "rough week shipping v2",
      context: "Our v2.4.1 release broke on CUDA12 and Python3.11 overnight.",
      maxWordsOverride: 40,
      pack: {
        source_specifics: ["v2.4.1", "CUDA12", "Python3.11"],
        author_specifics: [],
        specifics: ["v2.4.1", "CUDA12", "Python3.11"],
        author_posts: [],
        context_text: "Our v2.4.1 release broke on CUDA12 and Python3.11 overnight.",
      },
    });

    const empathyRules = checkShortPost(
      "That's rough, hang in there, it will get better soon",
      allow,
      replyCtx,
    ).map((v) => v.rule);
    expect(empathyRules).toContain("r3_reply_empathy_script");

    const stockRules = checkShortPost(
      "That's what wrappers are for, you can just wire a script",
      allow,
      replyCtx,
    ).map((v) => v.rule);
    expect(stockRules).toContain("r3_reply_stock_solution");

    const blanketRules = checkShortPost(
      "Every track still hits, absolute gem",
      allow,
      replyCtx,
    ).map((v) => v.rule);
    expect(blanketRules).toContain("r3_reply_blanket_enthusiasm");

    const idReuseRules = checkShortPost(
      "Hit the same v2.4.1 crash on CUDA12 and Python3.11",
      allow,
      replyCtx,
    ).map((v) => v.rule);
    expect(idReuseRules).toContain("r3_context_identifier_reuse");

    // Original, quote, and single_author reply must NOT trigger these 4 rules
    for (const [kind, synthesisMode] of [
      ["original", "general_human"],
      ["quote", "general_human"],
      ["reply", "single_author"],
    ] as const) {
      const otherCtx = makeCtx({
        kind,
        synthesisMode,
        context: replyCtx.context,
        pack: replyCtx.pack,
        maxWordsOverride: 40,
      });
      const rules = checkShortPost(
        "That's rough, it will get better, that's what APIs are for, every track still hits on CUDA12 and Python3.11",
        allow,
        otherCtx,
      ).map((v) => v.rule);
      expect(rules).not.toContain("r3_reply_empathy_script");
      expect(rules).not.toContain("r3_reply_stock_solution");
      expect(rules).not.toContain("r3_reply_blanket_enthusiasm");
      expect(rules).not.toContain("r3_context_identifier_reuse");
    }
  });
});
