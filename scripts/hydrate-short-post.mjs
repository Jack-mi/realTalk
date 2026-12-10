#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const manifestPath = join(repoRoot, "evals/short-post/manifest.json");
const outDir = join(repoRoot, "evals/short-post/private");
const outPath = join(outDir, "v5-hydrated.json");

const HF_BASE = "https://huggingface.co/datasets/poseljacob/tweet-human-vs-ai-v5/resolve/main";

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.text();
}

function parseJsonl(text) {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const includeLocal = args.has("--include-local");

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  console.log(`Downloading ${manifest.publicSeed.dataset} eval & train files...`);

  const [evalJsonl, trainJsonl] = await Promise.all([
    fetchText(`${HF_BASE}/${manifest.publicSeed.evalFile}`),
    fetchText(`${HF_BASE}/${manifest.publicSeed.trainFile}`),
  ]);

  const evalRows = parseJsonl(evalJsonl);
  const trainRows = parseJsonl(trainJsonl);

  const byId = new Map();
  const aiByGroup = new Map();
  for (const row of evalRows) {
    if (row.source === "human") {
      byId.set(row.id, row);
    } else {
      const list = aiByGroup.get(row.group_id) ?? [];
      list.push(row.text);
      aiByGroup.set(row.group_id, list);
    }
  }

  const evalItems = [];
  for (const entry of manifest.entries) {
    const row = byId.get(entry.id);
    if (!row) continue;
    evalItems.push({
      id: entry.id,
      groupId: entry.groupId,
      author: entry.author,
      lang: entry.lang ?? "en",
      split: entry.split,
      spark: row.spark ?? "",
      humanText: row.text,
      aiDistractors: aiByGroup.get(entry.groupId) ?? [],
    });
  }

  // Build non-creator-skewed styleSamples from train human tweets (max 3 per author, >100 chars)
  const perAuthorCount = new Map();
  const styleSamples = [];
  for (const row of trainRows) {
    if (row.source !== "human") continue;
    if (!row.text || row.text.trim().length < 100) continue;
    const author = row.author ?? "unknown";
    const count = perAuthorCount.get(author) ?? 0;
    const cap = author === manifest.publicSeed.creatorAccount ? 3 : 4;
    if (count >= cap) continue;
    perAuthorCount.set(author, count + 1);
    styleSamples.push({
      id: row.id,
      author,
      lang: "en",
      split: styleSamples.length % 5 === 0 ? "held_out" : "train",
      text: row.text.trim(),
    });
    if (styleSamples.length >= 40) break;
  }

  if (includeLocal) {
    const localDb = join(homedir(), ".realtalk", "realtalk.db");
    if (existsSync(localDb)) {
      const { createRequire } = await import("node:module");
      const enginePkg = join(repoRoot, "packages/engine/package.json");
      const require = createRequire(existsSync(enginePkg) ? enginePkg : import.meta.url);
      try {
        const Database = require("better-sqlite3");
        const db = new Database(localDb, { readonly: true });
        const rows = db
          .prepare(
            "SELECT id, style_id, source_label, clean_text, is_held_out FROM documents WHERE channel='x' AND is_held_out=1 AND length(clean_text) >= 100 LIMIT 12",
          )
          .all();
        for (const r of rows) {
          styleSamples.push({
            id: `local_${r.id}`,
            author: r.style_id,
            lang: "en",
            split: "held_out",
            text: r.clean_text,
          });
        }
        db.close();
        console.log(`Merged ${rows.length} local held-out X docs from ${localDb}`);
      } catch (err) {
        console.warn("Skipping local DB merge:", err instanceof Error ? err.message : String(err));
      }
    }
  }

  mkdirSync(outDir, { recursive: true });
  const fixture = {
    version: manifest.version,
    name: "short-post-v5-hydrated",
    description:
      "Private locally hydrated short-post benchmark from poseljacob/tweet-human-vs-ai-v5 (creator-capped).",
    thresholds: {
      minFoolScore: 0.5,
      maxAvgSlopPer1k: 1.0,
      maxAvgSlopScore: 20.0,
    },
    styleSamples,
    evalItems,
  };

  writeFileSync(outPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  console.log(
    `Wrote ${outPath}: ${styleSamples.length} styleSamples, ${evalItems.length} evalItems (eval=${evalItems.filter((i) => i.split === "eval").length}, creator_holdout=${evalItems.filter((i) => i.split === "creator_holdout").length})`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
