# Canvas

This package is the retired same-slot placeholder for an existing Canvas installation. Canvas now lives inside the [Folio](../folio/OVERVIEW.md) plugin. The `canvas` package keeps the same plugin ID, directory, and Paseo requirement range so an old disabled or upgraded slot still resolves and can be updated in place without deleting its saved settings.

## Capabilities

None at runtime. The server entry is intentionally a literal zero-contribution package:

- no settings schema registration, no canvas writer, no storage directory writes, no startup or cleanup writes;
- no `canvas_*` tools, no `agent.open.before` / close / archive hooks, no RPC handlers or subscriptions;
- no timeline renderers or transformers, workspace panels, composer attachment sources, Command Center items, slash commands, settings screen, or UI;
- no filesystem reads or writes, no network requests, no environment reads, and no plugin-slot toggling.

It does not read the `canvas` settings scope or export a handoff snapshot. Settings migration is an explicit install-time local command shipped with Folio (`plugins/folio/scripts/migrate-canvas-settings.mjs`), run by the deployment agent on the target daemon host. It never runs from this package, and this package does not need to be enabled, replaced, or reloaded to complete migration.

## Upgrade and rollback

- **Migration:** keep the `canvas` slot and its saved `canvas` settings in place. Never remove it; removal deletes saved settings. The deployment agent records the actual old runtime IDs, aliases, sources, revisions, pre-disable enabled/required state, and equivalent root; backs up exact artifacts and an authorized rollback channel; stops old Canvas and then old Folio and confirms exit and settled writes; then runs the Folio migration script. On a machine that previously had no Folio slot, migrate and verify the settings file before installing/enabling Folio. Do not use `update --all` as the upgrade entry.
- **Retirement:** after migration, update or leave this slot disabled. Updating this directory in place removes old writer code; it remains a zero-contribution placeholder for the old plugin ID. It does not own any user setting for new installs.
- **Rollback:** stop the new Folio first and confirm it exited and settled writes before restoring any old writer. Restore the recorded package source/revision and old settings schema; for the writable legacy combination use pre-merge Folio (`a14e7194…`, which has no Canvas writer) before restoring writable old Canvas (`9142b0d1…`). Keep old `canvas.json` in place and never run old and new Canvas writers at the same time. Use Folio's `rollback-trial` or `rollback-old-writable` command as appropriate.

The full procedure, protected-file rules, migration fields, and both rollback branches are documented in [Canvas storage, migration, and rollback](../../docs/operations.md#canvas-storage-migration-and-rollback).

## Data access and limits

This package does not read or write any plugin settings, Canvas cards, versions, assets, annotations, user repositories, host configuration files, or remote services. Its manifest range stays `>=0.21.3`; it declares no Paseo compatibility newer than the old slot it preserves. Existing old `pluginId: "canvas"` timeline rows remain readable by Folio's review lookup; they are not migrated or rewritten by this package.
