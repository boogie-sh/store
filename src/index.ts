// forge-mirror: a content-addressed download cache on Cloudflare Workers + R2.
//
//   GET  /sha256/<hash>?url=<upstream>   the file with that sha256
//   HEAD /sha256/<hash>                  is it cached? (never fetches)
//   PUT  /sha256/<hash>                  upload the file yourself (token; for upstreams
//                                        that refuse the Worker)
//
// Each path also works as /sha256/<ab>/<hash> (ab: the hash's first two characters),
// which is how objects are stored: in R2 under sha256/<ab>/<hash>, the same layout as a
// pkg repository, so one bucket can hold both. Objects stored before that, under
// sha256/<hash>, are moved to the new key the first time they are asked for.
//
// On a miss the Worker downloads <upstream> and stores it in R2.
// R2 checks the sha256 itself while storing (put's `sha256` option), so content that
// doesn't match the hash is rejected and never cached. Filling the cache needs the bearer
// token, so nobody else can use the Worker to host arbitrary files. The Worker never holds
// the token itself, only its sha256 (FILL_TOKEN_SHA256, see new-token). Cached objects are
// public: they are identified by hash and are immutable.

export interface Env {
	CACHE: R2Bucket;
	// Lowercase hex sha256 of the fill token. Unset: read-only mirror.
	FILL_TOKEN_SHA256?: string;
	// Optional comma-separated list of upstream hosts allowed for fills, e.g.
	// "ftpmirror.gnu.org,github.com". Empty: any host.
	ALLOWED_HOSTS?: string;
	// Fills without Content-Length are buffered in memory; refuse above this (bytes).
	MAX_BUFFERED_BYTES?: string;
}

const PATH = /^\/sha256\/(?:([0-9a-f]{2})\/)?([0-9a-f]{64})$/;
const IMMUTABLE = "public, max-age=31536000, immutable";

export default {
	async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(req.url);
		if (url.pathname === "/") {
			return text(200, "forge-mirror: GET /sha256/<hash>?url=<upstream>\n");
		}
		const m = PATH.exec(url.pathname);
		if (!m || (m[1] !== undefined && m[1] !== m[2].slice(0, 2))) {
			return text(404, "not found: use /sha256/<64 lowercase hex chars>\n");
		}
		if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "PUT") return text(405, "method not allowed\n");
		const hash = m[2];
		const key = objectKey(hash);
		await migrate(env, hash);

		if (req.method === "PUT") return upload(req, env, key, hash);

		if (req.method === "HEAD") {
			const head = await env.CACHE.head(key);
			return head ? new Response(null, { headers: objectHeaders(head, hash) }) : new Response(null, { status: 404 });
		}

		// Whole-file requests can be answered from the edge cache, which is in front of R2.
		const ranged = req.headers.has("range");
		const edgeKey = new Request(`${url.origin}/sha256/${hash}`);
		if (!ranged) {
			const hit = await caches.default.match(edgeKey);
			if (hit) return hit;
		}

		let obj = await env.CACHE.get(key, { range: req.headers });
		if (!obj) {
			const failed = await fill(req, url, env, key, hash);
			if (failed) return failed;
			obj = await env.CACHE.get(key, { range: req.headers });
			if (!obj) return text(500, "stored object vanished\n");
		}

		const headers = objectHeaders(obj, hash);
		let status = 200;
		if (ranged && obj.range && "offset" in obj.range) {
			const start = obj.range.offset ?? 0;
			const length = obj.range.length ?? obj.size - start;
			headers.set("content-range", `bytes ${start}-${start + length - 1}/${obj.size}`);
			headers.set("content-length", String(length));
			status = 206;
		}
		const resp = new Response(obj.body, { status, headers });
		if (status === 200) ctx.waitUntil(caches.default.put(edgeKey, resp.clone()));
		return resp;
	},
} satisfies ExportedHandler<Env>;

// objectKey is where an object is stored in R2: sha256/<ab>/<hash>.
function objectKey(hash: string): string {
	return `sha256/${hash.slice(0, 2)}/${hash}`;
}

// migrate moves an object stored under the old flat key (sha256/<hash>) to objectKey.
// It costs one HEAD per request while old keys may still exist.
async function migrate(env: Env, hash: string): Promise<void> {
	const oldKey = `sha256/${hash}`;
	if (!(await env.CACHE.head(oldKey))) return;
	const old = await env.CACHE.get(oldKey);
	if (!old) return;
	if (!(await env.CACHE.head(objectKey(hash)))) {
		const fixed = new FixedLengthStream(old.size);
		old.body.pipeTo(fixed.writable).catch(() => {});
		await env.CACHE.put(objectKey(hash), fixed.readable, {
			sha256: hash, // as on every put: R2 checks the content again
			httpMetadata: old.httpMetadata,
			customMetadata: old.customMetadata,
		});
	} else {
		await old.body.cancel();
	}
	await env.CACHE.delete(oldKey);
}

// fill downloads the upstream file into R2. It returns an error response, or null on success.
async function fill(req: Request, url: URL, env: Env, key: string, hash: string): Promise<Response | null> {
	if (!(await authorized(req, env))) {
		return unauthorized("not cached; adding content to the cache requires the bearer token\n");
	}
	const target = url.searchParams.get("url");
	if (!target) return text(404, "not cached, and no ?url= to fetch it from\n");
	let upstreamURL: URL;
	try {
		upstreamURL = new URL(target);
	} catch {
		return text(400, "bad url\n");
	}
	if (upstreamURL.protocol !== "https:" && upstreamURL.protocol !== "http:") return text(400, "url must be http(s)\n");
	const allowed = (env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);
	if (allowed.length > 0 && !allowed.includes(upstreamURL.hostname)) {
		return text(403, `host ${upstreamURL.hostname} is not in ALLOWED_HOSTS\n`);
	}

	// identity: no transparent decompression, so the stored bytes are the file's bytes.
	const up = await fetch(upstreamURL.toString(), {
		redirect: "follow",
		headers: { "accept-encoding": "identity", "user-agent": "forge-mirror" },
	});
	if (!up.ok || !up.body) return text(502, `upstream ${target}: ${up.status} ${up.statusText}\n`);

	// R2 needs to know the length of a streamed body. Without Content-Length, buffer.
	let body: ReadableStream | ArrayBuffer;
	const len = Number(up.headers.get("content-length"));
	if (Number.isFinite(len) && len > 0) {
		const fixed = new FixedLengthStream(len);
		up.body.pipeTo(fixed.writable).catch(() => {}); // a short read fails the put below
		body = fixed.readable;
	} else {
		const max = Number(env.MAX_BUFFERED_BYTES ?? 100 * 1024 * 1024);
		body = await up.arrayBuffer();
		if (body.byteLength > max) return text(502, `upstream sent no Content-Length and more than ${max} bytes\n`);
	}

	const name = upstreamURL.pathname.split("/").pop() || hash;
	try {
		await env.CACHE.put(key, body, {
			sha256: hash, // R2 rejects the upload if the content doesn't hash to this
			httpMetadata: {
				contentType: "application/octet-stream",
				contentDisposition: `attachment; filename="${name.replace(/["\\]/g, "_")}"`,
			},
			customMetadata: { source: target, fetched: new Date().toISOString() },
		});
	} catch (e) {
		return text(502, `not cached: ${target} does not match sha256 ${hash} (${e instanceof Error ? e.message : e})\n`);
	}
	return null;
}

async function authorized(req: Request, env: Env): Promise<boolean> {
	const want = (env.FILL_TOKEN_SHA256 ?? "").trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(want)) return false; // no token configured: read-only mirror
	const m = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "");
	if (!m) return false;
	const got = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m[1])));
	const exp = new Uint8Array(want.match(/../g)!.map((b) => parseInt(b, 16)));
	return crypto.subtle.timingSafeEqual(got, exp); // both 32 bytes
}

// upload stores a file sent by the client. Like a fill it needs the token, and R2 rejects
// content that doesn't hash to the name, so a client can't put wrong bytes under a hash.
async function upload(req: Request, env: Env, key: string, hash: string): Promise<Response> {
	if (!(await authorized(req, env))) return unauthorized("uploading requires the bearer token\n");
	if (await env.CACHE.head(key)) return text(200, "already cached\n");
	const len = Number(req.headers.get("content-length"));
	if (!req.body || !Number.isFinite(len) || len <= 0) return text(411, "upload needs a Content-Length\n");
	const name = new URL(req.url).searchParams.get("name") ?? hash;
	try {
		await env.CACHE.put(key, req.body, {
			sha256: hash,
			httpMetadata: {
				contentType: "application/octet-stream",
				contentDisposition: `attachment; filename="${name.replace(/["\\/]/g, "_")}"`,
			},
			customMetadata: { source: "upload", fetched: new Date().toISOString() },
		});
	} catch (e) {
		return text(400, `not stored: content does not match sha256 ${hash} (${e instanceof Error ? e.message : e})\n`);
	}
	return text(201, "stored\n");
}

function unauthorized(msg: string): Response {
	const r = text(401, msg);
	r.headers.set("www-authenticate", 'Bearer realm="forge-mirror"');
	return r;
}

function objectHeaders(obj: R2Object, hash: string): Headers {
	const h = new Headers();
	obj.writeHttpMetadata(h);
	h.set("etag", `"${hash}"`);
	h.set("cache-control", IMMUTABLE);
	h.set("accept-ranges", "bytes");
	h.set("content-length", String(obj.size));
	h.set("x-content-sha256", hash);
	return h;
}

function text(status: number, body: string): Response {
	return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
