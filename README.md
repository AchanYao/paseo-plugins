# paseo-plugins

Trusted extensions for Paseo, maintained outside the products they connect to. Each plugin is installed on a Paseo daemon. Client features appear in the Paseo app connected to that host; server features run on the daemon machine.

## Choose a plugin

Follow a plugin name for its entry points, setup, data access, and limits. The install column supplies the Git source for the steps below. Minimums are the manifest declarations, not a record of the oldest version tested; no row asserts production readiness or Mac/Windows parity. For plugins with a client entry, both the daemon and app must meet the listed requirement; `dsh` has only a server entry.

Canvas is built into the merged [Folio](plugins/folio/OVERVIEW.md) plugin as a local capability. The separate [canvas](plugins/canvas/OVERVIEW.md) package is not a normal installation target: it is a retired, zero-contribution same-slot placeholder for an existing Canvas installation. Do not remove the `canvas` plugin to switch to Folio; removal deletes its saved settings. A new setup installs only Folio. An existing Canvas installation keeps its `canvas` slot and settings in place and uses the deployment agent's explicit local settings migration before upgrading Folio; there is no takeover page or confirmation flow. See [Canvas storage, migration, and rollback](docs/operations.md#canvas-storage-migration-and-rollback).

### Draft, review, and share

| Plugin overview | Choose it when you want to… | Min Paseo | Git source |
| --- | --- | --- | --- |
| [canvas](plugins/canvas/OVERVIEW.md) | Retired same-slot placeholder for an existing Canvas installation (contributes nothing) | `>=0.21.3` | `git:AchanYao/paseo-plugins:plugins/canvas` |
| [folio](plugins/folio/OVERVIEW.md) | Track formal tasks and review briefs, and work with built-in local Canvas drafts, handoff, and safe previews | `>=0.22.1` | `git:AchanYao/paseo-plugins:plugins/folio` |
| [visual-lens](plugins/visual-lens/OVERVIEW.md) | Inspect code diffs, diagrams, and tool calls from a coding session | `>=0.21.3` | `git:AchanYao/paseo-plugins:plugins/visual-lens` |
| [studio-review](plugins/studio-review/OVERVIEW.md) | Inspect local media bundles and attach material for review | `>=0.21.3` | `git:AchanYao/paseo-plugins:plugins/studio-review` |
| [chat-card](plugins/chat-card/OVERVIEW.md) | Convert selected conversation turns into PNGs for sharing | `>=0.21.3` | `git:AchanYao/paseo-plugins:plugins/chat-card` |

### Work in a conversation

| Plugin overview | Choose it when you want to… | Min Paseo | Git source |
| --- | --- | --- | --- |
| [side-chat](plugins/side-chat/OVERVIEW.md) | Ask questions off-thread and bring only a chosen takeaway back | `>=0.21.3` | `git:AchanYao/paseo-plugins:plugins/side-chat` |
| [prompt-roles](plugins/prompt-roles/OVERVIEW.md) | Reuse prompt templates and apply a role to a session | `>=0.22.1` | `git:AchanYao/paseo-plugins:plugins/prompt-roles` |

### Find and monitor sessions

| Plugin overview | Choose it when you want to… | Min Paseo | Git source |
| --- | --- | --- | --- |
| [search-workbench](plugins/search-workbench/OVERVIEW.md) | Filter agents and workspaces, including archived results | `>=0.22.1` | `git:AchanYao/paseo-plugins:plugins/search-workbench` |
| [chief-of-staff](plugins/chief-of-staff/OVERVIEW.md) | Triage fleet attention and peek into subagents | `>=0.22.1` | `git:AchanYao/paseo-plugins:plugins/chief-of-staff` |
| [bark-notify](plugins/bark-notify/OVERVIEW.md) | Receive agent lifecycle alerts through Bark, macOS, or webhooks | `>=0.21.3` | `git:AchanYao/paseo-plugins:plugins/bark-notify` |

### Add an agent provider

| Plugin overview | Choose it when you want to… | Min Paseo | Git source |
| --- | --- | --- | --- |
| [dsh](plugins/dsh/OVERVIEW.md) | Run the DSH headless ACP profile as a Paseo provider | `>=0.19.1` | `git:AchanYao/paseo-plugins:plugins/dsh` |

## Install from Git

1. Select the daemon that should run the plugin. Check its Paseo version, the connected app version if applicable, and any dependencies in the overview. For remote CLI commands, add `--host <host>` to the plugin subcommand and use the same host throughout.
2. In **Settings → Plugins** on that host, check **Enable plugins**. Plugins are trusted and unsandboxed: backend code can access daemon files, processes, credentials, and network services; client code runs inside the app. Enable or install only after reviewing and trusting the source and its dependencies.
3. Paste the Git source into **Plugin source** or install it from the CLI, for example:

   ```sh
   paseo plugin install git:AchanYao/paseo-plugins:plugins/side-chat
   paseo plugin ls side-chat
   ```

4. Check that the selected host reports `running` with no error and the expected source and revision. Open the feature named in the overview—for Side Chat, open an agent's **副聊 Side Chat** panel. `running` confirms loading, not that optional integrations are configured.

For an existing Canvas installation, keep the prior `canvas` slot and both settings stores in place; never remove the slot. The deployment agent records the old runtime/source/revision/state and rollback channel, stops old Canvas and old Folio and confirms exit and settled writes, runs Folio's local migration script, then installs or updates Folio explicitly. On a machine that previously had no Folio slot, migrate and verify the settings file before installing Folio. Do not use `update --all` as the upgrade entry. The [operations reference](docs/operations.md#canvas-storage-migration-and-rollback) covers the command, protected settings and path rules, required-state restoration, and both rollback branches.

## Upgrade a Git installation

```sh
paseo plugin update side-chat --check
paseo plugin update side-chat
paseo plugin ls side-chat
```

Review the proposed revision and confirm the update only if intended. A normal Git update targets the remote's default HEAD, not the branch, tag, or commit selected at install time. Use `--ref <ref>` on install to select the initial revision; on update it applies that exact target **without a prompt**, so use it only after explicit approval. Verify the resulting revision, `running` status, and the feature itself. Local directory sources are reloaded, not upgraded this way. Never uninstall an existing Canvas slot to update it; replace or update that slot in place so its settings survive.

## Develop from a local directory

Use a task worktree you own, on the daemon machine. Do not edit the daemon's managed Git installation. Open that plugin directory; there is no root `package.json`.

```sh
cd /absolute/path/to/worktree/plugins/side-chat
npm ci
npm run typecheck
npm test
paseo plugin ls side-chat
```

If the ID is not already installed and local loading is authorized, install the worktree path. If an existing directory installation already points to this worktree, skip installation and reload it after changes. If the ID points elsewhere, leave it alone; use static verification or an authorized test daemon instead. Do not remove an installed ID to free it: removal also deletes its saved settings.

```sh
paseo plugin install /absolute/path/to/worktree/plugins/side-chat
# After changing the source and rerunning the checks:
paseo plugin reload side-chat
paseo plugin ls side-chat
```

Check for `running`, the expected directory source, and the intended change in the app. Plugin reload does not require restarting the daemon. See [Add a plugin](AGENTS.md#add-a-plugin) for development and release rules.

## Troubleshoot

If the feature is missing, check the selected host, global and per-plugin switches, manifest version requirements, and the entry point in the overview. If load or reload fails, read the error in `paseo plugin ls <id>` and the daemon-side logs:

```sh
paseo plugin logs side-chat
```

Use **Settings → Plugins → Logs** for the same output in the app. Fix the cause before reloading; a failed reload does not restore the old plugin. Redact credentials and private data before sharing any output. Continue with the [operations reference](docs/operations.md) for settings, data locations, and plugin-specific recovery.

## Documentation

- [Plugin map](docs/plugin-map.md) — boundaries and when to combine plugins.
- [Operations reference](docs/operations.md) — settings, storage, external dependencies, and recovery.
- [Contributor guide](AGENTS.md) — repository layout, safety, verification, and release.
- [Paseo plugin API](https://paseo.sh/docs/reference/plugins) and [publishing guide](https://paseo.sh/docs/plugins/publishing) — upstream contracts.
