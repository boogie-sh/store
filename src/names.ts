// The store's names and caching, shared by the read side (index.ts) and push.ts.

export const IMMUTABLE = "public, max-age=31536000, immutable"; // obj/: names are content
export const SHORT = "public, max-age=60"; // ref/: refs move
export const HASH = /^[0-9a-f]{64}$/;
export const OBJ = /^obj\/([0-9a-f]{2})\/([0-9a-f]{64})-[0-7]{4}$/;
export const REF = /^ref(\/[A-Za-z0-9_+-][A-Za-z0-9._+~-]*)+$/; // ~: a cache's gcc~user-seed

// objKey is a data object's key (mode 0644): records, indexes, packages, logs, sources.
export function objKey(hash: string): string {
  return `obj/${hash.slice(0, 2)}/${hash}-0644`;
}

// isObjKey says whether key names an object, in its own shard.
export function isObjKey(key: string): boolean {
  const m = OBJ.exec(key);
  return m !== null && m[1] === m[2].slice(0, 2);
}
