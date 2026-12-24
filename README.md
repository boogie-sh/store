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

`forge publish` pushes the store to the bucket with rclone, as remote `r2` (forge.yaml's
`publish.to: r2:darnix-store`; `forge push` alone retries a push).

The remote's S3 key is an API token that can only read and write this bucket
(permission groups "Workers R2 Storage Bucket Item Read" and "... Write", on resource
`com.cloudflare.edge.r2.bucket.<account>_default_darnix-store`), made with
`cf user tokens create`. R2's access key ID is the token's ID and its secret the
SHA-256 of the token's value, in `~/.config/rclone/rclone.conf` (never the repository):

```ini
[r2]
type = s3
provider = Cloudflare
access_key_id = <token id>
secret_access_key = <sha256 of the token value>
endpoint = https://<account>.r2.cloudflarestorage.com
acl = private
no_check_bucket = true
sign_accept_encoding = false
```

`no_check_bucket`: the token can't list or create buckets. `sign_accept_encoding = false`:
a proxy that rewrites `Accept-Encoding` (a discobox's) breaks the request's signature
otherwise.

## Test

`npm test` (`task edge:test`) runs `cf dev` (local workerd, simulated R2) on a small
store laid out as forge lays one out, and checks every route above.
