import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          SYNC_AUTH_TOKEN: "test-super-secret-bearer-token-32bytes-min",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
