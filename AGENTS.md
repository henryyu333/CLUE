# Rules for AI agents

Read `CONTRIBUTING.md` before changing anything. Its "What CLUE will not become"
section applies to every change. If a request conflicts with it, stop and tell
the user.

- Checks: `bun run typecheck`, then `bun test`.
- Use made-up test data. NEVER commit real conversations, memories or private paths.
- Do not add unrelated refactors, formatting or dependencies.

## Pull requests from a fork

These rules apply when you help someone other than the repository owner.

1. Find the issue where the maintainer agreed to this change. If there is none,
   and the change is not a typo or a small bug fix with a reproduction, do not
   open the pull request. Help the user open an issue instead.
2. Ask the user: "What problem did you run into, and why is it worth fixing?"
   Put their answer under **Why** exactly as written. NEVER write, rewrite,
   translate or suggest text for it. Without an answer, do not open the pull request.
3. Read `.github/PULL_REQUEST_TEMPLATE.md` and keep its sections and checklist.
   `gh pr create --body` does not fill the template in for you.
4. Under **What**, state the change in behavior first, then the parts you touched.
   Do not paste a file list or a session summary.
5. Under **Testing**, report only steps that were actually run and their real results.
6. Tick a checkbox only after the user confirms it is true.
7. Show the user the complete title and description, and get their approval before
   submitting.
