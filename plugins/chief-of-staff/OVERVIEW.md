Brings executive fleet attention triage, multi-level subagent tree tracking, an inline Subagent Peek dock, 1-click Markdown war-room briefings, and the read-only `cos_fleet_brief` agent tool into Paseo.

## Capabilities

- **Attention Triage Engine**: Queries live Paseo agents and workspaces through the Paseo server SDK, groups parent → child → grandchild delegation trees via `labels["paseo.parent-agent-id"]` with deterministic cycle safety, and triages every session into five priority buckets:
  1. **待批权限 (Needs Permission)** — highest priority red badge
  2. **刚完工待审 (Finished / Review)** — completed and waiting for review
  3. **报错阻塞 (Errored / Stalled)** — errored sessions or running sessions with no activity past the configurable stall threshold
  4. **执行中 (Active Running)** — displays model, context usage %, elapsed time, and descendant count
  5. **空闲归档 (Quiet Idle)** — collapsed by default
- **Subagent Peek Waiting Dock**: Mounts a compact declarative composer pill (`subagent-peek`) inside coordinator sessions that have spawned child or grandchild agents, plus a dockable agent panel (`subagent-peek-panel`) in workspace or Explorer panes. Users can expand **窥视最新进展** inline to inspect any child's latest turn summary, pending permissions, and token/context usage without leaving the coordinator conversation.
- **Executive Briefing Sidebar Screen**: Adds a dedicated **幕僚长 Chief of Staff** sidebar item with a live attention badge and a full war-room screen with KPI cards, bucket filter chips, expandable multi-level delegation trees, and 1-click **生成此刻全局简报** (copyable as Markdown or attachable directly to the focused composer via the `chief-of-staff-brief` attachment source).
- **Read-Only Agent Tool (`cos_fleet_brief`)**: Attached via `agent.open.before` to ordinary interactive sessions when enabled so coordinator agents can request a triaged fleet or descendant-subtree snapshot on demand.

## Settings

The plugin settings screen (**幕僚长**) exposes three host-scoped settings:

- **启用 cos_fleet_brief 只读工具** (boolean, default `true`): controls whether ordinary interactive conversations receive `cos_fleet_brief` and its short usage prompt.
- **卡死阻塞判定阈值** (minutes, default `15`): running sessions with no activity longer than this threshold are escalated into **报错阻塞**.
- **在舰队列表中包含后台助手会话** (boolean, default `false`): optionally include `background` helper agents in triage views.

## Limits & Data Access

- Read-only by design: this plugin never modifies repository files, never approves permissions automatically, and never sends prompts to agents without explicit user action.
- Background agents, non-interactive/history opens, and Folio workflow-stage sessions (`folio.task_id`, `folio.run_id`, `folio.stage_id`, `folio.spawn_nonce`) never receive `cos_fleet_brief`.
- Makes no external network requests and persists no separate files outside Paseo's plugin settings document.

Requires Paseo 0.22.1 or newer.
