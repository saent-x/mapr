import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { deviceName, newRecoveryCode, readRecoveryCode } from '../src/auth';
import type { MeResponse } from '../src/types';
import { DAY } from '../src/util';
import { Browser } from './helpers';

const me = async (b: Browser) => (await b.call<MeResponse>('GET', '/api/me')).body;

describe('passkeys', () => {
  it('creates an account, signs out and signs back in', async () => {
    const b = new Browser();
    expect((await me(b)).user).toBeNull();
    const { user, recovery_code } = await b.signUp('Ada');
    expect(recovery_code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){4}[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(b.cookies).toEqual(['__Host-mapr']);
    expect(await me(b)).toMatchObject({ user: { id: user.id, name: 'Ada' }, passkeys: [{ name: 'Passkey' }], unread_alerts: 0, usage: { asks_used: 0, asks_limit: 20 } });

    await b.call('POST', '/api/auth/logout', {});
    expect((await me(b)).user).toBeNull();
    expect(await b.signIn()).toMatchObject({ status: 200, body: { user: { id: user.id } } });
    expect((await me(b)).user?.id).toBe(user.id);
  });

  it('stores neither the session nor the recovery code in the clear', async () => {
    const b = new Browser();
    const { recovery_code } = await b.signUp();
    const rows = JSON.stringify([(await env.DB.prepare('SELECT * FROM sessions').all()).results, (await env.DB.prepare('SELECT * FROM users').all()).results]);
    expect(rows).not.toContain(recovery_code);
    expect(rows).not.toContain(readRecoveryCode(recovery_code));
  });

  it('takes a challenge once, and only for its own kind', async () => {
    const b = new Browser();
    await b.signUp();
    const { body: options } = await b.call('POST', '/api/auth/login/options', {});
    const credential = await b.authenticator.get(options);
    const cookie = b.fetch('/api/auth/login/verify', { method: 'POST', json: { credential } });
    expect((await cookie).status).toBe(200);
    expect((await b.call('POST', '/api/auth/login/verify', { credential })).status).toBe(400);
  });

  it('refuses a passkey signed for another challenge, a wrong key and an unknown one', async () => {
    const b = new Browser();
    await b.signUp();
    const key = b.authenticator.keys[0]!;
    const { body: options } = await b.call('POST', '/api/auth/login/options', {});
    expect(await b.call('POST', '/api/auth/login/verify', { credential: await b.authenticator.get({ ...options, challenge: 'AAAA' }) })).toMatchObject({ status: 400, body: { code: 'invalid' } });

    const forged = new Browser();
    await forged.authenticator.create({ challenge: 'x', rp: { id: 'desk.test' }, user: { id: 'x' } });
    const o2 = (await forged.call('POST', '/api/auth/login/options', {})).body;
    const credential = await forged.authenticator.get(o2);
    expect((await forged.call('POST', '/api/auth/login/verify', { credential })).status).toBe(404);
    const o3 = (await forged.call('POST', '/api/auth/login/options', {})).body;
    const stolenId = await forged.authenticator.get(o3, { ...forged.authenticator.keys[0]!, id: key.id });
    expect((await forged.call('POST', '/api/auth/login/verify', { credential: stolenId })).status).toBe(400);
  });

  it('adds a second passkey to the account, and never removes the last one', async () => {
    const b = new Browser();
    await b.signUp();
    const { body: options } = await b.call<{ excludeCredentials: unknown[] }>('POST', '/api/auth/register/options', {});
    expect(options.excludeCredentials).toHaveLength(1);
    const r = await b.call('POST', '/api/auth/register/verify', { credential: await b.authenticator.create(options) });
    expect(r.body).not.toHaveProperty('recovery_code');
    const { passkeys } = await me(b);
    expect(passkeys).toHaveLength(2);
    expect((await b.call('DELETE', `/api/me/passkeys/${passkeys![0]!.id}`)).status).toBe(200);
    expect((await b.call('DELETE', `/api/me/passkeys/${passkeys![1]!.id}`)).status).toBe(400);
    expect((await b.call('PATCH', `/api/me/passkeys/${passkeys![1]!.id}`, { name: 'Work laptop' })).status).toBe(200);
    expect((await me(b)).passkeys).toMatchObject([{ name: 'Work laptop' }]);
  });

  it('does not add a passkey once the session is gone', async () => {
    const b = new Browser();
    await b.signUp();
    const { body: options } = await b.call('POST', '/api/auth/register/options', {});
    await env.DB.prepare('DELETE FROM sessions').run();
    expect((await b.call('POST', '/api/auth/register/verify', { credential: await b.authenticator.create(options) })).status).toBe(401);
  });

  it('recovers an account once per code and ends the other sessions', async () => {
    const lost = new Browser();
    const { user, recovery_code } = await lost.signUp();
    const b = new Browser();
    const typed = recovery_code.toLowerCase().replaceAll('-', ' ');
    const r = await b.call<{ user: { id: string }; recovery_code: string }>('POST', '/api/auth/recover', { code: typed });
    expect(r).toMatchObject({ status: 200, body: { user: { id: user.id } } });
    expect(r.body.recovery_code).not.toBe(recovery_code);
    expect((await me(lost)).user).toBeNull();
    expect((await me(b)).user?.id).toBe(user.id);
    expect((await new Browser().call('POST', '/api/auth/recover', { code: recovery_code })).status).toBe(400);
  });

  it('replaces the recovery code on request', async () => {
    const b = new Browser();
    const { recovery_code } = await b.signUp();
    const { body } = await b.call<{ recovery_code: string }>('POST', '/api/me/recovery-code');
    expect((await new Browser().call('POST', '/api/auth/recover', { code: recovery_code })).status).toBe(400);
    expect((await new Browser().call('POST', '/api/auth/recover', { code: body.recovery_code })).status).toBe(200);
    expect((await new Browser().call('POST', '/api/me/recovery-code')).status).toBe(401);
  });

  it('signs out one device, or all of them', async () => {
    const phone = new Browser();
    await phone.signUp();
    const laptop = new Browser(undefined, phone.authenticator);
    await laptop.signIn();
    await phone.call('POST', '/api/auth/logout');
    expect((await me(laptop)).user).not.toBeNull();
    await phone.signIn();
    await phone.call('POST', '/api/auth/logout?all=1');
    expect((await me(laptop)).user).toBeNull();
  });

  it('keeps a desk in use signed in: the cookie and the session run out together', async () => {
    const b = new Browser();
    await b.signUp();
    expect((await b.fetch('/api/me')).headers.getSetCookie()).toEqual([]);
    await env.DB.prepare('UPDATE sessions SET expires_at = ?').bind(Date.now() + 30 * DAY).run();
    expect((await b.fetch('/api/me')).headers.getSetCookie()[0]).toMatch(/^__Host-mapr=.*Max-Age=5184000/);
    expect(await env.DB.prepare('SELECT expires_at FROM sessions').first<number>('expires_at')).toBeGreaterThan(Date.now() + 59 * DAY);
  });

  it('refuses writes from another site', async () => {
    const b = new Browser();
    expect(await (await b.fetch('/api/auth/login/options', { method: 'POST', json: {}, headers: { origin: 'https://evil.test' } })).json()).toMatchObject({ code: 'forbidden' });
  });
});

describe('recovery codes', () => {
  it('reads back what people type', () => {
    expect(readRecoveryCode('o1Il-abcde')).toBe('0111ABCDE');
    const code = newRecoveryCode();
    expect(readRecoveryCode(code)).toBe(code.replaceAll('-', ''));
  });
});

describe('deviceName', () => {
  it('names common devices', () => {
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)')).toBe('iPhone');
    expect(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('Mac');
    expect(deviceName('curl/8')).toBe('Passkey');
  });
});
