# Folio

Connects Paseo to a Folio site you run separately. Use the **Folio** sidebar to track task stages, review briefs and attachments, and open related Paseo sessions. Create tasks from a conversation without sending the request to the agent.

## Setup

Requires Paseo 0.22.1 or newer and a reachable HTTP(S) Folio site. The Folio page and **Settings → Plugins → Folio** share the host's site and access settings. Task and review APIs require an admin token with access to the site; the health probe does not send a token. The address and its source are shown in the UI. Use a current Folio site for review briefs and attaching existing sessions to tasks; older sites retain basic browsing and supported task actions.

The site comes from `FOLIO_PLUGIN_URL`, then the saved site, `FOLIO_BASE_URL`, the personal Folio config (`FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`), and finally `http://127.0.0.1:47321`. API traffic uses the effective health-check address: `FOLIO_PLUGIN_HEALTH_URL`, a saved health-check address, or the resolved site. The bearer token comes from `FOLIO_PLUGIN_TOKEN`, `FOLIO_TOKEN`, saved plugin settings, or a personal config whose `baseUrl` matches the site or health-check address. Saving a different site without a replacement token clears the old saved token; environment and personal-config tokens are not copied into plugin settings.

**允许对话内 Agent 提任务** enables creation tools for eligible interactive sessions by default. **流程模板快捷映射** binds up to 20 shortcuts to Folio templates, with optional dedicated tool and slash-command entry points. Changes to tool availability apply on the next session open or reopen.

## Review and task navigation

- The Folio page shows task filters, an attention badge, task details, linked sessions, and task attachments. It renders supported active briefs in place; past revisions are read-only. The user can annotate, select a decision, request revisions, or ask a follow-up. Supported ordinary task actions include comments, basic field edits, acceptance/rejection, and closing with a reason. Agent creation tools cannot perform these review and task-management actions.
- In a Folio task session, selecting a **pending review brief** from the bottom reminder opens a resizable workspace side panel; on narrow layouts it fills the view and offers **返回会话**. If the panel is unavailable, the reminder offers a direct Folio link. An ordinary acceptance action without a pending brief still opens its direct-action dialog. The Folio page and timeline retain their own review surfaces.
- The side panel preserves unsent edits during navigation and does not make a superseded or externally handled brief actionable. If a follow-up was confirmed on the same revision and the brief was handled elsewhere, the panel shows the follow-up receipt instead of treating the sent text as a draft. Any remaining unsent note or annotation stays protected. Authorization failures hide protected content; a quarantined draft can be restored only after reauthentication on the same site for the same brief and revision.
- The read-only **任务会话** composer pill appears on sessions labeled with `folio.task_id`. It lists linked stage and source sessions, with local Paseo navigation when available and a notice for sessions on another host. The plugin also adds task links and a configurable workspace badge.
- Selected Folio tool calls and successful attachment uploads become timeline cards with redacted command details and supported previews. Missing data may be fetched lazily. The plugin shows sandboxed HTML up to 2 MiB and supported raster images up to 8 MiB; other attachments use link rows. It does not upload attachments itself or store local disk copies of previews.

## Create a task

- **新建 Folio 任务** in the Command Center or `/folio` opens the task form; `/folio <title>` creates and attempts to start a task directly. **Add Folio** on supported desktop/web chat selections opens an editable draft with the selected excerpt and provenance; it never creates the task until submitted.
- Eligible sessions can use `folio_list_projects`, `folio_create_task`, and configured shortcut tools. Folio-stage, background, history, and other non-interactive opens do not receive these tools. With a compatible site, the user can attach an existing session to a non-dispatch Agent stage from the form or via supported creation tools.
- Eligible standalone sessions default to wake-on-complete. The plugin can queue a reminder when the task needs a human, then queue a terminal summary to the source session without interrupting an active turn. There is no automatic review approval.

## Data access and limits

The plugin reads selected-host Paseo session and workspace metadata and uses Folio's API for tasks, briefs, comments, attachments, and authorized writes. Creation includes the supplied task fields and available source identity (agent, host, workspace, branch, directory, and message provenance for a selection). Origin IDs may also be carried in creation headers. These values and submitted annotations or decisions go to the configured Folio site. Agent-tool results and short wake messages may enter the receiving agent's provider context.

API requests do not follow redirects or forward the bearer token to a redirect target. The token is masked and not returned by plugin RPCs, but a token saved in Paseo settings is not in a write-only secret store. Review drafts are in client memory until submission. Wake watches (no Folio token) persist in `${PASEO_HOME:-~/.paseo}/folio-data/wake-watches.json`. The plugin does not start or host Folio, read its data directory, or perform Canvas draft editing.
