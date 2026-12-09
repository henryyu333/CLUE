# clue

**Local-first, unified personal memory, on-demand stdio MCP, and cross-harness recall engine for AI coding agents.**

English | [简体中文](./README.zh-CN.md)

---

`clue` gives every AI coding agent on your machine — **Antigravity (AGY)**, **Claude Code**, **Codex**, **OMP**, **pi**, **OpenCode**, and **Hermes** — one Git-backed local personal memory and verbatim session archive.

AGY recall covers terminal, ACP/Zeron, and legacy storage modes. It prefers complete transcripts and deduplicates conversations copied across modes.

Zero cloud, zero background daemon, zero vector DB, zero extra model calls. Only [Bun](https://bun.sh) and `git`.

## Architecture (v0.10 Low-Tax Hardened Model)

- **Thin memory index + strong verbatim archive (`memories.jsonl` + `recall.db`).** Every memory is a flat record (`preference` | `decision` | `pitfall`) with optional `boundary` (applicability constraint to prevent overgeneralization), `paths` (file/module scope hints), and `evidence` (pointer to verbatim transcript in `recall.db`).
- **Fast frozen boot (<50ms) + hard pinned budget.** Session boot injects a frozen snapshot without blocking on transcript indexing or pairwise duplicate scans, preserving provider KV prefix cache (`autoRecall` defaults to `false`). New pins past `bootCoreChars` are rejected explicitly instead of silently demoting core rules.
- **Direct writes + conflict-free logical undo + human-locked pins.** Every write commits transactionally to Git (auto-rollback on Git error; strict corruption guard). `clue undo` performs single-record logical undo so concurrent panes never hit flat-file `git revert` merge conflicts. Pinned (`📌`) entries cannot be altered or unpinned via AI MCP tools — only by the user via CLI.
- **Fast CJK/English recall with project privacy fence.** `recall.db` combines FTS5 trigram + CJK bigram indexing for millisecond 2-char Chinese and English lookups, defaulting to `[current project + global]` unless `--all-projects` / `allProjects: true` is explicitly set.
- **Incremental dream verification + stable JSON contract.** `clue dream` surfaces only deltas (pinned overflow, duplicate pairs, cold items, and recent unreviewed transcripts for factual cross-checking) while keeping `--json` (`schemaVersion: 2`) 100% backward-compatible for external GUI clients.

Existing v0.8 stores migrate losslessly on first run while preserving the complete pre-migration history in Git.

## Quick Start

Requires [Bun](https://bun.sh) `>= 1.2.0` and `git`.

```bash
git clone https://github.com/henryyu333/CLUE.git ~/workspace/clue
clue install --all       # wire hooks, skill, and local stdio MCP across detected harnesses
clue index               # build initial cross-harness transcript index
clue doctor --adapters   # verify store integrity and harness wiring
```

## Common Commands

- **Read:** `clue status [--json]` · `clue list [--kind preference|decision|pitfall] [--json]` · `clue get <id...>` · `clue search "a | b"` · `clue brief` · `clue recall "<query>" [--all-projects]` · `clue show <id> --around <seq>`
- **Write:** `clue remember --kind <kind> --title "..." --body "..." [--boundary "..."] [--evidence "..."]` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **Receipt & Undo:** `clue receipt [--json]` · `clue undo [--session | <sha>]` · `clue log`
- **Maintenance:** `clue mcp` · `clue dream [--full] [--mark-done]` · `clue export` · `clue restore` · `clue accept "<reason>"` · `clue doctor --adapters`

## Development

```bash
bun run typecheck
bun test
```

## License

[MIT](./LICENSE)
