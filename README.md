# paseo-plugins

Paseo plugins kept outside the products they connect to.

## folio

`plugins/folio` connects Paseo to a Folio site that you run yourself with `folio start` or a container. It checks `GET /health`, lists task status on the Folio page, and adds an **打开 Folio** action in the Paseo sidebar. It does not install, build, start, stop, or restart Folio, and it does not read Folio's data directory or passphrase file.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/folio
```

A local checkout of `plugins/folio` can be installed by directory path. The manifest has no build step. Paseo 0.19.1 or newer is required, with plugins enabled.

The Folio page and the plugin settings page can point at any `http://` or `https://` Folio site. An empty saved site uses `FOLIO_PLUGIN_URL`, then `FOLIO_BASE_URL`, then `baseUrl` from `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`, and only then `http://127.0.0.1:47321`. The page shows that address and its source. `FOLIO_PLUGIN_HEALTH_URL` overrides the health-check address for that process and is not written back. Saving a different site without typing a new token clears the token saved for the previous site.

Task reads go to the health-check address and use a bearer token. Resolution order is `FOLIO_PLUGIN_TOKEN`, then `FOLIO_TOKEN`, then the token saved in plugin settings, then `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`. The personal config token is used only when its `baseUrl` matches the site URL or the health-check URL. The token is not sent to `GET /health`, is not written back when it comes from the environment or the config file, and is not written to plugin logs. Paseo 0.19.1 has no write-only secret store, so a client connected to the daemon can read a token saved in plugin settings. A missing, rejected, or non-admin token, and a site that cannot be read, are shown as errors. A remote site that is unreachable is not described as a local `folio start` failure. Those results do not keep an older task list looking current.

From `plugins/folio`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the probe tests.

## dsh

`plugins/dsh` adds the headless `acp` profile of DSH as a Paseo provider. Paseo starts `dsh --profile acp` on each host that has it, streams replies, reasoning, and tool calls, switches model and reasoning effort, stops running turns, lists and restores sessions, forwards MCP servers and the appended system prompt, and shows DSH's session usage. DSH's `full`, `write`, and `ask` presets become Paseo modes, with `full` marked unattended.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/dsh
```

A host without DSH shows the provider as unavailable and keeps the other providers working. Configure the per-host command and `DSH_HOME` through `agents.providers.dsh.command` and `agents.providers.dsh.env`; `plugins/dsh/OVERVIEW.md` has an example for a source checkout. DSH needs a build with `session/load`, the three presets, `_meta.appendSystemPrompt`, and prompt usage. The plugin has no build step and requires Paseo 0.19.1 or newer.

From `plugins/dsh`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the ACP protocol tests against a scripted DSH agent.
