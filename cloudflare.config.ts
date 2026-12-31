// boogie-build: the served store, read-only from the R2 bucket forge push fills (see
// src/index.ts and README.md). Served at https://boogie.build only.
//
// With --mode cache, boogie-cache: the same Worker for the compiler cache (README "The
// compiler cache"), at https://cache.boogie.build, with a bucket and tokens of its own.
import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => ({
	worker: {
		name: mode === "cache" ? "boogie-cache" : "boogie-build",
		compatibilityDate: "2026-12-01",
		entrypoint: "src/index.ts",
		domains: [mode === "cache" ? "cache.boogie.build" : "boogie.build"],
		workersDev: false,
		previewUrls: false,
		env: {
			STORE: bindings.r2({
				name: mode === "cache" ? "boogie-cache" : "boogie-build",
			}),
			// The push secrets, which new-push-token sets on the deployed Worker. Declared
			// only for cf dev, where a binding is how .dev.vars reaches the Worker: declared
			// for a deploy they would be required, and the first deploy comes before them.
			...(mode === "development" && {
				PUSH_TOKEN_SHA256: bindings.secret(),
				BUILDER_TOKENS_SHA256: bindings.secret(),
				CACHE_TOKENS_SHA256: bindings.secret(),
			}),
		},
	},
}));
