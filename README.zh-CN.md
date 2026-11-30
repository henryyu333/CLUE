# clue

**本地优先、白盒可控、自带按需 stdio MCP、跨 7 大 Harness 通用的 AI 个人记忆与历史会话检索系统。**

[English](./README.md) | 简体中文

---

`clue`（线索）让你电脑上的所有 AI 编程工具——**Antigravity (AGY)**、**Claude Code**、**Codex**、**OMP**、**pi**、**OpenCode**、**Hermes**——共享同一份 Git 留痕的本地个人记忆。

零云端、零后台常驻守护进程、零向量库、零偷跑模型费用；除 [Bun](https://bun.sh) 与 `git` 外没有任何运行依赖。

## 它怎么工作

- **规则归 `AGENTS.md`，记忆归 `clue`。** clue 记的是关于你和你做的事：偏好与习惯、个人事实、项目方向、踩过的坑、拍过的板，以及跨工具的历史原话。
- **先起草、说人话、你确认后才写。** 每条草稿把「给用户看的 1~2 句大白话摘要（`summary`）」和「留给 AI 查的技术细节」拆开；中途发现更准结论时用 `replaces` 原地替换合并，不再叠出一串重复草稿。你点头后 `clue apply`（或 MCP `memory_apply`）一次写入并出系统回执，说「撤回记忆」即可整批撤回。
- **钩子 + 按需本地 MCP 双配合，跨模型体验统一。** 钩子负责开场快照、低噪闪回和收尾提醒；`clue mcp` 提供纯本地按需拉起的 stdio MCP 服务（不常驻后台），让所有支持 MCP 的客户端用上同一套 `memory_search` / `memory_recall` / `memory_show` / `memory_context` / `memory_draft` / `memory_drafts` / `memory_apply` 工具。
- **钉死保护与“以后不再提”黑名单。** 用 `clue pin`（或 `[pin]`）把重要条目钉死，常规 AI 改动和整理都动不了；明确拒绝的内容用 `clue drop <编号> --never` / `clue dismiss` 记入不再提醒清单，避免换模型后反复提议。
- **按 Git 远程仓库认项目。** 优先按 `origin` 远程仓名识别项目（无远程时回退到主工作树/目录名），同一个仓库的不同克隆与 worktree 天然共享项目记忆。
- **旧经验是参考基线，不是规定动作。** 踩坑把「根因」和「当时解法」分开；`clue dream` 体检会自动筛查过期溯源、长期未用条目、重复条目以及“在多个项目重复出现、可升级为全局”的经验。

| 层 | 文件 | 内容 | 上下文开销 |
| :--- | :--- | :--- | :--- |
| 常驻 | `PROFILE.md` · `PROJECTS.md` · `INTENTS.json` | 个人名片、项目习惯、项目 4 格意图卡（目标方向 / 已定思路 / 明确不做 / 当前停点） | 开场冻结注入，约 2~3k 字 |
| 按需 | `notes.jsonl` · `pitfalls.jsonl` · `decisions.jsonl` | 记忆条目、踩坑（根因 vs 当时解法）、关键决定（前提、推翻条件）、钉死保护 | 开场几行目录；`memory_search` / `clue search` 查详情 |
| 原文 | `recall.db`（可重建缓存） | 7 大 Harness 原始对话的增量全文索引 | 平时 0；`memory_recall` / `clue recall` |
| 草稿与黑名单 | `drafts.jsonl` · `dismissed.json`（不进 git） | 带大白话摘要的待确认草稿 + 永不再提清单 | 收尾时分组展示 |

所有真源都是 git 跟踪的纯文本，`clue undo` 用 `git revert` 撤回，所见即所存。文件默认只读；绕过 clue 的改动会在下次开场报警，`clue restore` 丢弃、`clue accept` 保留。

## 快速上手

依赖：[Bun](https://bun.sh) `>= 1.2.0` 与 `git`。

```bash
git clone https://github.com/henryyu333/CLUE.git ~/workspace/clue
mkdir -p ~/.local/bin
cat <<'EOF' > ~/.local/bin/clue
#!/bin/sh
set -eu
BUN="$(command -v bun 2>/dev/null || echo /opt/homebrew/bin/bun)"
export CLUE_HOME="${CLUE_HOME:-$HOME/.clue}"
if [ "${1:-}" = "hook" ]; then
  "$BUN" "$HOME/workspace/clue/src/cli.ts" "$@" || printf '{}\n'
  exit 0
fi
exec "$BUN" "$HOME/workspace/clue/src/cli.ts" "$@"
EOF
chmod +x ~/.local/bin/clue

clue install --all       # 给本机检测到的所有 Harness 接上钩子、技能与本地 MCP（改配置前自动备份）
clue index               # 首次建立历史会话索引
clue doctor --adapters   # 检查钩子、技能与 MCP 接入状态
```

`clue install <agy|claude|codex|hermes|omp|pi|opencode>` 可单独接入；加 `--dry-run` 先预览。其他支持 MCP 的客户端（如 Zeron、Cursor）直接挂本地 stdio 命令 `clue mcp` 即可。

## 常用命令

- **看**：`clue status` · `clue view` · `clue list [--json]` · `clue intent` · `clue drafts [--raw|--json]` · `clue log`
- **查**：`clue search "说法1 | 说法2"` · `clue recall "<词>"` · `clue show <id> --around <序号>`
- **起草**（stdin JSON，不会直接写入）：`clue note` · `clue pitfall` · `clue decision` · `clue intent` · `clue curate`（支持 `--replaces <旧编号>`）
- **写入、丢弃与保护**：`clue apply <编号|all>` · `clue drop <编号|all> [--never]` · `clue dismiss <编号|all>` · `clue dismissed` · `clue undismiss <编号|all>` · `clue pin|unpin <note|pitfall|decision> <id>` · `clue undo`
- **MCP 与体检**：`clue mcp` · `clue dream` · `clue restore` · `clue accept "<原因>"` · `clue doctor --adapters`
- **其他**：`clue wrap`（打印收尾清单）· `clue export`（脱敏上下文包，贴给网页版聊天）

`CLUE_ROLE=worker` 会让该进程只读（MCP 中也会自动隐藏写入工具）：能看记忆、不能起草或写入，适合分工执行窗格。

## 可选配置（`$CLUE_HOME/clue.config.json`）

```json
{
  "readOnlyGuard": true,
  "autoRecall": true,
  "limits": { "profileChars": 1500, "intentCardChars": 450, "entryChars": 160, "noteChars": 300, "coldDays": 60 },
  "worktreeSuffixes": ["fix", "wt", "worktree", "dev"],
  "workspaceRoots": ["workspace", "projects", "code"],
  "projectWorkflows": [
    {
      "name": "my-handoff",
      "detectFile": "docs/STATUS.md",
      "wrapUpHint": "先更新 {file}，再整理 clue 草稿。",
      "intentSkipSlots": ["checkpoint"]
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
