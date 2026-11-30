---
name: clue
description: >-
  The user's personal memory via `clue` MCP tools or CLI: search past pitfalls, decisions and notes
  (`memory_search` / `clue search`), recall verbatim past conversations across tools (`memory_recall` /
  `clue recall`), draft memory changes with plain-language summaries (`memory_draft` / `clue note|pitfall|decision`),
  apply confirmed drafts (`memory_apply` / `clue apply`), and run a memory audit (`clue dream`).
---

# clue personal memory

The memory directory is the user's single source of truth across every AI tool. Never edit files in it directly — every change goes through `clue` (MCP tools when available, otherwise CLI) so it is validated, committed, and revertible.

## Rules

1. **Draft freely, write only with consent.** Whenever something is worth remembering long-term (a preference or personal fact, a change in project direction, a verified root cause, a key decision), add a draft. Drafts change nothing and need no permission.
   - **Plain-language separation:** ALWAYS fill `summary` as `<short 4–8 char title>：<one-line plain takeaway>` (concise, ≤ 35 chars — NO file paths, flags, PIDs, commit hashes, or raw field names). Keep technical details in the structured fields for AI lookup.
   - **Replace instead of stacking:** When refining or merging an earlier draft in the box, pass `replaces: [<old_ids>]` (or `--replaces`) so the box stays clean.
   - **Presenting drafts / `clue dream` for approval:** Open with 1 short line stating the count/status — never add meta-labels like "（大白话版）" or "（人话版）" to headings. Show ONE compact Markdown table (`# | 动作 | 内容`) where each row is `**短标题**：一句直白要点` (no nested sub-headings, no repetitive "记住…" prefix, no jargon). Keep technical details hidden unless asked, and close with one short reply line (e.g. `全过 / 留 1 2 / 丢 3 / 3 以后别再提`).
   - Run `memory_apply` (`confirmedByUser: true`) or `clue apply` **only after the user explicitly approves**, then paste the receipt verbatim.
2. **Respect user locks and dismissals.**
   - Entries marked pinned (`📌` or `[pin]`) are locked by the user: never edit or delete them unless the user explicitly approves (`forcePin: true`).
   - Ordinary discard (`clue drop <id>`) removes just that draft. Only when the user explicitly says "never suggest this again", use `clue drop <id> --never` / `clue dismiss <id>` (or MCP `memory_drafts` with `action: "dismiss"`).
3. **Old fixes are a baseline.** `root_cause` / `rationale` are verified facts; `historical_fix` is only what worked then. Think about a simpler or more native approach first. If an old entry helped and is still the best approach, draft `{"op":"verify","id":N}`; if you found something better, draft `{"op":"supersede","id":N,...}`.
4. **Quality over quantity.** One atomic fact per note. Put synonyms and aliases in `tags` so future searches match. If nothing is worth keeping, say so in one line.
5. **Read-only workers** (`CLUE_ROLE=worker`) only search and recall; they never draft or write.

## MCP Tools (preferred when mounted)

- `memory_search` — search pitfalls, decisions, and notes (`query` supports `|` for synonyms).
- `memory_recall` / `memory_show` — search and expand verbatim past conversations across harnesses.
- `memory_context` — inspect current project identity, profile/project habits, intent card, and draft count.
- `memory_draft` — park a draft with plain-language `summary` and optional `replaces: [oldIds]`.
- `memory_drafts` — list grouped drafts, drop unwanted drafts, or permanently dismiss (`action: "dismiss"`).
- `memory_apply` — commit user-approved drafts (`confirmedByUser: true`) and return the receipt.

## CLI Fallback

```bash
# Search & recall
clue search "打包崩溃 | makensis bad_alloc" [--type note|pitfall|decision]
clue recall "<words>" [--harness omp|claude|codex|agy|pi|opencode|hermes] [--since 30d]
clue show <session-id-prefix> --around <seq>

# Draft (stdin JSON)
clue note <<'EOF'
{"op":"add","summary":"记住你喜欢先听大白话拆解陌生机制","content":"偏好先听大白话拆解陌生机制","tags":"沟通, 解释风格","evidence":"session id"}
EOF

clue pitfall --replaces 4,8 <<'EOF'
{"op":"add","project":"global","summary":"别把日常在用的软件挂靠到 AI 对话下，免得关窗误杀","tags":"...","symptom":"...","rootCause":"...","historicalFix":"...","rethinkHint":"...","evidence":"..."}
EOF

# Wrap-up & maintenance
clue drafts                       # plain-language grouped list (--raw for technical diff, --json for structured)
clue apply 1 3                    # write approved drafts as one commit + receipt
clue drop 2                       # discard draft #2
clue drop 4 --never               # discard and suppress future similar suggestions
clue pin|unpin note 5             # lock/unlock a ledger row
clue undo                         # revert the last memory commit
clue dream                        # audit stale evidence, cold entries, duplicates, cross-project promotions
clue doctor --adapters            # check hooks, skills, and MCP wiring
```
