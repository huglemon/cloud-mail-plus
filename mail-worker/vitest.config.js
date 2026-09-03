import { defineConfig } from 'vitest/config';

// Unit and service tests run in Node so `pnpm test` is deterministic and never
// contacts Cloudflare. Worker-runtime integration tests will use a separate
// config after the Workers Vitest dependency is upgraded in a reviewed change.
export default defineConfig({
	test: {
		pool: 'threads',
		testTimeout: 10_000,
	},
});
