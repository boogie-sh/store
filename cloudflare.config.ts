// boogie-build: the served store, read-only from the R2 bucket forge push fills (see
// src/index.ts and README.md). Served at https://boogie.build only.
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "boogie-build",
		compatibilityDate: "2026-12-01",
		entrypoint: "src/index.ts",
		domains: ["boogie.build"],
		workersDev: false,
		previewUrls: false,
		env: {
			STORE: bindings.r2({
				name: "boogie-build",
			}),
		},
	},
});
