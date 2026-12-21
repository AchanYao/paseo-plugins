Sends multi-channel agent lifecycle notifications from Paseo through Bark push, macOS Notification Center, and custom HTTP(S) webhooks, with anti-spam guardrails and an in-memory delivery log.

## Capabilities

The daemon component observes Paseo agent lifecycle hooks (`agent.permission.before`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, and `agent.archive.after`) even when no Paseo app window is focused:

- Permission requested (`agent.permission.before`): sends a high-priority notification immediately (with `level: "timeSensitive"` on Bark) when an agent awaits tool approval, plan review, mode switching, or user answers.
- Agent finished (`agent.turn.after` with `outcome.kind === "completed"`): sends a normal-priority notification once a turn finishes, filtered by a configurable minimum turn duration (default 5 seconds) so quick 2-second turns do not spam. User-canceled turns are ignored.
- Agent error (`agent.turn.after` with `outcome.kind === "failed"`): sends a high-priority alert immediately without minimum-duration filtering, scrubbing any URLs or configured secrets from the error text first.

Three delivery channels can be enabled independently or together:

- Bark push: sends a JSON `POST` request (`title`, `body`, `group`, `sound`, `level`) to `https://api.day.app/<key>` or a self-hosted `http(s)://` Bark server.
- macOS Notification Center: invokes `osascript` via `execFile` with an explicit `--` argument terminator so notification titles and bodies are passed strictly as argv items without shell or AppleScript interpolation.
- Custom webhook: sends a JSON `POST` payload to a validated `http(s)://` URL with a 5-second timeout, `redirect: "manual"`, cloud-metadata host blocking, and redacted HTTP status reporting.

## Settings and guardrails

The **Bark 与多通道通知** settings tab under **Settings → Plugins** (also reachable from the Command Center via **打开 Bark 与多通道通知设置**) configures:

- Channel switches, Bark server base URL, masked Bark device key (accepts either a bare key or a pasted `https://api.day.app/<key>` or self-hosted `http(s)://.../<key>` URL, automatically splitting out the server URL and masking the key), Bark group and sound, and a masked custom webhook URL.
- Event toggles for permission requests, completed turns, failed turns, and an optional toggle to include background and child subagent events (off by default).
- Minimum turn duration seconds (default 5s) and per-`(agentId, eventType)` cooldown deduplication seconds (default 15s).
- Quiet hours (`HH:MM` start and end in daemon local time, supporting midnight wraparound such as `23:00` to `08:00`) with an optional override allowing high-priority permission alerts during quiet hours.
- A **发送测试推送** action that validates and saves pending edits and dispatches a test push across all enabled channels, alongside a live **最近投递记录** viewer showing the last 50 delivery attempts (redacted target, status, latency in milliseconds, and redacted failure reason).

## Data access and limits

Bark device keys and webhook URLs are stored in Paseo's host-scoped plugin settings on the daemon host. Masked fields do not echo stored keys back into input values, and changing the Bark server URL without entering a new Bark key clears the previous key automatically. Outbound Bark payloads send `title`, `body`, `group`, `level`, and optional `sound`; outbound custom webhook payloads include `title`, `body`, `text`, `eventType`, `priority`, `timestamp`, and agent `id`, `title`, `provider`, and `workspaceId`, while omitting local filesystem `cwd` paths. Upstream HTTP error bodies and `Location` redirect targets are never echoed in logs or UI messages.

macOS Notification Center delivery requires a macOS (`darwin`) daemon host; on Linux or Windows hosts, Bark and custom webhook channels remain available. Delivery logs and cooldown state live in daemon memory (capped at 50 log entries) and reset when the plugin or daemon restarts.

Requires Paseo 0.21.3 or newer.
