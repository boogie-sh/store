// forge push's side of the served store: writing objects and refs, only ever adding (see
// README "Push"). Every request needs a token (Authorization: Bearer); the Worker keeps
// only sha256s. The push token (PUSH_TOKEN_SHA256) writes objects and refs. A builder
// token (one line of BUILDER_TOKENS_SHA256 each: "<sha256> <name>") writes objects only:
// federated builders (PLAN "Federated builders") send what they built, and only the
// coordinator, with the push token, makes it reachable. A cache token (one line of
// CACHE_TOKENS_SHA256 each: "<sha256> <name> <scope>") writes objects, and the refs under
// ref/cache/<scope>/ (README "The compiler cache"). Objects are checked against their names by
// R2 itself (put's sha256 option), so nothing lands under a name it doesn't hash to. A
// ref is written only if the object it names is already here, so a reader never meets a
// ref to a missing object.
//
//   POST /push/list     {prefix, cursor?}       -> {keys, cursor?}   one page of obj/<xx>/
//   POST /push/has      {keys: ["obj/..."]}      -> {missing}         which of them are not here
//   POST /push/objects  a tar of objects         -> {stored}          names obj/<xx>/<sha256>-<mode>
//   PUT  /push/obj/...  one object (<= 100 MB)   -> {stored}
//   POST /push/mpu/create?key=obj/...            -> {uploadId}        bigger objects, in parts
//   PUT  /push/mpu/part?key=&uploadId=&part=N    -> {etag}
//   POST /push/mpu/complete?key=&uploadId=  {parts: [{partNumber, etag}]} -> {stored}
//   POST /push/mpu/abort?key=&uploadId=
//   POST /push/refs     {refs: {"ref/...": "<sha256>"}} -> {stored}

import type { Env } from "./index";
import { HASH, IMMUTABLE, REF, SHORT, isObjKey, objKey } from "./names";

const OCTET = "application/octet-stream";
const MAX_TAR_ENTRY = 16 << 20; // the client sends bigger objects one by one
const PUT_CONCURRENCY = 16;
const MAX_REFS = 500;
const MAX_HAS = 1000;

export async function push(req: Request, env: Env): Promise<Response> {
  const who = await authorized(req, env);
  if (!who) {
    return json(401, { error: "push needs a valid token" });
  }
  const url = new URL(req.url);
  const path = url.pathname;
  try {
    if (req.method === "POST" && path === "/push/list") return await list(req, env);
    if (req.method === "POST" && path === "/push/has") return await has(req, env);
    if (req.method === "POST" && path === "/push/objects") return await objects(req, env);
    if (req.method === "PUT" && path.startsWith("/push/obj/")) return await putOne(req, env, path.slice("/push/".length));
    if (path.startsWith("/push/mpu/")) return await multipart(req, env, url);
    if (req.method === "POST" && path === "/push/refs") {
      if (!who.refs) return json(403, { error: `${who.name}: a builder token writes objects only` });
      return await refs(req, env, who);
    }
  } catch (e) {
    if (e instanceof BadRequest) return json(400, { error: e.message });
    throw e;
  }
  return json(404, { error: "no such push request" });
}

class BadRequest extends Error {}

// Who holds a token, and the refs it may write (none without refs).
interface Who {
  name: string;
  refs?: (ref: string) => boolean;
}

const SCOPE = /^[A-Za-z0-9][A-Za-z0-9_-]*\*?$/;

// inScope says whether ref is one of the cache's in scope.
function inScope(ref: string, scope: string): boolean {
  const m = /^ref\/cache\/([^/]+)\/./.exec(ref);
  if (!m) return false;
  return scope.endsWith("*") ? m[1].startsWith(scope.slice(0, -1)) : m[1] === scope;
}

// authorized is who the request's token is, or null. No secret set: read-only.
async function authorized(req: Request, env: Env): Promise<Who | null> {
  const m = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const got = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m[1])));
  const tokens: [string, Who][] = [[(env.PUSH_TOKEN_SHA256 ?? "").trim(), { name: "push token", refs: () => true }]];
  for (const line of (env.BUILDER_TOKENS_SHA256 ?? "").split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (hash) tokens.push([hash, { name: `builder ${name || "?"}` }]);
  }
  for (const line of (env.CACHE_TOKENS_SHA256 ?? "").split("\n")) {
    const [hash, name, scope] = line.trim().split(/\s+/);
    if (hash && scope && SCOPE.test(scope)) tokens.push([hash, { name: `cache ${name}`, refs: (r) => inScope(r, scope) }]);
  }
  let who: Who | null = null;
  for (const [hash, holder] of tokens) {
    const want = hash.toLowerCase();
    if (!HASH.test(want)) continue;
    const exp = new Uint8Array(want.match(/../g)!.map((b) => parseInt(b, 16)));
    if (crypto.subtle.timingSafeEqual(got, exp) && who === null) who = holder; // both 32 bytes; compare all
  }
  return who;
}

// ---- listing ----

async function list(req: Request, env: Env): Promise<Response> {
  const body = (await req.json()) as { prefix?: string; cursor?: string };
  if (!body.prefix || !/^obj\/[0-9a-f]{2}\/$/.test(body.prefix)) {
    throw new BadRequest("prefix must be obj/<xx>/");
  }
  const page = await env.STORE.list({ prefix: body.prefix, cursor: body.cursor || undefined, limit: 1000 });
  return json(200, { keys: page.objects.map((o) => o.key), cursor: page.truncated ? page.cursor : undefined });
}

// has answers which of up to MAX_HAS objects are not in the store: what a coordinator
// checks before it writes a build's key ref (boogie's PLAN "Federated builders"), in
// one request instead of one per object, and what a builder need not send again.
async function has(req: Request, env: Env): Promise<Response> {
  const body = (await req.json()) as { keys?: unknown };
  const keys = body.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_HAS) throw new BadRequest(`keys: 1 to ${MAX_HAS} objects`);
  for (const k of keys) {
    if (typeof k !== "string" || !isObjKey(k)) throw new BadRequest(`${String(k)}: not obj/<xx>/<sha256>-<mode>`);
  }
  const missing: string[] = [];
  await pool(keys as string[], async (k) => {
    if (!(await env.STORE.head(k))) missing.push(k);
  });
  missing.sort();
  return json(200, { missing });
}

// ---- objects ----

function objectPut(env: Env, key: string, body: ReadableStream | ArrayBuffer | Uint8Array): Promise<R2Object | null> {
  if (!isObjKey(key)) throw new BadRequest(`${key}: not obj/<xx>/<sha256>-<mode>`);
  const sha256 = key.slice(7, 71);
  return env.STORE.put(key, body, { sha256, httpMetadata: { cacheControl: IMMUTABLE, contentType: OCTET } });
}

// R2 refuses content that doesn't match the sha256 option; say which object it was.
async function checked(key: string, p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (e) {
    throw new BadRequest(`${key}: not stored (does it hash to its name?): ${(e as Error).message}`);
  }
}

async function putOne(req: Request, env: Env, key: string): Promise<Response> {
  const n = Number(req.headers.get("content-length"));
  if (!req.body || !Number.isFinite(n) || n < 0) throw new BadRequest("PUT needs Content-Length");
  const body = req.body.pipeThrough(new FixedLengthStream(n));
  await checked(key, objectPut(env, key, body));
  return json(200, { stored: 1 });
}

// objects stores every file in a tar (ustar; pax headers and directories skipped), PUT_CONCURRENCY at a
// time. The whole request fails if one entry does.
async function objects(req: Request, env: Env): Promise<Response> {
  if (!req.body) throw new BadRequest("no body");
  const r = new Reader(req.body);
  const inflight = new Set<Promise<void>>();
  let stored = 0;
  for (;;) {
    const hdr = await r.read(512);
    if (!hdr) throw new BadRequest("tar ends without its end blocks");
    if (hdr.every((b) => b === 0)) break;
    const name = tarString(hdr, 0, 100);
    const prefix = tarString(hdr, 345, 155);
    const size = parseInt(tarString(hdr, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(hdr[156]);
    if (!Number.isSafeInteger(size) || size < 0) throw new BadRequest(`${name}: bad size`);
    const padded = Math.ceil(size / 512) * 512;
    if (type === "x" || type === "g" || type === "5") {
      // pax headers, directories
      await r.skip(padded);
      continue;
    }
    const key = prefix ? `${prefix}/${name}` : name;
    if (type !== "0" && type !== "\0") throw new BadRequest(`${key}: not a regular file`);
    if (size > MAX_TAR_ENTRY) throw new BadRequest(`${key}: over ${MAX_TAR_ENTRY} bytes: PUT it alone`);
    const data = await r.read(size);
    if (!data) throw new BadRequest(`${key}: truncated`);
    await r.skip(padded - size);
    const p = checked(key, objectPut(env, key, data)).finally(() => inflight.delete(p));
    inflight.add(p);
    stored++;
    if (inflight.size >= PUT_CONCURRENCY) await Promise.race(inflight);
  }
  await Promise.all(inflight);
  return json(200, { stored });
}

function tarString(b: Uint8Array, off: number, len: number): string {
  const f = b.subarray(off, off + len);
  const end = f.indexOf(0);
  return new TextDecoder().decode(end < 0 ? f : f.subarray(0, end));
}

// Reader reads exact byte counts from a stream.
class Reader {
  private r: ReadableStreamDefaultReader<Uint8Array>;
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  constructor(s: ReadableStream<Uint8Array>) {
    this.r = s.getReader();
  }
  // read returns the next n bytes, or null at the end of the stream (or short of n).
  async read(n: number): Promise<Uint8Array | null> {
    const chunks: Uint8Array[] = [];
    let have = 0;
    while (have < n) {
      if (this.buf.length === 0) {
        const { done, value } = await this.r.read();
        if (done) return null;
        this.buf = value;
        continue;
      }
      const take = Math.min(n - have, this.buf.length);
      chunks.push(this.buf.subarray(0, take));
      this.buf = this.buf.subarray(take);
      have += take;
    }
    if (chunks.length === 1) return chunks[0].slice();
    const out = new Uint8Array(n);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
  async skip(n: number): Promise<void> {
    if (n > 0 && !(await this.read(n))) throw new BadRequest("tar truncated");
  }
}

// ---- multipart: objects over one request ----
// Parts go to a staging key; complete copies it to its name through put's sha256 check,
// so a bad upload never appears under a real name.

function stagingKey(key: string, uploadId: string): string {
  return `push/staging/${key}/${uploadId}`;
}

async function multipart(req: Request, env: Env, url: URL): Promise<Response> {
  const key = url.searchParams.get("key") ?? "";
  if (!isObjKey(key)) throw new BadRequest("key must be obj/<xx>/<sha256>-<mode>");
  const op = url.pathname.slice("/push/mpu/".length);
  if (req.method === "POST" && op === "create") {
    // The staging key needs an upload id before there is one: a random one, then R2's.
    const tmp = crypto.randomUUID();
    const mpu = await env.STORE.createMultipartUpload(stagingKey(key, tmp));
    return json(200, { uploadId: `${tmp}.${mpu.uploadId}` });
  }
  const id = url.searchParams.get("uploadId") ?? "";
  const dot = id.indexOf(".");
  if (dot < 1) throw new BadRequest("bad uploadId");
  const staging = stagingKey(key, id.slice(0, dot));
  const mpu = env.STORE.resumeMultipartUpload(staging, id.slice(dot + 1));
  if (req.method === "PUT" && op === "part") {
    const part = Number(url.searchParams.get("part"));
    const n = Number(req.headers.get("content-length"));
    if (!Number.isInteger(part) || part < 1 || !req.body || !Number.isFinite(n)) throw new BadRequest("bad part");
    const up = await mpu.uploadPart(part, req.body.pipeThrough(new FixedLengthStream(n)));
    return json(200, { etag: up.etag });
  }
  if (req.method === "POST" && op === "abort") {
    await mpu.abort();
    return json(200, {});
  }
  if (req.method === "POST" && op === "complete") {
    const body = (await req.json()) as { parts?: R2UploadedPart[] };
    if (!body.parts?.length) throw new BadRequest("no parts");
    await mpu.complete(body.parts);
    try {
      const o = await env.STORE.get(staging);
      if (!o) throw new BadRequest("the completed upload is gone");
      await checked(key, objectPut(env, key, o.body.pipeThrough(new FixedLengthStream(o.size))));
    } finally {
      await env.STORE.delete(staging);
    }
    return json(200, { stored: 1 });
  }
  throw new BadRequest("no such multipart request");
}

// ---- refs ----

async function refs(req: Request, env: Env, who: Who): Promise<Response> {
  const body = (await req.json()) as { refs?: Record<string, string> };
  const entries = Object.entries(body.refs ?? {});
  if (entries.length === 0 || entries.length > MAX_REFS) throw new BadRequest(`1 to ${MAX_REFS} refs`);
  for (const [name, hash] of entries) {
    if (!REF.test(name)) throw new BadRequest(`${name}: not a ref`);
    if (!HASH.test(hash)) throw new BadRequest(`${name}: ${hash} is not a sha256`);
  }
  const not = entries.find(([name]) => !who.refs?.(name));
  if (not) return json(403, { error: `${who.name}: may not write ${not[0]}` });
  const missing: string[] = [];
  await pool(entries, async ([name, hash]) => {
    if (!(await env.STORE.head(objKey(hash)))) missing.push(`${name} -> ${hash}`);
  });
  if (missing.length) {
    return json(409, { error: "refs name objects that are not here: push those first", missing });
  }
  await pool(entries, ([name, hash]) =>
    env.STORE.put(name, hash + "\n", { httpMetadata: { cacheControl: SHORT, contentType: OCTET } }),
  );
  return json(200, { stored: entries.length });
}

async function pool<T>(items: T[], fn: (t: T) => Promise<unknown>): Promise<void> {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(PUT_CONCURRENCY, items.length) }, worker));
}

function json(status: number, v: unknown): Response {
  return new Response(JSON.stringify(v) + "\n", {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
