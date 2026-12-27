# Studio Review (`plugins/studio-review`)

Native cross-platform media & creative deliverable review workbench for Paseo.

## Setup

Requires Paseo 0.21.3 or newer with plugins enabled on the target daemon host. No external accounts, API tokens, or third-party CLIs are required. Configure `dropRoot` and `kitsRoot` using absolute POSIX paths (`/...`) or home-relative paths (`~/...`). Preview links for `drop` bundles point at `dropBaseUrl` and require a separate HTTP(S) static file server reachable from the client—this plugin does not host or serve files itself.

## Capabilities

- **Sidebar Screen (`Studio`)**: Browse local staged drops (`~/Public/drop` by default) and content-factory kits (`~/paseo-scratch/content-factory/kits` by default) with live readiness badges (`MP4`, `16:9`, `3:4`, `PUBLISH.md`, `SHA256`), source/readiness filters, and instant search. Also reachable from the Command Center via **Open Studio Review**.
- **Bundle Inspector**: View file manifests with sizes, `timeline.json` act durations and voice/LUFS metadata, bounded `PUBLISH.md` excerpts, optional bounded SHA256 verification, and safe `http://`/`https://` preview URLs (`drop` bundles build URLs under `dropBaseUrl`; `kits` bundles may surface a `http://`/`https://` preview URL parsed from `PUBLISH.md`, which can have a different origin from `dropBaseUrl`).
- **Feedback & Composer Attachment**: Toggle quick review tags, pin timecodes from timeline acts, and attach structured feedback (or a Canvas v2 multimodal review request) directly to the focused Paseo agent composer—plus a built-in composer attachment source (`studio-deliverables`).
- **Agent Tools**:
  - `studio_list_deliverables`: List staged deliverables with readiness badges and preview URLs.
  - `studio_build_review_card`: Build a self-contained HTML Canvas v2 multimodal review card (HTML-escaped text and `http://`/`https://`-filtered URLs for timecode pinning, A/B comparison, quick review tags, `PUBLISH.md` excerpt, and file manifest) ready to pass into `canvas_create`. The card packages HTML only—media files are not embedded.

## Settings

The **Studio Review** settings screen exposes five host-scoped settings (with validation, **Reset to Defaults**, and automatic scan-cache invalidation on change via `settings.subscribe`):

- **`dropRoot`** (string, default `~/Public/drop`): Read-only root directory for staged media drops. Use a dedicated POSIX absolute (`/...`) or `~/...` subdirectory with forward slashes. Dot and parent segments, control characters, and segments beginning with `-` are rejected. Drop discovery includes one nested level; kit discovery is top-level.
- **`kitsRoot`** (string, default `~/paseo-scratch/content-factory/kits`): Read-only root directory for content-factory kits (same path validation rules).
- **`dropBaseUrl`** (string, default `http://localhost`): Preview base URL for `drop` bundles (`http://` or `https://` only; embedded credentials, query strings, hash fragments, and control chars are rejected). Does not constrain `PUBLISH.md` preview URLs on `kits` bundles.
- **`maxBundles`** (integer `1`–`200`, default `40`): Maximum number of deliverable bundles returned after merging and sorting results from both roots.
- **`enableAgentTools`** (boolean, default `true`): Controls whether eligible interactive conversations receive `studio_list_deliverables` and `studio_build_review_card`.

## Security, Data Access & Limits

- **Data sent to clients and Agents**: Files are read locally on the daemon host, while preview URLs, file manifests, `timeline.json` summaries, and `PUBLISH.md` excerpts are returned to the Paseo client UI. When `enableAgentTools` is enabled and an Agent invokes `studio_list_deliverables` or `studio_build_review_card`, those preview links, manifests, excerpts, and generated Canvas HTML are returned in the tool result to the Agent and its configured model provider.
- **Agent tool injection boundary (`agent.open.before`)**: Tools and their prompt are injected only when `enableAgentTools` is `true`, `purpose === "interactive"`, `background` is `false`, `capabilities.tools !== false`, and none of the Folio workflow-stage labels (`folio.task_id`, `folio.run_id`, `folio.stage_id`, `folio.spawn_nonce`) are non-empty. Tools listed in `capabilities.disabledTools` are filtered out, and the system prompt is omitted when `capabilities.appendSystemPrompt === false`. The abort signal is checked before reading settings, and injection fails closed if plugin settings are unreadable or throw.
- **Path-boundary checks (not an OS sandbox)**: All filesystem reads are read-only and verify resolved targets stay within configured `dropRoot` and `kitsRoot` via `fs.realpathSync` and `O_NOFOLLOW` text/file opens (rejecting `..`, NUL/control characters, leading `-`, and symlinks escaping roots), rather than running inside an OS-level filesystem sandbox.
- **Zero shell execution & bounded reads**: Uses `fs/promises` + Node `crypto` only, with a 5 s scan cache TTL. Per root, directory discovery inspects up to 200 top-level subdirectories / collects up to 200 bundle candidates (merged and sorted results across both roots are then truncated to `maxBundles`); per bundle, up to 200 file entries are collected. Text reads are capped at `<= 64 KiB`, and on-demand SHA256 hashing is capped at `<= 128 MiB` per file and up to 24 files per inspect.
- **Escaping & portability**: Strict HTML/script escaping and `http://`/`https://` URL filtering when building Canvas review cards; portable `~` defaults resolved via `os.homedir()`; 100% React Native cross-platform client (`client/` and `index.client.tsx` contain zero DOM/HTML primitives).

Requires Paseo 0.21.3 or newer.
