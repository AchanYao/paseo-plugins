Shows task status from a Folio site you run yourself, reports whether GET /health succeeds, and creates tasks from Paseo conversations.

## Capabilities

The Folio page lists each task's title, project, task status, workflow state, next action, and update time. Tasks that need attention also show the inbox reason and current stage. The default view is active tasks, excluding done and closed. Attention and all-tasks views are on the same page, with open, copy address, and refresh.

Task creation is available in two channels that reuse the plugin's resolved site and admin token:

- `/folio <标题>` in an agent conversation creates a task immediately with `autoStart: true` without sending the text to the agent or interrupting a running turn. The server writes a result card into that conversation's timeline with the task id, title, project, start status (started, not started with reason, or created but start failed with the error) and an **打开 Folio** button.
- `/folio` without arguments or the command palette item **新建 Folio 任务** opens a side panel in the current workspace. It loads projects and templates, then submits title, project, description, acceptance criteria, priority, template, and **创建后立即启动流程** (checked by default). After submit it shows the same result card, refreshes the Folio board query, and writes the card to the adjacent open conversation when one exists.
- When **允许对话内 Agent 提任务** is enabled (default), ordinary interactive conversations get `folio_list_projects` and `folio_create_task` tools. The agent can look up projects and templates, summarize the discussion into a task, create it with the default `autoStart: true`, or create a backlog item with `autoStart: false`.

All three creation channels append a `Paseo 来源会话` block to the task description. It records the source Paseo AgentId, conversation title when available, host id and label, workspace id and name, branch, and workspace directory, skipping empty fields. The task title is unchanged and any user-written description stays before the block. With no active conversation, the side panel records only the available host and workspace fields. A source block with the same AgentId is not appended twice, and long descriptions are trimmed so the description stays within Folio's 20000-character limit.

## Settings

The Folio page can set or replace the target site, and the plugin settings page edits the same values plus **允许对话内 Agent 提任务** (on by default). An empty saved site uses `FOLIO_PLUGIN_URL`, then `FOLIO_BASE_URL`, then `baseUrl` from `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`, and only then `http://127.0.0.1:47321`. `FOLIO_PLUGIN_HEALTH_URL` overrides the health-check address and is not written back. The page shows the resolved address and where it came from.

Token resolution order is `FOLIO_PLUGIN_TOKEN`, `FOLIO_TOKEN`, the token saved in plugin settings, then the personal config token only when its `baseUrl` matches the resolved site or health-check address. Saving a different site without typing a new token clears the previously saved token. The token field is masked and does not echo a stored token. The settings switch applies to newly opened or reopened conversations. The plugin settings document stays on version 1; an older saved document without the switch loads with agent tools enabled.

## Limits

This plugin does not edit or delete tasks, approve or reject stages, follow up comments, arrange task links, edit custom workflows, or upload attachments. It does not capture conversation annotations or selections, read unsent composer images, or summarize the conversation timeline. It does not install, build, start, stop, restart, or host Folio, and it does not read Folio's data directory or passphrase file.

Folio workflow-stage agents carrying any non-empty `folio.task_id`, `folio.run_id`, `folio.stage_id`, or `folio.spawn_nonce` label never receive the agent tools. Background agents, non-interactive session opens, and history opens never receive them either. The session hook only reads the local settings switch; it performs no network request. The plugin does not append long instructions to the agent system prompt. If a timeline card cannot be written after a successful creation, the task result still reports the created task id and the panel shows a warning instead of treating creation as failed.

## Data Access

The plugin calls `GET /health`, `GET /api/agent/v1/tasks`, `GET /api/agent/v1/inbox`, `GET /api/agent/v1/projects`, `GET /api/agent/v1/templates`, and `POST /api/agent/v1/tasks` on the health-check address. Task and creation requests use the bearer token; `GET /health` does not. The source identity travels only in the task creation request's description; the plugin reads the current host identity from the local Paseo daemon and skips it if unavailable. Requests use manual redirects and omit credentials, so a redirect never forwards the token. The token is not written to logs or returned by RPC responses, task cards or agent tools. Creation errors for unreachable sites, missing tokens, rejected or non-admin tokens, redirects, timeouts and invalid parameters are explained in Chinese; a 201 response with `started: false` keeps the created task id and reports `startError` alongside it.

Requires Paseo 0.19.1 or newer.
