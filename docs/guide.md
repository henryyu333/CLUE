# CLUE guide

English | [简体中文](./guide.zh-CN.md) · [Back to README](../README.md)

## Install and setup options

The installer supports macOS, Windows, and Linux (x64 / arm64), verifies SHA-256 checksums, installs per-user, and preserves existing memory and config. Set `CLUE_VERSION=vX.Y.Z` to install a specific version.

In an interactive terminal, `clue setup` lists detected tools, explains the available integration modes with recommendations, and lets you confirm or override each tool (`native` / `mcp` / `mcp-compact` / `cli` / `skip`). For scripts and CI, pass `--yes`, `--dry-run`, `--json`, or `--strict`.

## Upgrading

After installing a new version, run `clue setup --yes` once and restart the AI tools you have open. When the index format changes, the first pass reads every local log again, which can take a minute or two with a large history. A tool that has not been restarted still runs the old build; its index writes are refused with a prompt to restart, and existing data is unaffected. `--yes` connects every detected tool; to refresh only the ones you already use, add `--targets`, for example `--targets claude,codex`.

## Three integration modes

`clue setup` recommends the best fit per tool, and you can switch anytime:

| Mode | How it connects | Best for |
| :--- | :--- | :--- |
| **Native (`native`)** | In-process extension or Hook + MCP | Tools with hook/extension APIs; automatic session-start memory & index injection |
| **MCP + Skill (`mcp` / `mcp-compact`)** | Comment-safe MCP config + `~/.agents/skills/clue/SKILL.md` | Any MCP-capable IDE/CLI; use 9-tool `mcp-compact` for tool-budget-constrained hosts |
| **CLI + Skill (`cli`)** | Universal Skill only (optional `clue digest` summary) | Zero config edits, or any shell-capable agent without MCP support |

To wire any unlisted or newly released MCP client without losing comments or existing servers:

```bash
clue install custom --mcp-config /path/to/mcp.json
```

To cleanly unwire clue while preserving comments and user config:

```bash
clue uninstall <target|--all> [--dry-run]
```

## Language

`clue lang` shows the current language; `clue lang en` or `clue lang zh` switches it. Restart the AI tools you have open afterwards. Memories and past conversations are never translated.

## Everyday use

### Saving and tidying

When you state something lasting, such as “from now on, always…”, your AI saves it directly. For conclusions it draws itself, it asks you first. If what you say would change a rule file such as `AGENTS.md`, it asks whether to edit that file instead of saving a second copy. Every save can be undone.

When memories have piled up, CLUE shows a one-line reminder, at most once a day. Say “Tidy up my memories” or run `clue dream` to see the plan; nothing changes until you confirm. The reminder appears after 15 changes or 14 days; change `limits.dreamMaxWrites` and `limits.dreamMaxDays` in `clue.config.json` to adjust that. OMP, Pi, Claude Code and Codex show it directly; in other tools your AI passes it on.

CLUE tells you the same way when something is wrong: a memory file is damaged or was edited outside CLUE, the conversation index cannot be opened, or a connected tool has been running without CLUE. The first two repeat in every new session until they are fixed.

### Asking and searching

Use a direct request such as “Remember…” or “clue dream” for a memory action prompt. Startup omits brief fields owned by a project workflow. When Clue can identify the current session and question, recall skips that question; `clue show` still includes it. Other hits from the same conversation are labelled `current session`.

Sessions that ran with `CLUE_ROLE=worker` are labelled `delegated task` and rank below your own conversations; they are never hidden. To recognize older delegated sessions, list fixed phrases from their opening message in `recall.dispatchedMarkers` in `clue.config.json`, for example `["You are a read-only reviewer"]`.

Messages you rewrote or took back in OMP and Pi are labelled `withdrawn`. They rank below the rewritten message and never count as your own words. The first `clue setup` after upgrading labels older conversations too.

Memories are searched by wording. When some of your terms match nothing, the result names them first, so the AI tries synonyms.

### File history

`clue recall --file src/app.ts` (or the `file` argument of `memory_recall`) lists the sessions that modified a file and the request behind each change, across worktrees of the same project. Changes made by shell commands or scripts are not covered.

### From a commit to its conversation

`clue recall --commit <sha>` (or the `commit` argument of `memory_recall`) lists the session that made a commit and what you asked for. `HEAD` and tags work too. When no commit ID was recorded, CLUE matches by title and time and says the result is only possible.

### What a session saw

`clue trace --session <id>` shows the recorded startup mode, character count, visible bodies and titles, search matches and direct reads. Missing snapshots are reported as unknown. A read does not imply adoption. `clue boot --format json` previews the current block and its size without changing a recorded session.

### Reviewing memories

Say “Tidy up my memories” or run `clue dream`. The plan starts with what needs your judgement:

- **Merges.** Entries about the same thing can become one. You see the full draft first; the originals are archived, and one undo restores them.
- **Contradictions.** Both sides are listed with their dates and where they came from, and you choose. Your own words count for more than practices an AI wrote down.
- **Changed preferences.** Raised only when there is evidence from at least two occasions. You can answer that it changed, that it was an exception, or that it was never a preference.

Entries you decide to keep as they are do not come up again until one of them changes. Entries are matched by wording, so contradictions phrased in completely different words can be missed.

### Comparing memories with rule files

When a rule lives both in a memory and in a rule file, changing one leaves the other out of date. The tidy plan lists your rule files; the AI reads them, points out where they contradict or repeat a memory, and recommends editing the rule file, editing the memory, or archiving it. You decide, and CLUE never edits your rule files.

By default the plan covers each tool's global rules (such as `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`) and `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and `QWEN.md` in the project root. Add others to `clue.config.json`:

```json
{ "ruleFiles": ["~/rules/*.md", "docs/process.md"] }
```

Relative paths start at the current project. The AI reads every listed file in full, so more files make a review cost more.

Run `clue dream` in a project to review memories that may be out of date: a stated current version that no longer matches the project's `package.json` (version mismatch), referenced project files changed by later Git commits (implementation changed), and entries that may turn an assistant's one-off steps into standing rules (procedure to review), distinguishing procedures the user explicitly asked for from steps the assistant adopted on its own, with recall evidence. `clue status` and the memory brief show how many of each were found. These findings list reasons and evidence for review only; Clue never rewrites or archives memories based on them, and they are not part of `clue dream --apply`. Only files inside the current project are read, path traversal and symlink escapes are rejected, and recognized secrets are redacted.

The tidy plan also completes titles that an older import cut short, and files memories saved under the literal scope `project` into the project they were written in.

### Sources and undo

`clue source <id>` jumps to the user's own words when the assistant saved them with the memory; otherwise it shows the messages just before the memory was written. Preferences and decisions also state their basis when you view them: your words with the date, or that none were saved. Memories whose conversation is no longer indexed, or that came from a migration bundle, have no source. `clue undo <commit>` refuses when the same memory was changed again later.

### Recurring errors

`clue dream` also lists recurring errors not covered by a saved pitfall. Run `clue index` to refresh session references. Use `clue recall --error "error text"` (or `memory_recall` with `errorHistory: true`) to inspect later commands, reruns and recurrences. A successful command alone does not prove a fix.

Tool evidence comes from available local OMP, Pi, Claude Code, Codex, Antigravity, OpenCode and Hermes logs. While indexing, Clue redacts recognized secrets and stores the paths of modified files, the IDs and titles of Git commits, plus the commands, exit codes and first error line of sessions that hit an error, in the local `recall.db`. These records stay out of Git, ordinary search and startup context. `clue show <id> --include-tools` reads full tool calls live from the log. Missing evidence stays unknown. This lookup covers the current project and global sessions; use `--all-projects` to explicitly include other projects.

### Useful commands

```bash
clue setup --discover        # read-only scan of tools & recommended modes
clue doctor --adapters       # verify store integrity and wiring status
clue digest                  # opt-in read-only CORE.md summary of global pinned core
clue changes                 # memory changes across all tools and sessions
clue undo [<commit>]         # undo the last write or unpack, or one change from the list
clue source <id>             # show the conversation a memory was written in
```

## Data, privacy & portability

Memory lives in `~/.clue` (Windows: `%USERPROFILE%\.clue`), configurable via `CLUE_HOME`.

| File | Purpose | Git-tracked |
| :--- | :--- | :--- |
| `memories.jsonl` | Preferences, decisions, pitfalls, pins, and archive | Yes |
| `briefs.json` | 2-line project goal and checkpoint | Yes |
| `recall.db` | Local chunked full-text conversation index and redacted tool records | No |
| `clue.config.json` | Private config (`language`, synonyms, worktree suffixes, `ruleFiles`, `recall.customSources`, `recall.dispatchedMarkers`) | No |
| `CORE.md` | Opt-in read-only summary generated by `clue digest` | No |

- `clue pack` / `clue unpack` migrate memories and only their referenced conversation evidence across machines, with full-bundle logical undo. Add `--include-all-recall` to bring every past conversation along with its file changes, errors and commit records, so lookups by file, error and commit keep working on the new computer. Upgrade both computers to the same version first.
- `CLUE_ROLE=worker` enforces read-only mode; `CLUE_MODE=clean` disables injection for blank-slate testing; `CLUE_MODE=core-only` keeps only global pinned core.

## Platforms

- Supports **macOS, Windows, and Linux**. Standalone binaries do not require Bun; Node.js extensions require Node `^22.19 || >=23.8`.
- **WSL**: run the Linux installer inside the WSL distro. Windows and WSL keep separate home directories and default memory stores.

## Install from source

Requires Git and Bun >= 1.4.2.

### macOS / Linux

```bash
git clone https://github.com/henryyu333/CLUE.git ~/workspace/clue
mkdir -p ~/.local/bin
ln -sf ~/workspace/clue/src/cli.ts ~/.local/bin/clue
chmod +x ~/workspace/clue/src/cli.ts
export PATH="$HOME/.local/bin:$PATH"
bun ~/workspace/clue/src/cli.ts setup --bin "$HOME/.local/bin/clue"
```

### Windows PowerShell

```powershell
git clone https://github.com/henryyu333/CLUE.git "$HOME\workspace\clue"
Set-Location "$HOME\workspace\clue"
bun link
bun src/cli.ts setup --bin (Get-Command clue).Source
```

### Build standalone binary

```bash
bun run build
# macOS / Linux: dist/clue
# Windows:       dist/clue.exe
```

## CLI reference

- **Read:** `clue boot` · `clue status` · `clue list` · `clue get <id...>` · `clue search "a | b"` · `clue brief` · `clue recall "<query>"` · `clue show <id-prefix> --around <seq> [--full]`
- **Write:** `clue remember --kind <preference|decision|pitfall> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **Files & errors:** `clue recall --file <path>` · `clue recall --commit <sha>` · `clue recall --error "<error>"` · `clue show <id-prefix> --include-tools`
- **History:** `clue trace` · `clue receipt` · `clue undo` · `clue log`
- **Setup & Maintenance:** `clue setup [--discover|--yes|--dry-run]` · `clue install` · `clue uninstall` · `clue lang [en|zh]` · `clue digest` · `clue index` · `clue doctor --adapters` · `clue pack` · `clue unpack <file>` · `clue mcp [--profile compact]` · `clue dream`

Run `clue --help` for all flags.

## Development

```bash
bun run typecheck
bun test
bun run build
```
