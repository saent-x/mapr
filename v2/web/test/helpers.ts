import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import type { ChangedEvent } from '../src/ingest';
import { Authenticator } from './authenticator';

export const ORIGIN = 'https://desk.test';

const background: ExecutionContext[] = [];

/** Wait for everything the requests left running, such as cache writes. */
export const settleAll = async () => {
  await Promise.all(background.splice(0).map((ctx) => waitOnExecutionContext(ctx)));
};

/** A browser: keeps cookies and sends Origin on writes. */
export class Browser {
  private readonly jar = new Map<string, string>();
  private ctx = createExecutionContext();

  /** `ai` stands in for the model binding. Pass another browser's `authenticator` to share its passkeys. */
  constructor(
    private readonly ai: (model: string, input: any) => unknown = () => Promise.reject(new Error('no model in this test')),
    readonly authenticator = new Authenticator(ORIGIN),
    private readonly vars: Partial<Env> = {},
  ) {}

  /** Wait for background work, such as caching and pins. */
  settled = () => waitOnExecutionContext(this.ctx);

  get env() {
    const ASSETS = { fetch: async () => new Response('<!doctype html><html><head><title>mapr</title></head><body></body></html>', { headers: { 'content-type': 'text/html', etag: '"x"' } }) } as unknown as Fetcher;
    return { ...env, ...this.vars, ASSETS, AI: { run: async (model: string, input: any) => this.ai(model, input) } as unknown as Ai };
  }

  async fetch(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
    const { json, ...rest } = init;
    const headers = new Headers(init.headers);
    if (json !== undefined) headers.set('content-type', 'application/json');
    if (init.method && !headers.has('origin')) headers.set('origin', ORIGIN);
    if (this.jar.size) headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    this.ctx = createExecutionContext();
    const req = new Request(ORIGIN + path, { ...rest, headers, body: json === undefined ? init.body : JSON.stringify(json) });
    const res = await worker.fetch(req as never, this.env, this.ctx);
    // A stream runs until it is read, so waiting for one nobody reads would hang.
    if (!res.headers.get('content-type')?.startsWith('text/event-stream')) background.push(this.ctx);
    for (const line of res.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (/max-age=0/i.test(line)) this.jar.delete(k!);
      else this.jar.set(k!, v!);
    }
    return res;
  }

  async call<T = Record<string, unknown>>(method: string, path: string, json?: unknown): Promise<{ status: number; body: T }> {
    const res = await this.fetch(path, { method, json });
    return { status: res.status, body: await res.json<T>() };
  }

  get cookies(): string[] {
    return [...this.jar.keys()];
  }

  async signUp(name = 'Ada'): Promise<{ user: { id: string; name: string }; recovery_code: string }> {
    const options = await this.call('POST', '/api/auth/register/options', { name });
    const credential = await this.authenticator.create(options.body);
    const r = await this.call<{ user: { id: string; name: string }; recovery_code: string }>('POST', '/api/auth/register/verify', { credential });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body;
  }

  async signIn(): Promise<{ status: number; body: Record<string, unknown> }> {
    const options = await this.call('POST', '/api/auth/login/options', {});
    return this.call('POST', '/api/auth/login/verify', { credential: await this.authenticator.get(options.body) });
  }
}

export type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

/** Stand in for the ingest server. Keys are path prefixes, or whole URLs for any other server. */
export function ingestServer(routes: Record<string, Handler>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== 'https://ingest.test') {
      const other = Object.keys(routes).find((p) => url.href.startsWith(p));
      if (!other) throw new Error(`unexpected request to ${url.origin}`);
      return routes[other]!(url, init);
    }
    if (new Headers(init?.headers).get('authorization') !== 'Bearer test-token') return new Response(null, { status: 401 });
    const hit = Object.keys(routes).find((p) => url.pathname.startsWith(p));
    return hit ? routes[hit]!(url, init) : Response.json({ error: 'not found' }, { status: 404 });
  });
}

/** What /v1/events sends: no `regions`. */
export const eventsPage = (events: ChangedEvent[], next = `${new Date().toISOString()}~1`) =>
  Response.json({ count: events.length, next, more: false, events: events.map(({ regions: _, ...e }) => e) });

/** A Workers AI text stream in the shape the binding returns. */
export function aiStream(pieces: string[], neuronsEach = 1): ReadableStream<Uint8Array> {
  const lines = [
    ...pieces.map((content) => ({ choices: [{ delta: { content } }], usage: { neurons: neuronsEach } })),
    { choices: [], usage: { neurons: 0 } },
    { response: '', usage: { neurons: pieces.length * neuronsEach } },
  ].map((d) => `data: ${JSON.stringify(d)}\n\n`);
  return new Blob([...lines, 'data: [DONE]\n\n']).stream();
}

/** The events of a server-sent stream, in order. */
export async function readSse(res: Response): Promise<Array<{ event: string; data: any }>> {
  return (await res.text())
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const [, event, data] = /^event: (.+)\ndata: (.+)$/s.exec(block)!;
      return { event: event!, data: JSON.parse(data!) };
    });
}

export const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error('timed out waiting');
};
