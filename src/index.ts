// boogie-build: the served store, read-only, from an R2 bucket that `forge push` fills
// (see README "Repositories" and PLAN "The published store").
//
//   /obj/<xx>/<sha256>-<mode>, /ref/...      the store's own files, as they are on disk
//   /<arch>/[<layer>/]<tag>/index.json       the tag's index (served under that name)
//   /<arch>/[<layer>/]<tag>/packages/<name>-<version>.pkg.tar.zst
//   /<arch>/[<layer>/]<tag>/logs/<name>-<version>.log
//   /<arch>/[<layer>/]<tag>/sources/<name>-<version>.src.tar.zst   its source: an assembly (assembly.ts)
//   /<arch>/[<layer>/]current/...            the same for the current index
//   directories (ending in /)                listings, for people
//
// A routed name is the object itself, not a redirect to it, so it is saved under its own
// name (index.json, not a hash). Tags never move, so what a tag names is cached for good;
// "current" moves, so for a minute.
//
// forge push writes through /push/ (see push.ts), with a bearer token whose sha256 is the
// PUSH_TOKEN_SHA256 secret, or a builder's in BUILDER_TOKENS_SHA256 (objects only);
// without either secret nothing writes.

import { HASH, IMMUTABLE, OBJ, REF, SHORT, objKey } from "./names";
import { push } from "./push";
import { type Assembly, parse, stream } from "./assembly";

export interface Env {
  STORE: R2Bucket;
  // Lowercase hex sha256 of the push token. Unset: read-only.
  PUSH_TOKEN_SHA256?: string;
  // Builder tokens, which write objects but no refs: a line "<sha256> <name>" each.
  BUILDER_TOKENS_SHA256?: string;
  // The compiler cache's tokens, which write objects and the refs of their scope: a line
  // "<sha256> <name> <scope>" each; a scope ending in * is every scope that starts so.
  CACHE_TOKENS_SHA256?: string;
}

const ARCHES = ["x86_64", "aarch64"];
const LAYERS = ["user"];
const CURRENT = "current";
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const MAX_CHAIN = 10000;
const MAX_LISTING = 20000; // entries in one store listing (an obj/<xx>/ shard has a few hundred)

interface Entry {
  version: string;
  key: string;
  sha256: string;
  source?: string; // the assembly of its build's source archive
}
interface Index {
  packages: Record<string, Entry>;
}
interface TagSet {
  previous?: string;
  tags: Record<string, string>;
}
interface BuildRecord {
  log?: string;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(req.url).pathname.startsWith("/push/")) {
      return push(req, env);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const url = new URL(req.url);
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return notFound();
    }
    if ((path.startsWith("/obj/") || path.startsWith("/ref/")) && !path.endsWith("/")) {
      return serveFile(req, env, path.slice(1));
    }
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: "GET" });
    const hit = await cache.match(cacheKey);
    if (hit) {
      return req.method === "HEAD" ? new Response(null, hit) : hit;
    }
    const got = await view(env, path, url);
    if (!(got instanceof Response) && got.assembly) {
      return serveAssembly(req, env, got.hash, got.cc);
    }
    if (!(got instanceof Response)) {
      // A named file: its bytes under its name, with its type (never a redirect to the
      // object, which a browser would save under the hash).
      return serveObject(req, env, objKey(got.hash), got.cc, got.type);
    }
    const res = got;
    if (res.status < 500 && !res.headers.get("cache-control")?.includes("no-store")) {
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    return req.method === "HEAD" ? new Response(null, res) : res;
  },
} satisfies ExportedHandler<Env>;

// ---- the store's files ----

async function serveFile(req: Request, env: Env, key: string): Promise<Response> {
  const m = OBJ.exec(key);
  if (m ? m[1] !== m[2].slice(0, 2) : !REF.test(key)) {
    return notFound();
  }
  return serveObject(req, env, key);
}

// serveObject serves the bucket's key: Range, conditional requests and HEAD. cc and type
// override the stored Cache-Control and the default octet-stream type.
async function serveObject(req: Request, env: Env, key: string, cc?: string, type?: string): Promise<Response> {
  if (req.method === "HEAD") {
    const o = await env.STORE.head(key);
    if (!o) return notFound();
    const h = fileHeaders(o, key, cc, type);
    h.set("content-length", String(o.size));
    return new Response(null, { headers: h });
  }
  let o: R2Object | R2ObjectBody | null;
  try {
    o = await env.STORE.get(key, { range: req.headers, onlyIf: req.headers });
  } catch {
    return new Response("range not satisfiable\n", { status: 416 });
  }
  if (!o) return notFound();
  const h = fileHeaders(o, key, cc, type);
  if (!("body" in o)) {
    return new Response(null, { status: 304, headers: h });
  }
  if (req.headers.has("range") && o.range) {
    const r = o.range as { offset?: number; length?: number; suffix?: number };
    const start = r.suffix !== undefined ? o.size - r.suffix : (r.offset ?? 0);
    const length = r.suffix !== undefined ? r.suffix : (r.length ?? o.size - start);
    h.set("content-range", `bytes ${start}-${start + length - 1}/${o.size}`);
    h.set("content-length", String(length));
    return new Response(o.body, { status: 206, headers: h });
  }
  h.set("content-length", String(o.size));
  return new Response(o.body, { headers: h });
}

// serveAssembly serves what the assembly h makes (see assembly.ts): one Range, HEAD and
// If-None-Match; its ETag is the result's sha256. Not through the Cache API, which would
// hold the whole file and answer ranges with it: the parts are objects, each cached by
// R2 and the CDN as they are.
async function serveAssembly(req: Request, env: Env, h: string, cc: string): Promise<Response> {
  const a = await getJSON<Assembly>(env, objKey(h));
  const parts = parse(a);
  if (!a || !parts) return new Response("assembly unreadable\n", { status: 502, headers: { "cache-control": "no-store" } });
  const etag = `"${a.sha256}"`;
  const hd = new Headers({ "accept-ranges": "bytes", "content-type": "application/octet-stream", "cache-control": cc, etag });
  if (req.headers.get("if-none-match")?.split(",").some((t) => t.trim() === etag)) {
    return new Response(null, { status: 304, headers: hd });
  }
  let start = 0;
  let end = a.size;
  let status = 200;
  const range = req.headers.get("range");
  const ifRange = req.headers.get("if-range");
  if (range && (!ifRange || ifRange === etag)) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      if (m[1] === "") {
        start = Math.max(0, a.size - Number(m[2]));
      } else {
        start = Number(m[1]);
        if (m[2] !== "") end = Math.min(a.size, Number(m[2]) + 1);
      }
      if (start >= end) {
        hd.set("content-range", `bytes */${a.size}`);
        return new Response("range not satisfiable\n", { status: 416, headers: hd });
      }
      status = 206;
      hd.set("content-range", `bytes ${start}-${end - 1}/${a.size}`);
    }
  }
  hd.set("content-length", String(end - start));
  if (req.method === "HEAD") return new Response(null, { status, headers: hd });
  // A FixedLengthStream, so that the response has its Content-Length, not chunks.
  const body = stream(env.STORE, parts, start, end).pipeThrough(new FixedLengthStream(end - start));
  return new Response(body, { status, headers: hd });
}

function fileHeaders(o: R2Object, key: string, cc?: string, type?: string): Headers {
  const h = new Headers();
  o.writeHttpMetadata(h);
  h.set("etag", o.httpEtag);
  h.set("accept-ranges", "bytes");
  h.set("content-type", type ?? "application/octet-stream");
  if (cc) {
    h.set("cache-control", cc);
  } else if (!h.has("cache-control")) {
    h.set("cache-control", key.startsWith("obj/") ? IMMUTABLE : SHORT);
  }
  return h;
}

// ---- the view: names routed to objects ----

// A file the view names: an object, served under the view's name.
interface Named {
  hash: string;
  assembly?: boolean; // hash is an assembly: the file is what it makes (assembly.ts)
  cc: string;
  type: string;
}

async function view(env: Env, path: string, url: URL): Promise<Response | Named> {
  const dir = path.endsWith("/");
  const parts = path.split("/").filter((p) => p !== "");
  if (parts.length === 0) {
    return listing(path, [...ARCHES.map((a) => a + "/"), "obj/", "ref/"], SHORT);
  }
  if (parts[0] === "obj" || parts[0] === "ref") {
    return dir ? storeListing(env, path) : slash(url, SHORT);
  }
  const arch = parts[0];
  if (!ARCHES.includes(arch)) return notFound();
  let name = arch;
  let i = 1;
  if (parts.length > 1 && LAYERS.includes(parts[1])) {
    name = arch + "/" + parts[1];
    i = 2;
  }
  if (parts.length === i) {
    if (!dir) return slash(url, SHORT);
    const tags = await allTags(env, name);
    const names = [CURRENT + "/", ...Object.keys(tags).sort().reverse().map((t) => t + "/")];
    if (i === 1) names.push(...LAYERS.map((l) => l + "/"));
    return listing(path, names, SHORT);
  }
  const tag = parts[i];
  const rest = parts.slice(i + 1);
  const cc = tag === CURRENT ? SHORT : IMMUTABLE;
  const idxHash = tag === CURRENT ? await ref(env, `ref/${name}/index`) : await tagIndex(env, name, tag);
  if (!idxHash) return notFound();

  if (rest.length === 0) {
    return dir ? listing(path, ["index.json", "packages/", "logs/", "sources/"], cc) : slash(url, cc);
  }
  if (rest.length === 1 && rest[0] === "index.json") {
    return { hash: idxHash, cc, type: "application/json" };
  }
  if (rest[0] !== "packages" && rest[0] !== "logs" && rest[0] !== "sources") return notFound();
  if (rest.length > 2) return notFound();
  const idx = await getJSON<Index>(env, objKey(idxHash));
  if (!idx?.packages) return new Response("index unreadable\n", { status: 502 });
  const suffix = ({ packages: ".pkg.tar.zst", logs: ".log", sources: ".src.tar.zst" } as Record<string, string>)[rest[0]];
  const byFile = new Map<string, Entry>();
  for (const [pkg, e] of Object.entries(idx.packages)) {
    if (rest[0] !== "sources" || (e.source && HASH.test(e.source))) {
      byFile.set(`${pkg}-${e.version}${suffix}`, e);
    }
  }
  if (rest.length === 1) {
    return dir ? listing(path, [...byFile.keys()].sort(), cc) : slash(url, cc);
  }
  const e = byFile.get(rest[1]);
  if (!e) return notFound();
  if (rest[0] === "packages") {
    return HASH.test(e.sha256) ? { hash: e.sha256, cc, type: "application/octet-stream" } : notFound();
  }
  if (rest[0] === "sources") {
    return { hash: e.source!, assembly: true, cc, type: "application/octet-stream" };
  }
  if (!HASH.test(e.key)) return notFound();
  const recHash = await ref(env, `ref/key/${e.key.slice(0, 2)}/${e.key}`);
  const rec = recHash ? await getJSON<BuildRecord>(env, objKey(recHash)) : null;
  // A build's log never changes, but a record may be fetched later (frozen builds).
  return rec?.log && HASH.test(rec.log) ? { hash: rec.log, cc, type: "text/plain; charset=utf-8" } : notFound();
}

// A directory of the store's own files (obj/, obj/<xx>/, ref/...), as the bucket has
// them: its subdirectories, then its files with their sizes.
async function storeListing(env: Env, path: string): Promise<Response> {
  const prefix = path.slice(1);
  if (!/^(obj|ref)\/([A-Za-z0-9_+-][A-Za-z0-9._+-]*\/)*$/.test(prefix)) return notFound();
  const dirs: string[] = [];
  const sizes = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const page = await env.STORE.list({ prefix, delimiter: "/", cursor, limit: 1000 });
    for (const d of page.delimitedPrefixes) dirs.push(d.slice(prefix.length));
    for (const o of page.objects) sizes.set(o.key.slice(prefix.length), o.size);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && dirs.length + sizes.size < MAX_LISTING);
  if (dirs.length === 0 && sizes.size === 0 && prefix !== "obj/" && prefix !== "ref/") {
    return notFound();
  }
  return listing(path, [...dirs.sort(), ...[...sizes.keys()].sort()], SHORT, sizes);
}

// The index the tag names, or null: the newest tag set that mentions it decides ("" is a
// deleted tag), as in forge's repo.Tags.
async function tagIndex(env: Env, name: string, tag: string): Promise<string | null> {
  if (!TAG.test(tag) || tag === CURRENT || LAYERS.includes(tag)) return null;
  let h = await ref(env, `ref/${name}/tags`);
  for (let n = 0; h && n < MAX_CHAIN; n++) {
    const ts = await getJSON<TagSet>(env, objKey(h));
    if (!ts?.tags) return null;
    if (Object.hasOwn(ts.tags, tag)) {
      const idx = ts.tags[tag];
      return HASH.test(idx) ? idx : null;
    }
    h = ts.previous && HASH.test(ts.previous) ? ts.previous : null;
  }
  return null;
}

async function allTags(env: Env, name: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  let h = await ref(env, `ref/${name}/tags`);
  for (let n = 0; h && n < MAX_CHAIN; n++) {
    const ts = await getJSON<TagSet>(env, objKey(h));
    if (!ts?.tags) break;
    for (const [t, idx] of Object.entries(ts.tags)) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (HASH.test(idx)) out[t] = idx;
    }
    h = ts.previous && HASH.test(ts.previous) ? ts.previous : null;
  }
  return out;
}

async function ref(env: Env, key: string): Promise<string | null> {
  const o = await env.STORE.get(key);
  if (!o) return null;
  const h = (await o.text()).trim();
  return HASH.test(h) ? h : null;
}

async function getJSON<T>(env: Env, key: string): Promise<T | null> {
  const o = await env.STORE.get(key);
  if (!o) return null;
  try {
    return (await o.json()) as T;
  } catch {
    return null;
  }
}

// ---- responses ----

function slash(url: URL, cc: string): Response {
  const to = new URL(url.toString());
  to.pathname += "/";
  return new Response(null, { status: 301, headers: { location: to.toString(), "cache-control": cc } });
}

function notFound(): Response {
  // Never cached: a tag or a publish may make it exist a moment later.
  return new Response("not found\n", { status: 404, headers: { "cache-control": "no-store" } });
}

function listing(path: string, names: string[], cc: string, sizes?: Map<string, number>): Response {
  const esc = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const items = names
    .map((n) => {
      const size = sizes?.get(n);
      const tail = size === undefined ? "" : ` <small>${size.toLocaleString("en-US")}</small>`;
      return `<li><a href="${esc(encodeURI(n))}">${esc(n)}</a>${tail}</li>`;
    })
    .join("\n");
  const up = path === "/" ? "" : '<li><a href="../">../</a></li>\n';
  const body = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>boogie ${esc(path)}</title></head>
<body><h1>boogie ${esc(path)}</h1>
<ul>
${up}${items}
</ul></body></html>
`;
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": cc } });
}
