# paseo-plugins

Paseo plugins kept outside the products they connect to.

## folio

`plugins/folio` connects Paseo to a Folio site that you run yourself with `folio start` or a container. It checks `GET /health`, lists task status on the Folio page, and adds an **打开 Folio** action in the Paseo sidebar. It also creates tasks from a conversation through `/folio <标题>` (create immediately and try to start the workflow), `/folio` or the command palette **新建 Folio 任务** (side panel with title, project, description, acceptance criteria, priority, template and auto-start), and optional agent tools for ordinary interactive conversations. It does not install, build, start, stop, or restart Folio, and it does not read Folio's data directory or passphrase file.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/folio
```

A local checkout of `plugins/folio` can be installed by directory path. The manifest has no build step. Paseo 0.19.1 or newer is required, with plugins enabled.

The Folio page and the plugin settings page can point at any `http://` or `https://` Folio site. An empty saved site uses `FOLIO_PLUGIN_URL`, then `FOLIO_BASE_URL`, then `baseUrl` from `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`, and only then `http://127.0.0.1:47321`. The page shows that address and its source. `FOLIO_PLUGIN_HEALTH_URL` overrides the health-check address for that process and is not written back. Saving a different site without typing a new token clears the token saved for the previous site.

Task reads and creation requests go to the health-check address and use a bearer token. Resolution order is `FOLIO_PLUGIN_TOKEN`, then `FOLIO_TOKEN`, then the token saved in plugin settings, then `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`. The personal config token is used only when its `baseUrl` matches the site URL or the health-check URL. The token is not sent to `GET /health`, is not written back when it comes from the environment or the config file, and is not written to plugin logs. Paseo 0.19.1 has no write-only secret store, so a client connected to the daemon can read a token saved in plugin settings. A missing, rejected, or non-admin token, and a site that cannot be read, are shown as errors. A remote site that is unreachable is not described as a local `folio start` failure. Those results do not keep an older task list looking current.

Creation uses `GET /api/agent/v1/projects`, `GET /api/agent/v1/templates` and `POST /api/agent/v1/tasks` with the same token, manual redirects and no credentials. A task whose workflow fails to start still returns the created task id together with the start error. `/folio <标题>` and the side panel write a task result card into the adjacent conversation timeline; the result card, panel and agent tools show the task id, project and start status. When the plugin cannot reach Folio, has no token, or the token is rejected, the slash command, panel and agent tools show a clear Chinese error instead of silently dropping the request.

Task creation from `/folio <标题>`, the side panel and `folio_create_task` appends a `Paseo 来源会话` block to the task description with the source Paseo AgentId, conversation title when available, host id and label, workspace id and name, branch, and workspace directory. The title stays unchanged and the user's description stays before the block. A panel opened in a workspace with no active conversation records only the available host and workspace fields. The same AgentId's source block is not appended twice, and long descriptions are trimmed so the description stays within Folio's 20000-character limit.

The plugin settings page has **允许对话内 Agent 提任务** (on by default). When enabled, ordinary interactive conversations receive `folio_list_projects` and `folio_create_task` tools so the agent can turn the current discussion into a task (default `autoStart` true, or `autoStart: false` for a backlog item). Folio workflow-stage agents (those with `folio.task_id`, `folio.run_id`, `folio.stage_id` or `folio.spawn_nonce` labels), background agents, non-interactive sessions and history opens never receive these tools; turning the switch off and saving withdraws the tools from newly opened or reopened conversations. The plugin does not edit or delete tasks, approve or reject stages, comment, link tasks, edit workflows or upload attachments.

From `plugins/folio`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the probe, creation and agent-tool tests.

## dsh

`plugins/dsh` adds the headless `acp` profile of DSH as a Paseo provider. Paseo starts `dsh --profile acp` on each host that has it, streams replies, reasoning, and tool calls, switches model and reasoning effort, stops running turns, lists and restores sessions, forwards MCP servers and the appended system prompt, and shows DSH's session usage. DSH's `full`, `write`, and `ask` presets become Paseo modes, with `full` marked unattended.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/dsh
```

A host without DSH shows the provider as unavailable and keeps the other providers working. Configure the per-host command and `DSH_HOME` through `agents.providers.dsh.command` and `agents.providers.dsh.env`; `plugins/dsh/OVERVIEW.md` has an example for a source checkout. DSH needs a build with `session/load`, the three presets, `_meta.appendSystemPrompt`, and prompt usage. The plugin has no build step and requires Paseo 0.19.1 or newer.

From `plugins/dsh`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the ACP protocol tests against a scripted DSH agent.

## canvas

`plugins/canvas` adds inline interactive UI cards (`canvas-card`), semantic point-and-click and box visual annotations, versioned local patching, and a side-by-side workspace review panel (`canvas-review`) for Paseo conversations.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/canvas
```

A local checkout of `plugins/canvas` can be installed by directory path. The manifest has no build step. Paseo 0.21.3 or newer is required (for sandboxed `HtmlFrame`, parameterized workspace panels, and subscriptions), with plugins enabled.

When **启用对话内 Agent 画布工具** is enabled (default), ordinary interactive conversations receive `canvas_create`, `canvas_read`, `canvas_patch`, and `canvas_get_annotations` together with a concise usage prompt. Background sessions, non-interactive opens, and Folio workflow-stage sessions (`folio.task_id`, `folio.run_id`, `folio.stage_id`, `folio.spawn_nonce`) never receive these tools. Canvas versions and annotations are stored per workspace inside `${PASEO_HOME:-~/.paseo}/canvas-data/<workspaceKey>/` (or a validated custom absolute path in plugin settings) and never write into project Git worktrees.

From `plugins/canvas`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the storage, patch, agent-tool, server-subscription, client-logic, and Shadow DOM runtime tests.

## prompt-roles

`plugins/prompt-roles` combines curated and custom prompt templates with `{{variable}}` placeholders (`代码审查`, `架构拍板`, `排障根因`, `审美把关`, `内容创作`), per-session expert collaboration roles (`严格架构评审`, `毒舌产品经理`, `编辑部审美总监`, `红队安全审计`, `教学导师`), and a searchable interactive cheat-sheet inside a unified cross-platform Paseo plugin.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/prompt-roles
```

A local checkout of `plugins/prompt-roles` can be installed by directory path. The manifest has no build step. Paseo 0.22.1 or newer is required, with plugins enabled.

The plugin registers a sidebar screen, agent and workspace panels (`提示词` / `协作角色` / `速查卡`), a reactive composer pill with quick-switch popover, inline composer controls (prompt search combobox and role selector), Command Center items, rebindable keyboard shortcuts (`Mod+Alt+P`, `Mod+Alt+H`, `Mod+Alt+L`), a native attachment source (`prompt-roles-library`), and slash commands (`/prompt`, `/role`, `/cheatsheet`). Custom prompts, custom roles, pinned favorites, and per-session active role bindings are persisted atomically as JSON under `${PASEO_HOME:-~/.paseo}/prompt-roles-data/store.json` (or a validated custom absolute path in plugin settings) and never modify project Git worktrees. Automatic `<active-role>` system prompt injection runs only for eligible interactive sessions when enabled and never overrides core safety rules or Folio workflow-stage sessions.

From `plugins/prompt-roles`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the template interpolation, role injection, atomic storage CRUD, server hook/RPC, and client component tests.
