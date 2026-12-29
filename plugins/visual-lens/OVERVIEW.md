Unifies unified-diff patch review, offline-safe Mermaid, SVG, and ASCII architecture diagram preview, and executive tool-call summaries into a three-layer real-time experience for Paseo conversations: per-turn spread-out modified files in the Chat Footer, a pinned session-wide dynamic tool pill above the composer, and an auto-following right-side Explorer panel with a one-click header toggle.

## How it works

The plugin adds three complementary surfaces alongside a backwards-compatible agent panel (**透视镜 Visual Lens**, `visual-lens`), a Command Center action (**打开透视镜 Visual Lens**), a `/lens` slash command, a composer attachment source (**代码改动意见**), and a client timeline transformer for raw untyped tool calls:

- **Latest-turn file list**: Appears below the latest turn only when it has file changes; it does not replace the working-tree diff. It shows bounded rows and inline diff previews with status, displayed path, line counts, and feedback actions.
- **Session-wide tool pill**: Appears above the composer when there are tool calls, highlighting failures and slow calls or the read/modified file counts. Open it for a summary and a link to the Tool Lens panel.
- **Auto-following Explorer panel (`visual-lens-live`) & header toggle button**: Stays docked in the right-side Explorer (`minWidth: 340`) and automatically follows the currently focused Agent tab (keeping the last active agent when temporarily viewing a file or terminal). The workspace header button (**切换透视镜**) toggles the Explorer dock in one click for full Git Diff, Diagrams, and Tool Lens inspection.
- **Patch preview**: Reads uncommitted working-tree and staged changes from the active workspace directory on the daemon host through read-only `git diff` subprocess calls with shell execution disabled, and extracts unified diff blocks and file edits from conversation turns (computing both cumulative turn diffs and `latestTurnPatch` from the latest `turnId`, or after the last `user_message` when `turnId` is absent). Selecting **针对此改动提意见** on any hunk attaches the file path, hunk header, line range, and bounded diff snippet directly to the conversation's Paseo composer.
- **Diagram preview**: Scans messages for Mermaid, SVG, and text diagrams. It provides a structured summary, an offline sandboxed vector view, source copying, and optional new-card Canvas export. The built-in diagram stage remains available when Canvas is not active or export fails.
- **Tool lens**: Aggregates recent conversation tool calls into executive summary pills (file reads, modified file counts with line additions and deletions, test runs with pass or failure status, searches, shell commands, subagents, network fetches, and MCP calls), highlights slow (`>= 5s`) and failed calls, and expands per-call raw input, output, and error details.

## Setup

The manifest requires Paseo 0.21.3 or newer. The header toggle, chat footer, and composer pill are registered only when the host exposes their APIs. Git on the daemon's `PATH` is required for live worktree and staged diffs; in automatic mode the plugin can use conversation turn diffs when Git is unavailable. No external accounts, tokens, or plugin settings are required.

## Capabilities and limits

- Reads the active workspace's Git diff (`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, bounded timeout and output buffer) and the active agent's timeline entries on the selected Paseo host.
- Makes zero external network or CDN requests. SVG previews strip scripts, foreign objects, external URLs, SMIL link/event animations, and inline event attributes before mounting inside `HtmlFrame`.
- Explicit diagram export exclusively creates a new card under the default `${PASEO_HOME:-~/.paseo}/canvas-data/<workspaceKey>/cards/<cardId>/{versions/v1.html,meta.json}`, with symlink checks and no project worktree edits. It checks for path escape and publishes `meta.json` only after the version file is written. An existing final card directory or a failed export is left untouched; it never edits or deletes a non-owned or existing card. It does not read Canvas settings or use a custom Canvas storage root.
- Code feedback attaches a bounded diff excerpt to the bound agent's composer; sending the message can pass it to the model provider.
- Clients without `HtmlFrame` support automatically degrade to native React Native structured summaries and selectable source views without rendering unsandboxed HTML.
