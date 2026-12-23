# forge-mirror

A content-addressed download cache on Cloudflare Workers + R2. forge fetches sources from
it by sha256; on a miss the Worker downloads the upstream file once, R2 verifies it
against the hash while storing it, and every later download comes from Cloudflare.

| Request | Result |
|---|---|
| `GET /sha256/<hash>` (cached) | the file. No token needed. Ranges supported. Cached at the edge for good. |
| `GET /sha256/<hash>?url=<upstream>` (not cached) + `Authorization: Bearer <token>` | downloads, verifies and stores it, then serves it |
| same without a valid token | `401`: nothing is downloaded or stored |
| upstream content doesn't match the hash | `502`: nothing is stored |
| `HEAD /sha256/<hash>` | `200` if cached, `404` if not (never fetches) |

## Deploy

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create forge-mirror
./new-token                               # prints the token once: save it
npx wrangler deploy
```

Then in `forge.yaml` set `mirror: https://forge-mirror.<subdomain>.workers.dev`, and export
`FORGE_MIRROR_TOKEN` when building so that forge fills the mirror. Without the token, forge
only reads from the mirror and falls back to upstream for anything not cached yet.
The Worker never sees the token at rest: `new-token` generates it, prints it once, and uploads
only its sha256 as the `FILL_TOKEN_SHA256` secret. The Worker hashes each bearer token it is
sent and compares hashes. Lost the token, or want to rotate it? Run `./new-token` again.
Optionally restrict fills to known hosts with the `ALLOWED_HOSTS` var in `wrangler.jsonc`.

## Test

`npm test` runs `wrangler dev` locally (simulated R2) against a local upstream server.
