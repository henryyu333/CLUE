# clue

**本地优先、极简统一、自带按需 stdio MCP、跨 7 大 Harness 通用的 AI 个人记忆与历史会话检索引擎。**

[English](./README.md) | 简体中文

---

`clue`（线索）让你电脑上的所有 AI 编程工具——**Antigravity (AGY)**、**Claude Code**、**Codex**、**OMP**、**pi**、**OpenCode**、**Hermes**——共享同一份 Git 留痕的本地个人记忆。

AGY 召回覆盖终端、ACP/Zeron 和旧版三种存储模式，优先读取完整 transcript，并去除跨模式复制的重复会话。

零云端、零后台常驻守护进程、零向量库、零偷跑模型费用；除 [Bun](https://bun.sh) 与 `git` 外没有任何运行依赖。

## 设计原则（v0.11 统一围栏与可执行整理模型）

- **薄导航 + 强原文地基，压低“记忆税”。** 所有个人记忆统一存放在 `memories.jsonl`（`preference` 偏好默认全局，`decision` 决定与 `pitfall` 踩坑默认归属当前项目），支持可选的 `boundary`（适用边界）、`paths`（文件/模块提示）、`evidence`（原文会话指针）与 `superseded_by`（归档时指向取代它的新条目）。
- **极速冻结开场（实测约 90ms）+ 置顶硬预算，保护模型缓存。** 开场钩子不再同步扫全机聊天记录或做 $O(N^2)$ 查重；默认关闭每轮动态闪回（`autoRecall: false`），整场对话不反复改动上下文。置顶核心区采用硬预算，超额时直接拒绝新置顶并告警，绝不静默挤出核心铁律。
- **事务写入 + 无冲突逻辑撤回 + 置顶保护。** 每次写入加 PID 存活锁、严格拒绝损坏行覆写、Git 提交失败自动回滚文件；`clue undo` 支持单条及 `dream --apply` 整批记录的逻辑撤回，多窗格并发写入后也能零冲突撤回。MCP 与宿主扩展默认保护置顶条目不被静默修改。
- **统一项目识别 + 完整项目围栏。** 建索引与实时查询共用同一套项目识别逻辑（支持 git remote、worktree 折叠与非 git 同名目录区分）；`recall.db` 内置 FTS5 trigram + 中文双字索引（5.7 万条消息实测端到端 150~350ms）；`memory_recall` 与 `memory_show` 均默认仅限「当前项目 + 全局」，跨项目需显式传 `--all-projects` / `allProjects: true`。
- **可执行整理方案 + 稳定 JSON 契约。** `clue dream` 输出带编号的可执行整理方案（重复取代、疑似标错范围的全局条目改范围、冷条目归档）与近期未复盘对话列表；确认后运行 `clue dream --apply` 一次性提交并支持一键撤回，同时保持 `--json`（`schemaVersion: 2`）向后兼容供桌面/Web 客户端直接接入。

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
mkdir -p ~/.local/bin
ln -sf ~/workspace/clue/src/cli.ts ~/.local/bin/clue
chmod +x ~/workspace/clue/src/cli.ts
export PATH="$HOME/.local/bin:$PATH"   # 写入 ~/.zshrc 或 ~/.bashrc

clue install --all       # 给本机检测到的所有 Harness 接上钩子、技能与本地 MCP
clue index               # 首次建立历史会话索引
clue doctor --adapters   # 检查记忆完整性与各工具接入状态
```

其他支持 MCP 的客户端直接挂载本地 stdio 命令 `clue mcp` 即可。

## 常用命令

- **读与查**：`clue status [--json]` · `clue list [--kind preference|decision|pitfall] [--json]` · `clue get <id...>` · `clue search "说法1 | 说法2"` · `clue brief` · `clue recall "<词>" [--all-projects]` · `clue show <id> --around <序号> [--all-projects]`
- **写与改**（自动 Git 提交）：`clue remember --kind <type> --title "..." --body "..." [--boundary "..."] [--evidence "..."]` · `clue update <id> ...` · `clue forget <id> [--superseded-by <新编号>]` · `clue unarchive <id>` · `clue pin|unpin <id>` · `clue brief --goal "..." --checkpoint "..."`
- **回执与撤回**：`clue receipt [--json]` · `clue undo [--session | <sha>]` · `clue log`
- **维护与接入**：`clue mcp` · `clue dream [--full] [--json] [--apply [--only 1,3]] [--mark-done]` · `clue export` · `clue restore` · `clue accept "<原因>"` · `clue doctor --adapters`

`CLUE_ROLE=worker` 会让该进程只读（MCP 中自动隐藏写入工具），适合分工执行窗格。

## 可选配置（`$CLUE_HOME/clue.config.json`）

```json
{
  "readOnlyGuard": true,
  "autoRecall": false,
  "limits": {
    "titleChars": 48,
    "bodyChars": 420,
    "boundaryChars": 140,
    "briefChars": 240,
    "bootCoreChars": 1400,
    "bootIndexItems": 40,
    "coldDays": 60
  },
  "projectAliases": {
    "github.com/org-a/web": "org-a-web"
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
