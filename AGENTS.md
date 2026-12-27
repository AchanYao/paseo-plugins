# Contributor guide

Applies to people and agents working in `paseo-plugins`. Read the [plugin map](docs/plugin-map.md) before changing a plugin's scope and the [operations reference](docs/operations.md) before touching settings or integrations. Treat the source, manifests, tests, and [Paseo plugin API](https://paseo.sh/docs/reference/plugins) as the basis for behavioral claims.

## Worktree and scope

- Work in a task-owned Git worktree from `origin/main`; fetch and record the exact baseline. Keep the shared checkout and daemon-managed installations unchanged. One writer per checkout; preserve unrelated edits.
- Keep each capability with its owner. Share stable data or an explicit integration across plugins, not internal state. A Canvas draft, a Folio decision, and a locally prepared review card are not interchangeable. Do not document planned features as shipped.
- A documentation-only change does not change versions, dependencies, settings, or runtime code. Verify the rendered navigation, source facts, and links without reinstalling plugins.

## Add a plugin

Create `plugins/<id>/` with `paseo-plugin.json`, `package.json`, the dependency lockfile, `tsconfig.json`, `OVERVIEW.md`, and at least one runtime entry. For example, a daemon-only provider like [`dsh`](plugins/dsh/OVERVIEW.md) has `index.server.ts` but no client entry. The [upstream scaffold](https://paseo.sh/docs/plugins) supports `--server-only`; it does not install dependencies or replace repository checks.

| Location | Responsibility |
| --- | --- |
| `paseo-plugin.json` | Stable lowercase ID, listing metadata, version requirements, and a `build` step only if managed installation actually needs one |
| `index.client.tsx`, `client/` | App registrations and UI. The entry imports app modules from `client/`; never import `server/` or Node APIs. |
| `index.server.ts`, `server/` | Daemon registrations, RPCs, settings, filesystem, network, and process logic. The entry imports daemon modules from `server/`; never import `client/` or React. |
| `shared/` | Runtime-neutral schemas, types, and plain values only; neither runtime's internals |
| `tests/` | Focused tests for observable behavior and regressions |

Use React Native primitives and `theme.colors`; handle compact layouts. Keep browser DOM APIs in `client/web.ts`, guarded by `Platform.OS === "web"` with a native fallback. Entries default-export registration functions and clean up owned timers, subscriptions, and other resources. Use the host SDK for host data and RPCs for plugin-specific daemon work; enforce caller permissions at the handler boundary.

Set `requirements.paseo` from the scaffold and the upstream release that introduced every API you use. Check the SDK version pinned for local types and the minimum daemon/app versions separately; an SDK lock is not proof of host compatibility. Raise the floor or add an upper bound only with release and compatibility evidence, including a record from the oldest supported host when changing the minimum. Do not require a matching client version for a server-only plugin. See [upstream version requirements](https://paseo.sh/docs/reference/plugins#requirements) for separate app ranges.

## Security and data

- Plugins are trusted, not sandboxed. Access only the files, processes, and services required for the task. Keep credentials on the daemon where possible; never commit live tokens, URLs containing secrets, or private fixtures. Redact logs, rendered tool output, screenshots, and review evidence; a masked field does not make saved settings a secret store.
- Make credentialed outbound requests to the explicit, validated destination. Reject redirects rather than forwarding credentials or a private payload; validate scheme and destination and preserve existing network and file boundaries. Read-only filesystem access does not guarantee no data leaves the host. Document payloads sent to a service, subprocess, agent provider, or connected app.
- Fail closed for sensitive operations if settings are missing their required values, invalid, or unreadable. Do not fall back to a credential, destination, external tool, network send, write, or approval that the user did not authorize. Separate a safe local/read-only fallback from permission to act.
- Treat enabling plugins, external sends, managed install/update, and publication as separate authorizations. Do not remove an existing plugin to switch sources during development: removal deletes its saved `plugin-settings/<id>` even if the local source directory survives.

## Check and update docs

There is no root package or root test runner. For behavior changes, first add a focused failing case in a dedicated test file when practical; keep testable logic in the owning runtime. From **each changed plugin directory**, run:

```sh
npm ci
npm run typecheck
npm test
```

Require both check scripts to exit `0`. Exercise changed entry points, errors, permission paths, and settings with the intended host when runtime verification is authorized. For client changes, check the target app and compact layout; for integrations, use redacted or synthetic data. Record exactly what was and was not tested.

When changing the catalog, requirements, settings, data access, or entry points, update the affected [README](README.md) row, `plugins/<id>/OVERVIEW.md`, [map](docs/plugin-map.md), and [operations reference](docs/operations.md) as applicable. Keep details in their owning page. Overviews are standalone English listing pages: purpose, setup, supported hosts, data destinations, permissions, and limits; no install or development commands, badges, or changelog. Check relative links and anchors and verify README entries against the directory IDs and manifest ranges.

## Release runtime changes

1. In the task worktree, run per-plugin checks and Mac development self-verification. Use an authorized test daemon or an unused runtime ID if live installation is needed. If the same ID is already in use, keep it and its settings; defer switching to coordinated trial installation.
2. Hand off the exact baseline, local commit SHA, test results, and gaps for independent review. For changes that need it, run the authorized Mac trial on the reviewed candidate. Do not substitute your self-check for independent acceptance.
3. Push only the approved revision when authorized. Managed installs should use the reviewed Git source, not point at a checkout that may be removed.
4. On Mac and Windows, install or update the applicable Git source to the same verified commit and check revision and status with `paseo plugin ls <id>`. Check the intended contribution and logs on both; record app/daemon versions and any platform-specific prerequisite or untested surface. See the [README](README.md#upgrade-a-git-installation) for CLI steps. Report discrepancies; do not declare parity from a successful load alone.

For documentation-only releases, hand off the Markdown verification and reviewed commit; no client reinstall or runtime smoke test is implied.
