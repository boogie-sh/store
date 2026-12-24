// darnix-store: the served store, read-only from the R2 bucket forge push fills (see
// src/index.ts and README.md). Served at https://darnix-store.<subdomain>.workers.dev
// until a domain is routed to it.
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "darnix-store",
		compatibilityDate: "2026-12-01",
		entrypoint: "src/index.ts",
		workersDev: true,
		previewUrls: false,
		env: {
			STORE: bindings.r2({
				name: "darnix-store",
			}),
		},
	},
});
