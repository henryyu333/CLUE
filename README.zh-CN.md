# clue

**本地优先、极简统一、自带按需 stdio MCP、跨 7 大 Harness 通用的 AI 个人记忆与历史会话检索引擎。**

[English](./README.md) | 简体中文

---

`clue`（线索）让你电脑上的所有 AI 编程工具——**Antigravity (AGY)**、**Claude Code**、**Codex**、**OMP**、**pi**、**OpenCode**、**Hermes**——共享同一份 Git 留痕的本地个人记忆。

AGY 召回覆盖终端、ACP/Zeron 和旧版三种存储模式，优先读取完整 transcript，并去除跨模式复制的重复会话。

零云端、零后台常驻守护进程、零向量库、零偷跑模型费用；除 [Bun](https://bun.sh) 与 `git` 外没有任何运行依赖。

## 设计原则（v0.9 统一极简模型）

- **一套极简数据结构，告别多表拼装。** 所有个人记忆统一存放在 `memories.jsonl`（一条记忆一个对象：`preference` 偏好 / `decision` 决定 / `pitfall` 踩坑 + `scope` + `title` + `body` + `pinned` + `status`），配合每个项目最多一张 2 行现状卡 `briefs.json`（`goal` 目标 + `checkpoint` 停点），以及跨工具历史原话索引 `recall.db`。
- **薄标题目录 + 按需展开，兼顾可见性与零臃肿。** 开场只注入置顶核心记忆、当前项目 2 行现状卡，以及当前项目 + 全局最多 40 条 1 行短标题目录。模型靠自身语义理解扫目录，需要详情时按编号调用 `memory_get` 精准展开，不再漏坑也不塞爆上下文。
- **直接写入 + 自动 Git 提交 + 一键撤回。** 取消繁琐的草稿审批仪式，只保留 3 个直白动作：`remember`（记）、`update`（改）、`forget`（归档）；每次变更自动提交到 Git，随时说「删第 N 条」或 `clue undo`（支持整批撤回本会话 `clue undo --session`）即可还原。置顶（`pinned`）条目默认受保护，防止 AI 误改。
- **收尾零负担，可视化交给外部 UI。** 对话收尾只输出 3~5 行干净人话回执（零图片缓存、零表格噪声），同时提供稳定的 `schemaVersion: 2` JSON 接口（`clue list --json` / `clue receipt --json` / `clue status --json`）供任意桌面或 Web 客户端做可视化记忆管理。

| 层 | 文件 | 内容 | 上下文开销 |
| :--- | :--- | :--- | :--- |
| 统一记忆 | `memories.jsonl`（Git 跟踪） | `preference` / `decision` / `pitfall`，含置顶保护与软归档 | 开场注入置顶核心 + 最多 40 条短标题目录，正文按 ID 展开 |
| 项目现状 | `briefs.json`（Git 跟踪） | 每个项目 2 行：`goal`（目标）+ `checkpoint`（停点） | 约 100~200 字 |
| 原文检索 | `recall.db`（可重建缓存） | 7 大 Harness 原始对话增量全文索引 | 平时 0；`memory_recall` / `clue recall` |

所有真源文件默认只读且 Git 跟踪；绕过 clue 的直接手改会在开场提醒，`clue restore` 丢弃、`clue accept` 保留。从 v0.8 升级时，首次运行会自动把旧版 `PROFILE.md` / `PROJECTS.md` / `INTENTS.json` / `*.jsonl` 无损迁移到统一结构，并在 Git 中完整保留历史。

## 快速上手

依赖：[Bun](https://bun.sh) `>= 1.2.0` 与 `git`。

```bash
git clone https://github.com/henryyu333/CLUE.git ~/workspace/clue
clue install --all       # 给本机检测到的所有 Harness 接上钩子、技能与本地 MCP
clue index               # 首次建立历史会话索引
clue doctor --adapters   # 检查记忆完整性与各工具接入状态
```

其他支持 MCP 的客户端直接挂载本地 stdio 命令 `clue mcp` 即可。

## 常用命令

- **读与查**：`clue status [--json]` · `clue list [--kind preference|decision|pitfall] [--json]` · `clue get <id...>` · `clue search "说法1 | 说法2"` · `clue brief` · `clue recall "<词>"` · `clue show <id> --around <序号>`
- **写与改**（自动 Git 提交）：`clue remember --kind <type> --title "..." --body "..."` · `clue update <id> ...` · `clue forget <id>` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **回执与撤回**：`clue receipt [--json]` · `clue undo [--session | <sha>]` · `clue log`
- **维护与接入**：`clue mcp` · `clue dream [--mark-done]` · `clue export` · `clue restore` · `clue accept "<原因>"` · `clue doctor --adapters`

`CLUE_ROLE=worker` 会让该进程只读（MCP 中自动隐藏写入工具），适合分工执行窗格。

## 可选配置（`$CLUE_HOME/clue.config.json`）

```json
{
  "readOnlyGuard": true,
  "autoRecall": true,
  "limits": {
    "titleChars": 48,
    "bodyChars": 420,
    "briefChars": 240,
    "bootCoreChars": 800,
    "bootIndexItems": 40,
    "coldDays": 60
  },
  "worktreeSuffixes": ["fix", "wt", "worktree", "dev"],
  "workspaceRoots": ["workspace", "projects", "code"],
  "projectWorkflows": [
    {
      "name": "my-handoff",
      "detectFile": "docs/STATUS.md",
      "wrapUpHint": "先更新 {file}，再整理 clue 记忆。",
      "briefSkipSlots": ["checkpoint"]
    }
  ]
}
```

## 开发

```bash
bun run typecheck
bun test
```

## 开源协议

[MIT](./LICENSE)
