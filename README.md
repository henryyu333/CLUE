# clue

**Local-first, unified personal memory, on-demand stdio MCP, and cross-harness recall engine for AI coding agents.**

English | [简体中文](./README.zh-CN.md)

---

`clue` gives every AI coding agent on your machine — **Antigravity (AGY)**, **Claude Code**, **Codex**, **OMP**, **pi**, **OpenCode**, and **Hermes** — one Git-backed local personal memory and verbatim session archive.

AGY recall covers terminal, ACP/Zeron, and legacy storage modes. It prefers complete transcripts and deduplicates conversations copied across modes.

Zero cloud, zero background daemon, zero vector DB, zero extra model calls. Only [Bun](https://bun.sh) and `git`.

## Architecture (v0.9 Unified Model)

- **One clean memory shape (`memories.jsonl`).** Every memory is a single flat record: `kind` (`preference` | `decision` | `pitfall`), `scope` (`global` or project), crisp 1-line `title`, concise `body`, `tags`, `pinned`, and `status` (`active` | `archived`). Paired with one slim 2-line project brief (`briefs.json`: `goal` + `checkpoint`) and cross-harness verbatim recall (`recall.db`).
- **Progressive disclosure without context bloat.** Session boot injects pinned core memories, the active project's 2-line brief, and up to 40 crisp 1-line memory titles for `[current project + global]`. The LLM scans the title index naturally and expands only what it needs via `memory_get([ids])`.
- **Direct writes + Git undo.** Only three write verbs: `remember`, `update`, and `forget` (archive). Every change commits to Git immediately with session provenance; revert any single write or an entire session (`clue undo --session`) at any time. Pinned items are protected against routine AI edits.
- **Zero-noise wrap-up + clean JSON contract.** Chat wrap-ups stay 3–5 lines of plain text (no images, no tables, no ID/badge clutter), while `--json` (`schemaVersion: 2`) exposes the unified store directly to external GUI memory browsers.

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

- **Read:** `clue status [--json]` · `clue list [--kind preference|decision|pitfall] [--json]` · `clue get <id...>` · `clue search "a | b"` · `clue brief` · `clue recall "<query>"` · `clue show <id> --around <seq>`
- **Write:** `clue remember --kind <kind> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **Receipt & Undo:** `clue receipt [--json]` · `clue undo [--session | <sha>]` · `clue log`
- **Maintenance:** `clue mcp` · `clue dream [--mark-done]` · `clue export` · `clue restore` · `clue accept "<reason>"` · `clue doctor --adapters`

## Development

```bash
bun run typecheck
bun test
```

## License

[MIT](./LICENSE)
