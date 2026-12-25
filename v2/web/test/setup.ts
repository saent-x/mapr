import { applyD1Migrations, reset } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, vi } from 'vitest';
import { settleAll } from './helpers';

type Migrations = Parameters<typeof applyD1Migrations>[1];

beforeEach(async () => {
  await applyD1Migrations(env.DB, (env as unknown as { MIGRATIONS: Migrations }).MIGRATIONS);
});

afterEach(async () => {
  await settleAll();
  vi.restoreAllMocks();
  await reset();
});
