import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealTalkStore, recordObservation } from "@realtalk/engine";
import { afterEach, describe, expect, it } from "vitest";
import { exportPreferencesJsonl } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("@realtalk/preference-export", () => {
  it("exports DPO/ORPO compatible JSONL pairs from observations and multi-attempt drafts", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-pref-"));
    dirs.push(dir);

    const store = new RealTalkStore(":memory:");
    store.createStyle({ id: "pref", name: "Pref Author" });

    recordObservation(store, {
      styleId: "pref",
      channel: "wechat",
      lang: "zh",
      originalText: "值得注意的是，我们的方案赋能了开发效率。",
      finalText: "实测数据显示，新方案把构建耗时从 4 分钟压到了 38 秒。",
    });

    const outPath = join(dir, "dpo.jsonl");
    const res = exportPreferencesJsonl(store, { styleId: "pref", outPath });

    expect(res.count).toBe(1);
    const lines = readFileSync(outPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as {
      prompt: string;
      chosen: string;
      rejected: string;
      metadata: { styleId: string; source: string };
    };
    expect(parsed.chosen).toContain("38 秒");
    expect(parsed.rejected).toContain("值得注意的是");
    expect(parsed.metadata.source).toBe("observation");

    store.close();
  });
});
