# Search Workbench

Find and reopen Paseo agents and workspaces by metadata, including active, background, and archived results on the selected host. The filters and structured query stay in sync, and you can save frequently used combinations as named views.

## Setup

Requires Paseo 0.22.1 or newer with plugins enabled. No external service, account, or token is required. Open **多条件搜索工作台** from the sidebar or Command Center, or use `Mod+Alt+F` (rebindable under **Settings → Shortcuts**).

## Search and saved views

- Combine `type:`, `state:`, `updated:`, `project:`, `status:`, `provider:`, `model:`, and `branch:` with keywords or quoted phrases. Multiple values in a facet use OR; different facets use AND. Counts show alternatives within each facet. The parser normalizes full-width text and splits mixed Chinese and Latin keywords.
- Open a result directly. An archived workspace with sessions opens its most recent session; one without sessions falls back to workspace navigation. Wide layouts keep a collapsible filter sidebar; narrow layouts offer a full-height filter overlay.
- Choose a built-in view or save your own. Custom views can be renamed or deleted; built-in views are read-only.

## Data access and limits

The plugin reads Paseo agent and workspace metadata such as title, project, branch, model, status, time, and ID. It does not scan conversation text, search across hosts, or send data to an external service.

It writes `views.json` and `archive-workspaces.json` in `${PASEO_HOME:-~/.paseo}/search-workbench-data/`, outside project worktrees. There is no plugin settings screen or storage override. A corrupt saved-view file is reported as an error; a corrupt archived-workspace index is ignored. The plugin discovers archived workspaces with sessions from agent metadata and records newly archived workspaces via a Paseo hook. It cannot enumerate an empty workspace archived before the plugin observed it.
