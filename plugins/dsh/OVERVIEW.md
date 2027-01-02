Adds DSH to Paseo as its own provider. DSH is the DeepSeek harness with a headless `acp` profile: Paseo starts the CLI on the daemon host and speaks the Agent Client Protocol with it over standard input and output, so sessions, prompts, tool calls, and approvals work the same way as Paseo's built-in providers.

New and reopened sessions request live replies and any reasoning the model provides, with no extra setting. Older DSH builds that ignore the request still deliver completed output. When the configured DSH build advertises v1 mid-turn steer (`_dsh/session/steer`) during ACP `initialize` and Paseo offers `prompt.steer`, the provider automatically negotiates `prompt.steer` for the connection and each supporting session and enables `_meta.promptSteer` on session activation. Mid-turn steer messages (including external subagent completion notices) are injected directly into the active turn and, when requested, deny pending approvals before confirming the steer. On older DSH builds, unsupported inputs, or steer failures, the provider leaves `prompt.steer` disabled or reports the steer as failed so Paseo falls back to queued delivery. DSH sessions show tool calls as readable rows, let users switch models and reasoning effort, and accept follow-up prompts after a stop. The session list from DSH reappears in Paseo, and reopening a session replays its history. DSH's three permission presets are offered as modes: `full` runs unattended, `write` asks before file changes and commands, and `ask` asks for every tool call, including calls made by delegated subagents. Paseo MCP servers and its appended system prompt are passed to DSH, and DSH's session token counts are shown as usage.

## Setup

The provider needs a DSH build that supports the `acp` profile with `session/load`, the `full`/`write`/`ask` presets, `_meta.appendSystemPrompt`, and prompt usage. Mid-turn steering (`prompt.steer`) requires a DSH build that advertises v1 `_dsh/session/steer` in `agentCapabilities._meta.dsh.steer` during ACP `initialize`; older builds continue to run with queued follow-up delivery and no extra configuration. By default Paseo runs `dsh --profile acp` from `PATH` on the daemon host. If the command cannot be resolved, installation diagnostics report DSH as not installed; other providers are unaffected.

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

`DSH_HOME` selects the DSH home that holds sessions, caches, and profiles. DSH handles model requests and credentials using its own configuration or launch environment. The adapter does not read DSH's credential files or store or log credential values.

Provider diagnostics report the DSH home, profile, and only whether `DEEPSEEK_API_KEY` is present in the resolved launch environment. A successful binary version probe adds the version; a source launcher can report installed without a version.

## Limits

The plugin is a thin ACP adapter and adds no interface, setting, or credential storage of its own. DSH does not support additional workspace directories, SSE MCP servers, session deletion, or forking, so neither does the provider. Mid-turn steer does not run slash commands or implicitly start a turn when idle, canceling, closing, or failed. Approval choices are one-time allow or reject, and stopping a turn cancels any approval that is still open. DSH's "provider default" reasoning level is shown as `Provider default` because Paseo requires a non-empty choice id. Session usage is reported as DSH sends it: a running total for the session, not a per-turn sum.

This server-only plugin requires a Paseo 0.19.1 or newer daemon on a platform where the configured DSH build can run. There is no plugin client version requirement or separate plugin storage.