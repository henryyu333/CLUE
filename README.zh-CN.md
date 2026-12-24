# CLUE

本地优先的个人记忆与跨工具历史会话检索引擎。

[English](./README.md) | 简体中文 · [CI](https://github.com/henryyu333/CLUE/actions/workflows/ci.yml)

`clue` 把电脑上各个 AI 编程工具的个人记忆收归到同一份本地 Git 仓库：偏好、项目拍板、踩坑原因与项目简报由纯文本文件保存并留痕，历史对话建立本地全文索引，追问时可直接回溯原话。

不需要云账号、后台常驻进程、向量数据库或额外模型调用；独立可执行文件只依赖 **Git**。

## 为什么不用枚举“支持哪些工具”

`clue` 通过 **MCP + CLI + 通用 Skill（及可选的原生 Hook / 进程内扩展）** 驱动。只要你的 AI 编程工具支持 **MCP** 或 **命令行执行**，就可以接入。

首次运行 `clue setup` 时（无论在终端手动运行，还是交给 AI 代装），`clue` 会先探测本机已安装的工具，列出推荐的接入方式与备选项，由你确认后再写入配置。

## 开始使用

### 方式一：把仓库丢给你的 AI，让 AI 帮你装

直接把下面这段发给任意支持终端操作的 AI 对话框：

> 帮我安装并配置 `https://github.com/henryyu333/CLUE`。安装完成后先运行 `clue setup --discover`，告诉我本机检测到了哪些工具、每个工具推荐用哪种接入方式（原生扩展/Hook、MCP 还是纯 CLI），等我选定接入方式后再执行写入和验证。

### 方式二：在终端一键安装

#### macOS / Linux

```bash
curl -fsSL https://github.com/henryyu333/CLUE/releases/latest/download/install.sh | sh
```

#### Windows PowerShell

```powershell
irm https://github.com/henryyu333/CLUE/releases/latest/download/install.ps1 | iex
```

安装脚本支持 macOS、Windows、Linux（x64 / arm64），会自动校验 SHA-256、安装到用户目录并保留已有记忆与配置。需要安装特定版本时可先设置 `CLUE_VERSION=v0.1.4`。

安装完成后，在终端运行：

```bash
clue setup
```

在交互式终端中，`clue setup` 会展示探测到的工具、说明每种接入方式的差异并给出推荐项，由你逐项选择或直接回车采用推荐；用于脚本自动化时可传 `clue setup --yes`、`--dry-run`、`--json`、`--strict`。

### 升级

更新到新版后运行一次 `clue setup --yes`，再重启正在使用的 AI 工具。索引格式有变化时，第一次索引会重新读取全部本机日志，日志较多时需要一两分钟。没有重启的工具仍在运行旧版 clue，它写入索引时会被拒绝并提示重启，已有数据不受影响。`--yes` 会接入所有检测到的工具；只更新已接入的，可加 `--targets`，例如 `--targets claude,codex`。

## 三种接入方式

`clue setup` 会按工具能力自动推荐最合适的一种，你也可以随时切换：

| 接入方式 | 工作机制 | 适用场景 |
| :--- | :--- | :--- |
| **原生集成（`native`）** | 进程内扩展或 Hook + MCP | 支持扩展/Hook 的工具；开场自动注入核心记忆与索引，体验最完整 |
| **MCP + 通用技能（`mcp` / `mcp-compact`）** | 写入工具的 MCP 配置 + 安装 `~/.agents/skills/clue/SKILL.md` | 任意支持 MCP 的 IDE / CLI；工具数受限的客户端可选 9 工具 `mcp-compact` 档 |
| **纯 CLI + 通用技能（`cli`）** | 仅安装通用 Skill（可选 `clue digest` 导出只读摘要） | 零侵入改配置，或暂不支持 MCP 但能跑终端命令的任意工具 |

如果本机使用的是较新的或未被自动识别的 MCP 工具，也可以直接指定其配置文件路径写入（保留原文件注释与其他配置）：

```bash
clue install custom --mcp-config /path/to/mcp.json
```

如需卸载某个工具的接入（同样保留原注释与其他配置），运行：

```bash
clue uninstall <target|--all> [--dry-run]
```

## 日常怎么用

接入完成后，在 AI 工具里新开会话即可直接对话：

- “记住：代码缩进用 Tab。”
- “我之前是怎么解决这个构建报错的？找出原话。”
- “这个文件之前是哪次对话改的，为什么这么改？”
- “把当前项目的停点更新为……”
- “导出一份可迁移的记忆包。”

需要记忆操作提示时可直接说“帮我记住……”或“整理一下记忆”。已交给项目工作流维护的简报字段不会在开场重复展示。能核对当前会话和提问时，原话检索会跳过本次提问，仍可用 `clue show` 查看；同一会话里的其他命中会标为“当前会话”。

以 `CLUE_ROLE=worker` 运行的会话会在检索结果里标为“派工任务”，排在你自己的对话之后，不会隐藏。更早的派工会话可以在 `clue.config.json` 的 `recall.dispatchedMarkers` 里填写开场消息的固定用语来识别，例如 `["你是只读评审"]`。

`clue recall --file src/app.ts`（或 `memory_recall` 的 `file` 参数）列出修改过某个文件的会话，以及每次修改对应的提问，同一项目的不同工作树一并计入。通过命令或脚本改动的文件不在记录内。

`clue trace --session <会话标识>` 显示开场模式、实际字符数、可见正文与标题，以及搜索返回和按编号展开的记录。没有快照时显示未知；查阅不代表采纳。`clue boot --format json` 可预览当前预算下的内容和字符数，不改变已记录的开场。

在项目里运行 `clue dream`，可以复核可能过时的记忆：记忆写到的版本号与项目 `package.json` 实际版本不一致（版本不一致）；记忆提到的项目文件在之后又有 Git 提交改动（实现已变更）；以及可能把助手的单次操作写成长期要求的条目（流程表述待复核），并区分是用户明确要求的流程还是助手自行采用的步骤，附原话依据。`clue status` 和记忆简报会显示这三类提示的数量。这些提示只列出复核理由和证据，不会自动改写、归档记忆，也不会进入 `clue dream --apply`。只读取当前项目目录内的文件，拒绝越界路径和符号链接逃逸，提示中可识别的凭据会先打码。

整理方案还会补全旧版导入时被截断的标题，并把项目名误写成 `project` 的记忆归回写入时所在的项目。

`clue source <编号>` 会定位到助手随记忆保存的用户原话；没有保存原话时，显示写下这条记忆之前的几条消息。会话已不在索引里，或来自迁移包的记忆，没有来源。`clue undo <提交号>` 发现同一条记忆后来又被改过时会拒绝执行。

`clue dream` 还会列出多个独立会话中反复出现、尚未记成踩坑的问题。用 `clue index` 刷新会话索引，再用 `clue recall --error "报错原文"`（或 `memory_recall` 的 `errorHistory: true`）查后续命令、原验证是否重跑和错误是否复发。后续命令成功不等于已证实修复原因。

执行证据来自 OMP、Pi、Claude Code、Codex、Antigravity、OpenCode 和 Hermes 的日志。建立索引时，会把改动过的文件路径，以及出现过报错的会话中的命令、退出状态和报错首行脱敏后存入本机的 `recall.db`；它们不进 Git，不参与普通搜索，也不会自动注入对话。`clue show <id> --include-tools` 可现场展开完整的工具记录。证据不足时标为未知。默认只查本项目和全局会话，跨项目需明确传 `--all-projects`。

常用排查与管理命令：

```bash
clue setup --discover        # 只读探测本机工具与推荐接入方式
clue doctor --adapters       # 检查记忆库完整性与当前接线状态
clue digest                  # 按需导出全局置顶核心的只读摘要（CORE.md）
clue changes                 # 列出所有工具和会话的记忆变更
clue undo [<提交号>]          # 撤回上次写入或整包导入，或只撤回列表里的某一次
clue source <编号>            # 查看这条记忆是在哪次对话里写下的
```

## 数据、隐私与迁移

默认记忆库位于 `~/.clue`（Windows 为 `%USERPROFILE%\.clue`），可通过环境变量 `CLUE_HOME` 指定。

| 文件 | 作用 | 是否进 Git |
| :--- | :--- | :--- |
| `memories.jsonl` | 偏好、决定、踩坑、置顶与归档记录 | 是 |
| `briefs.json` | 各项目的目标与停点（2 行简报） | 是 |
| `recall.db` | 本地历史会话全文索引与脱敏后的工具记录 | 否 |
| `clue.config.json` | 私有配置（含自定义同义词、工作树后缀、`recall.customSources`、`recall.dispatchedMarkers`） | 否 |
| `CORE.md` | 运行 `clue digest` 时按需生成的只读摘要 | 否 |

- `clue pack` / `clue unpack` 用于换机迁移，默认只打包记忆及其引用的关键对话原话，不夹带无关杂聊，并支持整包逻辑撤回。
- 环境变量 `CLUE_ROLE=worker` 强制只读；`CLUE_MODE=clean` 关闭注入用于纯净测试；`CLUE_MODE=core-only` 仅注入全局置顶核心。

## 平台说明

- 支持 **macOS、Windows、Linux**（独立单文件不需要目标机安装 Bun；Node.js 扩展需 Node `^22.19 || >=23.8`）。
- **WSL**：请在 WSL 发行版内运行 Linux 安装命令；Windows 与 WSL 各自维护独立主目录与默认记忆库，不会互相自动探测。

## 从源码安装与常用命令

<details>
<summary>从源码安装（需要 Git 和 Bun >= 1.4.2）</summary>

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

### 编译独立单文件

```bash
bun run build
# macOS / Linux: dist/clue
# Windows:       dist/clue.exe
```

</details>

<details>
<summary>CLI 速查</summary>

- **读取**：`clue boot` · `clue status` · `clue list` · `clue get <id...>` · `clue search "说法1 | 说法2"` · `clue brief` · `clue recall "<查询>"` · `clue show <id-prefix> --around <序号> [--full]`
- **写入**：`clue remember --kind <preference|decision|pitfall> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **按文件与报错查历史**：`clue recall --file <路径>` · `clue recall --error "<报错>"` · `clue show <id-prefix> --include-tools`
- **历史与回执**：`clue trace` · `clue receipt` · `clue undo` · `clue log`
- **接入与维护**：`clue setup [--discover|--yes|--dry-run]` · `clue install` · `clue uninstall` · `clue digest` · `clue index` · `clue doctor --adapters` · `clue pack` · `clue unpack <file>` · `clue mcp [--profile compact]` · `clue dream`

完整参数见 `clue --help`。

</details>

## 开发与验证

```bash
bun run typecheck
bun test
bun run build
```

## 开源协议

Copyright (C) 2026 henryyu333。  
[GNU General Public License v3.0 only](./LICENSE)
