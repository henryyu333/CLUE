# CLUE

**记忆应该是一条线索，而非真相本身。**

让你的 AI 编程工具共用一份记忆，也能找回以前的原话。

[English](./README.md) | 简体中文

- **一份记忆**：偏好、决定和踩过的坑，换工具后仍然可用。
- **找回原话**：搜索以前的对话，直接回到当时的上下文。
- **留在本机**：不需要云账号，没有后台进程，每次记忆改动都能撤回。

## 安装

只需要电脑上有 **Git**。

**macOS / Linux**

```bash
curl -fsSL https://github.com/henryyu333/CLUE/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/henryyu333/CLUE/releases/latest/download/install.ps1 | iex
```

然后接入你的 AI 工具。`clue setup` 会找出本机已有的工具，问过你再改配置：

```bash
clue setup
```

也可以交给 AI。把下面这段发给任意能操作终端的 AI 编程工具：

> 帮我安装并配置 `https://github.com/henryyu333/CLUE`。安装完成后先运行 `clue setup --discover`，告诉我检测到了哪些工具、每个工具推荐怎么接入，等我确认后再改配置。

## 使用

新开一个会话，直接说：

- “记住：这个项目用 Tab 缩进。”
- “上次这个构建错误是怎么修的？找出原对话。”
- “这个文件是哪次对话改的，为什么？”
- “这个提交是为什么改的？找出原对话。”
- “整理一下记忆。”
- “撤回记忆。”

## 你的数据

全部保存在 `~/.clue`（Windows 为 `%USERPROFILE%\.clue`）。

- **记忆**是纯文本文件，有独立的 Git 历史。
- **历史对话**只在本机建立索引，不进 Git。
- **换电脑**：旧电脑运行 `clue pack`，新电脑运行 `clue unpack`。

## 更多

- [使用手册](./docs/guide.zh-CN.md)：升级、接入方式、全部命令、从源码安装
- [参与贡献](./CONTRIBUTING.md)：提交 PR 前请先阅读
- [版本发布](https://github.com/henryyu333/CLUE/releases)

## 开源协议

Copyright (C) 2026 y3u。[MIT](./LICENSE)。
