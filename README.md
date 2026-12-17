# clue

**Local-first personal memory and verbatim session recall for AI coding agents.**

[English](./README.md) | [简体中文](./README.zh-CN.md) · [CI](https://github.com/henryyu333/CLUE/actions/workflows/ci.yml)

`clue` gives the AI coding agents on your machine one local, Git-backed personal memory and conversation archive. Your agents can remember preferences, project decisions, and hard-won lessons, then retrieve the original conversation when you ask.

No cloud service, background daemon, vector database, or extra model calls. Installed binaries need only **Git**.

## Install

Starting with **v0.1.0**, one command downloads, verifies, installs, and configures clue.

### macOS / Linux

```bash
curl -fsSL https://github.com/henryyu333/CLUE/releases/latest/download/install.sh | sh
```

### Windows PowerShell

```powershell
irm https://github.com/henryyu333/CLUE/releases/latest/download/install.ps1 | iex
```

The installer supports macOS, Windows, and Linux on x64 and arm64. It verifies SHA-256, installs into a per-user directory, preserves your existing memory and configuration, and runs `clue setup`.

To install a specific version:

```bash
export CLUE_VERSION=v0.1.2
curl -fsSL https://github.com/henryyu333/CLUE/releases/download/v0.1.2/install.sh | sh
```

```powershell
$env:CLUE_VERSION = "v0.1.2"
irm https://github.com/henryyu333/CLUE/releases/download/v0.1.2/install.ps1 | iex
```

## Use

If the installer has already run setup, **start a new session in your AI agent**. You can then say:

- “Remember: use tabs for indentation.”
- “How did I solve this problem before? Find the original conversation.”
- “Update this project's checkpoint to…”
- “Export a portable memory bundle.”

To install clue manually, or to change AI tools later, run:

```bash
clue setup
```

Useful checks:

```bash
clue setup --dry-run   # show planned changes without writing
clue setup --strict    # fail if manual steps or detected tools remain unresolved
clue setup --json      # machine-readable report
clue doctor --adapters # inspect current wiring
```

`setup` detects installed agents, backs up changed configuration, wires hooks/MCP/extensions, builds the conversation index, and verifies each tool. It preserves `CLUE_HOME` and `clue.config.json`. Repeat runs are safe.

## Supported agents

| Agent | Integration |
| :--- | :--- |
| Antigravity (AGY) | Hooks + stdio MCP; indexes terminal, ACP, and legacy sessions |
| Claude Code | Hooks + stdio MCP |
| Codex | Hooks + stdio MCP |
| OMP | In-process extension; automatic memory injection and memory tools |
| pi | In-process extension; works with Node.js `^22.19 || >=23.8` and Bun |
| OpenCode | Plugin + CLI |
| Hermes | Partial: skill installed automatically; hook YAML printed for manual setup |
| Other MCP clients | Run `clue mcp` |

Source and standalone installations support **macOS, Windows, and Linux**. OMP and pi extensions are self-contained in the standalone binary; no Bun installation is required on the target machine.

### CLI and MCP: one program, two interfaces

| Interface | Used by | Purpose |
| :--- | :--- | :--- |
| **CLI** | You, installers, scripts | Install, setup, diagnose, search, export, migrate |
| **MCP** | AI tools | Expose tools such as `memory_search`, `memory_recall`, and `memory_remember` |
| **Hooks / extensions** | AI tool runtime | Inject memory at session start and react to conversation events |

You install clue once. `setup` configures the right interfaces for each detected agent. MCP alone does not configure itself or inject memory automatically; that is why `setup` and host hooks/extensions are still needed.

## Data and privacy

Memory lives in `~/.clue` on macOS/Linux or `%USERPROFILE%\.clue` on Windows. Set `CLUE_HOME` to use another location.

| File | Purpose |
| :--- | :--- |
| `memories.jsonl` | Preferences, decisions, pitfalls, pinning, and archive |
| `briefs.json` | Project goal and checkpoint |
| `recall.db` | Rebuildable full-text conversation index |
| `clue.config.json` | Private configuration; excluded from Git |

The two truth files are Git-tracked. Private configuration and conversation indexes are not committed. Updating clue does not move or rewrite your memory.

`clue pack` / `clue unpack` transfer memories and only the conversation evidence they reference. `clue undo` reverses memory writes.

## Install from source

<details>
<summary>Source installation requires Git and Bun >= 1.4.2</summary>

### macOS / Linux (bash or zsh)

```bash
git clone https://github.com/henryyu333/CLUE.git ~/workspace/clue
mkdir -p ~/.local/bin
ln -sf ~/workspace/clue/src/cli.ts ~/.local/bin/clue
chmod +x ~/workspace/clue/src/cli.ts

case "$SHELL" in
  */zsh) rc="$HOME/.zshrc" ;;
  */bash) rc="$HOME/.bashrc" ;;
  *) rc="$HOME/.profile" ;;
esac
line='export PATH="$HOME/.local/bin:$PATH"'
grep -qxF "$line" "$rc" 2>/dev/null || printf '%s\n' "$line" >> "$rc"
export PATH="$HOME/.local/bin:$PATH"

cd ~/workspace/clue
bun src/cli.ts setup --bin "$HOME/.local/bin/clue"
```

If the repository already exists, use `git -C ~/workspace/clue pull --ff-only` instead of cloning again. Fish users should replace the `case`/`line`/`export` block with `fish_add_path ~/.local/bin`.

### Windows (PowerShell)

```powershell
git clone https://github.com/henryyu333/CLUE.git "$HOME\workspace\clue"
Set-Location "$HOME\workspace\clue"
bun link

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (($userPath -split ";") -notcontains "$HOME\.bun\bin") {
    [Environment]::SetEnvironmentVariable("Path", "$HOME\.bun\bin;$userPath", "User")
}
$env:Path = "$HOME\.bun\bin;$env:Path"

bun src/cli.ts setup --bin (Get-Command clue).Source
```

### Build a standalone binary

```bash
bun run build
# macOS / Linux: dist/clue
# Windows:       dist/clue.exe
```

Copy the executable to a directory on `PATH`, then run `clue setup`. Re-run setup after moving it because hooks and MCP configuration store the executable's absolute path.

</details>

## WSL

Run the Linux installer **inside the WSL distro**. Windows and WSL have separate home directories and separate default memory stores. Install clue separately on each side if you use both; agents installed on Windows are not auto-detected from WSL.

## Common commands

<details>
<summary>CLI reference</summary>

- **Read:** `clue boot` · `clue status` · `clue list` · `clue get <id...>` · `clue search "a | b"` · `clue brief` · `clue recall "<query>"` · `clue show <id-prefix> --around <seq>`
- **Write:** `clue remember --kind <preference|decision|pitfall> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **History:** `clue trace` · `clue receipt` · `clue undo` · `clue log`
- **Maintenance:** `clue setup` · `clue index` · `clue doctor --adapters` · `clue pack` · `clue unpack <file>` · `clue mcp` · `clue dream` · `clue export`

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
