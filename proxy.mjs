// Preload (NODE_OPTIONS=--import ./proxy.mjs) for cf behind an HTTP proxy, as in a
// discobox: cf bundles its own undici, which reads its dispatcher from
// undici.globalDispatcher.2 and so never sees the proxy-aware one Node installs for
// NODE_USE_ENV_PROXY (undici.globalDispatcher.1). Hand it that one.
const d = globalThis[Symbol.for("undici.globalDispatcher.1")];
if (d && process.env.HTTPS_PROXY) {
  Object.defineProperty(globalThis, Symbol.for("undici.globalDispatcher.2"), {
    value: d,
    writable: true,
    configurable: true,
  });
}
