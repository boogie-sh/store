#!/bin/bash
# End-to-end test: wrangler dev (local workerd + simulated R2) against a local upstream.
set -euo pipefail
cd "$(dirname "$0")/.."
up_port=18871 port=18872
work=$(mktemp -d)
trap 'pkill -P $$ 2>/dev/null; pkill -f -- "--port $port" 2>/dev/null; pkill -f "entry=localhost:$port" 2>/dev/null; rm -rf "$work"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# Upstream: a static file server with one known file.
mkdir -p "$work/up"
head -c 3000000 /dev/urandom > "$work/up/pkg-1.0.tar.xz"
sum=$(sha256sum "$work/up/pkg-1.0.tar.xz" | cut -d' ' -f1)
if curl -s -o /dev/null "http://127.0.0.1:$port/"; then fail "port $port is in use (a stale wrangler dev?)"; fi
python3 -m http.server --bind 127.0.0.1 $up_port --directory "$work/up" >/dev/null 2>&1 &
# An object stored the old way, under sha256/<hash> (before keys were sharded).
legacy="$work/legacy.bin"; head -c 20000 /dev/urandom > "$legacy"; legsum=$(sha256sum "$legacy" | cut -d' ' -f1)
npx wrangler r2 object put "forge-mirror/sha256/$legsum" --file "$legacy" --local --persist-to "$work/state" >"$work/seed.log" 2>&1 ||
    { cat "$work/seed.log"; fail "could not seed a legacy object"; }
tokhash=$(printf testtoken | sha256sum | cut -d" " -f1)
npx wrangler dev --port $port --var "FILL_TOKEN_SHA256:$tokhash" --persist-to "$work/state" >"$work/wrangler.log" 2>&1 &
for _ in $(seq 60); do curl -sf "http://127.0.0.1:$port/" >/dev/null && break; sleep 0.5; done
curl -sf "http://127.0.0.1:$port/" >/dev/null || { cat "$work/wrangler.log"; fail "worker did not start"; }

base="http://127.0.0.1:$port/sha256"
src="http://127.0.0.1:$up_port/pkg-1.0.tar.xz"
auth=(-H "authorization: Bearer testtoken")
code() { curl -s -o "$work/out" -w '%{http_code}' "$@"; }

[ "$(code -I "$base/$sum")" = 404 ] || fail "HEAD of uncached object should be 404"
[ "$(code "$base/$sum?url=$src")" = 401 ] || fail "fill without token should be 401"
curl -s -D - -o /dev/null "$base/$sum?url=$src" | grep -qi '^www-authenticate: Bearer' || fail "401 should carry WWW-Authenticate"
[ "$(code -I "$base/$sum")" = 404 ] || fail "a refused fill must not store anything"
[ "$(code "${auth[@]}" "$base/$sum?url=$src" -H 'authorization: Bearer wrong')" = 401 ] || fail "wrong token should be 401"

bad=$(printf '%064d' 0)
[ "$(code "${auth[@]}" "$base/$bad?url=$src")" = 502 ] || fail "hash mismatch should be 502: $(cat "$work/out")"
grep -q "does not match" "$work/out" || fail "mismatch message: $(cat "$work/out")"
[ "$(code -I "$base/$bad")" = 404 ] || fail "mismatched content must not be cached"

[ "$(code "${auth[@]}" "$base/$sum?url=$src")" = 200 ] || fail "fill should be 200: $(cat "$work/out")"
[ "$(sha256sum < "$work/out" | cut -d' ' -f1)" = "$sum" ] || fail "filled content differs"

# Uploads: token required, content must match the hash, then it is served like a fill.
up="$work/upload.bin"; head -c 50000 /dev/urandom > "$up"; upsum=$(sha256sum "$up" | cut -d' ' -f1)
[ "$(code -X PUT --data-binary @"$up" "$base/$upsum")" = 401 ] || fail "upload without token should be 401"
[ "$(code "${auth[@]}" -X PUT --data-binary @"$up" "$base/$bad")" = 400 ] || fail "mismatched upload should be 400: $(cat "$work/out")"
[ "$(code -I "$base/$bad")" = 404 ] || fail "mismatched upload must not be stored"
[ "$(code "${auth[@]}" -X PUT --data-binary @"$up" "$base/$upsum?name=up.bin")" = 201 ] || fail "upload should be 201: $(cat "$work/out")"
[ "$(code "${auth[@]}" -X PUT --data-binary @"$up" "$base/$upsum")" = 200 ] || fail "second upload should be 200"
[ "$(code "$base/$upsum")" = 200 ] || fail "uploaded file should be served"
cmp -s "$work/out" "$up" || fail "uploaded content differs"

kill %1  # upstream gone: everything below must come from the cache, without a token
[ "$(code "$base/$sum")" = 200 ] || fail "cached read should be 200"
[ "$(sha256sum < "$work/out" | cut -d' ' -f1)" = "$sum" ] || fail "cached content differs"
[ "$(code -I "$base/$sum")" = 200 ] || fail "HEAD of cached object should be 200"
[ "$(code -H 'range: bytes=100-199' "$base/$sum")" = 206 ] || fail "range should be 206"
[ "$(wc -c < "$work/out")" = 100 ] || fail "range length"
cmp -s "$work/out" <(tail -c +101 "$work/up/pkg-1.0.tar.xz" | head -c 100) || fail "range content"
curl -sI "$base/$sum" | grep -qi "cache-control: public, max-age=31536000, immutable" || fail "immutable cache-control"
[ "$(code "$base/nothex")" = 404 ] || fail "bad path should be 404"
# The sharded form of the path is the same object; a shard that isn't the hash's is not.
[ "$(code "$base/${sum:0:2}/$sum")" = 200 ] || fail "sharded path should be 200"
[ "$(sha256sum < "$work/out" | cut -d' ' -f1)" = "$sum" ] || fail "sharded path content differs"
[ "$(code "$base/zz/$sum")" = 404 ] || fail "non-hex shard should be 404"
wrong=$(printf '%02x' $(( (16#${sum:0:2} + 1) % 256 )))
[ "$(code "$base/$wrong/$sum")" = 404 ] || fail "wrong shard should be 404"
# A legacy object is served (and moved to the sharded key), without a token.
[ "$(code -I "$base/$legsum")" = 200 ] || fail "legacy object HEAD should be 200"
[ "$(code "$base/${legsum:0:2}/$legsum")" = 200 ] || fail "legacy object should be served"
cmp -s "$work/out" "$legacy" || fail "legacy content differs"
r2get() { npx wrangler r2 object get "forge-mirror/$1" --pipe --local --persist-to "$work/state" 2>/dev/null; }
r2get "sha256/${legsum:0:2}/$legsum" | cmp -s - "$legacy" || fail "legacy object not at its sharded key"
if r2get "sha256/$legsum" | grep -q .; then fail "legacy key not removed"; fi
echo "PASS"
