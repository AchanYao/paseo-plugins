Combines curated and custom prompt templates with variable placeholders, per-session expert collaboration roles, and an interactive searchable cheat-sheet in a single cross-platform Paseo plugin.

## Capabilities

- **Prompt shortcuts**: Ships 10 curated templates across `代码审查`, `架构拍板`, `排障根因`, `审美把关`, and `内容创作`, plus full create, edit, delete, and pin workflows for custom templates. Placeholders such as `{{topic}}`, `{{file}}`, `{{goal}}`, and `{{var|default}}` are extracted automatically and rendered safely into the active Paseo composer with one click (insert, attach as a structured card, or copy).
- **Per-session expert roles**: Ships 5 collaboration presets (`严格架构评审`, `毒舌产品经理`, `编辑部审美总监`, `红队安全审计`, `教学导师`) alongside custom role CRUD. Bound roles persist per agent session and inject a clean `<active-role>` instruction block through `agent.open.before` (when enabled and supported by the provider) or on demand as a composer attachment without overriding core safety rules or user constraints.
- **Interactive cheat-sheet**: Provides a searchable tab inside the agent panel, workspace panel, and sidebar screen summarizing the active role, pinned prompt recipes, slash commands (`/prompt`, `/role`, `/cheatsheet`), and rebindable keyboard shortcuts (`Mod+Alt+P`, `Mod+Alt+H`, `Mod+Alt+L`).
- **Composer and Command Center integration**: Registers a reactive composer pill above active agent composers, inline composer controls (prompt search combobox and role selector), a native attachment source (`prompt-roles-library`), Command Center items, and slash commands.

## Setup

Enable trusted plugins on the target Paseo daemon (`pluginsEnabled: true` in daemon `config.json`). No external accounts, API tokens, or third-party CLIs are required. Requires Paseo 0.22.1 or newer.

## Settings

The **提示词与角色** settings screen exposes two host-scoped settings and two maintenance actions:

- **允许自动注入会话协作角色（`<active-role>`）** (boolean, default `true`): Controls whether eligible interactive sessions automatically receive `<active-role>` instructions on open or reopen.
- **自定义数据存储目录** (string, default empty): Optional absolute directory on the daemon host. When empty, data is stored at `${PASEO_HOME:-~/.paseo}/prompt-roles-data/store.json`. Relative paths, UNC paths, filesystem roots, symlinks, and `..` traversal segments are rejected.
- **恢复内置模板与角色默认内容** / **完全重置为初始状态**: Restores built-in defaults or resets all custom data and session bindings.

## Data Access and Limits

All custom prompts, custom roles, pins, and per-session role bindings are stored locally on the daemon host using atomic JSON writes (`0700` directories and `0600` files) and never touch project Git worktrees. The plugin makes no external network requests and stores no secrets.

Background sessions, history opens, providers that report `capabilities.appendSystemPrompt === false`, and Folio workflow-stage agents carrying `folio.task_id`, `folio.run_id`, `folio.stage_id`, or `folio.spawn_nonce` labels never receive automatic role system prompt injection.
