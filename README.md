# store

boogie's served store, at `https://boogie.build`: the Cloudflare Worker `boogie-build` in
front of the R2 bucket that `boogie forge push` fills (see boogie's README,
"Repositories", in [boogie-sh/boogie](https://github.com/boogie-sh/boogie)). It reads
for everyone, and writes under `/push/` for whoever has the push token.

## Develop

Node and npm, nothing else: everything runs through Cloudflare's `cf` CLI (never
`wrangler`), with Vite and `@cloudflare/vite-plugin` as the dev server `cf dev`,
`cf build` and `cf deploy` drive (`vite.config.ts`).

```sh
npm ci
npm run typecheck   # tsc
npm test            # the end-to-end test (below)
npm run dev         # cf dev: the Worker on local workerd, with a simulated R2 bucket
```

The push secrets reach `cf dev` from `.dev.vars` (never committed): they are declared
as bindings in development mode only (`cloudflare.config.ts`), since a deployed
Worker would otherwise require them before its first deploy.

| Request | Result |
|---|---|
| `GET /obj/<xx>/<sha256>-<mode>` | the object; Range, ETag and conditional requests; cached for good |
| `GET /ref/...` | a ref (the current index, the tag chain, build records by key); cached for a minute |
| `GET /<arch>/<tag>/index.json` | the index the tag names (`application/json`), under that name; cached for good (tags never move) |
| `GET /<arch>/<tag>/packages/<name>-<version>.pkg.tar.zst` | the package file; Range and HEAD as for objects |
| `GET /<arch>/<tag>/logs/<name>-<version>.log` | its build log (`text/plain`), if the store has it |
| `GET /<arch>/<tag>/sources/<name>-<version>.src.tar.zst` | its build's source archive, made from the entry's `source` assembly (`src/assembly.ts`): objects framed as zstd raw blocks, never stored whole; one Range, HEAD and If-None-Match, ETag its sha256 |
| `GET /<arch>/current/...` | the same for the current index; cached for a minute |
| `GET /<arch>/<layer>/<tag>/...` | the same for a layer's indexes (`user`) |
| a directory, ending in `/` (`/`, `/<arch>/`, `/<arch>/<tag>/packages/`, `/obj/`, `/obj/<xx>/`, `/ref/...`) | an HTML listing (the store's own: what the bucket holds, with sizes) |
| anything else, an unknown tag, a deleted one | `404`, never cached (a publish may make it exist) |

Objects and refs are `application/octet-stream`; named files have their own type. `forge push` sets each object's
`Cache-Control` when it uploads; the Worker uses the same values when one is missing.

## Push

`forge push https://boogie.build` (forge.yaml's `publish.to`) writes through
`src/push.ts`. Every request needs `Authorization: Bearer <push token>`; the Worker holds
only the token's sha256 (secret `PUSH_TOKEN_SHA256`; without it, `/push/` answers 401).

| Request | Does |
|---|---|
| `POST /push/list` `{prefix: "obj/<xx>/", cursor}` | one page of a shard's object names (forge lists once per machine) |
| `POST /push/has` `{keys: ["obj/<xx>/<sha256>-<mode>", ...]}` | `{missing}`: which of up to 1000 objects the store lacks, in one request (a coordinator's check before it writes a key ref; any token) |
| `POST /push/objects` (a tar) | stores each file, named `obj/<xx>/<sha256>-<mode>` (up to 16 MiB each) |
| `PUT /push/obj/<xx>/<sha256>-<mode>` | stores one object (up to the 100 MB request limit) |
| `POST /push/mpu/create?key=`, `PUT /push/mpu/part?key=&uploadId=&part=N`, `POST /push/mpu/complete?key=&uploadId=` | a bigger object in parts: they go to a staging key, and complete copies it to its name |
| `POST /push/refs` `{refs: {"ref/...": "<sha256>"}}` | writes refs (up to 500), all refused if one names an object that is not there |

Every object is stored with R2 checking it against the sha256 in its name, so nothing
lands under a name it doesn't hash to; a multipart upload is checked as it is copied
from staging. Objects get `Cache-Control: public, max-age=31536000, immutable`, refs
`public, max-age=60`. Nothing is ever deleted.

`./new-push-token` makes a token, sets the secret to its sha256 and writes the token to
`~/.local/state/boogie/push-token` (mode 0600), where forge finds it (or set
`BOOGIE_FORGE_PUSH_TOKEN`). Running it again replaces the token.

## Deploy

```sh
npm ci
npx cf auth login     # device code: approve it in a browser anywhere
npm run deploy        # cf deploy (the R2 bucket must exist: below)
./new-push-token      # then the push token (below)
```

Deployed 2026-12-28 at `https://boogie.build` (`cloudflare.config.ts`), in the Cloudflare
account that has the domain, with the bucket `boogie-build` (made first, with `cf r2 buckets create --name boogie-build`: deploy does not create it, and R2 must be enabled in the dashboard once). The one before it, `darnix-store`, was deleted on
2026-12-27 (its R2 bucket, on the Obot AI account, was not). Behind an HTTP proxy (a
discobox), cf's bundled HTTP client ignores `HTTPS_PROXY`; `proxy.mjs` hands it Node's
proxy-aware one, and the npm scripts, `new-push-token` and the test load it
(`--import ./proxy.mjs`, which does nothing without `HTTPS_PROXY`). For `npx cf ...` by
hand, set `NODE_OPTIONS="--import ./proxy.mjs"`.

`boogie forge push r2:boogie-build` still works, with rclone (a remote `r2`); it is slow for a
store of many small objects (one request each), so `publish.to` is the Worker.

The remote's S3 key is an API token that can only read and write this bucket
(permission groups "Workers R2 Storage Bucket Item Read" and "... Write", on resource
`com.cloudflare.edge.r2.bucket.<account>_default_boogie-build`), made with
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

## The compiler cache

`cloudflare.config.ts` with `--mode cache` is a second Worker, `boogie-cache`, for forge's
compiler cache (boogie's README, "Compiler cache"): the same code at
`https://cache.boogie.build`, with the bucket `boogie-cache` and tokens of its own, so that
nothing there can reach the store. Reading needs no token. A cache token writes objects,
and refs under `ref/cache/<scope>/` for its own scope alone: `main` for the builds of main,
`pr-*` for pull requests' (each has a scope, `pr-<number>`), which therefore can't change
what main's builds read. Everything there can be made again, so the bucket expires files 30
days after they are written; forge sends what is still used again before that.

```sh
npx cf r2 buckets create --name boogie-cache    # once, and its expiry (2592000s: 30 days):
npx cf r2 buckets lifecycle replace boogie-cache --rules '[{"id": "expire", "enabled": true,
  "conditions": {"prefix": ""}, "deleteObjectsTransition": {"condition": {"type": "Age", "maxAge": 2592000}}}]'
npm run deploy -- --mode cache    # deployed 2026-12-31
./new-push-token --cache ci main                # then the tokens
./new-push-token --cache pulls 'pr-*'
```

## Test

`npm test` runs `cf dev` (local workerd, simulated R2) on a small
store laid out as forge lays one out, and checks every route above, the push ones with a
test token (`.dev.vars`).
