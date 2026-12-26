// A software passkey, just enough of CTAP2 for the sign-in tests: ES256, user verified, no attestation.
import { toBase64Url } from '../src/util';

const utf8 = (s: string) => new TextEncoder().encode(s);
const concat = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource));

/** CBOR for the few shapes needed: small ints, byte and text strings, maps. */
function cbor(v: number | string | Uint8Array | Map<unknown, unknown>): Uint8Array {
  const head = (major: number, n: number) => (n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === 'number') return new Uint8Array(v >= 0 ? head(0, v) : head(1, -1 - v));
  if (typeof v === 'string') return concat(new Uint8Array(head(3, utf8(v).length)), utf8(v));
  if (v instanceof Uint8Array) return concat(new Uint8Array(head(2, v.length)), v);
  return concat(new Uint8Array(head(5, v.size)), ...[...v].flatMap(([k, x]) => [cbor(k as number), cbor(x as number)]));
}

/** WebCrypto signs as r||s; WebAuthn carries DER. */
function der(sig: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const x = b[i]! & 0x80 ? concat(new Uint8Array([0]), b.slice(i)) : b.slice(i);
    return concat(new Uint8Array([2, x.length]), x);
  };
  const body = concat(int(sig.slice(0, 32)), int(sig.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

interface Key {
  id: Uint8Array;
  pair: CryptoKeyPair;
  userHandle: string;
  counter: number;
}

export class Authenticator {
  readonly keys: Key[] = [];
  constructor(private readonly origin: string) {}

  private readonly client = (type: string, challenge: string) => utf8(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));

  async create(options: any) {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const id = crypto.getRandomValues(new Uint8Array(16));
    const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
    const bytes = (s: string) => Uint8Array.fromBase64(s, { alphabet: 'base64url' });
    const cose = cbor(new Map<unknown, unknown>([[1, 2], [3, -7], [-1, 1], [-2, bytes(jwk.x!)], [-3, bytes(jwk.y!)]]));
    // Flags: user present, user verified, attested credential data.
    const authData = concat(await sha256(utf8(options.rp.id)), new Uint8Array([0x45, 0, 0, 0, 0]), new Uint8Array(16), new Uint8Array([0, id.length]), id, cose);
    this.keys.push({ id, pair, userHandle: options.user.id, counter: 0 });
    return {
      id: toBase64Url(id),
      rawId: toBase64Url(id),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: toBase64Url(this.client('webauthn.create', options.challenge)),
        attestationObject: toBase64Url(cbor(new Map<unknown, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))),
        transports: ['internal'],
      },
    };
  }

  async get(options: any, key = this.keys.at(-1)!) {
    key.counter++;
    const authData = concat(await sha256(utf8(options.rpId)), new Uint8Array([0x05, 0, 0, 0, key.counter]));
    const client = this.client('webauthn.get', options.challenge);
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.pair.privateKey, concat(authData, await sha256(client)) as BufferSource);
    return {
      id: toBase64Url(key.id),
      rawId: toBase64Url(key.id),
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: toBase64Url(client), authenticatorData: toBase64Url(authData), signature: toBase64Url(der(new Uint8Array(sig))), userHandle: key.userHandle },
    };
  }
}
