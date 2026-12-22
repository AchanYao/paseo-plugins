# Chat Card (`plugins/chat-card`)

Native Paseo plugin integrating the vendored `chat-card` engine to turn any Paseo Agent conversation into crisp shareable PNG images with inline preview.

## Features

- **Agent Panel (`聊天长图`)**: Available on any Agent conversation (plus Command Center action **生成聊天长图** and `/chat-card` slash command).
- **Turn Selection**: Auto-loads user and assistant text turns (skipping tool calls, reasoning, and system noise) with quick range selectors (`全部` / `近 6 轮` / `近 12 轮`) and individual message checkboxes.
- **Themes, Layouts & Retina Scale**: Switch between `微信经典` (`wechat`), `纸感编辑` (`editorial`), and `深墨极简` (`ink`); `手机长图` (`phone`) or `电脑宽屏` (`pc`); `2×` or `3×` scale; customizable contact name, auto-matched preset model avatar, and optional footer caption.
- **Inline Preview**: Preview each paginated PNG directly inside Paseo with a page switcher (`第 1 / N 页`), dimensions/size metadata, and standard client-native image copy or save actions.
- **Settings Screen**: Configure default theme, layout, scale, footer, and optional Playwright / Chromium overrides, with validation and Reset to Defaults.

## Development

```bash
cd plugins/chat-card
npm install
npm run typecheck
npm test
```
