# clue

**本地优先、跨 AI 编程工具通用的个人记忆与历史会话检索引擎。**

[English](./README.md) | 简体中文 · [CI](https://github.com/henryyu333/CLUE/actions/workflows/ci.yml)

`clue` 让你电脑上的 AI 编程工具共享同一份本地、Git 留痕的个人记忆与对话档案。Agent 可以记住偏好、项目拍板和踩坑经验，也能在你追问时找回当时的完整原话。

不需要云端服务、后台常驻进程、向量数据库或额外模型调用。安装后的程序只需要 **Git**。

## 安装

从 **v0.1.0** 开始，一条命令即可下载、校验、安装并配置 clue。

### macOS / Linux

```bash
curl -fsSL https://github.com/henryyu333/CLUE/releases/latest/download/install.sh | sh
```

### Windows PowerShell

```powershell
irm https://github.com/henryyu333/CLUE/releases/latest/download/install.ps1 | iex
```

安装脚本支持 macOS、Windows、Linux 的 x64 和 arm64。它会校验 SHA-256、安装到用户目录、保留已有记忆与配置，并自动运行 `clue setup`。

安装指定版本：

```bash
export CLUE_VERSION=v0.1.2
curl -fsSL https://github.com/henryyu333/CLUE/releases/download/v0.1.2/install.sh | sh
```

```powershell
$env:CLUE_VERSION = "v0.1.2"
irm https://github.com/henryyu333/CLUE/releases/download/v0.1.2/install.ps1 | iex
```

## 使用

安装脚本已经完成 setup 的话，**在 AI 工具里新开一段会话**即可。你可以直接说：

- “记住：代码缩进用 Tab。”
- “我之前是怎么解决这个问题的？找出原话。”
- “把当前项目的停点更新为……”
- “导出一份可迁移的记忆包。”

手动安装后，或以后新增了 AI 工具，运行：

```bash
clue setup
```

常用检查：

```bash
clue setup --dry-run   # 只显示计划，不写文件
clue setup --strict    # 有手动项或未解决工具时返回失败
clue setup --json      # 输出机器可读报告
clue doctor --adapters # 检查当前接入状态
```

`setup` 会检测已安装工具、备份被修改的配置、接入 Hooks/MCP/扩展、建立历史会话索引，并逐工具验证。它保留 `CLUE_HOME` 和 `clue.config.json`，重复运行安全。

## 支持的 AI 工具

| 工具 | 接入方式 |
| :--- | :--- |
| Antigravity (AGY) | Hooks + stdio MCP；索引终端、ACP 和旧版会话 |
| Claude Code | Hooks + stdio MCP |
| Codex | Hooks + stdio MCP |
| OMP | 进程内扩展；自动注入记忆并提供记忆工具 |
| pi | 进程内扩展；支持 Node.js `^22.19 || >=23.8` 和 Bun |
| OpenCode | 插件 + CLI |
| Hermes | 部分支持：自动安装技能，Hook YAML 需手动粘贴 |
| 其他 MCP 客户端 | 运行 `clue mcp` |

源码与单文件安装都支持 **macOS、Windows 和 Linux**。单文件程序内置完整的 OMP/pi 扩展，目标机器不需要安装 Bun。

### CLI 和 MCP：一个程序，两种接口

| 接口 | 谁使用 | 作用 |
| :--- | :--- | :--- |
| **CLI** | 用户、安装脚本、自动化 | 安装、setup、诊断、搜索、导出、迁移 |
| **MCP** | AI 工具 | 提供 `memory_search`、`memory_recall`、`memory_remember` 等工具 |
| **Hooks / 扩展** | AI 工具运行时 | 在会话开始注入记忆，并响应对话事件 |

clue 只安装一次。`setup` 会为检测到的工具配置合适的接口。MCP 本身不会自动配置，也不会自动注入记忆，所以仍需要 `setup` 和宿主 Hooks/扩展。

## 数据与隐私

macOS/Linux 的记忆默认保存在 `~/.clue`，Windows 默认保存在 `%USERPROFILE%\.clue`，可通过 `CLUE_HOME` 修改。

| 文件 | 用途 |
| :--- | :--- |
| `memories.jsonl` | 偏好、决定、踩坑、置顶与归档 |
| `briefs.json` | 项目目标与停点 |
| `recall.db` | 可重建的会话全文索引 |
| `clue.config.json` | 私有配置，不进入 Git |

两份真源文件由 Git 跟踪；私有配置和会话索引不会提交。更新 clue 不会移动或改写已有记忆。

`clue pack` / `clue unpack` 只迁移记忆及其引用的关键对话原话。`clue undo` 可撤回记忆写入。

## 从源码安装

<details>
<summary>源码安装需要 Git 和 Bun >= 1.4.2</summary>

### macOS / Linux（bash 或 zsh）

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

仓库已经存在时，用 `git -C ~/workspace/clue pull --ff-only` 代替重复克隆。Fish 用户用 `fish_add_path ~/.local/bin` 代替整个 `case`/`line`/`export` 代码块。

### Windows（PowerShell）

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

### 编译单文件程序

```bash
bun run build
# macOS / Linux：dist/clue
# Windows：      dist/clue.exe
```

把程序放到 `PATH` 目录，再运行 `clue setup`。移动程序后需要重新运行 setup，因为 Hooks 和 MCP 配置会记录程序的绝对路径。

</details>

## WSL

请在 **WSL 发行版内部**运行 Linux 安装命令。Windows 与 WSL 各有独立的主目录和默认记忆库；两边都使用 Agent 时需要分别安装。WSL 不会自动检测 Windows 侧安装的 AI 工具。

## 常用命令

<details>
<summary>CLI 速查</summary>

- **读取**：`clue boot` · `clue status` · `clue list` · `clue get <id...>` · `clue search "说法1 | 说法2"` · `clue brief` · `clue recall "<查询>"` · `clue show <id-prefix> --around <序号>`
- **写入**：`clue remember --kind <preference|decision|pitfall> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **历史**：`clue trace` · `clue receipt` · `clue undo` · `clue log`
- **维护**：`clue setup` · `clue index` · `clue doctor --adapters` · `clue pack` · `clue unpack <file>` · `clue mcp` · `clue dream` · `clue export`

完整参数见 `clue --help`。

</details>

## 开发

```bash
bun run typecheck
bun test
bun run build
```

## 开源协议

Copyright (C) 2026 henryyu333。  
[GNU General Public License v3.0 only](./LICENSE)
