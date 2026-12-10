import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockLlmClient, RealTalkStore } from "@realtalk/engine";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/program.js";
import { startLocalUiServer } from "../src/ui/server.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createCliMockLlm() {
  return new MockLlmClient({
    responder: ({ kind, system, prompt }) => {
      if (kind === "object" && system.includes("computational stylistician")) {
        return {
          voice: {
            formal_casual: 7,
            technical_accessible: 4,
            serious_playful: 5,
            concise_elaborate: 4,
            reserved_expressive: 6,
          },
          lexicon: { signature: ["说白了"], preferred: ["实测"], avoid: ["赋能"] },
          templates: {
            hooks: ["直接看结果："],
            transitions: ["说白了，"],
            closers: ["你们怎么看？"],
            argumentMoves: ["先给结论再拆细节"],
          },
          styleGuideMarkdown: "# Guide\n短句直白，少套话。",
        };
      }
      if (kind === "object" && system.includes("channel-specific hooks")) {
        return {
          hooks: ["【渠道钩子】先看数据："],
          closers: ["评论区见。"],
          toneNotes: "短句直白。",
        };
      }
      if (kind === "object" && system.includes("Interviewer")) {
        if (system.includes("Questions are disabled") || prompt.includes("FOLLOW-UP ANSWERS")) {
          return {
            sufficient: true,
            brief: {
              thesis: "新调度引擎降低 P95 延迟",
              targetAudience: "AI infra 工程师",
              keyEvidence: ["P95 120ms -> 18ms"],
              stance: "重视测量与工程边界",
              constraints: ["不编造数据"],
            },
            questions: [],
          };
        }
        return {
          sufficient: false,
          questions: [
            {
              id: "q1",
              target: "agent",
              text: "读取本地 benchmark P95 数字",
              suggestedAction: "read bench.json",
            },
            { id: "q2", target: "user", text: "最想强调哪一点？" },
          ],
        };
      }
      if (kind === "object" && system.includes("Writer agent")) {
        return {
          rawText:
            "直接看实测：异步调度上线后 P95 延迟从 120ms 降到 18ms。\n\n说白了，底层队列设计比硬堆算力更重要。",
          titleOptions: ["P95 降到 18ms"],
        };
      }
      if (kind === "object" && system.includes("EditorialCritic")) {
        return {
          issues: [],
          revisedDraft:
            "直接看实测：异步调度上线后 P95 延迟从 120ms 降到 18ms。\n\n说白了，底层队列设计比硬堆算力更重要。",
        };
      }
      if (kind === "object" && system.includes("VoiceRewriter")) {
        const masks = [...prompt.matchAll(/\[\[MASK_\d{3}\]\]/g)].map((m) => m[0]);
        return { rawText: `说白了，这次在 ${masks.join(" ")} 上做了改造，延迟直接砍半。` };
      }
      if (kind === "object" && system.includes("fidelity auditor")) {
        return { passed: true, missingFacts: [], addedHallucinations: [] };
      }
      if (kind === "object" && system.includes("forensic literary critic")) {
        return { pickedIndex: 99, reason: "looks authentic" };
      }
      if (kind === "object" && system.includes("BriefExtractor")) {
        return {
          thesis: "推理引擎性能优化总结",
          targetAudience: "开发者",
          keyEvidence: ["延迟降低"],
          stance: "工程务实",
          constraints: [],
        };
      }
      if (kind === "object" && system.includes("AngleCanvas")) {
        return {
          angles: [
            {
              id: "ang_1",
              title: "延迟对比切入",
              angle: "用 P95 实测反差切入",
              hook: "别盲目加卡。",
              outline: ["抛出数据", "拆解调度"],
              whyItFitsAuthor: "符合工程实证风格",
            },
          ],
        };
      }
      if (kind === "object" && system.includes("refining an existing draft")) {
        return {
          rawText: "直接看实测：异步调度上线后 P95 延迟从 120ms 降到 18ms，已稳定运行 14 天。",
        };
      }
      if (kind === "object" && system.includes("editorial taste distillation")) {
        return {
          rules: [
            {
              priority: "P1",
              rule: "结尾保留真实运行天数",
              rationale: "用户定稿补了运行天数",
              avoidLexicon: [],
              preferLexicon: ["稳定运行"],
            },
          ],
        };
      }
      if (kind === "object" && system.includes("rubric evaluator")) {
        return {
          voiceAuthenticity: 4.5,
          argumentDepth: 4.5,
          antiSlopCleanliness: 5,
          channelFit: 4.5,
          concreteSpecificity: 4.5,
          openingHook: 4.0,
          notes: "Solid match.",
        };
      }
      if (kind === "text" && system.includes("helpful AI writer")) {
        return "总而言之，在当今快速发展时代，范式转移赋能了千行百业，值得关注的是，范式转移正在重塑格局。";
      }
      return "默认改写结果。";
    },
  });
}

async function execInProcess(
  args: string[],
  opts: { dataDir: string; llm: MockLlmClient; stdinText?: string; env?: NodeJS.ProcessEnv },
) {
  let out = "";
  let err = "";
  const code = await runCli(["node", "rt", "--data-dir", opts.dataDir, "--json", ...args], {
    llm: opts.llm,
    stdinText: opts.stdinText,
    env: opts.env ?? { OPENROUTER_API_KEY: "sk-test" },
    stdout: (c) => {
      out += c;
    },
    stderr: (c) => {
      err += c;
    },
  });
  return { code, stdout: out, stderr: err, json: out.trim() ? JSON.parse(out) : null };
}

describe("CLI end-to-end (--json + stdin + temp SQLite)", () => {
  it("runs full lifecycle: doctor -> style create/add/list/show/build -> examples -> clean -> rewrite -> write/respond -> session -> rate -> eval", async () => {
    const work = mkdtempSync(join(tmpdir(), "rt-cli-e2e-"));
    tempDirs.push(work);
    const dataDir = join(work, "data");
    const corpusDir = join(work, "corpus");
    mkdtempSync(join(work, "c")); // dummy
    const { mkdirSync } = await import("node:fs");
    mkdirSync(corpusDir, { recursive: true });

    const topics = [
      "分布式 KV Cache 淘汰策略",
      "异步批处理与首字延迟优化",
      "算子融合在推理后端的收益",
      "量化误差分析与校准集选择",
      "高并发长上下文内存碎片治理",
      "多卡通信重叠调度实践",
      "端侧推理线程池绑定技巧",
      "结构化输出状态机裁剪开销",
      "评测集去重与污染检测方法",
      "生产网关熔断与降级策略",
      "编译器内核自动调优复盘",
      "强化学习采样吞吐瓶颈排查",
      "向量索引与全文检索混合召回",
      "模型路由与成本延迟权衡",
      "流水线冷启动预热优化",
      "混合精度权重压缩实战",
      "请求级动态批处理设计",
      "多租户显存配额隔离方案",
      "推理集群健康探测策略",
      "长文本摘要幻觉检测机制",
      "实时流式输出背压控制",
      "代码库语义索引增量更新",
      "向量检索召回率回归排查",
      "多模型异族交叉裁判配置",
    ];
    for (let i = 0; i < topics.length; i++) {
      writeFileSync(
        join(corpusDir, `doc-${i}.md`),
        `今天聊聊${topics[i]}。\n\n我们在生产环境测了一周，把核心瓶颈定位清楚之后，第 ${i + 1} 项长尾延迟降到了 ${20 + i}ms。说白了，先测再改永远是最省时间的路子。`,
        "utf8",
      );
    }

    const llm = createCliMockLlm();

    // 1. doctor
    const docRes = await execInProcess(["doctor"], { dataDir, llm });
    expect(docRes.code).toBe(0);
    expect(docRes.json.ok).toBe(true);
    expect(docRes.json.supportedChannels).toEqual([
      "x",
      "newsletter",
      "xiaohongshu",
      "wechat",
      "doc",
    ]);

    // 2. style create + add + list + show + build
    const createRes = await execInProcess(["style", "create", "Demo Author", "--id", "demo"], {
      dataDir,
      llm,
    });
    expect(createRes.code).toBe(0);
    expect(createRes.json.id).toBe("demo");

    const addRes = await execInProcess(
      ["style", "add", "demo", "--file", corpusDir, "-c", "wechat"],
      {
        dataDir,
        llm,
      },
    );
    expect(addRes.code).toBe(0);
    expect(addRes.json.added).toBe(topics.length);

    const buildRes = await execInProcess(["style", "build", "demo", "--register", "auto"], {
      dataDir,
      llm,
    });
    expect(buildRes.code).toBe(0);
    expect(buildRes.json.version).toBe(1);
    expect(buildRes.json.register).toBe("editorial");

    const listRes = await execInProcess(["style", "list"], { dataDir, llm });
    expect(listRes.code).toBe(0);
    expect(listRes.json.styles).toHaveLength(1);

    const showRes = await execInProcess(["style", "show", "demo"], { dataDir, llm });
    expect(showRes.code).toBe(0);
    expect(showRes.json.corpusDocs).toBeGreaterThanOrEqual(3);

    // Verify `rt style add --dry-run` and `rt style clean --dry-run`
    const dryAddRes = await execInProcess(
      ["style", "add", "demo", "--file", corpusDir, "-c", "wechat", "--dry-run"],
      { dataDir, llm },
    );
    expect(dryAddRes.code).toBe(0);
    expect(dryAddRes.json.skippedDuplicates).toBeGreaterThanOrEqual(1);

    const styleCleanRes = await execInProcess(
      ["style", "clean", "demo", "--clean-mode", "standard", "--dry-run"],
      { dataDir, llm },
    );
    expect(styleCleanRes.code).toBe(0);
    expect(styleCleanRes.json.dryRun).toBe(true);
    expect(styleCleanRes.json.scannedDocs).toBe(topics.length);

    // 3. examples
    const exRes = await execInProcess(["examples", "demo", "-q", "延迟", "-l", "zh"], {
      dataDir,
      llm,
    });
    expect(exRes.code).toBe(0);
    expect(exRes.json.exemplars.length).toBeGreaterThan(0);

    // 4. clean via stdin
    const cleanRes = await execInProcess(["clean", "--lang", "zh"], {
      dataDir,
      llm,
      stdinText: "值得注意的是，我们在`a,b`下做了优化，效果很好。",
    });
    expect(cleanRes.code).toBe(0);
    expect(cleanRes.json.cleaned.rawText).toContain("`a,b`");
    expect(cleanRes.json.cleaned.rawText).not.toContain("值得注意的是");

    // 5. rewrite
    const draftPath = join(work, "draft.md");
    writeFileSync(
      draftPath,
      "我们在 `engine.ts` 里优化了调度，P95 延迟从 120ms 降到了 18ms。",
      "utf8",
    );
    const rewriteRes = await execInProcess(["rewrite", draftPath, "-s", "demo", "-c", "wechat"], {
      dataDir,
      llm,
    });
    expect(rewriteRes.code).toBe(0);
    expect(rewriteRes.json.rewritten.rawText).toContain("`engine.ts`");

    // 6. write (interactive -> needs_input) -> respond -> session show
    const writeRes = await execInProcess(
      ["write", "介绍异步调度引擎", "-s", "demo", "-c", "x", "wechat", "--mode", "interactive"],
      { dataDir, llm },
    );
    expect(writeRes.code).toBe(0);
    expect(writeRes.json.status).toBe("needs_input");
    const sessionId = writeRes.json.sessionId as string;

    const respondRes = await execInProcess(
      [
        "respond",
        sessionId,
        "--answers",
        JSON.stringify([
          { questionId: "q1", answer: "P95 120ms -> 18ms" },
          { questionId: "q2", answer: "反对盲目堆卡" },
        ]),
      ],
      { dataDir, llm },
    );
    expect(respondRes.code).toBe(0);
    expect(respondRes.json.status).toBe("complete");
    expect(respondRes.json.drafts).toHaveLength(2);

    const sessionShow = await execInProcess(["session", "show", sessionId], { dataDir, llm });
    expect(sessionShow.code).toBe(0);
    expect(sessionShow.json.state).toBe("Complete");
    expect(sessionShow.json.drafts).toHaveLength(2);

    // 7. rate + eval build + eval run --baseline
    const rateRes = await execInProcess(
      ["rate", draftPath, "-s", "demo", "-c", "wechat", "--no-lineup"],
      { dataDir, llm },
    );
    expect(rateRes.code).toBe(0);
    expect(typeof rateRes.json.stylometricDistance).toBe("number");

    const evalBuild = await execInProcess(["eval", "build", "demo", "--max", "3"], {
      dataDir,
      llm,
    });
    expect(evalBuild.code).toBe(0);
    expect(evalBuild.json.items.length).toBeGreaterThan(0);

    const evalRun = await execInProcess(["eval", "run", "demo", "--baseline"], { dataDir, llm });
    expect(evalRun.code).toBe(0);
    expect(evalRun.json.realTalkAvgFoolScore).toBe(1);

    // 7b. M3-M5 CLI commands: workspace, prompt, usage, refine, learn, versions/rollback, eval history, antislop mine, export preferences
    const wsCreate = await execInProcess(["workspace", "create", "Work B", "--id", "work-b"], {
      dataDir,
      llm,
    });
    expect(wsCreate.code).toBe(0);
    const promptList = await execInProcess(["prompt", "list"], { dataDir, llm });
    expect(promptList.json.prompts.length).toBeGreaterThanOrEqual(4);

    const refineRes = await execInProcess(
      ["refine", sessionId, "加上运行 14 天数字", "-c", "wechat"],
      { dataDir, llm },
    );
    expect(refineRes.code).toBe(0);
    expect(refineRes.json.formatted.rawText).toContain("14 天");

    const obsRes = await execInProcess(["learn", "record", "--draft", refineRes.json.id], {
      dataDir,
      llm,
      stdinText: `${refineRes.json.formatted.rawText}\n\n补充：实测稳定运行 14 天。`,
    });
    expect(obsRes.code).toBe(0);

    const improveRes = await execInProcess(["learn", "improve", "demo"], { dataDir, llm });
    expect(improveRes.code).toBe(0);
    expect(improveRes.json.profile.version).toBe(2);

    const pendingRuleId = improveRes.json.newRules[0].id as string;
    const approveRes = await execInProcess(["learn", "approve", "demo", pendingRuleId], {
      dataDir,
      llm,
    });
    expect(approveRes.code).toBe(0);

    const versionsRes = await execInProcess(["style", "versions", "demo"], { dataDir, llm });
    expect(versionsRes.json.versions.length).toBeGreaterThanOrEqual(3);

    const rollbackRes = await execInProcess(["style", "rollback", "demo", "--to", "1"], {
      dataDir,
      llm,
    });
    expect(rollbackRes.code).toBe(0);
    expect(rollbackRes.json.version).toBe(1);

    const evalHist = await execInProcess(["eval", "history", "demo"], { dataDir, llm });
    expect(evalHist.code).toBe(0);
    expect(evalHist.json.history).toHaveLength(1);

    const mineRes = await execInProcess(["antislop", "mine", "--ref", corpusDir, "-l", "zh"], {
      dataDir,
      llm,
    });
    expect(mineRes.code).toBe(0);
    expect(mineRes.json.candidates.length).toBeGreaterThan(0);

    const dpoOut = join(work, "dpo.jsonl");
    const exportRes = await execInProcess(["export", "preferences", "demo", "--out", dpoOut], {
      dataDir,
      llm,
    });
    expect(exportRes.code).toBe(0);
    expect(exportRes.json.count).toBeGreaterThanOrEqual(1);

    const usageRes = await execInProcess(["usage"], { dataDir, llm });
    expect(usageRes.code).toBe(0);

    // 7c. Local UI loopback server
    const uiStore = new RealTalkStore(join(dataDir, "realtalk.db"));
    const uiHandle = await startLocalUiServer({ store: uiStore, port: 0 });
    try {
      const htmlRes = await fetch(uiHandle.url);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("realTalk · Local Editorial Studio");

      const stateRes = await fetch(`${uiHandle.url}/ui-api/state?styleId=demo`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as { styles: unknown[] };
      expect(stateJson.styles.length).toBeGreaterThanOrEqual(1);
    } finally {
      await uiHandle.close();
      uiStore.close();
    }

    // 8. Error payload on missing style & formal_doc --register / --channel doc verification
    const buildFormalRes = await execInProcess(
      ["style", "build", "demo", "--register", "formal_doc"],
      { dataDir, llm },
    );
    expect(buildFormalRes.code).toBe(0);
    expect(buildFormalRes.json.register).toBe("formal_doc");

    const docWriteRes = await execInProcess(
      ["write", "生成正式文书草稿", "-s", "demo", "-c", "doc", "--mode", "instant"],
      { dataDir, llm },
    );
    expect(docWriteRes.code).toBe(0);
    expect(docWriteRes.json.drafts[0].formatted.channel).toBe("doc");

    const missingErr = await execInProcess(["style", "show", "non-existent"], { dataDir, llm });
    expect(missingErr.code).toBe(1);
    expect(JSON.parse(missingErr.stderr).code).toBe("STYLE_NOT_FOUND");

    // 9. Short-post benchmark CLI & approval-gated reply CLI
    const ciFixture = resolve(__dirname, "../../../evals/short-post/ci-fixture.json");
    // Single-family env fails closed on short-post eval unless --allow-same-family
    const sameFamilyShortEval = await execInProcess(
      ["eval", "short-post", "--fixture", ciFixture, "--seed", "42"],
      { dataDir, llm },
    );
    expect(sameFamilyShortEval.code).toBe(1);

    // Dual-family env passes short-post eval cleanly
    const shortEvalRes = await execInProcess(
      ["eval", "short-post", "--fixture", ciFixture, "--seed", "42", "--rubric"],
      { dataDir, llm, env: { GEMINI_API_KEY: "gm-test", OPENAI_API_KEY: "oa-test" } },
    );
    expect(shortEvalRes.code).toBe(0);
    expect(shortEvalRes.json.passed).toBe(true);
    expect(shortEvalRes.json.realTalkAvgFoolScore).toBe(1);

    const replyRes = await execInProcess(
      ["reply", "--post", "Benchmarking sqlite-vec vs flat float32 scan on 14k chunks", "--author", "@builder", "-s", "demo"],
      { dataDir, llm },
    );
    expect(replyRes.code).toBe(0);
    expect(replyRes.json.status).toBe("pending_approval");
    expect(replyRes.json.approvalRequired).toBe(true);
    expect(replyRes.json.autoPosted).toBe(false);

    // 10. Dual-family doctor reports both criticCrossFamily and judgeCrossFamily
    const dualDocRes = await execInProcess(["doctor"], {
      dataDir,
      llm,
      env: { GEMINI_API_KEY: "gm-test", OPENAI_API_KEY: "oa-test" },
    });
    expect(dualDocRes.code).toBe(0);
    expect(dualDocRes.json.criticCrossFamily).toBe(true);
    expect(dualDocRes.json.judgeCrossFamily).toBe(true);
  });

  it("executes built CLI binary dist/index.js cleanly in a real child process", () => {
    const cliDist = resolve(__dirname, "../dist/index.js");
    if (!existsSync(cliDist)) return;

    const work = mkdtempSync(join(tmpdir(), "rt-cli-bin-"));
    tempDirs.push(work);
    const dataDir = join(work, "data");

    const doctorOut = execFileSync("node", [cliDist, "--data-dir", dataDir, "--json", "doctor"], {
      env: { ...process.env, OPENROUTER_API_KEY: "sk-dummy" },
      encoding: "utf8",
    });
    const doctorJson = JSON.parse(doctorOut);
    expect(doctorJson.ok).toBe(true);

    const cleanOut = execFileSync(
      "node",
      [cliDist, "--data-dir", dataDir, "--json", "clean", "--lang", "zh"],
      {
        input: "值得注意的是，在`test.ts`里，延迟降到了1,024ms。",
        env: { ...process.env, OPENROUTER_API_KEY: "sk-dummy" },
        encoding: "utf8",
      },
    );
    const cleanJson = JSON.parse(cleanOut);
    expect(cleanJson.cleaned.rawText).toContain("`test.ts`");
    expect(cleanJson.cleaned.rawText).not.toContain("值得注意的是");
  });
});
