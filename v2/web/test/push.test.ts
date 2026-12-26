import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { compose, encrypt, pushAlerts, vapid } from '../src/push';
import { tick } from '../src/index';
import type { DeskEvent } from '../src/types';
import { fromBase64Url, MINUTE, toBase64Url } from '../src/util';
import { toDesk } from '../src/window';
import { live } from './fixtures';
import { Browser, eventsPage, ingestServer } from './helpers';

// The worked example of RFC 8291, section 5: both key pairs, published there.
const EXAMPLE = {
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  receiver: { d: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94', pub: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4' },
  sender: { d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', pub: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8' },
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const jwk = ({ d, pub }: { d: string; pub: string }): JsonWebKey => {
  const p = fromBase64Url(pub);
  return { kty: 'EC', crv: 'P-256', d, x: toBase64Url(p.slice(1, 33)), y: toBase64Url(p.slice(33)) };
};
const KEY = JSON.stringify(jwk(EXAMPLE.sender));
const ENDPOINT = 'https://updates.push.services.mozilla.com/wpush/v2/abc';
const subscription = (endpoint = ENDPOINT) => ({ endpoint, keys: { p256dh: EXAMPLE.receiver.pub, auth: EXAMPLE.auth } });

const ec = { name: 'ECDH', namedCurve: 'P-256' };
const importPrivate = (k: JsonWebKey) => crypto.subtle.importKey('jwk', k, ec, true, ['deriveBits']);
const importPublic = (pub: string) => crypto.subtle.importKey('raw', fromBase64Url(pub), ec, true, []);

describe('encryption', () => {
  it('matches the standard’s worked example', async () => {
    const keys = { privateKey: await importPrivate(jwk(EXAMPLE.sender)), publicKey: await importPublic(EXAMPLE.sender.pub) };
    const out = await encrypt({ endpoint: '', p256dh: EXAMPLE.receiver.pub, auth: EXAMPLE.auth }, 'When I grow up, I want to be a watermelon', { keys, salt: fromBase64Url(EXAMPLE.salt) });
    expect(toBase64Url(out)).toBe(EXAMPLE.body);
  });

  it('signs in as the site, for the push service only', async () => {
    const now = Date.now();
    const [, token, k] = /^vapid t=(.+), k=(.+)$/.exec(await vapid(JSON.parse(KEY), ENDPOINT, now))!;
    expect(k).toBe(EXAMPLE.sender.pub);
    const [head, claims, sig] = token!.split('.');
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(claims!)))).toEqual({ aud: 'https://updates.push.services.mozilla.com', exp: Math.floor(now / 1000) + 12 * 3600, sub: 'https://mapr.stbrn.studio' });
    const key = await crypto.subtle.importKey('raw', fromBase64Url(k!), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromBase64Url(sig!), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
  });
});

describe('compose', () => {
  const d = (id: number, over = {}): DeskEvent => toDesk(live(id, over));
  it('opens the event for one alert, the list for several', () => {
    expect(compose([{ watch: 'Red Sea', event: d(1, { title: 'Tanker hit' }) }])).toEqual({ title: 'Red Sea', body: 'Tanker hit', url: '/e/1', tag: 'event-1' });
    const many = compose([1, 2, 3, 4].map((id) => ({ watch: 'w', event: d(id, { title: `e${id}`, severity: id }) })));
    expect(many).toEqual({ title: '4 alerts', body: 'e4\ne3\ne2', url: '/alerts', tag: 'alerts' });
  });
});

describe('push notifications', () => {
  const on = { ...env, VAPID_KEY: KEY };
  const setup = async (status = 201) => {
    const b = new Browser(undefined, undefined, { VAPID_KEY: KEY });
    await b.signUp();
    await b.call('POST', '/api/watches', { query: 'Ukraine', countries: ['UA'] });
    expect((await b.call<any>('GET', '/api/me/push')).body.key).toBe(EXAMPLE.sender.pub);
    expect((await b.call('PUT', '/api/me/push', subscription())).status).toBe(200);
    const page = { events: [live(1)] };
    const sent: Array<Record<string, string>> = [];
    ingestServer({
      '/v1/events': () => eventsPage(page.events),
      [ENDPOINT]: (_, init) => (sent.push(Object.fromEntries(new Headers(init!.headers))), new Response(null, { status })),
    });
    return { b, page, sent };
  };
  const subs = () => env.DB.prepare('SELECT count(*) AS n FROM push_subs').first<number>('n');

  it('go out once, then hold back for five minutes', async () => {
    const { page, sent } = await setup();
    const now = Date.now();
    await tick(on, now);
    expect(sent).toMatchObject([{ 'content-encoding': 'aes128gcm', ttl: '21600', urgency: 'high' }]);
    page.events = [live(1), live(2), live(3)];
    await tick(on, now + MINUTE);
    expect(sent).toHaveLength(1);
    await tick(on, now + 5 * MINUTE);
    expect(sent).toHaveLength(2);
    expect(await pushAlerts(on, now + 20 * MINUTE)).toBe(0);
  });

  it('forget a browser that has gone, and one that signs out', async () => {
    const { b, sent } = await setup(410);
    await tick(on, Date.now());
    expect(sent).toHaveLength(1);
    expect(await subs()).toBe(0);
    await b.call('PUT', '/api/me/push', subscription());
    expect(await subs()).toBe(1);
    await b.call('POST', '/api/auth/logout');
    expect(await subs()).toBe(0);
  });

  it('are off without a key, and never post outside the browsers’ push services', async () => {
    const b = new Browser(undefined, undefined, { VAPID_KEY: undefined });
    expect((await b.call('PUT', '/api/me/push', subscription())).status).toBe(401);
    await b.signUp();
    expect((await b.call<any>('GET', '/api/me/push')).body).toEqual({ key: null });
    for (const bad of ['http://updates.push.services.mozilla.com/x', 'https://evil.test/x', 'https://googleapis.com.evil.test/', 'https://fcm.googleapis.com:8443/x', 'nope'])
      expect((await b.call('PUT', '/api/me/push', subscription(bad))).status).toBe(400);
    expect((await b.call('PUT', '/api/me/push', { ...subscription(), keys: { p256dh: 'AAAA', auth: EXAMPLE.auth } })).status).toBe(400);
    expect((await b.call('PUT', '/api/me/push', subscription())).status).toBe(200);
    expect((await b.call('DELETE', '/api/me/push', { endpoint: ENDPOINT })).status).toBe(200);
    expect(await subs()).toBe(0);
  });
});
