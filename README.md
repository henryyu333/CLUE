# CLUE

**Memory should be a clue, not the source of truth.**

One memory for all your AI coding tools, and a way back to what was actually said.

English | [简体中文](./README.zh-CN.md)

- **One memory.** Preferences, decisions and pitfalls stay with you when you switch tools.
- **The original words.** Search past conversations and jump back to the exact moment.
- **On your machine.** No cloud account, no background process. Every memory change can be undone.

## Install

The only requirement is **Git**.

**macOS / Linux**

```bash
curl -fsSL https://github.com/henryyu333/CLUE/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/henryyu333/CLUE/releases/latest/download/install.ps1 | iex
```

Then connect your AI tools. `clue setup` finds the ones you have and asks before changing any config:

```bash
clue setup
```

Or let your AI do it. Paste this into any AI coding tool with terminal access:

> Install and set up `https://github.com/henryyu333/CLUE` for me. After installation, run `clue setup --discover`, show me which tools were detected and how you recommend connecting each one, and wait for my confirmation before changing any config.

## Use

Start a new session and just talk:

- “Remember: this project uses tabs for indentation.”
- “How did I fix that build error before? Find the original conversation.”
- “Which conversation changed this file, and why?”
- “Why was this commit made? Find the original conversation.”
- “Tidy up my memories.”
- “Undo that memory.”

## Your data

Everything lives in `~/.clue` (Windows: `%USERPROFILE%\.clue`).

- **Memories** are plain text files with their own Git history.
- **Past conversations** are indexed locally and stay out of Git.
- **Moving to a new computer:** `clue pack` on the old one, `clue unpack` on the new one.

## More

- [Guide](./docs/guide.md): upgrading, integration modes, all commands, building from source
- [Contributing](./CONTRIBUTING.md): please read before opening a pull request
- [Releases](https://github.com/henryyu333/CLUE/releases)

## License

Copyright (C) 2026 y3u. [MIT](./LICENSE).
