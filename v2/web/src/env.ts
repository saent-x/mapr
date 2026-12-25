import type { LiveHub } from './live';

export interface Env {
  LIVE: DurableObjectNamespace<LiveHub>;
  DB: D1Database;
  AI: Ai;
  ASSETS: Fetcher;
  RL_API: RateLimit;
  RL_AUTH: RateLimit;
  RL_ASK: RateLimit;
  INGEST_URL: string;
  /** Secret: `wrangler secret put INGEST_TOKEN`. */
  INGEST_TOKEN: string;
}

type MaprEnv = Env;

declare global {
  namespace Cloudflare {
    interface Env extends MaprEnv {}
    interface GlobalProps {
      mainModule: typeof import('./index');
      durableNamespaces: 'LiveHub';
    }
  }
}
