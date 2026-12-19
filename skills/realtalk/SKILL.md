---

name: realtalk
description: Use the realTalk CLI (`rt --json`) as a writing harness to draft, rewrite, de-slop, and evaluate content in a specific author's voice across X, Newsletter, Xiaohongshu, and WeChat.
---

# realTalk Coding Agent Integration Guide (`rt --json`)

Use `rt` via shell with `--json` whenever the user asks you to write, rewrite, clean ("去 AI 味"), or evaluate posts in a specific author's voice.

## Core Commands

1. **Discover styles & health**

   ```bash
   rt doctor --json
   rt style list --json
   rt style show <styleId> --json
   ```

2. **Ingest samples & build profile**

   ```bash
   rt style create "<Author Name>" --id <styleId> --json
   rt style add <styleId> --file <dir_or_file> -c <x|newsletter|xiaohongshu|wechat> --min-chars 100 --json   # supports .md/.txt/.html/.docx/.pdf
   rt style add <styleId> --rss <feedUrl> --limit 40 --json
   rt style add <styleId> --site <siteUrl> --limit 40 --json
   rt style build <styleId> --json
   rt style reindex <styleId> --json   # optional vector index when embedding provider is configured
   rt style versions <styleId> --json
   rt style rollback <styleId> --to <n> --json
   ```

3. **Generate drafts (`needs_angle` / `needs_input` Agent-to-Agent Loop)**
   Start an interactive session (optionally with `--angles`, `--drafts 1..3`, `--prompt-template`, `--attach`), or use `--mode instant`:

   ```bash
   rt write "<prompt>" -s <styleId> -c x wechat --mode interactive --angles --drafts 2 --json
   ```

   - Always pass `--json` so `stdout` is strictly machine-readable JSON (progress logs go to `stderr`).
   - If `status === "needs_angle"`: ask the user which `angle.id` to pick (or choose the best match), then continue with `rt respond <sessionId> --angle <angleId> --json`.
   - If `status === "needs_input"`:
     - For questions with `target === "agent"`: **silently gather the requested evidence** from the local codebase (`git diff`, `benchmark/*.json`, source files, or test outputs) using your normal workspace tools without bothering the user.
     - For questions with `target === "user"`: ask the user concisely in chat.
     - Once all answers are collected, write them to a temporary JSON file (to avoid shell quoting issues) or pass inline JSON to `rt respond`:

       ```bash
       rt respond <sessionId> --answers /tmp/rt-answers.json --json
       ```
     - Or pass `--force` if the user wants to draft immediately without answering follow-ups.
   - Iterate on any draft with `rt refine <sessionId> "<instruction>" -c <channel> --json` or inspect history via `rt session show <sessionId> --json`.

4. **Rewrite existing draft (`personalize`) & de-slop (`humanize`)**

   ```bash
   rt rewrite <draft.md> -s <styleId> -c <channel> --json
   cat draft.md | rt clean --lang zh --json
   ```

5. **Evaluate quality, learn from edits & optimize ("品味层")**

   ```bash
   rt rate <draft.md> -s <styleId> -c <channel> --rubric --json
   rt eval build <styleId> --json
   rt eval run <styleId> --baseline --rubric --json
   rt eval short-post --seed 42 --rubric --json
   rt eval history <styleId> --json
   rt reply --post "<source tweet>" --author @handle -s <styleId> --verify --json   # strictly approval-gated (autoPosted=false)

   # Diff learning & DSPy/Ax optimization
   rt learn record <final.md> --draft <draftId> --json
   rt learn improve <styleId> --json
   rt learn approve <styleId> <ruleId> --json
   rt optimize <styleId> --optimizer gepa --agents writer,critic --json

   # Anti-slop mining, preference export, workspaces & local UI
   rt antislop mine <styleId> --lang zh --json
   rt export preferences <styleId> --out ./prefs.jsonl --json
   rt workspace list --json
   rt prompt list --json
   rt usage --days 30 --json
   rt ui --port 4173   # strictly 127.0.0.1 loopback editorial dashboard
   ```

## X Post URL Draft API (`x-reply-ext/sidecar`)

When the user hands you an **X/Twitter URL** and asks to draft a `reply` or `quote`, call the unified X Draft API exposed by `x-reply-ext/sidecar` (powered by the synced `realTalk` v7 + R3 B runtime and portable `agy` CLI defaulting to `gemini-4-neon` @ `high` effort):

```bash
# Via HTTP API (works against local http://127.0.0.1:8787 or cloud X_REPLY_API_URL)
curl -sS -X POST "${X_REPLY_API_URL:-http://127.0.0.1:8787}/api/draft" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: ${X_REPLY_API_KEY}" \
  -d '{
    "kind": "quote",
    "postUrl": "https://x.com/<user>/status/<id>",
    "pipelineMode": "full",
    "model": "neon",
    "effort": "high",
    "stream": false
  }'

# Or via the CLI wrapper inside x-reply-ext
pnpm --dir /path/to/x-reply-ext draft --url "https://x.com/<user>/status/<id>" --kind reply --json
```

Optional overrides: `model` (`neon` | `hydrogen` | `helium`), `effort` (`low` | `medium` | `high` | `xhigh`), `pipelineMode` (`full` | `oneshot`), `sourceText` (angle hint). To inspect the fetched post without generating drafts, call `GET /api/x/resolve?url=<encoded>`.

## Guardrails

- Never fabricate metrics, benchmark numbers, or version numbers when answering `target: "agent"` questions.
- Never append "AI-generated" watermarks or disclaimers to final outputs.
- Keep `stdout` parsing clean by always passing `--json` and reading from a file (`--answers file.json` or `stdin`) when answers contain quotes or multiline Markdown.
