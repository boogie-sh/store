#!/bin/bash
# End-to-end test: cf dev (local workerd + simulated R2) serving a small store made
# here the way forge lays one out: two indexes, a tag chain with a deleted tag, build
# records and a log.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
port=18872
work=$(mktemp -d)
# A copy of the project, so its local state (.cloudflare/state) is the test's own.
mkdir "$work/proj"
cp -a "$root/cloudflare.config.ts" "$root/vite.config.ts" "$root/package.json" "$root/tsconfig.json" "$root/src" "$work/proj/"
token=test-push-token
btoken=test-builder-token
ctoken=test-cache-token ptoken=test-pr-token
{
    printf 'PUSH_TOKEN_SHA256=%s\n' "$(printf %s "$token" | sha256sum | cut -d' ' -f1)"
    printf 'BUILDER_TOKENS_SHA256="none\\n%s box1"\n' "$(printf %s "$btoken" | sha256sum | cut -d' ' -f1)"
    printf 'CACHE_TOKENS_SHA256="%s ci main\\n%s pulls pr-*"\n' "$(printf %s "$ctoken" | sha256sum | cut -d' ' -f1)" \
        "$(printf %s "$ptoken" | sha256sum | cut -d' ' -f1)"
} > "$work/proj/.dev.vars"
ln -s "$root/node_modules" "$work/proj/node_modules"
cd "$work/proj"
[ -z "${HTTPS_PROXY:-}" ] || export NODE_OPTIONS="--import $root/proxy.mjs ${NODE_OPTIONS:-}"
trap 'pkill -P $$ 2>/dev/null || :; pkill -f -- "--port $port" 2>/dev/null || :; rm -rf "$work"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
if curl -s -o /dev/null "http://127.0.0.1:$port/"; then fail "port $port is in use (a stale cf dev?)"; fi

store=$work/store
# put FILE: store it as a data object; prints its hash.
put() {
    local h; h=$(sha256sum "$1" | cut -d' ' -f1)
    mkdir -p "$store/obj/${h:0:2}"
    cp "$1" "$store/obj/${h:0:2}/$h-0644"
    echo "$h"
}
# json TEXT: store TEXT as a data object; prints its hash.
json() { printf '%s' "$1" > "$work/j"; put "$work/j"; }
setref() { mkdir -p "$(dirname "$store/ref/$1")"; echo "$2" > "$store/ref/$1"; }

head -c 300000 /dev/urandom > "$work/foo1"; pkg1=$(put "$work/foo1")
head -c 1000 /dev/urandom > "$work/foo2"; pkg2=$(put "$work/foo2")
echo "build log of foo 1.0" > "$work/log1"; log1=$(put "$work/log1")
key1=$(printf key1 | sha256sum | cut -d' ' -f1) key2=$(printf key2 | sha256sum | cut -d' ' -f1)
setref "key/${key1:0:2}/$key1" "$(json "{\"outputs\":{\"foo\":\"$pkg1\"},\"log\":\"$log1\"}")"
setref "key/${key2:0:2}/$key2" "$(json "{\"outputs\":{\"foo\":\"$pkg2\"}}")"
# A source archive: an assembly of bytes it holds (here a zstd frame, as forge's are) and
# an object framed as raw blocks (see src/assembly.ts), with what it must make.
head -c 270000 /dev/urandom > "$work/src1"; src1=$(put "$work/src1")
printf 'the tar headers and small files\n' > "$work/lit"
if command -v zstd >/dev/null; then zstd -q -c "$work/lit" > "$work/litz"; else cp "$work/lit" "$work/litz"; fi
frame() { # frame FILE: FILE as a zstd frame of raw blocks
    local n off=0 size h; n=$(stat -c %s "$1")
    printf '\x28\xb5\x2f\xfd\x00\x38'
    while :; do
        size=$((n - off > 131072 ? 131072 : n - off))
        h=$((size << 3 | (off + size == n ? 1 : 0)))
        printf "\\x$(printf %02x $((h & 255)))\\x$(printf %02x $((h >> 8 & 255)))\\x$(printf %02x $((h >> 16 & 255)))"
        dd if="$1" iflag=skip_bytes,count_bytes skip="$off" count="$size" bs=64K status=none
        off=$((off + size))
        [ "$off" -lt "$n" ] || break
    done
}
{ cat "$work/litz"; frame "$work/src1"; } > "$work/srcarchive"
asm=$(json "{\"format\":\"assembly v1\",\"size\":$(stat -c %s "$work/srcarchive"),\"sha256\":\"$(sha256sum "$work/srcarchive" | cut -d' ' -f1)\",\"parts\":[{\"data\":\"$(base64 -w0 "$work/litz")\"},{\"object\":\"$src1\",\"size\":270000}]}")
idx1=$(json "{\"arch\":\"x86_64\",\"packages\":{\"foo\":{\"version\":\"1.0-1\",\"key\":\"$key1\",\"sha256\":\"$pkg1\"}}}")
idx2=$(json "{\"arch\":\"x86_64\",\"packages\":{\"foo\":{\"version\":\"2.0-1\",\"key\":\"$key2\",\"sha256\":\"$pkg2\",\"source\":\"$asm\"}}}")
ts1=$(json "{\"tags\":{\"2026-12-01.1796083200\":\"$idx1\",\"old\":\"$idx1\"}}")
ts2=$(json "{\"previous\":\"$ts1\",\"tags\":{\"2026-12-02.1796169600\":\"$idx2\",\"old\":\"\"}}")
setref x86_64/index "$idx2"
setref x86_64/tags "$ts2"

# Seeding: one object with cf's own put, stored without Cache-Control as an upload
# without it would be (the Worker then gives its own), and the rest through the push
# API, since each `cf r2 objects put --local` starts a simulator of its own (tens of
# seconds).
k=obj/${pkg1:0:2}/$pkg1-0644
npx cf r2 objects put "$k" --bucket-name boogie-build --file "$store/$k" --local >"$work/seed.log" 2>&1 ||
    { cat "$work/seed.log"; fail "could not seed $k"; }
npx cf dev -- --host 127.0.0.1 --port $port --strictPort >"$work/dev.log" 2>&1 &
for _ in $(seq 240); do curl -sf "http://127.0.0.1:$port/" >/dev/null && break; sleep 0.5; done
curl -sf "http://127.0.0.1:$port/" >/dev/null || { cat "$work/dev.log"; fail "worker did not start"; }
seed() { # seed PATH CURL-ARGS...: a push the rest of the test needs
    local p=$1; shift
    curl -s -o "$work/seed.out" -w '%{http_code}' -H "authorization: Bearer $token" "$@" "http://127.0.0.1:$port/push/$p" |
        grep -qx 200 || fail "seeding through /push/$p: $(cat "$work/seed.out")"
}
tar --format=ustar -cf "$work/seed.tar" -C "$store" --exclude "$k" obj
seed objects --data-binary @"$work/seed.tar"
refs=$(cd "$store" && find ref -type f | while read -r r; do printf '"%s":"%s",' "$r" "$(cat "$r")"; done)
seed refs --data-binary "{\"refs\":{${refs%,}}}"

base="http://127.0.0.1:$port"
code() { curl -s -o "$work/out" -D "$work/hdr" -w '%{http_code}' "$@"; }
hdr() { grep -i "^$1:" "$work/hdr" | cut -d' ' -f2- | tr -d '\r'; }
obj() { echo "$base/obj/${1:0:2}/$1-0644"; }

# The store's own files.
[ "$(code "$(obj "$pkg1")")" = 200 ] || fail "object should be 200"
cmp -s "$work/out" "$work/foo1" || fail "object content differs"
[ "$(hdr cache-control)" = "public, max-age=31536000, immutable" ] || fail "object cache-control: $(hdr cache-control)"
[ "$(hdr content-type)" = "application/octet-stream" ] || fail "object content-type: $(hdr content-type)"
[ "$(code -I "$(obj "$pkg1")")" = 200 ] || fail "HEAD of object should be 200"
[ "$(hdr content-length)" = 300000 ] || fail "HEAD content-length: $(hdr content-length)"
[ "$(code -H 'range: bytes=100-199' "$(obj "$pkg1")")" = 206 ] || fail "range should be 206"
cmp -s "$work/out" <(tail -c +101 "$work/foo1" | head -c 100) || fail "range content"
[ "$(hdr content-range)" = "bytes 100-199/300000" ] || fail "content-range: $(hdr content-range)"
[ "$(code "$base/obj/zz/$pkg1-0644")" = 404 ] || fail "wrong shard should be 404"
[ "$(code "$base/obj/${pkg1:0:2}/$pkg1")" = 404 ] || fail "object without mode should be 404"
[ "$(code "$base/ref/x86_64/index")" = 200 ] || fail "ref should be 200"
[ "$(cat "$work/out")" = "$idx2" ] || fail "ref content"
[ "$(hdr cache-control)" = "public, max-age=60" ] || fail "ref cache-control: $(hdr cache-control)"
[ "$(code "$base/ref/..%2Fobj")" = 404 ] || fail "ref with .. should be 404"
[ "$(code -X PUT --data-binary x "$(obj "$pkg1")")" = 405 ] || fail "PUT should be 405"

# Routed names: the file itself under its name (no redirect), tags cached for good,
# current for a minute.
objfile() { echo "$store/obj/${1:0:2}/$1-0644"; }
[ "$(code "$base/x86_64/current/index.json")" = 200 ] || fail "current index should be 200"
cmp -s "$work/out" "$(objfile "$idx2")" || fail "current index content"
[ "$(hdr content-type)" = "application/json" ] || fail "index content-type: $(hdr content-type)"
[ "$(hdr cache-control)" = "public, max-age=60" ] || fail "current cache-control: $(hdr cache-control)"
[ "$(code "$base/x86_64/2026-12-01.1796083200/packages/foo-1.0-1.pkg.tar.zst")" = 200 ] || fail "tagged package should be 200"
cmp -s "$work/out" "$work/foo1" || fail "tagged package content"
[ "$(hdr cache-control)" = "public, max-age=31536000, immutable" ] || fail "tag cache-control: $(hdr cache-control)"
[ "$(hdr content-type)" = "application/octet-stream" ] || fail "package content-type: $(hdr content-type)"
[ "$(code -H 'range: bytes=10-19' "$base/x86_64/current/packages/foo-2.0-1.pkg.tar.zst")" = 206 ] || fail "range on a named package should be 206"
cmp -s "$work/out" <(tail -c +11 "$work/foo2" | head -c 10) || fail "range content of a named package"
[ "$(code -I "$base/x86_64/current/packages/foo-2.0-1.pkg.tar.zst")" = 200 ] || fail "HEAD of a named package should be 200"
[ "$(hdr content-length)" = 1000 ] || fail "HEAD content-length: $(hdr content-length)"
(cd "$work" && rm -f foo-2.0-1.pkg.tar.zst && curl -sfO "$base/x86_64/current/packages/foo-2.0-1.pkg.tar.zst") || fail "curl -O"
cmp -s "$work/foo-2.0-1.pkg.tar.zst" "$work/foo2" || fail "curl -O saved another file"
[ "$(code "$base/x86_64/2026-12-01.1796083200/logs/foo-1.0-1.log")" = 200 ] || fail "log should be 200"
cmp -s "$work/out" "$work/log1" || fail "log content"
[ "$(hdr content-type)" = "text/plain; charset=utf-8" ] || fail "log content-type: $(hdr content-type)"
[ "$(code "$base/x86_64/current/logs/foo-2.0-1.log")" = 404 ] || fail "a build without a log: 404"
[ "$(code "$base/x86_64/current/packages/foo-1.0-1.pkg.tar.zst")" = 404 ] || fail "another index's package: 404"
[ "$(code "$base/x86_64/old/index.json")" = 404 ] || fail "a deleted tag should be 404"
[ "$(code "$base/x86_64/nope/index.json")" = 404 ] || fail "an unknown tag should be 404"
[ "$(hdr cache-control)" = "no-store" ] || fail "404 cache-control: $(hdr cache-control)"
[ "$(code "$base/aarch64/current/index.json")" = 404 ] || fail "no aarch64 index: 404"
[ "$(code "$base/x86_64/user/current/index.json")" = 404 ] || fail "no user layer index: 404"
[ "$(code "$base/riscv64/current/index.json")" = 404 ] || fail "unknown arch: 404"

# Source archives: what an entry's assembly makes, served whole or in ranges.
srcurl=$base/x86_64/current/sources/foo-2.0-1.src.tar.zst
ssize=$(stat -c %s "$work/srcarchive")
[ "$(code "$srcurl")" = 200 ] || fail "source archive should be 200: $(cat "$work/out")"
cmp -s "$work/out" "$work/srcarchive" || fail "source archive content"
[ "$(hdr content-length)" = "$ssize" ] || fail "source archive content-length: $(hdr content-length)"
[ "$(hdr etag)" = "\"$(sha256sum "$work/srcarchive" | cut -d' ' -f1)\"" ] || fail "source archive etag: $(hdr etag)"
[ "$(hdr cache-control)" = "public, max-age=60" ] || fail "source archive cache-control: $(hdr cache-control)"
if command -v zstd >/dev/null; then
    zstd -q -dc "$work/out" | cmp -s - <(cat "$work/lit" "$work/src1") || fail "source archive does not decompress to its parts"
fi
l=$(stat -c %s "$work/litz")
for r in 0-3 $((l + 2))-$((l + 9)) $((l + 6 + 131070))-$((l + 6 + 131080)) $((l + 100))-$((l + 6 + 262200)) -500 $((ssize - 10))- 0-; do
    a=${r%-*} b=${r#*-}
    if [ -z "$a" ]; then a=$((ssize - b)) b=$((ssize - 1)); fi
    [ -n "$b" ] || b=$((ssize - 1))
    want=206
    [ "$(code -H "range: bytes=$r" "$srcurl")" = $want ] || fail "source range $r: $(cat "$work/out")"
    cmp -s "$work/out" <(tail -c +$((a + 1)) "$work/srcarchive" | head -c $((b - a + 1))) || fail "source range $r content"
    [ "$(hdr content-range)" = "bytes $a-$b/$ssize" ] || fail "source range $r content-range: $(hdr content-range)"
done
[ "$(code -H "range: bytes=$ssize-" "$srcurl")" = 416 ] || fail "a range past the end should be 416"
[ "$(code -I "$srcurl")" = 200 ] || fail "HEAD of a source archive should be 200"
[ "$(hdr content-length)" = "$ssize" ] || fail "HEAD source content-length: $(hdr content-length)"
[ "$(code -H "if-none-match: \"$(sha256sum "$work/srcarchive" | cut -d' ' -f1)\"" "$srcurl")" = 304 ] || fail "if-none-match should be 304"
[ "$(code "$base/x86_64/current/sources/")" = 200 ] || fail "source listing should be 200"
grep -q 'foo-2.0-1.src.tar.zst' "$work/out" || fail "source listing: $(cat "$work/out")"
[ "$(code "$base/x86_64/2026-12-01.1796083200/sources/foo-1.0-1.src.tar.zst")" = 404 ] || fail "an entry without a source: 404"

# Listings, for people.
[ "$(code "$base/x86_64/current")" = 301 ] || fail "a directory without / should redirect"
[ "$(hdr location)" = "$base/x86_64/current/" ] || fail "slash location: $(hdr location)"
[ "$(code "$base/x86_64/")" = 200 ] || fail "arch listing should be 200"
for t in current 2026-12-01.1796083200 2026-12-02.1796169600 user; do
    grep -q ">$t/<" "$work/out" || fail "arch listing lacks $t: $(cat "$work/out")"
done
if grep -q '>old/' "$work/out"; then fail "a deleted tag is listed"; fi
[ "$(code "$base/x86_64/current/packages/")" = 200 ] || fail "package listing should be 200"
grep -q 'foo-2.0-1.pkg.tar.zst' "$work/out" || fail "package listing: $(cat "$work/out")"
[ "$(code "$base/")" = 200 ] || fail "root listing should be 200"
grep -q '>aarch64/<' "$work/out" || fail "root listing: $(cat "$work/out")"
for d in obj ref; do
    grep -q ">$d/<" "$work/out" || fail "root listing lacks $d/: $(cat "$work/out")"
done
# The store's own files, as the bucket has them.
[ "$(code "$base/obj")" = 301 ] || fail "obj without / should redirect"
[ "$(code "$base/obj/")" = 200 ] || fail "obj listing should be 200"
grep -q ">${pkg1:0:2}/<" "$work/out" || fail "obj listing lacks shard ${pkg1:0:2}: $(cat "$work/out")"
[ "$(code "$base/obj/${pkg1:0:2}/")" = 200 ] || fail "shard listing should be 200"
grep -q ">$pkg1-0644</a> <small>300,000</small>" "$work/out" || fail "shard listing lacks $pkg1 and its size: $(cat "$work/out")"
[ "$(hdr cache-control)" = "public, max-age=60" ] || fail "store listing cache-control: $(hdr cache-control)"
[ "$(code "$base/ref/")" = 200 ] || fail "ref listing should be 200"
for d in x86_64 key; do
    grep -q ">$d/<" "$work/out" || fail "ref listing lacks $d/: $(cat "$work/out")"
done
[ "$(code "$base/ref/x86_64/")" = 200 ] || fail "ref/x86_64 listing should be 200"
for f in index tags; do
    grep -q ">$f</a>" "$work/out" || fail "ref/x86_64 listing lacks $f: $(cat "$work/out")"
done
[ "$(code "$base/obj/zz/")" = 404 ] || fail "an empty directory should be 404"
[ "$(code "$base/ref/..%2F")" = 404 ] || fail "a listing of ref/../ should be 404"

# Push: only with the token; objects only under names they hash to; refs only to objects
# that are here.
auth=(-H "authorization: Bearer $token")
pcode() { curl -s -o "$work/out" -w '%{http_code}' "$@"; }
mkobj() { # mkobj FILE: its object key
    local h; h=$(sha256sum "$1" | cut -d' ' -f1); echo "obj/${h:0:2}/$h-0644"
}
head -c 5000 /dev/urandom > "$work/p1"; k1=$(mkobj "$work/p1")
[ "$(pcode -X PUT --data-binary @"$work/p1" "$base/push/$k1")" = 401 ] || fail "push without a token should be 401"
[ "$(pcode "${auth[@]}" -X PUT --data-binary @"$work/foo2" "$base/push/$k1")" = 400 ] || fail "an object under another's name should be 400"
[ "$(code "$base/$k1")" = 404 ] || fail "a refused object is there"
[ "$(pcode "${auth[@]}" -X PUT --data-binary @"$work/p1" "$base/push/$k1")" = 200 ] || fail "PUT object: $(cat "$work/out")"
same() { [ "$(code "$1")" = 200 ] && cmp -s "$work/out" "$2"; } # same URL FILE: it serves that file
same "$base/$k1" "$work/p1" || fail "pushed object content"
[ "$(hdr cache-control)" = "public, max-age=31536000, immutable" ] || fail "pushed object cache-control: $(hdr cache-control)"

# A tar of objects, laid out as the store is.
mkdir -p "$work/t"
for i in 1 2 3; do
    head -c $((i * 700)) /dev/urandom > "$work/t$i"; k=$(mkobj "$work/t$i")
    mkdir -p "$work/t/$(dirname "$k")"; cp "$work/t$i" "$work/t/$k"
done
tar --format=ustar -cf "$work/good.tar" -C "$work/t" obj
[ "$(pcode "${auth[@]}" --data-binary @"$work/good.tar" "$base/push/objects")" = 200 ] || fail "tar push: $(cat "$work/out")"
grep -q '"stored":3' "$work/out" || fail "tar push stored: $(cat "$work/out")"
for i in 1 2 3; do
    same "$base/$(mkobj "$work/t$i")" "$work/t$i" || fail "tar object $i"
done
rm -rf "$work/t"
bad=obj/aa/$(printf 'a%.0s' $(seq 64))-0644; mkdir -p "$work/t/obj/aa"; cp "$work/foo2" "$work/t/$bad"
tar --format=ustar -cf "$work/bad.tar" -C "$work/t" "$bad"
[ "$(pcode "${auth[@]}" --data-binary @"$work/bad.tar" "$base/push/objects")" = 400 ] || fail "a tar with a lying name should be 400"

# Listing a shard.
s=${k1:4:2}
[ "$(pcode "${auth[@]}" --data-binary "{\"prefix\":\"obj/$s/\"}" "$base/push/list")" = 200 ] || fail "list: $(cat "$work/out")"
grep -q "$k1" "$work/out" || fail "list lacks $k1: $(cat "$work/out")"

# A big object in parts (R2's minimum part is 5 MiB), and one whose parts lie.
head -c $((6 << 20)) /dev/urandom > "$work/big"; kb=$(mkobj "$work/big")
mpu() { # mpu KEY FILE: create, two parts, complete; prints the complete's status
    local key=$1 file=$2 id e1 e2
    pcode "${auth[@]}" -X POST "$base/push/mpu/create?key=$key" >/dev/null
    id=$(sed 's/.*"uploadId":"\([^"]*\)".*/\1/' "$work/out")
    head -c $((5 << 20)) "$file" > "$work/part1"; tail -c +$(((5 << 20) + 1)) "$file" > "$work/part2"
    pcode "${auth[@]}" -X PUT --data-binary @"$work/part1" "$base/push/mpu/part?key=$key&uploadId=$id&part=1" >/dev/null
    e1=$(sed 's/.*"etag":"\([^"]*\)".*/\1/' "$work/out")
    pcode "${auth[@]}" -X PUT --data-binary @"$work/part2" "$base/push/mpu/part?key=$key&uploadId=$id&part=2" >/dev/null
    e2=$(sed 's/.*"etag":"\([^"]*\)".*/\1/' "$work/out")
    pcode "${auth[@]}" --data-binary "{\"parts\":[{\"partNumber\":1,\"etag\":\"$e1\"},{\"partNumber\":2,\"etag\":\"$e2\"}]}" \
        "$base/push/mpu/complete?key=$key&uploadId=$id"
}
[ "$(mpu "$kb" "$work/big")" = 200 ] || fail "multipart: $(cat "$work/out")"
same "$base/$kb" "$work/big" || fail "multipart object content"
head -c $((6 << 20)) /dev/urandom > "$work/big2"; kb2=$(mkobj "$work/big2")
[ "$(mpu "$kb2" "$work/big")" = 400 ] || fail "multipart under another's name should be 400"
[ "$(code "$base/$kb2")" = 404 ] || fail "a refused multipart object is there"

# Refs: only to objects that are here.
h1=$(sha256sum "$work/p1" | cut -d' ' -f1)
[ "$(pcode "${auth[@]}" --data-binary "{\"refs\":{\"ref/x86_64/test\":\"$(printf 'b%.0s' $(seq 64))\"}}" "$base/push/refs")" = 409 ] || fail "a ref to a missing object should be 409"
[ "$(pcode "${auth[@]}" --data-binary "{\"refs\":{\"obj/x\":\"$h1\"}}" "$base/push/refs")" = 400 ] || fail "a ref outside ref/ should be 400"
[ "$(pcode "${auth[@]}" --data-binary "{\"refs\":{\"ref/x86_64/test\":\"$h1\"}}" "$base/push/refs")" = 200 ] || fail "ref push: $(cat "$work/out")"
[ "$(code "$base/ref/x86_64/test")" = 200 ] && [ "$(cat "$work/out")" = "$h1" ] || fail "pushed ref: $(cat "$work/out")"
[ "$(hdr cache-control)" = "public, max-age=60" ] || fail "pushed ref cache-control: $(hdr cache-control)"

# has: which objects are missing, for any token; bad keys are 400, no token 401.
nokey=obj/bb/$(printf 'b%.0s' $(seq 64))-0644
[ "$(pcode "${auth[@]}" --data-binary "{\"keys\":[\"obj/${h1:0:2}/$h1-0644\",\"$nokey\"]}" "$base/push/has")" = 200 ] || fail "has: $(cat "$work/out")"
grep -q "\"missing\":\[\"$nokey\"\]" "$work/out" || fail "has should miss only $nokey: $(cat "$work/out")"
[ "$(pcode "${auth[@]}" --data-binary '{"keys":["ref/x86_64/index"]}' "$base/push/has")" = 400 ] || fail "has of a ref should be 400"
[ "$(pcode "${auth[@]}" --data-binary '{"keys":[]}' "$base/push/has")" = 400 ] || fail "has of nothing should be 400"
[ "$(pcode --data-binary "{\"keys\":[\"$nokey\"]}" "$base/push/has")" = 401 ] || fail "has without a token should be 401"

# A builder token writes objects, never refs.
bauth=(-H "authorization: Bearer $btoken")
head -c 2000 /dev/urandom > "$work/b1"; kb1=$(mkobj "$work/b1"); hb1=$(sha256sum "$work/b1" | cut -d' ' -f1)
[ "$(pcode "${bauth[@]}" -X PUT --data-binary @"$work/b1" "$base/push/$kb1")" = 200 ] || fail "builder PUT object: $(cat "$work/out")"
same "$base/$kb1" "$work/b1" || fail "builder's object content"
[ "$(pcode "${bauth[@]}" --data-binary "{\"prefix\":\"obj/${kb1:4:2}/\"}" "$base/push/list")" = 200 ] || fail "builder list: $(cat "$work/out")"
[ "$(pcode "${bauth[@]}" --data-binary "{\"keys\":[\"$kb1\"]}" "$base/push/has")" = 200 ] && grep -q '"missing":\[\]' "$work/out" || fail "builder has: $(cat "$work/out")"
[ "$(pcode "${bauth[@]}" --data-binary "{\"refs\":{\"ref/x86_64/test\":\"$hb1\"}}" "$base/push/refs")" = 403 ] || fail "a builder's ref push should be 403"
grep -q "builder box1" "$work/out" || fail "the 403 should name the builder: $(cat "$work/out")"
[ "$(code "$base/ref/x86_64/test")" = 200 ] && [ "$(cat "$work/out")" = "$h1" ] || fail "a builder moved a ref: $(cat "$work/out")"
[ "$(pcode -H "authorization: Bearer not-a-builder" -X PUT --data-binary @"$work/b1" "$base/push/$kb1")" = 401 ] || fail "an unlisted token should be 401"

# A cache token writes objects, and refs in its scope alone.
cref() { # cref TOKEN REF: the status of setting REF to p1's hash
    pcode -H "authorization: Bearer $1" --data-binary "{\"refs\":{\"$2\":\"$h1\"}}" "$base/push/refs"
}
[ "$(pcode -H "authorization: Bearer $ctoken" -X PUT --data-binary @"$work/b1" "$base/push/$kb1")" = 200 ] || fail "cache PUT object: $(cat "$work/out")"
[ "$(cref $ctoken "ref/cache/main/x86_64/abc/gcc~user-seed")" = 200 ] || fail "a cache ref in scope: $(cat "$work/out")"
[ "$(code "$base/ref/cache/main/x86_64/abc/gcc~user-seed")" = 200 ] && [ "$(cat "$work/out")" = "$h1" ] || fail "cache ref: $(cat "$work/out")"
[ "$(cref $ptoken ref/cache/pr-12/x86_64/abc/zlib)" = 200 ] || fail "a pull request's cache ref: $(cat "$work/out")"
for r in ref/cache/main/x86_64/abc/zlib ref/cache/mainx/x86_64/abc/zlib ref/cache/pr ref/x86_64/index ref/key/aa/bb; do
    [ "$(cref $ptoken $r)" = 403 ] || fail "a pull request's token wrote $r"
done
for r in ref/cache/pr-12/x86_64/abc/zlib ref/cache/mainx/x86_64/abc/zlib ref/cache/main ref/x86_64/index; do
    [ "$(cref $ctoken $r)" = 403 ] || fail "main's cache token wrote $r"
done
grep -q "cache ci: may not write" "$work/out" || fail "the 403 should name the token: $(cat "$work/out")"
echo "PASS"
