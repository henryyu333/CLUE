# clue

**Local-first, white-box personal memory, on-demand stdio MCP, and cross-harness session recall for AI coding agents.**

English | [简体中文](./README.zh-CN.md)

---

`clue` gives every AI coding harness you use — **Antigravity (AGY)**, **Claude Code**, **Codex**, **OMP**, **pi**, **OpenCode**, and **Hermes** — one Git-audited, local source of truth about you and your work.

No cloud, no always-on background daemon, no vector database, no hidden LLM bill. Runtime needs only [Bun](https://bun.sh) and `git`.

## How it works

- **Rules live in `AGENTS.md`; memory lives in `clue`.** clue keeps what is worth remembering about you and your projects: preferences and habits, personal facts, project direction, verified bug root causes, key decisions, and verbatim history from every harness.
- **Draft first, plain-language review, write only after you confirm.** While working, the model parks memorable items in a *draft box* with a short plain-language `summary` for you and structured technical details underneath for AI lookup. Refining an earlier draft replaces it in place (`replaces`) instead of stacking duplicates. Once you approve, `clue apply` (or MCP `memory_apply`) writes the batch as one commit and prints a system receipt. One `clue undo` reverts the whole batch.
- **Uniform tools across harnesses (Hooks + on-demand stdio MCP).** Hooks handle automatic session boot snapshots, low-noise proactive flashbacks, and wrap-up reminders; `clue mcp` runs an on-demand local stdio MCP server (no background daemon) exposing the exact same `memory_search`, `memory_recall`, `memory_show`, `memory_context`, `memory_draft`, `memory_drafts`, and `memory_apply` tools to every MCP-capable client.
- **User locks & dismissal memory.** Pin entries (`clue pin` or `[pin]`) so routine AI edits and audits cannot overwrite them. Explicitly dismiss unwanted suggestions (`clue drop <id> --never` / `clue dismiss`) so models stop re-proposing them.
- **Git-remote project identity.** Projects are identified by their `origin` git remote repository name (falling back to worktree primary root / folder name), so separate clones and worktrees share memory automatically.
- **Old fixes are a baseline, not a script.** Pitfalls separate verified *root cause* from the *historical fix*. Entries used again are `verify`-ed or `supersede`-d; `clue dream` audits stale evidence, cold items, duplicates, and cross-project experiences ready to promote to global.

| Layer | Files | Contents | Context cost |
| :--- | :--- | :--- | :--- |
| Always loaded | `PROFILE.md` · `PROJECTS.md` · `INTENTS.json` | Profile, project habits, 4-slot intent cards (goal / approach / non-goals / checkpoint) | Frozen at session start, ~2–3k chars |
| On demand | `notes.jsonl` · `pitfalls.jsonl` · `decisions.jsonl` | Notes, pitfalls (root cause vs historical fix), decisions (assumptions, revisit-when), pin locks | A few index lines; details via `memory_search` / `clue search` |
| Verbatim | `recall.db` (rebuildable cache) | Incremental full-text index of raw transcripts from all 7 harnesses | 0 until `memory_recall` / `clue recall` |
| Drafts & Dismissals | `drafts.jsonl` · `dismissed.json` (not in git) | Pending changes with plain-language summaries + suppressed topics | Listed at wrap-up |

Every source of truth is a git-tracked text file, so `clue undo` (a `git revert`) restores exactly what tools see. Files are read-only by default; edits made outside clue are flagged at the next session start — `clue restore` discards them, `clue accept` keeps them.

## Quick start

Requires [Bun](https://bun.sh) `>= 1.2.0` and `git`.

```bash
git clone https://github.com/henryyu333/CLUE.git ~/workspace/clue
mkdir -p ~/.local/bin
cat <<'EOF' > ~/.local/bin/clue
#!/bin/sh
set -eu
BUN="$(command -v bun 2>/dev/null || echo /opt/homebrew/bin/bun)"
export CLUE_HOME="${CLUE_HOME:-$HOME/.clue}"
if [ "${1:-}" = "hook" ]; then
  "$BUN" "$HOME/workspace/clue/src/cli.ts" "$@" || printf '{}\n'
  exit 0
fi
exec "$BUN" "$HOME/workspace/clue/src/cli.ts" "$@"
EOF
chmod +x ~/.local/bin/clue

clue install --all       # wire hooks, skills, and stdio MCP into detected harnesses (configs backed up first)
clue index               # build the transcript index once
clue doctor --adapters   # verify hooks, skills, and MCP wiring
```

Wire a single harness with `clue install <agy|claude|codex|hermes|omp|pi|opencode>`; add `--dry-run` to preview. Any other MCP-capable client (e.g., Zeron, Cursor) can mount `clue mcp` as a local stdio MCP server.

## Commands

- **Inspect**: `clue status` · `clue view` · `clue list [--json]` · `clue intent` · `clue drafts [--raw|--json]` · `clue log`
- **Search & recall**: `clue search "phrasing 1 | phrasing 2"` · `clue recall "<query>"` · `clue show <id> --around <seq>`
- **Draft** (stdin JSON; nothing is written yet): `clue note` · `clue pitfall` · `clue decision` · `clue intent` · `clue curate` (supports `--replaces <ids>`)
- **Write, discard & protect**: `clue apply <ids|all>` · `clue drop <ids|all> [--never]` · `clue dismiss <ids|all>` · `clue dismissed` · `clue undismiss <ids|all>` · `clue pin|unpin <note|pitfall|decision> <id>` · `clue undo`
- **MCP & audit**: `clue mcp` · `clue dream` · `clue restore` · `clue accept "<reason>"` · `clue doctor --adapters`
- **Other**: `clue wrap` · `clue export` (secret-scrubbed context pack for web chats)

`CLUE_ROLE=worker` makes a process read-only (hides write tools in MCP too): it sees memory but cannot draft or write — useful for delegated execution panes.

## Optional configuration (`$CLUE_HOME/clue.config.json`)

```json
{
  "readOnlyGuard": true,
  "autoRecall": true,
  "limits": { "profileChars": 1500, "intentCardChars": 450, "entryChars": 160, "noteChars": 300, "coldDays": 60 },
  "worktreeSuffixes": ["fix", "wt", "worktree", "dev"],
  "workspaceRoots": ["workspace", "projects", "code"],
  "projectWorkflows": [
    {
      "name": "my-handoff",
      "detectFile": "docs/STATUS.md",
      "wrapUpHint": "Update {file} first, then review clue drafts.",
      "intentSkipSlots": ["checkpoint"]
    }
  ]
}
```

## Development

```bash
bun run typecheck
bun test
```

## License

[MIT](./LICENSE)
