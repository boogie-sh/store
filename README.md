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

```sh
npm install
npx wrangler login                      # or export CLOUDFLARE_API_TOKEN
npx wrangler r2 bucket create darnix-store
npx wrangler deploy                     # task edge:deploy
```

It is then at `https://darnix-store.<subdomain>.workers.dev`. For a domain of your own, add
a route or custom domain for the Worker in `wrangler.jsonc` (`"routes"`), so Cloudflare's
cache sits in front. Push the store to the bucket with rclone (an R2 remote with an S3
API token for it):

```sh
forge gc && forge push r2:darnix-store
```

and list the URL in forge.yaml's `stores:`.

## Test

`npm test` (`task edge:test`) runs `wrangler dev` (local workerd, simulated R2) on a small
store laid out as forge lays one out, and checks every route above.
