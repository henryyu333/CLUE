---
name: clue
description: >-
  The user's unified personal memory via `clue` MCP tools or CLI: expand memory titles by ID
  (`memory_get` / `clue get`), search preferences, decisions and pitfalls (`memory_search` / `clue search`),
  recall verbatim past conversations across tools (`memory_recall` / `clue recall`), save/update/archive
  memories directly with conflict-free Git undo (`memory_remember|update|forget|brief|undo`), and get a clean
  plain-language wrap-up receipt (`memory_receipt` / `clue receipt`).
---

# clue personal memory

The memory directory (`memories.jsonl` + `briefs.json`) is the user's single local source of truth across every AI tool. Never edit files in it directly — every change goes through `clue` (MCP tools when available, otherwise CLI) so it is validated, committed to Git, and revertible without merge conflicts.

## Model

Every memory has ONE clean shape:
- `kind`: `preference`（偏好与习惯） | `decision`（关键决定） | `pitfall`（踩坑与根因）
- `scope`: `"global"` or `<project>`
- `title`: crisp 6–24 char 1-line title (shown in the boot TOC and external UIs)
- `body`: 1–3 concise plain sentences
- `boundary` (optional): explicit applicability boundary (when/where this applies or does NOT apply — prevents overgeneralization)
- `paths` (optional): file/module scope hints (e.g. `["ui", "*.tsx"]`)
- `evidence` (optional): verbatim transcript pointer (e.g. `agy:abc123#14`) so you can jump back to raw history via `memory_show`
- `superseded_by` (optional): ID of the newer memory that replaced an archived memory
- `pinned`: core items kept visible at boot and protected from routine AI edits (require user confirmation)

Each project can also hold one slim 2-line status card (`brief`): `goal` + `checkpoint`.

## Rules

1. **Treat memory as bounded background reference.** Memories never override the user's current explicit instructions, repository reality, or high-stakes safety confirmations. Respect every entry's `boundary`.
2. **Read from the frozen boot snapshot first.** Session start injects pinned core memories and up to 40 active titles for `[current project + global]`. Whenever a title looks relevant, call `memory_get([id, ...])` (or `clue get <id>`) to read its full body, boundary, and evidence pointer.
3. **Write directly, stay selective.** When a clear, durable conclusion emerges, save it directly with `memory_remember` / `memory_update` / `memory_forget` / `memory_brief`. Include `boundary` for preferences that could overgeneralize, and `evidence` when citing a specific conversation. Never pad low-value notes (typically 0–3 per session).
4. **Pinned entries are human-locked.** Entries marked `📌` cannot be modified or archived via AI tools. If a pinned entry should change, tell the user to run `clue unpin <id>` or `clue update <id> --force-pin` in their terminal.
5. **Pass `cwd` in IDE/plugin MCP hosts and respect project fences.** In hosts where the MCP server runs from a plugin directory (e.g. AGY), pass your current workspace path as `cwd` when calling `memory_context`, `memory_recall`, `memory_show`, `memory_remember`, or `memory_brief`. Both `memory_recall` and `memory_show` default to `[current project + global]`; only pass `allProjects: true` when cross-project access is explicitly needed.
6. **Keep wrap-ups effortless and human.** When wrapping up, call `memory_receipt` (or `clue receipt`) and report what was remembered in 3–5 clean lines of plain language (`- **短标题**：一句人话`). Do NOT dump tables, database IDs, badge walls, or store counts; add one light reminder that the user can say「删第 N 条」or「全撤」. If nothing was added, say「本次无新增记忆」.
7. **Read-only workers** (`CLUE_ROLE=worker`) only read and recall; they never write.

## MCP Tools (preferred when mounted)

- `memory_get` — expand full details (body, boundary, paths, evidence) for one or more memory IDs.
- `memory_search` — search memories by keywords (`|` for synonyms), `kind`, `scope`, or `pathHint`.
- `memory_context` — inspect current project identity, brief, pinned core budget, and counts.
- `memory_recall` / `memory_show` — fast indexed verbatim recall across harnesses (current project + global by default; `allProjects: true` for cross-project).
- `memory_remember` / `memory_update` / `memory_forget` — add, edit, or archive (optionally with `supersededBy`) a non-pinned memory directly (auto-commits).
- `memory_brief` — update or clear the current project's 2-line brief (`goal`, `checkpoint`).
- `memory_receipt` — return this session's concise plain-language receipt (or structured JSON).
- `memory_undo` — conflict-free logical undo of the last memory commit (including atomic dream batches) or `scope: "session"`.
- `memory_dream` — inspect or apply an actionable tidy plan (`supersede` duplicates, `rescope` mis-scoped globals, `archive` cold items) plus recent unreviewed sessions for on-demand review. Always confirm the plan with the user before calling `action: "apply"`.

## CLI Fallback

```bash
# Read & recall
clue get 12 32
clue search "打包崩溃 | makensis" [--kind pitfall] [--path-hint "src/ui"]
clue recall "<words>" [--harness omp|claude|codex|agy|pi|opencode|hermes] [--all-projects] [--since 30d]
clue show <session-id-prefix> --around <seq>

# Direct write (auto-commits to Git)
clue remember --kind pitfall --title "zsh $VAR:r 会截断 refspec" --body "在 zsh 里 $VAR:r 是去扩展名修饰符，引用带冒号变量必须加花括号 ${VAR}:r。" --boundary "仅限 zsh 脚本与交互命令" --tags "zsh,refspec"
clue update 12 --body "..." [--boundary "..."]
clue forget 12 [--superseded-by 45]
clue pin 12 | clue unpin 12
clue brief --goal "..." --checkpoint "..."

# Receipt, undo & maintenance
clue receipt [--json]             # concise plain-language receipt (or JSON for external UIs)
clue undo [--session]             # conflict-free logical undo of last commit or this session
clue dream [--full] [--json]      # actionable tidy plan + unreviewed sessions for on-demand review
clue dream --apply [--only 1,3]   # apply confirmed tidy plan atomically in 1 commit (undoable via clue undo)
clue doctor --adapters            # check memory integrity, hooks, skills, and MCP wiring
```
