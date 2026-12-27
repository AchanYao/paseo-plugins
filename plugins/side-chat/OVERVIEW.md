Provides a context-isolated side Q&A panel, quote-jump bookmarks, and inline draft takeaways anchored to each Paseo agent conversation, with one-click handoff into the main composer.

## How it works

Open **副聊 Side Chat** in an agent's workspace tab bar or desktop Explorer, from Command Center, or with `/side`. Side questions and bookmarks are not automatically sent to the main agent. Review the selected conclusions before attaching them to the main composer or explicitly sending the package: adding an annotation to a quote can mark it as a conclusion automatically.

## Setup

Requires Paseo 0.21.3 or newer on macOS, Linux, or Windows with plugins enabled.

Out of the box, the plugin runs in local scratchpad draft mode and requires no external accounts, tokens, or network services. To enable automated answers for **副聊快问** (Side-Ask):

- For an OpenAI-compatible HTTP endpoint (such as local Ollama or a lightweight model gateway), switch Side-Ask mode to the HTTP endpoint mode in **Settings > Plugins > 副聊与引用 (Side Chat)** and provide the Chat Completions URL, model name, and optional `SIDE_CHAT_API_KEY` environment variable on the daemon host (or an API key in settings).
- For a local CLI helper, switch Side-Ask mode to the local command mode and enter an executable command. Prompts are passed without invoking a shell (`stdin` by default, or `{{prompt}}` placeholder).

## Capabilities and data access

- **副聊笔记 (Side threads)**: multiple threads per session with optional turn, quote, or file-path anchors, scratchpad notes, inline message annotations, and per-message **标为结论** toggles. If the configured Side-Ask backend fails, it produces a scratchpad draft only when fallback is enabled (the default); otherwise it reports an error.
- **引用书签 (Quote Jump)**: one-click **抓取当前会话最近回复** timeline picker that reads recent turns from the active Paseo agent timeline, manual excerpt and file-path bookmarking with Markdown blockquote normalization, inline draft annotations, one-click quote insertion back into the main composer, and direct side-thread creation from any bookmark.
- **Main-thread handoff**: **将 N 条结论注入主输入框** attaches a `<side-chat-context>` composer attachment pill (via the `side-chat-context` attachment source, with draft-text fallback) and focuses the main composer; **打包批注发送** queues the formatted package directly to the bound agent session (`activeTurnBehavior: "queue"`).
- **Slash command**: `/side` opens the panel, `/side <note>` records a scratchpad note without sending to the main agent, and `/side ?<question>` (or `/side ask <question>`) runs a Side-Ask in the side thread.

Threads, quotes, and draft annotations are stored outside Git worktrees at `${PASEO_HOME:-~/.paseo}/side-chat-data/<workspaceKey>/sessions/<agentKey>.json` or under a validated custom absolute directory. Invalid storage settings block access until corrected. Scratchpad mode uses neither network nor subprocesses. In HTTP mode the configured endpoint receives the question, recent side-thread context, and any included anchor; redirects are rejected. In command mode the configured executable receives a prompt with that context and runs with the daemon's environment and working directory. A handoff you send may reach the main agent's model provider.

For HTTP mode, `SIDE_CHAT_API_KEY` on the daemon takes precedence over the saved key. Changing the endpoint origin without a replacement key clears only the saved key, not the environment override. Check the new destination before use; saved settings are not a write-only secret store.
