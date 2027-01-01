# CLUE 使用手册

[English](./guide.md) | 简体中文 · [返回 README](../README.zh-CN.md)

## 安装与接入选项

安装脚本支持 macOS、Windows、Linux（x64 / arm64），会自动校验 SHA-256、安装到用户目录并保留已有记忆与配置。需要安装特定版本时可先设置 `CLUE_VERSION=vX.Y.Z`。

在交互式终端中，`clue setup` 会展示探测到的工具、说明每种接入方式的差异并给出推荐项，由你逐项选择或直接回车采用推荐；用于脚本自动化时可传 `clue setup --yes`、`--dry-run`、`--json`、`--strict`。

## 升级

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

## 界面语言

`clue lang` 显示当前语言，`clue lang zh` 或 `clue lang en` 切换，切换后重启正在使用的 AI 工具。记忆和历史对话不会翻译。

## 日常怎么用

### 记住与整理

你说出以后都要遵守的话，例如“以后都这样”，AI 会直接记下；AI 自己总结的结论会先问你。如果你的新要求会改变 `AGENTS.md` 这类规则文件，AI 会先问要不要改那个文件，不再另存一条记忆。每次保存都能撤回。

记忆积累到一定数量时，CLUE 会显示一行提醒，每天最多一次。说“整理记忆”或运行 `clue dream` 可以先看方案，你确认后才会改动。默认在累计 15 次改动或 14 天未整理时提醒，可以在 `clue.config.json` 里用 `limits.dreamMaxWrites` 和 `limits.dreamMaxDays` 调整。OMP、Pi、Claude Code 和 Codex 会直接显示，其他工具由 AI 转告。

出问题时也用同样的方式告诉你：记忆文件损坏或在 CLUE 之外被改过、历史对话的索引打不开、某个已接入的工具没有加载 CLUE。前两种在修好之前，每次新开对话都会提醒。

### 提问与检索

需要记忆操作提示时可直接说“帮我记住……”或“整理一下记忆”。已交给项目工作流维护的简报字段不会在开场重复展示。能核对当前会话和提问时，原话检索会跳过本次提问，仍可用 `clue show` 查看；同一会话里的其他命中会标为“当前会话”。

以 `CLUE_ROLE=worker` 运行的会话会在检索结果里标为“派工任务”，排在你自己的对话之后，不会隐藏。更早的派工会话可以在 `clue.config.json` 的 `recall.dispatchedMarkers` 里填写开场消息的固定用语来识别，例如 `["你是只读评审"]`。

在 OMP 和 Pi 里改写或撤回过的消息标为“已撤回”，排在改写后的消息之后，不会当作你的原话依据。升级后第一次运行 `clue setup` 时，会给以前的会话补上标记。

记忆是按用词搜索的。你问的词没有匹配上时，结果前面会列出是哪些词，提醒 AI 换近义词再搜。

### 按文件查历史

`clue recall --file src/app.ts`（或 `memory_recall` 的 `file` 参数）列出修改过某个文件的会话，以及每次修改对应的提问，同一项目的不同工作树一并计入。通过命令或脚本改动的文件不在记录内。

### 按提交查对话

`clue recall --commit <提交号>`（或 `memory_recall` 的 `commit` 参数）列出产生这个提交的会话和当时的要求，也可以用 `HEAD` 或标签。没有记录到提交号时，按提交标题和时间匹配，并标为“可能来自”。

### 会话开场看到了什么

`clue trace --session <会话标识>` 显示开场模式、实际字符数、可见正文与标题，以及搜索返回和按编号展开的记录。没有快照时显示未知；查阅不代表采纳。`clue boot --format json` 可预览当前预算下的内容和字符数，不改变已记录的开场。

### 复核记忆

说“整理记忆”或运行 `clue dream`。方案先列需要你判断的内容：

- **合并**：讲同一件事的几条可以合成一条。你会先看到完整草稿；原来的条目会归档，一次撤回就能全部恢复。
- **矛盾**：列出双方的日期和依据，由你选。你自己说过的话优先于 AI 总结的做法。
- **偏好变化**：至少有两次不同时候的依据才会提出。你可以回答“变了”“只是例外”或“这不算偏好”。

你决定保持原样的条目，在内容改动之前不会再提。相关条目是按用词找的，说法完全不同的矛盾可能会漏掉。

### 与规则文件核对

同一条规则在记忆和规则文件里各存一份，改了一处，另一处就会过期。整理记忆时，方案会列出你的规则文件，AI 读完后指出与记忆矛盾或重复的地方，并推荐改规则文件、改记忆还是归档。由你决定，CLUE 不会改你的规则文件。

默认包含各工具的全局规则（例如 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`）和项目根目录的 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`QWEN.md`。其他文件写进 `clue.config.json`：

```json
{ "ruleFiles": ["~/rules/*.md", "docs/process.md"] }
```

相对路径从当前项目算起。AI 会读完列出的文件，文件越多，整理时用的额度越多。

在项目里运行 `clue dream`，可以复核可能过时的记忆：记忆写明的当前版本与项目 `package.json` 实际版本不一致（版本不一致）；记忆提到的项目文件在之后又有 Git 提交改动（实现已变更）；以及可能把助手的单次操作写成长期要求的条目（流程表述待复核），并区分是用户明确要求的流程还是助手自行采用的步骤，附原话依据。`clue status` 和记忆简报会显示这三类提示的数量。这些提示只列出复核理由和证据，不会自动改写、归档记忆，也不会进入 `clue dream --apply`。只读取当前项目目录内的文件，拒绝越界路径和符号链接逃逸，提示中可识别的凭据会先打码。

整理方案还会补全旧版导入时被截断的标题，并把项目名误写成 `project` 的记忆归回写入时所在的项目。

### 来源与撤回

`clue source <编号>` 会定位到助手随记忆保存的用户原话；没有保存原话时，显示写下这条记忆之前的几条消息。查看偏好和决定时会直接写明依据：你的原话和日期，或者“没有保存用户原话”。会话已不在索引里，或来自迁移包的记忆，没有来源。`clue undo <提交号>` 发现同一条记忆后来又被改过时会拒绝执行。

### 反复出现的报错

`clue dream` 还会列出多个独立会话中反复出现、尚未记成踩坑的问题。用 `clue index` 刷新会话索引，再用 `clue recall --error "报错原文"`（或 `memory_recall` 的 `errorHistory: true`）查后续命令、原验证是否重跑和错误是否复发。后续命令成功不等于已证实修复原因。

执行证据来自 OMP、Pi、Claude Code、Codex、Antigravity、OpenCode 和 Hermes 的日志。建立索引时，会把改动过的文件路径、Git 提交的提交号和标题，以及出现过报错的会话中的命令、退出状态和报错首行脱敏后存入本机的 `recall.db`；它们不进 Git，不参与普通搜索，也不会自动注入对话。`clue show <id> --include-tools` 可现场展开完整的工具记录。证据不足时标为未知。默认只查本项目和全局会话，跨项目需明确传 `--all-projects`。

### 常用命令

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
| `clue.config.json` | 私有配置（含 `language`、自定义同义词、工作树后缀、`ruleFiles`、`recall.customSources`、`recall.dispatchedMarkers`） | 否 |
| `CORE.md` | 运行 `clue digest` 时按需生成的只读摘要 | 否 |

- `clue pack` / `clue unpack` 用于换机迁移，默认只打包记忆及其引用的关键对话原话，不夹带无关杂聊，并支持整包逻辑撤回。加上 `--include-all-recall` 会带上全部历史对话，以及文件修改、报错和提交记录，在新电脑上照样能按文件、报错和提交查对话。迁移前先把两台电脑升级到同一版本。
- 环境变量 `CLUE_ROLE=worker` 强制只读；`CLUE_MODE=clean` 关闭注入用于纯净测试；`CLUE_MODE=core-only` 仅注入全局置顶核心。

## 平台说明

- 支持 **macOS、Windows、Linux**（独立单文件不需要目标机安装 Bun；Node.js 扩展需 Node `^22.19 || >=23.8`）。
- **WSL**：请在 WSL 发行版内运行 Linux 安装命令；Windows 与 WSL 各自维护独立主目录与默认记忆库，不会互相自动探测。

## 从源码安装

需要 Git 和 Bun >= 1.4.2。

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

## CLI 速查

- **读取**：`clue boot` · `clue status` · `clue list` · `clue get <id...>` · `clue search "说法1 | 说法2"` · `clue brief` · `clue recall "<查询>"` · `clue show <id-prefix> --around <序号> [--full]`
- **写入**：`clue remember --kind <preference|decision|pitfall> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **按文件与报错查历史**：`clue recall --file <路径>` · `clue recall --commit <提交号>` · `clue recall --error "<报错>"` · `clue show <id-prefix> --include-tools`
- **历史与回执**：`clue trace` · `clue receipt` · `clue undo` · `clue log`
- **接入与维护**：`clue setup [--discover|--yes|--dry-run]` · `clue install` · `clue uninstall` · `clue lang [zh|en]` · `clue digest` · `clue index` · `clue doctor --adapters` · `clue pack` · `clue unpack <file>` · `clue mcp [--profile compact]` · `clue dream`

完整参数见 `clue --help`。

## 开发与验证

```bash
bun run typecheck
bun test
bun run build
```
