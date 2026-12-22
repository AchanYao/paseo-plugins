Unifies unified-diff patch review, offline-safe Mermaid, SVG, and ASCII architecture diagram preview, and executive tool-call summaries into an agent-scoped panel and composer pill for Paseo conversations.

## How it works

The plugin adds an agent panel (**透视镜 Visual Lens**) in workspace and explorer tabs, a composer pill (**透视镜**) above active agent composers, a Command Center action (**打开透视镜 Visual Lens**), a `/lens` slash command, a composer attachment source (**代码改动意见**), and a client timeline transformer for raw untyped tool calls.

- **Patch preview**: Reads uncommitted working-tree and staged changes from the active workspace directory on the daemon host through read-only `git diff` subprocess calls with shell execution disabled, and extracts unified diff blocks and file edits from recent conversation turns when Git changes are absent or committed. Selecting **针对此改动提意见** on any hunk attaches the file path, hunk header, line range, and bounded diff snippet directly to the conversation's Paseo composer.
- **Diagram preview**: Scans conversation messages for fenced `mermaid` blocks, fenced or inline `svg` blocks, and ASCII or Unicode box-drawing architecture diagrams. It produces a native structured node-and-edge summary, renders an offline vector stage inside Paseo's sandboxed `HtmlFrame` with empty `resourceDomains` and `connectDomains`, copies diagram source to the clipboard, and exports diagrams to Paseo's private `canvas-data` directory so they open in the Canvas review panel (falling back to the built-in diagram stage panel when Canvas is not active).
- **Tool lens**: Aggregates recent conversation tool calls into executive summary pills (file reads, modified file counts with line additions and deletions, test runs with pass or failure status, searches, shell commands, subagents, network fetches, and MCP calls), highlights slow (`>= 5s`) and failed calls, and expands per-call raw input, output, and error details.

## Setup

Requires Paseo 0.21.3 or newer with plugins enabled on the target daemon host. Git must be available on `PATH` on the daemon host to inspect working-tree and staged Git diffs; non-Git workspaces automatically fall back to conversation turn diffs. No external accounts, tokens, or plugin settings are required.

## Capabilities and limits

- Reads the active workspace's Git diff (`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, bounded timeout and output buffer) and the active agent's timeline entries on the selected Paseo host.
- Makes zero external network or CDN requests. SVG previews strip scripts, foreign objects, external URLs, SMIL link/event animations, and inline event attributes before mounting inside `HtmlFrame`.
- When exporting a diagram to Canvas, files are written only under the daemon-private `${PASEO_HOME:-~/.paseo}/canvas-data/` directory with symlink checks and never modify project Git repositories.
- Clients without `HtmlFrame` support automatically degrade to native React Native structured summaries and selectable source views without rendering unsandboxed HTML.
