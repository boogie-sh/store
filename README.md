# darnix-store

The served store: a Cloudflare Worker in front of the R2 bucket that `forge push` fills
(see the main README, "Repositories"). It only reads.

| Request | Result |
|---|---|
| `GET /obj/<xx>/<sha256>-<mode>` | the object; Range, ETag and conditional requests; cached for good |
| `GET /ref/...` | a ref (the current index, the tag chain, build records by key); cached for a minute |
| `GET /<arch>/<tag>/index.json` | `302` to the index object the tag names; cached for good (tags never move) |
| `GET /<arch>/<tag>/packages/<name>-<version>.pkg.tar.zst` | `302` to the package object |
| `GET /<arch>/<tag>/logs/<name>-<version>.log` | `302` to its build log, if the store has it |
| `GET /<arch>/current/...` | the same for the current index; cached for a minute |
| `GET /<arch>/<layer>/<tag>/...` | the same for a layer's indexes (`user`) |
| a directory, ending in `/` (`/`, `/<arch>/`, `/<arch>/<tag>/packages/`) | an HTML listing |
| anything else, an unknown tag, a deleted one | `404`, never cached (a publish may make it exist) |

Every file is `application/octet-stream`. `forge push` sets each object's
`Cache-Control` when it uploads; the Worker uses the same values when one is missing.

## Deploy

With Cloudflare's `cf` CLI (a dev dependency; `wrangler` stays only because `cf dev` runs
its local server):

```sh
npm install
npx cf auth login                       # device code: approve it in a browser anywhere
npx cf deploy                           # task edge:deploy; creates the R2 bucket the first time
```

Deployed (2026-12-24) on the Obot AI account at `https://darnix-store.acorn-io.workers.dev`.
For a domain of its own, route it to the Worker in `cloudflare.config.ts`, so
Cloudflare's cache sits in front. Behind an HTTP proxy (a discobox), cf's bundled HTTP
client ignores `HTTPS_PROXY`: run it with `NODE_OPTIONS="--import ./proxy.mjs"` (the
task does).

Push the store to the bucket with rclone (an R2 remote with an S3 API token for it):

```sh
forge gc && forge push r2:darnix-store
```

and list the URL in forge.yaml's `stores:`.

## Test

`npm test` (`task edge:test`) runs `cf dev` (local workerd, simulated R2) on a small
store laid out as forge lays one out, and checks every route above.
