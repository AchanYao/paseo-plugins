# paseo-plugins

Paseo plugins kept outside the products they connect to.

## folio

`plugins/folio` connects Paseo to a Folio site that you run yourself with `folio start` or a container. It checks `GET /health` (including optional `capabilities`), displays an amber attention-count badge on the sidebar **Folio** entry, lists task status on the dual-pane/drill-down Folio page with in-place memorial review-brief cards (`<FolioReviewBriefCard>`: revision switching, collapsible sections, section/excerpt draft annotations with unsaved-draft guard, sandboxed `HtmlFrame` HTML prototype previews with 13-token light/dark theme sync and fullscreen `Fit/1280/768/375` viewport switching, high-res raster image gallery with Single/A-B/Side-by-side lightbox, and direct 3-action decisions/rejections/questions), ordinary non-brief task attachment previews and direct approval/final-acceptance/rejection, an inline UI-only drawer for commenting, editing basic fields, and closing tasks with reason confirmation, and an **打开 Folio** action in the Paseo sidebar. It also creates tasks from a conversation through `/folio <标题>` (create immediately and try to start the workflow), `/folio` or the command palette **新建 Folio 任务** (side panel with title, project, description, acceptance criteria, priority, template and auto-start), an **Add Folio** floating chat selection action on Paseo builds that expose `client.addChatSelectionAction` (prefilling the selected text, an editable single-line title draft, and locked provenance for the exact selected message and split pane—never silent-creating a task), and optional agent tools for ordinary interactive conversations. Omitting `projectId` routes strictly to the site's unique default project (no workspace-directory guessing or first-project fallback). Origin standalone sessions receive both terminal wake notifications and deduplicated multi-round human-attention reminders (`waiting_human`, `awaiting_review`, `needs_check`, `awaiting_delivery`, and inbox `permission`). It does not install, build, start, stop, or restart Folio, and it does not read Folio's data directory or passphrase file.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/folio
```

A local checkout of `plugins/folio` can be installed by directory path. The manifest has no build step. Paseo 0.22.1 or newer is required, with plugins enabled.

The Folio page and the plugin settings page can point at any `http://` or `https://` Folio site. An empty saved site uses `FOLIO_PLUGIN_URL`, then `FOLIO_BASE_URL`, then `baseUrl` from `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`, and only then `http://127.0.0.1:47321`. The page shows that address and its source. `FOLIO_PLUGIN_HEALTH_URL` overrides the health-check address for that process and is not written back. Saving a different site without typing a new token clears the token saved for the previous site.

Task reads and creation requests go to the health-check address and use a bearer token. Resolution order is `FOLIO_PLUGIN_TOKEN`, then `FOLIO_TOKEN`, then the token saved in plugin settings, then `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`. The personal config token is used only when its `baseUrl` matches the site URL or the health-check URL. The token is not sent to `GET /health`, is not written back when it comes from the environment or the config file, and is not written to plugin logs. Paseo does not have a write-only secret store for plugin settings, so a client connected to the daemon can read a token saved in plugin settings. A missing, rejected, or non-admin token, and a site that cannot be read, are shown as errors. A remote site that is unreachable is not described as a local `folio start` failure. Those results do not keep an older task list looking current.

In Folio task sessions (agents carrying `folio.task_id`), a read-only **任务会话** pill appears above the composer alongside native Subagents. Clicking it opens a compact popover (bottom sheet on narrow screens) listing active, archived, and identifiable source sessions for the same task, with one-click switching to active local `paseo/agent` tabs in the same workspace, internal `paseo://` navigation for cross-workspace, archived, or unknown-workspace local sessions, and clear inline notices for remote-host, unavailable, or failed opens. Ordinary non-Folio sessions hide the pill and make no task queries. When Folio is unreachable or lacks a valid token, the pill degrades gracefully to showing local Paseo sessions matching `folio.task_id` with a lightweight warning strip.

In Agent conversation timelines, Folio's 5 write/delivery actions—via native MCP tool calls or the `folio tool call` CLI (`add_comment`, `deliver_stage`, `submit_review_brief`, `reject_stage`, `add_evidence`)—and successful attachment uploads (`folio attachment upload` or direct HTTP POST upload returning `att_...` IDs) render natively as readable cards with Markdown bodies, collapsible long text/raw JSON or redacted commands, failed exit-code error states, live interactive review-brief cards for active `submit_review_brief` revisions (shared with the Folio workbench, with HTML sandbox preview, image A/B lightbox, direct decision/reject/ask actions, and collapsed read-only rows for superseded revisions), a compact single-line pending-review chat footer (`addChatFooterItem`, strictly gated on `folio.task_id` with zero RPCs on non-Folio sessions), lazy hydration when truncated or piped without inline summaries (with graceful offline/unauthorized fallbacks), and inline raster image thumbnails + native `Modal` lightbox preview via streaming magic-byte/UTF-8-verified proxies (`folio.attachment_bytes` 8 MiB / `folio.attachment_html` 2 MiB, zero local copies). Unix/Windows executable paths (`folio`, `folio.cmd`, `folio.exe`, `folio.bat`, `folio.ps1`), leading env assignments, inline/heredoc/piped stdin arguments, and token redaction (`Bearer`, `FOLIO_*`/`DESK_TOKEN`, `desk_`/`folio_run_`) are supported. Read-only Folio tools, `folio` help/list/info/status/start/stop/passphrase/download commands, `mcp-cli` commands, compound chained commands, and unrelated tools remain untouched.

Creation uses `GET /api/agent/v1/projects`, `GET /api/agent/v1/templates?includePrompts=false` and `POST /api/agent/v1/tasks` with the same token, manual redirects and no credentials. When the target Folio site exposes `defaultTemplateStages`, `folio_list_projects`, `folio_create_task`, template shortcut tools, and the **新建 Folio 任务** side panel support optionally attaching an existing Paseo session to a non-dispatch Agent stage (`attachSession`: `adopt` or `deliver` mode, default current session or explicit subagent ID with parent `workspaceId` isolation, self-attach wake suppression, skipped-stage count, workflow state, and label-sync warnings). Older Folio sites without `defaultTemplateStages` are blocked before `POST` with a Chinese upgrade notice, and upstream attach errors or missing `run` responses are mapped to clear Chinese messages. A task whose workflow fails to start still returns the created task id together with the start error. `/folio <标题>` and the side panel write a task result card into the adjacent conversation timeline; the result card, panel and agent tools show the task id, project, start status and any stage-attachment details. When the plugin cannot reach Folio, has no token, or the token is rejected, the slash command, panel and agent tools show a clear Chinese error instead of silently dropping the request.

Task creation from `/folio <标题>`, the side panel, **Add Folio** chat selection, and `folio_create_task` appends a `Paseo 来源会话` block to the task description with the source Paseo AgentId, conversation title when available, host id and label, workspace id and name, branch, workspace directory, and (for chat selections only) `消息来源` and `消息ID`. The title stays unchanged and the user's description stays before the block. A panel opened in a workspace with no active conversation records only the available host and workspace fields. The same AgentId's source block is not appended twice, and long descriptions are trimmed so the description stays within Folio's 20000-character limit. On older Paseo builds without `client.addChatSelectionAction` and on native mobile apps, the plugin loads cleanly without registering the selection button.

The plugin settings page has **允许对话内 Agent 提任务** (on by default) and **流程模板快捷映射** (up to 20 mappings, including a one-click preset for **页面高上限设计流程** -> `folio_page_design` / `/design-page`). When enabled, ordinary interactive conversations receive `folio_list_projects`, `folio_create_task`, and any enabled dedicated template tools together with a compact trigger prompt (skipped when `capabilities.appendSystemPrompt === false`). Dedicated template tools bind their configured template, append the `Paseo 来源会话` block, and insert a `folio-task-created` card into the current conversation timeline; configured slash commands run `/<command> <title>` directly without model inference or `/<command>` to open the create panel preselected with that template. Saving site settings from the Folio page preserves existing mappings. Folio workflow-stage agents (those with `folio.task_id`, `folio.run_id`, `folio.stage_id` or `folio.spawn_nonce` labels), background agents, non-interactive sessions and history opens never receive these tools or prompts; turning the switch off and saving withdraws them from newly opened or reopened conversations. The Folio page UI and stage timeline cards allow human-triggered comments (`POST /api/agent/v1/tasks/:id/comments`), basic field edits (`PATCH /api/agent/v1/tasks/:id`), closing tasks with reason confirmation (`POST /api/agent/v1/tasks/:id/close`), review-brief decisions and annotation toggles (`POST .../briefs/:briefId/decide`, `PATCH .../annotations/:annId`), and ordinary task direct approval/acceptance/rejection (`POST .../stages/:stageId/approve|reject`, `POST .../accept`, `POST .../reject-unstaged`), none of which are exposed to conversation agent tools. The plugin does not delete tasks, link tasks, edit workflows, upload attachments, or store local review databases/attachment copies.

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

When **启用对话内 Agent 画布工具** is enabled (default), ordinary interactive conversations receive `canvas_create`, `canvas_create_review`, `canvas_read`, `canvas_patch`, and `canvas_get_annotations` together with a concise usage prompt. Interactive Folio workflow-stage sessions (`folio.task_id`, `folio.run_id`, `folio.stage_id`, `folio.spawn_nonce`) are governed by the separate **允许 Folio 阶段 Agent 使用画布工具** setting (default `true`, constrained by the master switch) and are scoped as an optional draft-refinement workshop: they receive `canvas_create`, `canvas_read`, `canvas_patch`, `canvas_get_annotations`, and `canvas_export_folio_attachment` (`canvas_create_review` is withheld because formal reviews and approvals belong to Folio). Folio-bound cards and the review panel also expose a lightweight **入库 Folio 附件** action (`canvas.folio.export_attachment`) that uploads the self-contained HTML draft (auto-inlining referenced `data-canvas-asset` images up to 2 MiB) or a single managed raster image (up to 8 MiB) one-way to the server-resolved bound Folio task (`redirect: "manual"`, `credentials: "omit"`, zero temp files in the worktree, zero duplicate Folio token settings in Canvas; resolves paired stage env in memory first, then host env and matching `~/.config/folio/config.json`). Background sessions, non-interactive/history opens, and unreadable settings (fail closed) never receive these tools. `canvas_create_review` safely ingests high-resolution workspace screenshots (`filePath`, PNG/JPEG/WebP/GIF/AVIF, up to 8 MiB each / 24 MiB per card) and large `data:image/*` URLs into card-private daemon storage and hydrates them inside the sandboxed `HtmlFrame` in chunked `postMessage` frames via binary RPC (`canvas.asset.get`) with zero external network requests. Canvas versions, annotations, and card assets are stored per workspace inside `${PASEO_HOME:-~/.paseo}/canvas-data/<workspaceKey>/` (or a validated custom absolute path in plugin settings) and never write into project Git worktrees.

From `plugins/canvas`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the storage, patch, agent-tool, server-subscription, client-logic, and Shadow DOM runtime tests.

## bark-notify

`plugins/bark-notify` sends multi-channel Paseo agent lifecycle notifications (permission requests, completed turns, and runtime errors) through Bark push (`https://api.day.app/<key>` or self-hosted `http(s)://`), macOS Notification Center (`execFile("osascript", ...)`), and custom HTTP(S) webhooks.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/bark-notify
```

A local checkout of `plugins/bark-notify` can be installed by directory path. The manifest has no build step and requires Paseo 0.21.3 or newer with plugins enabled.

Open **Settings → Plugins → Bark 与多通道通知** (or run **打开 Bark 与多通道通知设置** from the Command Center) to configure masked Bark keys or full Bark URLs, channel toggles, event filters, background/subagent filtering, minimum turn duration (default 5s), per-`(agentId, eventType)` cooldown deduplication (default 15s), midnight-wrapping quiet hours (`23:00–08:00`) with high-priority permission override, **发送测试推送**, and a live 50-entry redacted delivery log viewer.

From `plugins/bark-notify`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the redaction/SSRF, anti-spam policy, multi-channel notifier, lifecycle hook, and cross-platform React Native UI tests.

## side-chat

`plugins/side-chat` adds a context-isolated **副聊 Side Chat** agent panel, **引用书签 Quote Jump** bookmarks with inline draft annotations, `/side` quick capture, optional lightweight Side-Ask execution, and 1-click `<side-chat-context>` conclusion handoff into the main composer without polluting the main agent's context window.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/side-chat
```

A local checkout of `plugins/side-chat` can be installed by directory path. The manifest has no build step. Paseo 0.21.3 or newer is required, with plugins enabled.

Out of the box, Side-Ask runs in zero-network local scratchpad draft mode. In **副聊与引用 (Side Chat)** plugin settings, users can optionally enable an OpenAI-compatible Chat Completions HTTP endpoint (preferring `SIDE_CHAT_API_KEY` from the daemon environment) or a shell-free local CLI command, with automatic fallback to structured scratchpad drafts when unconfigured or unreachable. Side threads, pinned quotes, and inline draft takeaways are stored atomically per `(workspaceId, agentId)` inside `${PASEO_HOME:-~/.paseo}/side-chat-data/<workspaceKey>/sessions/` (or a validated custom absolute path) and never write into project Git worktrees.

From `plugins/side-chat`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the storage, path/ID safety, side-ask, server-RPC, formatting, and React Native client component tests.

## chat-card

`plugins/chat-card` integrates the vendored `chat-card` engine into Paseo so any Agent conversation can be turned into crisp shareable PNG chat cards (`2×` / `3×`) with inline paginated preview.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/chat-card
```

A local checkout of `plugins/chat-card` can be installed by directory path. The manifest has no build step and requires Paseo 0.21.3 or newer with plugins enabled.

Open the **聊天长图** agent panel (or trigger **生成聊天长图** from the Command Center / `/chat-card` slash command) to pick all or recent conversation turns (`全部` / `近 6 轮` / `近 12 轮` or individual checkboxes), choose theme (`微信经典` / `纸感编辑` / `深墨极简`), layout (`手机长图` / `电脑宽屏`), scale (`2×` / `3×`), contact name, preset model avatar, and optional footer, and preview rendered pages inline using client-native copy/save actions. Generated PNGs are stored inside a private cache directory (`os.tmpdir()/paseo-chat-card`) and automatically pruned to the latest 30 images.

From `plugins/chat-card`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the vendored engine, timeline extraction, cache/security, renderer, and React Native UI tests.

## studio-review

`plugins/studio-review` bridges local staged media drops (`~/Public/drop` by default) and content-factory kits (`~/paseo-scratch/content-factory/kits` by default) into Paseo's native cross-platform UI via a **Studio** sidebar screen, bundle inspector, composer attachment source (`studio-deliverables`), and optional interactive agent tools (`studio_list_deliverables` and `studio_build_review_card`).

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/studio-review
```

A local checkout of `plugins/studio-review` can be installed by directory path. The manifest has no build step and requires Paseo 0.21.3 or newer with plugins enabled.

All filesystem reads are strictly read-only and confined within configured `dropRoot` and `kitsRoot` using `fs.realpathSync` containment checks, bounded text reads (`<= 64 KiB`), and bounded on-demand SHA256 verification without shell execution. Settings (`dropRoot`, `kitsRoot`, `dropBaseUrl`, `maxBundles`, `enableAgentTools`) support validation and Reset to Defaults, automatically invalidating the scan cache on changes.

From `plugins/studio-review`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the path-confinement, scanner, review-card escaping, settings, agent-tool, server-lifecycle, and client component tests.

## prompt-roles

`plugins/prompt-roles` combines curated and custom prompt templates with `{{variable}}` placeholders (`代码审查`, `架构拍板`, `排障根因`, `审美把关`, `内容创作`), per-session expert collaboration roles (`严格架构评审`, `毒舌产品经理`, `编辑部审美总监`, `红队安全审计`, `教学导师`), and a searchable interactive cheat-sheet inside a unified cross-platform Paseo plugin.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/prompt-roles
```

A local checkout of `plugins/prompt-roles` can be installed by directory path. The manifest has no build step. Paseo 0.22.1 or newer is required, with plugins enabled.

The plugin registers a sidebar screen, agent and workspace panels (`提示词` / `协作角色` / `速查卡`), a reactive composer pill with quick-switch popover, inline composer controls (prompt search combobox and role selector), Command Center items, rebindable keyboard shortcuts (`Mod+Alt+P`, `Mod+Alt+H`, `Mod+Alt+L`), a native attachment source (`prompt-roles-library`), and slash commands (`/prompt`, `/role`, `/cheatsheet`). Custom prompts, custom roles, pinned favorites, and per-session active role bindings are persisted atomically as JSON under `${PASEO_HOME:-~/.paseo}/prompt-roles-data/store.json` (or a validated custom absolute path in plugin settings) and never modify project Git worktrees. Automatic `<active-role>` system prompt injection runs only for eligible interactive sessions when enabled and never overrides core safety rules or Folio workflow-stage sessions.

From `plugins/prompt-roles`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the template interpolation, role injection, atomic storage CRUD, server hook/RPC, and client component tests.

## search-workbench

`plugins/search-workbench` adds a full-screen **多条件搜索工作台 (Search Workbench)** for active, background, and archived Paseo agents and workspaces with bidirectional structured query syntax, Disjunctive Faceting counts, direct click-to-open navigation, and persistent saved filter views.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/search-workbench
```

A local checkout of `plugins/search-workbench` can be installed by directory path. The manifest has no build step. Paseo 0.22.1 or newer is required, with plugins enabled.

Open the workbench from the sidebar entry, Command Center (`search` / `filter` / `搜索` / `筛选` / `归档`), or the global shortcut `Mod+Alt+F` (rebindable in **Settings → Shortcuts**). Filter by `type:`, `state:`, `updated:`, `project:`, `status:`, `provider:`, `model:`, `branch:`, and free keywords with automatic full-width normalization and mixed CJK/Latin splitting (such as `paseo搜索`). Desktop wide layouts show a collapsible `268px` facet sidebar beside a wide direct-jump results list; compact mobile/narrow layouts switch to a horizontal preset strip and a full-height pure React Native facet overlay. Saved custom views and hook-captured archived workspaces are persisted atomically under `${PASEO_HOME:-~/.paseo}/search-workbench-data/` (`views.json` and `archive-workspaces.json`) and never write into project Git worktrees. When archived workspaces are in scope, a clear banner explains that empty workspaces archived before plugin installation with zero agents cannot be enumerated via the public SDK.

From `plugins/search-workbench`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the query parser/tokenizer, disjunctive filter/facet, atomic storage, SDK indexer, server lifecycle, and React Native client component tests.
