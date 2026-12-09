import { existsSync } from "node:fs";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// Use your private wrangler.jsonc if present, else the committed example.
const configPath = existsSync("./wrangler.jsonc") ? "./wrangler.jsonc" : "./wrangler.example.jsonc";

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				wrangler: { configPath },
				// Test-only stand-in for the deployed secret so the token
				// endpoints get past requireCreds and hit the (mocked) upstream.
				miniflare: {
					bindings: { STRAVA_CLIENT_SECRET: "test-secret" },
				},
			},
		},
	},
});
