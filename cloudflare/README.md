# TinyTraffic on Workers and D1

This deployment runs the API in a Worker and serves the existing dashboard and
tracker as static assets. It does not run the Go binary or need a container.
The configuration here targets `pulse.stursby.com`. For a separate deployment,
replace the hostname and D1 name and ID in `cloudflare.config.ts` first.

## Local development

Use Bun and Node.js 22.19 or newer. From the repository root:

```sh
bun install --frozen-lockfile
cd cloudflare
bun install --frozen-lockfile
bun run build
bun run typecheck
bun run test
node_modules/.bin/cf d1 migrations apply 919dbeca-8772-43a9-b70a-d8ef2c6f02c2 --local
bun run dev
```

Open the localhost URL and choose a password. The dev server uses local D1
state under `.cloudflare/state`. Tests run the built Worker with a fresh local
database. Rebuild after source changes before testing. Run `bun run assets`
again after editing the tracker or dashboard.

## Production

Sign in with `node_modules/.bin/cf auth login`. Check the account and database
before applying migrations without `--local`. Build and test as above, then use
`node_modules/.bin/cf deploy --prebuilt --dry-run` to inspect the upload.

On a new database, set `TT_PASSWORD` to a unique password of at least eight
characters using a private JSON secrets file outside the checkout. Deploy with
`node_modules/.bin/cf deploy --prebuilt --secrets-file /path/to/secrets.json`.
The Worker rejects browser setup on public hosts. Opening `/login` initializes
the password hash in D1. Change the password in the dashboard afterward;
the bootstrap value cannot override an existing password. Later releases use
`node_modules/.bin/cf deploy --prebuilt`.

Check `/healthz`, `/api/auth`, and `/js/script.js` after deploying. Add each
site in the dashboard before sending events. Existing snippets pointing to this
hostname keep the same URLs. The Worker uses Cloudflare's location metadata;
events forwarded by a server for a different IP have no inferred location.

## Data portability

Use Cloudflare's D1 export to back up the database. Keep exports private:
they include password and key hashes. The `events` columns follow the Go
store, but timestamps are UTC milliseconds and unsigned visitor/session IDs
are decimal text. A DuckDB import needs to convert these to `TIMESTAMPTZ` and
`UBIGINT` and map domains to site IDs. Authentication and API keys are separate
from the Go installation. Switching deployments does not transfer history.
