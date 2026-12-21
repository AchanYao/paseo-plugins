Renders interactive HTML canvas cards inline in Paseo conversations, supports semantic point-and-click and box annotations, and opens a side-by-side review panel with version history.

## Capabilities

When **启用对话内 Agent 画布工具** is enabled (default), ordinary interactive conversations receive five agent tools (`canvas_create`, `canvas_create_review`, `canvas_read`, `canvas_patch`, `canvas_get_annotations`) together with a short system prompt explaining how to emit self-contained HTML, semantic attributes (`data-canvas-id`, `data-canvas-label`, `data-canvas-role`, `data-canvas-meta`), and decision options (`data-canvas-decision-option`).

- `canvas_create` stores version 1 in the daemon-private canvas directory and appends a lightweight `canvas-card` reference item (well under the 64 KiB timeline item cap) to the conversation timeline.
- `canvas_create_review` generates safe, self-contained HTML for multimodal media reviews (image/video/audio with built-in timecode scrubbers and A/B switching) and structured decision cards (pros/cons, risk badges, recommended markers) stored through the same versioned card store.
- Inline `canvas-card` items render the HTML inside Paseo's sandboxed `HtmlFrame` with a Shadow DOM wrapper for style isolation. Users can switch between `交互`, `点选标注`, and `框选` modes, pin active `<video>`/`<audio>` timecodes (**打点当前时间码**), click decision options (`data-canvas-decision-option`), tap 1-click quick review tags (`构图/裁剪`, `字号/对比度`, `节奏偏慢`, `文案调整`, `确认通过`), switch versions (`v1`, `v2`, …), add numbered annotations (`#1`, `#2`, …) via a native input bar below the canvas, edit or delete annotations inline, and expand the card into the workspace review panel (`canvas-review`).
- In `点选标注` mode, clicks snap to the nearest ancestor carrying `data-canvas-*` semantic attributes and fall back to a DOM selector and text excerpt when no semantic attributes are present. In `框选` mode, dragging selects a rectangular region.
- Open annotations can be attached as an editable draft pill in the conversation composer (**加入输入框** via the `canvas-annotations` attachment source) or sent directly to the agent (**直接发送 / 排队发送**) using `activeTurnBehavior: "queue"` so an active agent turn is not interrupted.
- `canvas_patch` applies structured search-and-replace edits (or an explicit full HTML replacement) atomically to create the next version and marks `resolvedAnnotationIds` as resolved with the new version number. Both the inline card and the review panel refresh live over the `canvas.card.watch` subscription.
- The workspace review panel (`canvas-review`, also available from the Command Center as **打开画布审阅面板**) provides version switching, desktop (`100%`), tablet (`768px`), and mobile (`390px`) viewport presets, and a filterable annotation queue (`待发`, `已处理`, `全部`).
- The five canvas tool calls (`canvas_create`, `canvas_create_review`, `canvas_read`, `canvas_patch`, `canvas_get_annotations`) are projected client-side via `addTimelineTransformer` / `addTimelineRenderer` (`canvas-tool-call`) into standalone compact expandable rows so they are not folded into Paseo's grouped "other tools" row while ordinary tools keep native grouping. Because Paseo's timeline transformer API does not expose the active Chat display level, these five tool calls render as standalone expandable rows in all display modes (Full and collapsed) with bounded summaries and size placeholders for large HTML payloads.

## Settings

The plugin settings screen (**画布与标注**) exposes two host-scoped settings:

- **启用对话内 Agent 画布工具** (boolean, default `true`): controls whether ordinary interactive conversations receive the canvas agent tools and system prompt. Takes effect on newly opened or reopened sessions.
- **画布数据存储目录** (string, default empty): optional custom absolute path for canvas storage. When empty, data is stored under `${PASEO_HOME:-~/.paseo}/canvas-data/<workspaceKey>/`. Relative paths and paths containing `..` traversal segments are rejected.

## Limits

This plugin does not provide multi-board infinite canvas layout, URL web capture, local file-panel imports, freehand drawing, or privacy blur masks. It does not modify Paseo core code or write files into user Git repositories.

Folio workflow-stage agents carrying any non-empty `folio.task_id`, `folio.run_id`, `folio.stage_id`, or `folio.spawn_nonce` label, background agents, and non-interactive or history session opens never receive the canvas agent tools or prompt.

If a client surface does not provide `HtmlFrame`, the plugin displays a Chinese upgrade notice requiring Paseo 0.21.3 or newer along with version metadata and the annotation list, and never falls back to unsandboxed HTML rendering.

## Data Access

All canvas versions and annotations are stored locally on the daemon host under the configured daemon-private directory (`0700` directories / `0600` files, rejecting symlinks and path escapes), isolated per workspace key. The plugin makes no external network requests, stores no credentials or tokens, and leaves project Git worktrees untouched.

Platform note: because `@getpaseo/plugin` 0.21.4 `defineAttachmentSource.search` does not pass `workspaceId`, searching the `画布批注` attachment picker queries open-annotation cards across workspaces on the same daemon host while skipping symlinks and non-directory entries. Inside the sandboxed `HtmlFrame`, Shadow DOM provides CSS/style isolation between agent HTML and the annotation overlay while Paseo's `HtmlFrame` iframe sandbox and CSP enforce the security boundary.

Requires Paseo 0.21.3 or newer.
