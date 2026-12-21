# Chat Card (`plugins/chat-card`)

Native Paseo plugin integrating the vendored `chat-card` engine to turn any Paseo Agent conversation into crisp shareable PNG images and copy them directly to the macOS system clipboard with 1 click.

## Features

- **Agent Panel (`聊天长图`)**: Available on any Agent conversation (plus Command Center action **生成聊天长图** and `/chat-card` slash command).
- **Turn Selection**: Auto-loads user and assistant text turns (skipping tool calls, reasoning, and system noise) with quick range selectors (`全部` / `近 6 轮` / `近 12 轮`) and individual message checkboxes.
- **Themes, Layouts & Retina Scale**: Switch between `微信经典` (`wechat`), `纸感编辑` (`editorial`), and `深墨极简` (`ink`); `手机长图` (`phone`) or `电脑宽屏` (`pc`); `2×` or `3×` scale; customizable contact name, auto-matched preset model avatar, and optional footer caption.
- **Inline Preview & 1-Click Clipboard Copy**: Preview each paginated PNG directly inside Paseo with a page switcher (`第 1 / N 页`), copy the PNG directly into the macOS clipboard (`⌘V` ready in WeChat, X, Xiaohongshu, Telegram), or copy the cached file path as a cross-platform fallback.
- **Settings Screen**: Configure default theme, layout, scale, footer, and optional Playwright / Chromium overrides, with validation and Reset to Defaults.

## Development

```bash
cd plugins/chat-card
npm install
npm run typecheck
npm test
```
