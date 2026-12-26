import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: { INGEST_TOKEN: 'test-token', INGEST_URL: 'https://ingest.test', MIGRATIONS: await readD1Migrations('./migrations') },
      },
      // Models are stubbed per test; nothing here may reach the real account.
      remoteBindings: false,
    }),
  ],
  test: { setupFiles: ['./test/setup.ts'] },
}));
