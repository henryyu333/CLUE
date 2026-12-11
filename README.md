# clue

**Local-first, unified personal memory, on-demand stdio MCP, and cross-harness recall engine for AI coding agents.**

English | [简体中文](./README.zh-CN.md)

---

`clue` gives every AI coding agent on your machine — **Antigravity (AGY)**, **Claude Code**, **Codex**, **OMP**, **pi**, **OpenCode**, and **Hermes** — one Git-backed local personal memory and verbatim session archive.

AGY recall covers terminal, ACP/Zeron, and legacy storage modes. It prefers complete transcripts and deduplicates conversations copied across modes.

Zero cloud, zero background daemon, zero vector DB, zero extra model calls. Only [Bun](https://bun.sh) and `git`.

## Architecture (v0.11 Unified & Actionable Model)

- **Thin memory index + strong verbatim archive (`memories.jsonl` + `recall.db`).** Every memory is a flat record (`preference` | `decision` | `pitfall`) with kind-based default scope (`preference` -> `global`, `decision`/`pitfall` -> current project), plus optional `boundary`, `paths`, `evidence`, and `superseded_by` (linking archived items to their replacements).
- **Fast frozen boot (~90ms) + hard pinned budget.** Session boot injects a frozen snapshot without blocking on transcript indexing or pairwise duplicate scans, preserving provider KV prefix cache (`autoRecall` defaults to `false`). New pins past `bootCoreChars` are rejected explicitly instead of silently demoting core rules.
- **Direct writes + conflict-free logical undo + pin protection.** Every write commits transactionally to Git (auto-rollback on Git error; strict corruption guard). `clue undo` performs record-level logical undo (both single writes and atomic `dream --apply` batches) so concurrent panes never hit flat-file `git revert` merge conflicts.
- **Fast CJK/English recall with unified project fence.** `recall.db` combines FTS5 trigram + CJK bigram indexing (~150–350ms end-to-end across ~57k messages), using the same project resolver for indexing and queries. Both `memory_recall` and `memory_show` default to `[current project + global]` unless `--all-projects` / `allProjects: true` is explicitly set.
- **Actionable dream tidy + stable JSON contract.** `clue dream` generates a numbered, executable tidy plan (supersede duplicates, rescope mis-scoped globals, archive cold items) plus recent unreviewed sessions for on-demand review. Confirm and run `clue dream --apply` for one atomic, undoable commit while keeping `--json` (`schemaVersion: 2`) backward-compatible for GUI clients.

Existing v0.8 stores migrate losslessly on first run while preserving the complete pre-migration history in Git.

## Quick Start

Requires [Bun](https://bun.sh) `>= 1.2.0` and `git`.

```bash
git clone https://github.com/henryyu333/CLUE.git ~/workspace/clue
mkdir -p ~/.local/bin
ln -sf ~/workspace/clue/src/cli.ts ~/.local/bin/clue
chmod +x ~/workspace/clue/src/cli.ts
export PATH="$HOME/.local/bin:$PATH"   # add to ~/.zshrc or ~/.bashrc

clue install --all       # wire hooks, skill, and local stdio MCP across detected harnesses
clue index               # build initial cross-harness transcript index
clue doctor --adapters   # verify store integrity and harness wiring
```

## Common Commands

- **Read:** `clue status [--json]` · `clue list [--kind preference|decision|pitfall] [--json]` · `clue get <id...>` · `clue search "a | b"` · `clue brief` · `clue recall "<query>" [--all-projects]` · `clue show <id> --around <seq> [--all-projects]`
- **Write:** `clue remember --kind <kind> --title "..." --body "..." [--boundary "..."] [--evidence "..."]` · `clue update <id> ...` · `clue forget <id> [--superseded-by <newId>]` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **Receipt & Undo:** `clue receipt [--json]` · `clue undo [--session | <sha>]` · `clue log`
- **Maintenance:** `clue mcp` · `clue dream [--full] [--json] [--apply [--only 1,3]] [--mark-done]` · `clue export` · `clue restore` · `clue accept "<reason>"` · `clue doctor --adapters`

## Development

```bash
bun run typecheck
bun test
```

## License

[MIT](./LICENSE)
