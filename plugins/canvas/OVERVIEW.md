This package is the upgrade transition slot for merging Canvas into the Folio plugin. It keeps the plugin id `canvas` and the saved `canvas` settings scope so an in-place replacement of an older Canvas installation can export the three legacy settings without running a second Canvas implementation.

## Capabilities

- **Zero canvas writer**: it registers no canvas storage writer, no `canvas_*` agent tools, no `agent.open.before` / close / archive hooks, no RPC handlers or subscriptions, no timeline renderers/transformers, no workspace review panel, no attachment sources, no Command Center items, no slash commands, and no settings screen.
- **Own settings scope only**: it registers `canvas` settings (`enableAgentTools`, `allowFolioStageAgents`, `storageDir`) through the public plugin SDK and reads their exact revision with `settings.read()`. It never reads other plugins' settings, host configuration files, or user workspaces.
- **Root-private handoff snapshot**: on startup, on `settings.subscribe` changes, and in async cleanup it writes `${PASEO_HOME:-~/.paseo}/canvas-data/.migration/legacy-canvas-handoff.v1.json` (`0o600`, atomic replace, `<= 16 KiB`, no symlinks). The snapshot sets `writerDisabled: true`, preserves explicit `false` switches, validates the custom storage directory as an absolute non-root non-traversal path, records the exact settings revision, and acknowledges the current Folio takeover challenge nonce from `canvas-takeover.challenge.v1.json` when present. When settings are unreadable/invalid or the directory is invalid it writes `status: "invalid"` with null values (fail closed).
- **No migration writes**: it does not move, delete, or rewrite `canvas-data`, card formats, versions, assets, or annotations, and it does not change host configuration or uninstall anything.

## Upgrade / rollback

- Upgrade: replace the old Canvas directory in its existing slot with this transition package (or update the managed Git/npm install), reload/enable it through the host, confirm `paseo plugin ls canvas` reports the transition source and `running`, then let Folio verify the fresh handoff snapshot and explicitly confirm takeover.
- Reverse order: installing Folio before replacing old Canvas keeps Canvas isolated because the legacy writer is still present. Disabling an old slot is not proof of replacement; the slot must actually run this support package (or Folio requires an operator check).
- Rollback: stop/disable the merged Folio Canvas writer first, then restore the supported old Canvas version in this slot. Settings and canvas data stay in place; nothing was uninstalled or converted.

Requires Paseo 0.21.3 or newer.
