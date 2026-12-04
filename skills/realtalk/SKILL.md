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
   rt style add <styleId> --file <dir_or_file> -c <x|newsletter|xiaohongshu|wechat> --json
   rt style build <styleId> --json
   ```

3. **Generate drafts (`needs_input` Agent-to-Agent Loop)**
   Start an interactive session (or use `--mode instant` for quick drafts):

   ```bash
   rt write "<prompt>" -s <styleId> -c x wechat --mode interactive --json
   ```

   - Always pass `--json` so `stdout` is strictly machine-readable JSON (progress logs go to `stderr`).
   - If `status === "needs_input"`:
     - For questions with `target === "agent"`: **silently gather the requested evidence** from the local codebase (`git diff`, `benchmark/*.json`, source files, or test outputs) using your normal workspace tools without bothering the user.
     - For questions with `target === "user"`: ask the user concisely in chat.
     - Once all answers are collected, write them to a temporary JSON file (to avoid shell quoting issues) or pass inline JSON to `rt respond`:

       ```bash
       rt respond <sessionId> --answers /tmp/rt-answers.json --json
       ```
     - Or pass `--force` if the user wants to draft immediately without answering follow-ups.

4. **Rewrite existing draft (`personalize`) & de-slop (`humanize`)**

   ```bash
   rt rewrite <draft.md> -s <styleId> -c <channel> --json
   cat draft.md | rt clean --lang zh --json
   ```

5. **Evaluate quality & run back-translation benchmarks**

   ```bash
   rt rate <draft.md> -s <styleId> -c <channel> --json
   rt eval build <styleId> --json
   rt eval run <styleId> --baseline --json
   ```

## Guardrails

- Never fabricate metrics, benchmark numbers, or version numbers when answering `target: "agent"` questions.
- Never append "AI-generated" watermarks or disclaimers to final outputs.
- Keep `stdout` parsing clean by always passing `--json` and reading from a file (`--answers file.json` or `stdin`) when answers contain quotes or multiline Markdown.
