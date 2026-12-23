Renders interactive HTML canvas cards inline in Paseo conversations, supports semantic point-and-click and box annotations, and opens a side-by-side review panel with version history.

## Capabilities

When **启用对话内 Agent 画布工具** is enabled (default), interactive conversations receive five agent tools (`canvas_create`, `canvas_create_review`, `canvas_read`, `canvas_patch`, `canvas_get_annotations`) together with a short system prompt explaining how to emit self-contained HTML, semantic attributes (`data-canvas-id`, `data-canvas-label`, `data-canvas-role`, `data-canvas-meta`), decision options (`data-canvas-decision-option`), and local screenshot `filePath` ingestion. Interactive Folio workflow-stage sessions are controlled by the separate **允许 Folio 阶段 Agent 使用画布工具** toggle (default `true`, gated by the master toggle).

- `canvas_create` stores version 1 in the daemon-private canvas directory and appends a lightweight `canvas-card` reference item (well under the 64 KiB timeline item cap) to the conversation timeline.
- `canvas_create_review` generates safe, self-contained HTML for multimodal media reviews (image/video/audio with built-in timecode scrubbers and A/B switching) and structured decision cards (pros/cons, risk badges, recommended markers) stored through the same versioned card store. High-resolution local screenshots (PNG/JPEG/WebP/GIF/AVIF, up to 8 MiB per image and 24 MiB per card) can be passed via workspace-confined `filePath` or large `data:image/*;base64,...` URLs; bytes are verified by magic header, copied atomically into card-private storage (`assets/`), and hydrated into the sandboxed `HtmlFrame` in `<= 1 MiB` base64 chunks over `postMessage` via the `canvas.asset.get` binary RPC. Removing temporary source screenshots from the workspace does not break existing cards, and `.rv-img` renders at full natural proportions without the 360px height cap.
- Inline `canvas-card` items render the HTML inside Paseo's sandboxed `HtmlFrame` with a Shadow DOM wrapper for style isolation. Users can switch between `交互`, `点选标注`, and `框选` modes, pin active `<video>`/`<audio>` timecodes (**打点当前时间码**), click decision options (`data-canvas-decision-option`), tap 1-click quick review tags (`构图/裁剪`, `字号/对比度`, `节奏偏慢`, `文案调整`, `确认通过`), switch versions (`v1`, `v2`, …), add numbered annotations (`#1`, `#2`, …) via a native input bar below the canvas, edit or delete annotations inline, and expand the card into the workspace review panel (`canvas-review`).
- In `点选标注` mode, clicks snap to the nearest ancestor carrying `data-canvas-*` semantic attributes and fall back to a DOM selector and text excerpt when no semantic attributes are present. In `框选` mode, dragging selects a rectangular region.
- Open annotations can be attached as an editable draft pill in the conversation composer (**加入输入框** via the `canvas-annotations` attachment source) or sent directly to the agent (**直接发送 / 排队发送**) using `activeTurnBehavior: "queue"` so an active agent turn is not interrupted.
- `canvas_patch` applies structured search-and-replace edits (or an explicit full HTML replacement) atomically to create the next version and marks `resolvedAnnotationIds` as resolved with the new version number. Both the inline card and the review panel refresh live over the `canvas.card.watch` subscription.
- The workspace review panel (`canvas-review`, also available from the Command Center as **打开画布审阅面板**) provides version switching, desktop (`100%`), tablet (`768px`), and mobile (`390px`) viewport presets, and a filterable annotation queue (`待发`, `已处理`, `全部`).
- The five canvas tool calls (`canvas_create`, `canvas_create_review`, `canvas_read`, `canvas_patch`, `canvas_get_annotations`) are projected client-side via `addTimelineTransformer` / `addTimelineRenderer` (`canvas-tool-call`) into standalone compact expandable rows so they are not folded into Paseo's grouped "other tools" row while ordinary tools keep native grouping. Because Paseo's timeline transformer API does not expose the active Chat display level, these five tool calls render as standalone expandable rows in all display modes (Full and collapsed) with bounded summaries and size placeholders for large HTML payloads.

## Settings

The plugin settings screen (**画布与标注**) exposes three host-scoped settings:

- **启用对话内 Agent 画布工具** (boolean, default `true`): master switch controlling whether interactive conversations receive the canvas agent tools and system prompt. When disabled, neither ordinary sessions nor Folio workflow-stage sessions receive tools. Takes effect on newly opened or reopened sessions.
- **允许 Folio 阶段 Agent 使用画布工具** (boolean, default `true`): controls whether interactive Folio workflow-stage sessions (carrying non-empty `folio.task_id`, `folio.run_id`, `folio.stage_id`, or `folio.spawn_nonce` labels) receive the canvas agent tools and prompt when the master switch is enabled. Legacy saved settings without this key default to `true`.
- **画布数据存储目录** (string, default empty): optional custom absolute path for canvas storage. When empty, data is stored under `${PASEO_HOME:-~/.paseo}/canvas-data/<workspaceKey>/`. Relative paths and paths containing `..` traversal segments are rejected.

## Limits

This plugin does not provide multi-board infinite canvas layout, URL web capture, local file-panel imports, freehand drawing, or privacy blur masks. It does not modify Paseo core code or write files into user Git repositories.

Background agents, non-interactive or history session opens, sessions with `capabilities.tools === false`, and sessions opened when plugin settings are unreadable or invalid (fail closed) never receive the canvas agent tools or prompt. Interactive Folio workflow-stage agents are blocked whenever either **启用对话内 Agent 画布工具** or **允许 Folio 阶段 Agent 使用画布工具** is disabled.

Local image ingestion (`filePath`) strictly requires a non-empty `context.agent.cwd`, rejects URL protocols, UNC/extended paths, drive-relative or cross-drive Windows paths, `..` traversal, `.git` segments, symlinks along any path component, non-regular files, oversized files (> 8 MiB per image / > 24 MiB per card), and payloads whose binary magic bytes do not match PNG, JPEG, WebP, GIF, or AVIF (disguised SVG/HTML/executables are rejected). `HtmlFrame` keeps Paseo's default zero-external-network CSP.

If a client surface does not provide `HtmlFrame`, the plugin displays a Chinese upgrade notice requiring Paseo 0.21.3 or newer along with version metadata and the annotation list, and never falls back to unsandboxed HTML rendering.

## Data Access

All canvas versions, annotations, and copied review-card image assets are stored locally on the daemon host under the configured daemon-private directory (`0700` directories / `0600` files, rejecting symlinks and path escapes), isolated per workspace key. `canvas_create_review` performs read-only ingestion of explicitly specified image files inside the active agent's `cwd` (opened with `O_NOFOLLOW` and bounded reads). The plugin makes no external network requests, stores no credentials or tokens, and leaves project Git worktrees untouched.

Platform note: because `@getpaseo/plugin` 0.21.4 `defineAttachmentSource.search` does not pass `workspaceId`, searching the `画布批注` attachment picker queries open-annotation cards across workspaces on the same daemon host while skipping symlinks and non-directory entries. Inside the sandboxed `HtmlFrame`, Shadow DOM provides CSS/style isolation between agent HTML and the annotation overlay while Paseo's `HtmlFrame` iframe sandbox and CSP enforce the security boundary.

Requires Paseo 0.21.3 or newer.
