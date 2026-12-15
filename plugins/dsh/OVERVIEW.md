Adds DSH to Paseo as its own provider. DSH is the DeepSeek harness with a headless `acp` profile: Paseo starts the CLI on the daemon host and speaks the Agent Client Protocol with it over standard input and output, so sessions, prompts, tool calls, and approvals work the same way as Paseo's built-in providers.

A DSH session streams replies and reasoning, shows tool calls as readable rows, switches model and reasoning effort, stops a running turn, and continues the conversation after a stop. The session list from DSH reappears in Paseo, and reopening a session replays its history. DSH's three permission presets are offered as modes: `full` runs unattended, `write` asks before file changes and commands, and `ask` asks for every tool call, including calls made by delegated subagents. Paseo MCP servers and its appended system prompt are passed to DSH, and DSH's session token counts are shown as usage.

## Setup

The provider needs a DSH build that supports the `acp` profile with `session/load`, the `full`/`write`/`ask` presets, `_meta.appendSystemPrompt`, and prompt usage. By default Paseo runs `dsh --profile acp` from `PATH` on the daemon host. When DSH is not installed there, the provider is listed as unavailable with the missing command, and other providers are unaffected.

Each host configures DSH in Paseo's provider settings. `agents.providers.dsh.command` is the argv Paseo runs on that host and `agents.providers.dsh.env` is the environment DSH starts with:

```json
{
  "agents": {
    "providers": {
      "dsh": {
        "command": [
          "node",
          "--import",
          "tsx/esm",
          "<path-to-deepseek-harness>/apps/cli/src/bin.ts",
          "--profile",
          "acp"
        ],
        "env": { "DSH_HOME": "<path-to-dsh-home>" }
      }
    }
  }
}
```

The default command is `dsh --profile acp` from `PATH`; setting `command` replaces it for that host, which is what a source checkout needs. `DSH_HOME` selects the isolated DSH home that holds sessions, caches, and profiles. Model credentials belong in that home or in the `env` map; the plugin never reads, stores, or logs their values.

The provider settings page shows the command Paseo resolved, the DSH home in effect, the profile argument, and whether `DEEPSEEK_API_KEY` is set in the daemon environment. When the launch runs the `dsh` binary, the page also reports its version; a source launcher reports as installed without a version.

## Limits

The plugin is a thin ACP adapter and adds no interface of its own. DSH does not support additional workspace directories, SSE MCP servers, session deletion, or forking, so neither does the provider. Approval choices are one-time allow or reject, and stopping a turn cancels any approval that is still open. DSH's "provider default" reasoning level is shown as `Provider default` because Paseo requires a non-empty choice id. Session usage is reported as DSH sends it: a running total for the session, not a per-turn sum.

The plugin runs on the daemon host next to DSH, on macOS, Linux, and Windows, and requires Paseo 0.19.1 or newer.