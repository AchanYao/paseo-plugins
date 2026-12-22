# Studio Review (`plugins/studio-review`)

Native cross-platform media & creative deliverable review workbench for Paseo.

## Capabilities

- **Sidebar Screen (`Studio`)**: Browse local staged drops (`~/Public/drop` by default) and content-factory kits (`~/paseo-scratch/content-factory/kits` by default) with live readiness badges (`MP4`, `16:9`, `3:4`, `PUBLISH.md`, `SHA256`), source/readiness filters, and instant search.
- **Bundle Inspector**: View file manifests with sizes, `timeline.json` act durations and voice/LUFS metadata, bounded `PUBLISH.md` excerpts, optional bounded SHA256 verification, and safe `http://`/`https://` preview URLs under `dropBaseUrl`.
- **Feedback & Composer Attachment**: Toggle quick review tags, pin timecodes from timeline acts, and attach structured feedback (or a Canvas v2 multimodal review request) directly to the focused Paseo agent composer—plus a built-in composer attachment source (`studio-deliverables`).
- **Agent Tools**:
  - `studio_list_deliverables`: List staged deliverables with readiness badges and preview URLs.
  - `studio_build_review_card`: Build a self-contained, HTML-escaped Canvas v2 multimodal review card (timecode pinning, A/B comparison, quick review tags, `PUBLISH.md` excerpt, and file manifest) ready to pass into `canvas_create`.

## Security & Portability

- Strict path and symlink confinement via `fs.realpathSync` inside configured `dropRoot` and `kitsRoot` (rejects `..`, NUL/control characters, leading `-`, and symlinks escaping roots).
- Zero shell execution (`fs/promises` + Node `crypto` only), bounded text reads (`<= 64 KiB`), and bounded on-demand SHA256 hashing (`<= 128 MiB`).
- Strict HTML/script escaping and `http://`/`https://` URL filtering when building Canvas review cards.
- Portable `~` defaults resolved via `os.homedir()`, validated settings with Reset to Defaults, and automatic scan-cache invalidation on `settings.subscribe(...)`.
- 100% React Native cross-platform client (`client/` and `index.client.tsx` contain zero DOM/HTML primitives).

## Development

```bash
cd plugins/studio-review
npm ci
npm run typecheck
npm test
```
