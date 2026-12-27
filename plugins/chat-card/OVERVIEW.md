# Chat Card (`plugins/chat-card`)

Renders selected turns from a Paseo conversation into PNG pages with an inline preview.

## Setup

Requires Paseo 0.21.3 or newer with plugins enabled on the target daemon host. No external accounts or API tokens are required.

The plugin does **not** bundle Playwright or Chromium, and a launchable local Chromium/Chrome browser is required at render time:

1. **Playwright (`playwright` or `playwright-core`)**: searches the configured module path, then `PLAYWRIGHT_NODE_PATH`, `PLAYWRIGHT_MODULE`, `NODE_PATH`, and standard/local module locations. If launch fails without an explicit executable, it can retry through Playwright with a discovered binary. It does not switch to standalone CDP after a Playwright launch failure.
2. **Standalone browser via CDP**: used only when no Playwright module is discovered. Searches the configured browser path, `CHROMIUM_EXECUTABLE_PATH`, `WEB_BROWSE_CHROME`, `CHROME_PATH`, Playwright's browser cache, and known macOS/Linux browser locations. Windows has no built-in system browser search path; configure the runtime on that daemon. The browser launches headless with a loopback debugging connection and no shell.

If neither Playwright nor a local Chromium/Chrome binary is discovered on the daemon host, rendering fails with a clear Chinese error directing you to configure either path in plugin settings.

## Features

- **Agent Panel (`聊天长图`)**: Available on any Agent conversation (plus Command Center action **生成聊天长图** and `/chat-card` slash command).
- **Turn Selection**: Auto-loads user and assistant text turns (skipping tool calls, reasoning, and system noise) with quick range selectors (`全部` / `近 6 轮` / `近 12 轮`) and individual message checkboxes.
- **Themes, Layouts & Retina Scale**: Switch between `微信经典` (`wechat`), `纸感编辑` (`editorial`), and `深墨极简` (`ink`); `手机长图` (`phone`) or `电脑宽屏` (`pc`); `2×` or `3×` scale; customizable contact name, auto-matched preset model avatar, and optional footer caption.
- **Inline preview**: Inspect each PNG page with a page switcher (`第 1 / N 页`) and size information. Use image actions if the Paseo client offers them; the plugin adds no dedicated copy or save button.

## Settings

The **聊天长图** settings screen stores six host-scoped settings (with validation and **恢复默认设置**):

- **`defaultTheme`** (`"wechat"` | `"editorial"` | `"ink"`, default `"wechat"`): Default card theme when opening the panel.
- **`defaultLayout`** (`"phone"` | `"pc"`, default `"phone"`): Default card layout (phone long image or desktop widescreen).
- **`defaultScale`** (`2` | `3`, default `2`): Default Retina device scale factor.
- **`defaultFooter`** (string, default `""`): Optional footer caption (up to 120 characters, no NUL or newlines).
- **`playwrightNodePath`** (string, default `""`): Optional absolute or home-relative host path (max 500 characters, no `..` traversal, NUL or newlines) tried before other Playwright discovery paths.
- **`chromiumExecutablePath`** (string, default `""`): Optional absolute host path (same validation rules) overriding Chromium/Chrome discovery.

## Data Access & Limits

- **Timeline access & RPC output**: Reads only the selected agent's projected timeline (`user_message` and `assistant_message` text, plus image count placeholders such as `[图片]` / `[图片 ×N]` for user messages) and basic metadata (`title`, `provider`, `model`). Reasoning, tool calls, todos, errors, notifications, compaction entries, plugin items, and `<system...` messages are skipped. Message text is **not** redacted, and rendered results return both PNG data URLs and daemon-host file paths (`filePath`) to the Paseo client.
- **Temporary cache and cleanup**: Rendered PNGs are saved inside `os.tmpdir()/paseo-chat-card` with symlink checks. Pruning to the latest **30** images and removing temporary CDP data (`os.tmpdir()/paseo-chat-card-cdp-*`) are best-effort. The temporary HTML and PNGs can contain unredacted conversation text.
- **Offline rendering config & repo writes**: Both Playwright and CDP rendering pass `offline: true` (Playwright) or offline network emulation (CDP) as page-level rendering settings—not an OS/process sandbox. Preset avatars are embedded data URLs. The plugin never writes into project Git repositories or worktrees and stores no secrets.
- **Bounds & timeouts**: Up to **300** messages per render (fetched across at most **20** timeline pages per attempt; timeline epoch changes trigger a retry), **40,000** characters per message, **80** characters for contact names, **120** characters for footers, and **30 s** default **per-operation** timeouts (not a single end-to-end render cap).

Requires Paseo 0.21.3 or newer.
