# paseo-plugins

Paseo plugins kept outside the products they connect to.

## folio

`plugins/folio` connects Paseo to a Folio site that you run yourself with `folio start` or a container. It checks `GET /health` and adds an **打开 Folio** action in the Paseo sidebar. It does not install, build, start, stop, or restart Folio, and it does not read Folio's data directory or passphrase file.

Install the plugin from this repository's subdirectory:

```bash
paseo plugin install git:AchanYao/paseo-plugins:plugins/folio
```

A local checkout of `plugins/folio` can be installed by directory path. The manifest has no build step. Paseo 0.19.1 or newer is required, with plugins enabled.

The default site address is `http://127.0.0.1:47321`. Settings are the site URL and an optional health-check URL. When the health-check URL is empty, the plugin probes the site URL. `FOLIO_PLUGIN_URL` and `FOLIO_PLUGIN_HEALTH_URL` override saved settings for that process only and are not written back.

From `plugins/folio`, `npm ci` installs development tools, `npm run typecheck` checks types, and `npm test` runs the probe tests.
