// Assemblies: files made of the store's objects, never stored whole (boogie's
// internal/assemble, PLAN "Source archives are assemblies, not files"). An assembly is a
// data object listing parts: bytes it holds (data, base64), which go out as they are, or
// an object, which goes out as one zstd frame of raw blocks:
//
//   28 b5 2f fd 00 38      magic, no flags, a 128 KiB window
//   per 128 KiB block of the object (the last shorter; one empty block if it is empty):
//   3 bytes little-endian, size<<3 | last, then the block's bytes
//
// Framing needs no compressor, so what this serves is byte for byte what forge made,
// and has the assembly's sha256. Range requests are served by working out which parts,
// and which blocks of them, the range covers.

import { HASH, objKey } from "./names";

export const FORMAT = "assembly v1";
const BLOCK = 128 * 1024;
const FRAME_HEADER = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x38);

export interface Assembly {
  format: string;
  size: number;
  sha256: string;
  parts: { data?: string; object?: string; size?: number }[];
}

// A part, ready to serve: its bytes, or its object and size.
type Part = { data: Uint8Array } | { object: string; size: number };

function framedLen(n: number): number {
  return FRAME_HEADER.length + 3 * Math.max(1, Math.ceil(n / BLOCK)) + n;
}

function partLen(p: Part): number {
  return "data" in p ? p.data.length : framedLen(p.size);
}

// parse checks a and returns its parts, or null if this Worker can't serve it.
export function parse(a: Assembly | null): Part[] | null {
  if (!a || a.format !== FORMAT || !Array.isArray(a.parts) || !HASH.test(a.sha256)) return null;
  const out: Part[] = [];
  let total = 0;
  for (const p of a.parts) {
    if (p.object !== undefined) {
      if (!HASH.test(p.object) || !Number.isSafeInteger(p.size) || p.size! < 0) return null;
      out.push({ object: p.object, size: p.size! });
    } else {
      let bin: string;
      try {
        bin = atob(p.data ?? "");
      } catch {
        return null;
      }
      out.push({ data: Uint8Array.from(bin, (c) => c.charCodeAt(0)) });
    }
    total += partLen(out[out.length - 1]);
  }
  return total === a.size ? out : null;
}

// stream is the bytes [start, end) of what parts make.
export function stream(bucket: R2Bucket, parts: Part[], start: number, end: number): ReadableStream<Uint8Array> {
  const it = pieces(bucket, parts, start, end);
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const { value, done } = await it.next();
        if (done) c.close();
        else c.enqueue(value);
      } catch (err) {
        c.error(err);
      }
    },
    async cancel() {
      await it.return(undefined);
    },
  });
}

async function* pieces(bucket: R2Bucket, parts: Part[], start: number, end: number): AsyncGenerator<Uint8Array> {
  let off = 0;
  for (const p of parts) {
    const len = partLen(p);
    const s = Math.max(start - off, 0);
    const e = Math.min(end - off, len);
    off += len;
    if (e <= s) {
      if (off >= end) return;
      continue;
    }
    if ("data" in p) yield p.data.subarray(s, e);
    else yield* framed(bucket, p.object, p.size, s, e);
  }
}

// framed yields the bytes [s, e) of object hash's frame, reading only the blocks in it.
async function* framed(bucket: R2Bucket, hash: string, n: number, s: number, e: number): AsyncGenerator<Uint8Array> {
  const clip = function* (piece: Uint8Array, at: number) {
    const a = Math.max(s - at, 0);
    const b = Math.min(e - at, piece.length);
    if (b > a) yield piece.subarray(a, b);
  };
  const H = FRAME_HEADER.length;
  yield* clip(FRAME_HEADER, 0);
  if (e <= H) return;
  const blocks = Math.max(1, Math.ceil(n / BLOCK));
  const blockAt = (k: number) => H + k * (BLOCK + 3);
  const first = s < H ? 0 : Math.floor((s - H) / (BLOCK + 3));
  const last = Math.min(blocks - 1, Math.floor((e - 1 - H) / (BLOCK + 3)));
  const from = first * BLOCK;
  const to = Math.min(n, (last + 1) * BLOCK);
  let rd: Reader | null = null;
  if (to > from) {
    const o = await bucket.get(objKey(hash), { range: { offset: from, length: to - from } });
    if (!o) throw new Error(`object ${hash} is missing`);
    if (o.size !== n) throw new Error(`object ${hash} has ${o.size} bytes, not ${n}`);
    rd = new Reader(o.body);
  }
  try {
    for (let k = first; k <= last; k++) {
      const size = Math.min(BLOCK, n - k * BLOCK);
      const h = (size << 3) | (k === blocks - 1 ? 1 : 0);
      yield* clip(Uint8Array.of(h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff), blockAt(k));
      let at = blockAt(k) + 3;
      for (let left = size; left > 0; ) {
        const piece = await rd!.read(left);
        yield* clip(piece, at);
        at += piece.length;
        left -= piece.length;
      }
    }
  } finally {
    await rd?.cancel();
  }
}

// Reader reads a stream in pieces of at most what is asked.
class Reader {
  private r: ReadableStreamDefaultReader<Uint8Array>;
  private buf: Uint8Array | null = null;
  constructor(body: ReadableStream<Uint8Array>) {
    this.r = body.getReader();
  }
  async read(max: number): Promise<Uint8Array> {
    while (!this.buf || this.buf.length === 0) {
      const { value, done } = await this.r.read();
      if (done) throw new Error("object ended early");
      this.buf = value;
    }
    const out = this.buf.subarray(0, max);
    this.buf = this.buf.subarray(out.length);
    return out;
  }
  async cancel() {
    await this.r.cancel().catch(() => {});
  }
}
