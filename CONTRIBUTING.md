# Contributing to CLUE

CLUE is a personal memory system I build for my own daily use and share as open
source. I decide its direction. Good ideas are welcome, and an idea can be
accepted without its code being merged.

You may write in English or Chinese.

## Open an issue first

Describe the problem you actually ran into, and wait for my agreement before
writing code. Only typo fixes and small bug fixes with a reproduction can go
straight to a pull request.

If I like an idea, I may build it myself and credit you in the release notes.

## What CLUE will not become

- No cloud service, background process, vector database or extra model calls.
- No new runtime dependencies.
- No hidden memory collection. Every memory change is visible and can be undone.
- No growing startup context. Prefer lookup on demand.
- No personal workflows, model preferences or private paths in the code.
- Memory should inform an agent's judgment, never replace it. Past preferences
  never override what the user says now.

## Pull requests

Every pull request answers three questions, using the
[template](.github/PULL_REQUEST_TEMPLATE.md):

| Section | What to write | Who writes it |
| :--- | :--- | :--- |
| **Why** | The problem you ran into, and why it is worth fixing | **You, in your own words, without AI** |
| **What** | What behaves differently now, and which parts changed | You or your AI |
| **Testing** | The steps you ran yourself, and what you saw before and after | You or your AI, from real results only |

A few plain sentences are enough. For example:

> **Why:** I searched for an error I had fixed last week and CLUE returned
> nothing, because the message contained a Windows path. I hit this every day.
>
> **What:** Search now treats `\` in a query as ordinary text. Only the query
> parser changed.
>
> **Testing:** Before: searching `C:\temp\build` returned 0 results. After: it
> returns the original conversation. `bun run typecheck` and `bun test` pass.

Before you submit:

- Read the whole diff and be able to explain it. AI may help with the code; you
  are responsible for it.
- Run the changed behavior yourself. Passing tests alone is not enough.
- Keep one change per pull request, without unrelated cleanup or formatting.
- Use made-up test data. Never include real conversations or memories.
- Title it like the commit history, for example `fix(recall): find Windows paths`.

Pull requests that skip these rules may be closed without review.

## Security

Report vulnerabilities privately: **Security** tab → **Report a vulnerability**.
Please do not open a public issue.

## License

By contributing, you agree that your contribution is licensed under the
[MIT License](LICENSE).
