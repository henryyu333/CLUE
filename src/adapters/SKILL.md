---
name: clue
description: >-
  The user's unified personal memory via `clue` MCP tools or CLI: expand memory titles by ID
  (`memory_get` / `clue get`), search preferences, decisions and pitfalls (`memory_search` / `clue search`),
  recall verbatim past conversations across tools (`memory_recall` / `clue recall`), save/update/archive
  memories directly with Git undo (`memory_remember|update|forget|brief|undo`), and get a clean plain-language
  wrap-up receipt (`memory_receipt` / `clue receipt`).
---

# clue personal memory

The memory directory (`memories.jsonl` + `briefs.json`) is the user's single local source of truth across every AI tool. Never edit files in it directly — every change goes through `clue` (MCP tools when available, otherwise CLI) so it is validated, committed to Git, and revertible in one step.

## Model

Every memory has ONE clean shape:
- `kind`: `preference`（偏好与习惯） | `decision`（关键决定） | `pitfall`（踩坑与根因）
- `scope`: `"global"` or `<project>`
- `title`: crisp 6–24 char 1-line title (shown in the boot TOC and external UIs)
- `body`: 1–3 concise plain sentences
- `pinned`: core items kept visible at boot and protected against routine AI edits

Each project can also hold one slim 2-line status card (`brief`): `goal` + `checkpoint`.

## Rules

1. **Read from the boot index first.** The boot snapshot lists pinned core memories and up to 40 active titles for the current project + global. Whenever a title looks relevant to the current task, call `memory_get([id, ...])` (or `clue get <id>`) to read its full body.
2. **Write directly, stay selective.** When a clear, durable conclusion emerges (a preference, an important decision, a verified pitfall root cause, or a project checkpoint shift), save it directly with `memory_remember` / `memory_update` / `memory_forget` / `memory_brief`. Every write auto-commits to Git and can be reverted anytime. Never pad or invent low-value memories (typically 0–3 per session).
3. **Respect pinned entries.** Entries marked `📌` are locked by the user: never update or archive them unless the user explicitly asks (`forcePin: true`).
4. **Keep wrap-ups effortless and human.** When wrapping up, call `memory_receipt` (or `clue receipt`) and report what was remembered in 3–5 clean lines of plain language (`- **短标题**：一句人话`). Do NOT dump tables, database IDs, badge walls, total store counts, or generated images; simply add one light reminder that the user can say「删第 N 条」or「全撤」. If nothing was added, say「本次无新增记忆」.
5. **Read-only workers** (`CLUE_ROLE=worker`) only read and recall; they never write.

## MCP Tools (preferred when mounted)

- `memory_get` — expand full details for one or more memory IDs from the boot index.
- `memory_search` — search memories by keywords (`|` for synonyms), `kind`, or `scope`.
- `memory_context` — inspect current project identity, brief, pinned core, and counts.
- `memory_recall` / `memory_show` — search and expand verbatim past conversations across harnesses.
- `memory_remember` / `memory_update` / `memory_forget` — add, edit, or archive a memory directly (auto-commits).
- `memory_brief` — update or clear the current project's 2-line brief (`goal`, `checkpoint`).
- `memory_receipt` — return this session's concise plain-language receipt (or structured JSON).
- `memory_undo` — revert the last memory commit (or `scope: "session"` for all writes in this session).

## CLI Fallback

```bash
# Read & recall
clue get 12 32
clue search "打包崩溃 | makensis" [--kind pitfall]
clue recall "<words>" [--harness omp|claude|codex|agy|pi|opencode|hermes] [--since 30d]
clue show <session-id-prefix> --around <seq>

# Direct write (auto-commits to Git)
clue remember --kind pitfall --title "zsh $VAR:r 会截断 refspec" --body "在 zsh 里 $VAR:r 是去扩展名修饰符，引用带冒号变量必须加花括号 ${VAR}:r。" --tags "zsh,refspec"
clue update 12 --body "..."
clue forget 12
clue pin 12 | clue unpin 12
clue brief --goal "..." --checkpoint "..."

# Receipt, undo & maintenance
clue receipt [--json]             # concise plain-language receipt (or JSON for external UIs)
clue undo [--session]             # revert last commit or this session's commits
clue dream                        # audit duplicates, cold items, cross-project promotions
clue doctor --adapters            # check hooks, skills, and MCP wiring
```
