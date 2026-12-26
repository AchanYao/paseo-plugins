# Chat Card (`plugins/chat-card`)

Native Paseo plugin integrating the vendored `chat-card` engine to turn any Paseo Agent conversation into crisp shareable PNG images with inline preview.

## Setup

Requires Paseo 0.21.3 or newer with plugins enabled on the target daemon host. No external accounts or API tokens are required.

The plugin does **not** bundle Playwright or Chromium, and a launchable local Chromium/Chrome browser is required at render time:

1. **Playwright (`playwright` or `playwright-core`)**: checks the `playwrightNodePath` setting, `PLAYWRIGHT_NODE_PATH` / `PLAYWRIGHT_MODULE` env vars, `NODE_PATH`, standard resolution from `cwd` and the host entrypoint, and common global `node_modules` directories (`/opt/homebrew/lib/node_modules`, `/usr/local/lib/node_modules`, `~/.npm-global/lib/node_modules`, `~/.local/lib/node_modules`). Note that finding a Playwright module does **not** guarantee rendering succeeds—if Playwright is found but launching Chromium fails (for example, missing browser binary), the render errors out and does **not** fall back to the standalone CDP branch.
2. **Zero-Playwright Chromium/Chrome CDP fallback**: used only when no Playwright module is discovered. Searches the `chromiumExecutablePath` setting, `CHROMIUM_EXECUTABLE_PATH` / `WEB_BROWSE_CHROME` / `CHROME_PATH` env vars, Playwright's cached Chromium (`PLAYWRIGHT_BROWSERS_PATH`, `~/Library/Caches/ms-playwright`, `~/.cache/ms-playwright`), and system Chrome, Chromium, Brave, or Edge binaries. Launches `--headless=new` on `127.0.0.1` loopback with no shell execution.

If neither Playwright nor a local Chromium/Chrome binary is discovered on the daemon host, rendering fails with a clear Chinese error directing you to configure either path in plugin settings.

## Features

- **Agent Panel (`聊天长图`)**: Available on any Agent conversation (plus Command Center action **生成聊天长图** and `/chat-card` slash command).
- **Turn Selection**: Auto-loads user and assistant text turns (skipping tool calls, reasoning, and system noise) with quick range selectors (`全部` / `近 6 轮` / `近 12 轮`) and individual message checkboxes.
- **Themes, Layouts & Retina Scale**: Switch between `微信经典` (`wechat`), `纸感编辑` (`editorial`), and `深墨极简` (`ink`); `手机长图` (`phone`) or `电脑宽屏` (`pc`); `2×` or `3×` scale; customizable contact name, auto-matched preset model avatar, and optional footer caption.
- **Inline Preview**: Preview each paginated PNG directly inside Paseo with a page switcher (`第 1 / N 页`), dimensions/size metadata, and standard client-native image copy or save actions.

## Settings

The **聊天长图** settings screen stores six host-scoped settings (with validation and **恢复默认设置**):

- **`defaultTheme`** (`"wechat"` | `"editorial"` | `"ink"`, default `"wechat"`): Default card theme when opening the panel.
- **`defaultLayout`** (`"phone"` | `"pc"`, default `"phone"`): Default card layout (phone long image or desktop widescreen).
- **`defaultScale`** (`2` | `3`, default `2`): Default Retina device scale factor.
- **`defaultFooter`** (string, default `""`): Optional footer caption (up to 120 characters, no newlines or control characters).
- **`playwrightNodePath`** (string, default `""`): Optional absolute host path (`/…`, `~/…`, or Windows `C:\…`, max 500 characters, no `..` traversal or control chars/newlines) overriding Playwright discovery.
- **`chromiumExecutablePath`** (string, default `""`): Optional absolute host path (same validation rules) overriding Chromium/Chrome discovery.

## Data Access & Limits

- **Timeline access & RPC output**: Reads only the selected agent's projected timeline (`user_message` and `assistant_message` text, plus image count placeholders such as `[图片]` / `[图片 ×N]` for user messages) and basic metadata (`title`, `provider`, `model`). Reasoning, tool calls, todos, errors, notifications, compaction entries, plugin items, and `<system...` messages are skipped. Message text is **not** redacted, and rendered results return both PNG data URLs and daemon-host file paths (`filePath`) to the Paseo client.
- **Temporary cache & cleanup**: Rendered PNGs are saved inside `os.tmpdir()/paseo-chat-card` (creation requests mode `0o700`, though pre-existing directory permissions are not modified; new PNG files use mode `0o600`, symlink and `O_NOFOLLOW` checks, and PNG magic-header verification). Pruning to the latest **30** images and removing each CDP run's ephemeral profile directory (`os.tmpdir()/paseo-chat-card-cdp-*`) in `finally` are best-effort (cleanup errors are ignored).
- **Offline rendering config & repo writes**: Both Playwright and CDP rendering pass `offline: true` (Playwright) or offline network emulation (CDP) as page-level rendering settings—not an OS/process sandbox. Preset avatars are embedded data URLs. The plugin never writes into project Git repositories or worktrees and stores no secrets.
- **Bounds & timeouts**: Up to **300** messages per render (fetched across at most **20** timeline pages per attempt; timeline epoch changes trigger a retry), **40,000** characters per message, **80** characters for contact names, **120** characters for footers, and **30 s** default **per-operation** timeouts (not a single end-to-end render cap).

Requires Paseo 0.21.3 or newer.
