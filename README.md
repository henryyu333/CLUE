# CLUE

Local-first personal memory and verbatim cross-tool conversation recall for AI coding agents.

English | [简体中文](./README.zh-CN.md) · [CI](https://github.com/henryyu333/CLUE/actions/workflows/ci.yml)

`clue` stores your preferences, project decisions, pitfalls, and project briefs in one local, Git-tracked repository, alongside a local full-text archive of past conversations you can jump back to on demand.

No cloud account, background daemon, vector database, or extra model calls. The standalone binary only requires **Git**.

## Works with any AI coding tool

Instead of locking into a fixed list of integrations, `clue` runs over **MCP + CLI + a universal Skill** (plus optional native Hooks or in-process extensions where supported). Any AI agent that speaks **MCP** or can run **shell commands** can use it.

On first setup—whether you run `clue setup` in a terminal or hand this repository to your AI assistant—`clue` scans your environment, recommends the best integration mode for each detected tool, and asks you to choose before writing configuration.

## Getting started

### Option 1: Let your AI assistant set it up

Paste this into any AI coding tool with terminal access:

> Install and set up `https://github.com/henryyu333/CLUE` for me. After installation, run `clue setup --discover` first, show me which tools were detected and which integration mode (native extension/hook, MCP, or CLI-only) you recommend for each, and wait for my confirmation before wiring configs.

### Option 2: Install from the terminal

#### macOS / Linux

```bash
curl -fsSL https://github.com/henryyu333/CLUE/releases/latest/download/install.sh | sh
```

#### Windows PowerShell

```powershell
irm https://github.com/henryyu333/CLUE/releases/latest/download/install.ps1 | iex
```

The installer supports macOS, Windows, and Linux (x64 / arm64), verifies SHA-256 checksums, installs per-user, and preserves existing memory and config. Set `CLUE_VERSION=v0.1.4` to pin a specific version.

Then run:

```bash
clue setup
```

In an interactive terminal, `clue setup` lists detected tools, explains the available integration modes with recommendations, and lets you confirm or override each tool (`native` / `mcp` / `mcp-compact` / `cli` / `skip`). For scripts and CI, pass `--yes`, `--dry-run`, `--json`, or `--strict`.

### Upgrading

After installing a new version, run `clue setup --yes` once and restart the AI tools you have open. When the index format changes, the first pass reads every local log again, which can take a minute or two with a large history. A tool that has not been restarted still runs the old build; its index writes are refused with a prompt to restart, and existing data is unaffected. `--yes` connects every detected tool; to refresh only the ones you already use, add `--targets`, for example `--targets claude,codex`.

## Three integration modes

`clue setup` recommends the best fit per tool, and you can switch anytime:

| Mode | How it connects | Best for |
| :--- | :--- | :--- |
| **Native (`native`)** | In-process extension or Hook + MCP | Tools with hook/extension APIs; automatic session-start memory & index injection |
| **MCP + Skill (`mcp` / `mcp-compact`)** | Comment-safe MCP config + `~/.agents/skills/clue/SKILL.md` | Any MCP-capable IDE/CLI; use 8-tool `mcp-compact` for tool-budget-constrained hosts |
| **CLI + Skill (`cli`)** | Universal Skill only (optional `clue digest` summary) | Zero config edits, or any shell-capable agent without MCP support |

To wire any unlisted or newly released MCP client without losing comments or existing servers:

```bash
clue install custom --mcp-config /path/to/mcp.json
```

To cleanly unwire clue while preserving comments and user config:

```bash
clue uninstall <target|--all> [--dry-run]
```

## Everyday use

Start a new session in your AI tool and talk naturally:

- “Remember: use tabs for indentation.”
- “How did I fix that build error before? Find the original conversation.”
- “Which conversation changed this file, and why?”
- “Update this project's checkpoint to…”
- “Export a portable memory bundle.”

Use a direct request such as “Remember…” or “clue dream” for a memory action prompt. Startup omits brief fields owned by a project workflow. When Clue can identify the current session and question, recall skips that question; `clue show` still includes it. Other hits from the same conversation are labelled `当前会话` (current session).

Sessions that ran with `CLUE_ROLE=worker` are labelled `派工任务` (delegated task) and rank below your own conversations; they are never hidden. To recognize older delegated sessions, list fixed phrases from their opening message in `recall.dispatchedMarkers` in `clue.config.json`, for example `["You are a read-only reviewer"]`.

`clue recall --file src/app.ts` (or the `file` argument of `memory_recall`) lists the sessions that modified a file and the request behind each change, across worktrees of the same project. Changes made by shell commands or scripts are not covered.

`clue trace --session <id>` shows the recorded startup mode, character count, visible bodies and titles, search matches and direct reads. Missing snapshots are reported as unknown. A read does not imply adoption. `clue boot --format json` previews the current block and its size without changing a recorded session.

Run `clue dream` in a project to review memories that may be out of date: version numbers that no longer match the project's `package.json` (version mismatch), referenced project files changed by later Git commits (implementation changed), and entries that may turn an assistant's one-off steps into standing rules (procedure to review), distinguishing procedures the user explicitly asked for from steps the assistant adopted on its own, with recall evidence. `clue status` and the memory brief show how many of each were found. These findings list reasons and evidence for review only; Clue never rewrites or archives memories based on them, and they are not part of `clue dream --apply`. Only files inside the current project are read, path traversal and symlink escapes are rejected, and recognized secrets are redacted.

The tidy plan also completes titles that an older import cut short, and files memories saved under the literal scope `project` into the project they were written in.

`clue source <id>` jumps to the user's own words when the assistant saved them with the memory; otherwise it shows the messages just before the memory was written. Memories whose conversation is no longer indexed, or that came from a migration bundle, have no source. `clue undo <commit>` refuses when the same memory was changed again later.

`clue dream` also lists recurring errors not covered by a saved pitfall. Run `clue index` to refresh session references. Use `clue recall --error "error text"` (or `memory_recall` with `errorHistory: true`) to inspect later commands, reruns and recurrences. A successful command alone does not prove a fix.

Tool evidence comes from available local OMP, Pi, Claude Code, Codex, Antigravity, OpenCode and Hermes logs. While indexing, Clue redacts recognized secrets and stores the paths of modified files, plus the commands, exit codes and first error line of sessions that hit an error, in the local `recall.db`. These records stay out of Git, ordinary search and startup context. `clue show <id> --include-tools` reads full tool calls live from the log. Missing evidence stays unknown. This lookup covers the current project and global sessions; use `--all-projects` to explicitly include other projects.

Useful commands:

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
| `clue.config.json` | Private config (synonyms, worktree suffixes, `recall.customSources`, `recall.dispatchedMarkers`) | No |
| `CORE.md` | Opt-in read-only summary generated by `clue digest` | No |

- `clue pack` / `clue unpack` migrate memories and only their referenced conversation evidence across machines, with full-bundle logical undo.
- `CLUE_ROLE=worker` enforces read-only mode; `CLUE_MODE=clean` disables injection for blank-slate testing; `CLUE_MODE=core-only` keeps only global pinned core.

## Platforms

- Supports **macOS, Windows, and Linux**. Standalone binaries do not require Bun; Node.js extensions require Node `^22.19 || >=23.8`.
- **WSL**: run the Linux installer inside the WSL distro. Windows and WSL keep separate home directories and default memory stores.

## Source install & CLI reference

<details>
<summary>Install from source (requires Git and Bun >= 1.4.2)</summary>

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

</details>

<details>
<summary>CLI reference</summary>

- **Read:** `clue boot` · `clue status` · `clue list` · `clue get <id...>` · `clue search "a | b"` · `clue brief` · `clue recall "<query>"` · `clue show <id-prefix> --around <seq> [--full]`
- **Write:** `clue remember --kind <preference|decision|pitfall> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **Files & errors:** `clue recall --file <path>` · `clue recall --error "<error>"` · `clue show <id-prefix> --include-tools`
- **History:** `clue trace` · `clue receipt` · `clue undo` · `clue log`
- **Setup & Maintenance:** `clue setup [--discover|--yes|--dry-run]` · `clue install` · `clue uninstall` · `clue digest` · `clue index` · `clue doctor --adapters` · `clue pack` · `clue unpack <file>` · `clue mcp [--profile compact]` · `clue dream`

Run `clue --help` for all flags.

</details>

## Development

```bash
bun run typecheck
bun test
bun run build
```

## License

Copyright (C) 2026 henryyu333.  
[GNU General Public License v3.0 only](./LICENSE)
