// cf dev, cf build and cf deploy run the Worker through Vite with Cloudflare's plugin,
// which reads cloudflare.config.ts (wrangler is not used).
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [cloudflare()] });
