Provides a context-isolated side Q&A panel, quote-jump bookmarks, and inline draft takeaways anchored to each Paseo agent conversation, with one-click handoff into the main composer.

## How it works

Each active agent session can open an adjacent **副聊 Side Chat** agent panel (in the workspace tab bar or desktop Explorer pane, via Command Center, or with `/side`). Notes, side questions, and pinned quote bookmarks stay isolated in daemon-private plugin storage and never enter the main agent's context window until the user explicitly marks selected takeaways as conclusions (**标为结论**) and injects or sends them in a structured `<side-chat-context>` package.

## Setup

Requires Paseo 0.21.3 or newer on macOS, Linux, or Windows with plugins enabled.

Out of the box, the plugin runs in local scratchpad draft mode and requires no external accounts, tokens, or network services. To enable automated answers for **副聊快问** (Side-Ask):

- For an OpenAI-compatible HTTP endpoint (such as local Ollama or a lightweight model gateway), switch Side-Ask mode to the HTTP endpoint mode in **Settings > Plugins > 副聊与引用 (Side Chat)** and provide the Chat Completions URL, model name, and optional `SIDE_CHAT_API_KEY` environment variable on the daemon host (or an API key in settings).
- For a local CLI helper, switch Side-Ask mode to the local command mode and enter an executable command. Prompts are passed without invoking a shell (`stdin` by default, or `{{prompt}}` placeholder).

## Capabilities and data access

- **副聊笔记 (Side threads)**: multiple side threads per `(workspaceId, agentId)` session, optional turn/quote/file-path anchors, quick scratchpad notes, inline message annotations, optional Side-Ask execution with automatic fallback to structured scratchpad drafts when unconfigured or offline, and per-message **标为结论** toggles.
- **引用书签 (Quote Jump)**: one-click **抓取当前会话最近回复** timeline picker that reads recent turns from the active Paseo agent timeline, manual excerpt and file-path bookmarking with Markdown blockquote normalization, inline draft annotations, one-click quote insertion back into the main composer, and direct side-thread creation from any bookmark.
- **Main-thread handoff**: **将 N 条结论注入主输入框** attaches a `<side-chat-context>` composer attachment pill (via the `side-chat-context` attachment source, with draft-text fallback) and focuses the main composer; **打包批注发送** queues the formatted package directly to the bound agent session (`activeTurnBehavior: "queue"`).
- **Slash command**: `/side` opens the panel, `/side <note>` records a scratchpad note without sending to the main agent, and `/side ?<question>` (or `/side ask <question>`) runs a Side-Ask in the side thread.

All threads, quotes, and draft annotations are persisted locally on the daemon host under `${PASEO_HOME:-~/.paseo}/side-chat-data/<workspaceKey>/sessions/<agentKey>.json` (or a validated custom absolute directory) using `0700` directories, `0600` atomic temp-file writes, strict entity ID regex checks, and symlink-escape protection. Project Git repositories and worktrees are never modified. When HTTP endpoint mode is enabled by the user, side-thread messages and anchored excerpts are sent only to the user-configured HTTP endpoint URL. Because Paseo settings have no write-only secret store, setting `SIDE_CHAT_API_KEY` in the daemon environment is recommended over storing an API key in plugin settings.
