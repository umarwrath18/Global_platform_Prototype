import { beforeEach, describe, expect, it } from 'vitest';
import { AuthServer } from './auth-server';
import { currentCode, signIn } from './testing/sign-in';
import { AssertionJson, b64urlDecode, b64urlEncode, COSE_ES256, encodePasskeyCode } from './webauthn';

const RP = { rpId: 'gp.test', origin: 'https://gp.test' };

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

/** A software passkey device: P-256 key pair, signs like a platform authenticator. */
class SoftAuthenticator {
  private keys!: CryptoKeyPair;
  id = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  counter = 0;
  async init() {
    this.keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    return this;
  }
  private async authData(rpId: string, flags = 0x05) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rpId)));
    const a = new Uint8Array(37);
    a.set(hash, 0);
    a[32] = flags;
    new DataView(a.buffer).setUint32(33, this.counter);
    return a;
  }
  private clientData(type: string, challenge: string, origin: string) {
    return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }
  async create(challenge: string, rp = RP) {
    return {
      id: this.id,
      clientDataJSON: b64urlEncode(this.clientData('webauthn.create', challenge, rp.origin)),
      authenticatorData: b64urlEncode(await this.authData(rp.rpId)),
      publicKey: b64urlEncode(await crypto.subtle.exportKey('spki', this.keys.publicKey)),
      alg: COSE_ES256,
      transports: ['internal'],
    };
  }
  async get(challenge: string, rp = RP, flags = 0x05): Promise<AssertionJson> {
    this.counter++;
    const ad = await this.authData(rp.rpId, flags);
    const cd = this.clientData('webauthn.get', challenge, rp.origin);
    const cdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', cd));
    const data = new Uint8Array(ad.length + 32);
    data.set(ad);
    data.set(cdHash, ad.length);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.keys.privateKey, data));
    return { id: this.id, clientDataJSON: b64urlEncode(cd), authenticatorData: b64urlEncode(ad), signature: b64urlEncode(toDer(raw)), userHandle: null };
  }
}

function toDer(raw: Uint8Array) {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.slice(i);
    if (v[0] & 0x80) v = Uint8Array.from([0, ...v]);
    return [0x02, v.length, ...v];
  };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

describe('Passkeys', () => {
  let now: number;
  let auth: AuthServer;
  let token: string;
  let emails: { subject: string }[];
  const call = (method: string, path: string, body: unknown = null, t: string | null = token) => auth.handle(method, path, body, t) as Promise<{ status: number; body: any }>;
  const fresh = async (t = token) => {
    now += 31_000;
    return currentCode(auth, t);
  };

  async function register(dev: SoftAuthenticator, name = 'MacBook Touch ID') {
    const opts = (await call('POST', '/api/auth/passkey/options', { purpose: 'register', code: await fresh() })).body;
    return call('POST', '/api/account/security/passkeys', { name, credential: await dev.create(opts.challenge) });
  }
  async function loginWith(dev: SoftAuthenticator, portal = 'internal', tweak?: (a: AssertionJson) => AssertionJson) {
    const opts = (await call('POST', '/api/auth/passkey/options', { purpose: 'login' }, null)).body;
    const a = await dev.get(opts.challenge);
    return call('POST', '/api/auth/passkey/login', { portal, credential: tweak ? tweak(a) : a }, null);
  }

  beforeEach(async () => {
    now = Date.UTC(2026, 11, 4, 9);
    emails = [];
    auth = new AuthServer({ storage: new MemoryStorage(), now: () => now, pbkdf2Iterations: 1000, sendEmail: (e) => emails.push(e), webauthn: () => RP });
    token = await signIn(auth, 'MOBI-CS');
  });

  it('adds a passkey only after a fresh authenticator code, and lists it without the key', async () => {
    expect((await call('POST', '/api/auth/passkey/options', { purpose: 'register' })).body.code).toBe('MFA_CODE_REQUIRED');
    const dev = await new SoftAuthenticator().init();
    const added = await register(dev);
    expect(added).toMatchObject({ status: 201, body: { name: 'MacBook Touch ID', lastUsedAt: null } });
    const sec = (await call('GET', '/api/account/security')).body;
    expect(sec.passkeys).toHaveLength(1);
    expect(JSON.stringify(sec)).not.toContain('publicKey');
    expect((await call('GET', '/api/auth/session')).body.passkeys).toBe(1);
    expect(emails.at(-1)!.subject).toMatch(/passkey was added/);
  });

  it('signs in with the passkey alone (both factors), on the right app only', async () => {
    const dev = await new SoftAuthenticator().init();
    await register(dev);
    const ok = await loginWith(dev);
    expect(ok.status).toBe(200);
    expect(ok.body.session.user.loginId).toBe('MOBI-CS');
    expect((await loginWith(dev, 'merchant')).body.code).toBe('WRONG_PORTAL');
  });

  it('refuses unknown devices, wrong site, replayed challenges, bad signatures and unverified users', async () => {
    const dev = await new SoftAuthenticator().init();
    await register(dev);
    const stranger = await new SoftAuthenticator().init();
    expect((await loginWith(stranger)).body.code).toBe('PASSKEY_UNKNOWN');

    // Signed for a phishing site.
    let opts = (await call('POST', '/api/auth/passkey/options', { purpose: 'login' }, null)).body;
    const phish = await dev.get(opts.challenge, { rpId: 'gp.test', origin: 'https://gp-login.evil' });
    expect((await call('POST', '/api/auth/passkey/login', { credential: phish }, null)).body.code).toBe('PASSKEY_INVALID');

    // A challenge works once.
    opts = (await call('POST', '/api/auth/passkey/options', { purpose: 'login' }, null)).body;
    const a = await dev.get(opts.challenge);
    expect((await call('POST', '/api/auth/passkey/login', { credential: a }, null)).status).toBe(200);
    expect((await call('POST', '/api/auth/passkey/login', { credential: a }, null)).body.code).toBe('PASSKEY_CHALLENGE_EXPIRED');

    // Tampered signature.
    expect((await loginWith(dev, 'internal', (x) => ({ ...x, signature: b64urlEncode(b64urlDecode(x.signature).map((v, i) => (i === 10 ? v ^ 1 : v))) }))).body.code).toBe('PASSKEY_INVALID');

    // No biometric / PIN (user verification flag off).
    opts = (await call('POST', '/api/auth/passkey/options', { purpose: 'login' }, null)).body;
    const noUv = await dev.get(opts.challenge, RP, 0x01);
    expect((await call('POST', '/api/auth/passkey/login', { credential: noUv }, null)).body.code).toBe('PASSKEY_INVALID');

    // Expired challenge.
    opts = (await call('POST', '/api/auth/passkey/options', { purpose: 'login' }, null)).body;
    const late = await dev.get(opts.challenge);
    now += 6 * 60_000;
    expect((await call('POST', '/api/auth/passkey/login', { credential: late }, null)).body.code).toBe('PASSKEY_CHALLENGE_EXPIRED');
  });

  it('confirms sensitive actions with a passkey instead of a code', async () => {
    const dev = await new SoftAuthenticator().init();
    await register(dev);
    now += 6 * 60_000; // past the 5-minute step-up window from registering
    const opts = (await call('POST', '/api/auth/passkey/options', { purpose: 'step_up' })).body;
    expect(opts.credentialIds).toEqual([dev.id]);
    await expect(auth.stepUp(token, encodePasskeyCode(await dev.get(opts.challenge)))).resolves.toBeUndefined();
    // verifyCode (fresh each time, e.g. collecting API keys) also accepts it.
    const o2 = (await call('POST', '/api/auth/passkey/options', { purpose: 'step_up' })).body;
    await expect(auth.verifyCode(token, encodePasskeyCode(await dev.get(o2.challenge)))).resolves.toBeUndefined();
    // A login challenge can't be used for step-up.
    const o3 = (await call('POST', '/api/auth/passkey/options', { purpose: 'login' }, null)).body;
    await expect(auth.verifyCode(token, encodePasskeyCode(await dev.get(o3.challenge)))).rejects.toMatchObject({ body: { code: 'PASSKEY_CHALLENGE_EXPIRED' } });
  });

  it('removes a passkey with a fresh code; it then no longer signs in', async () => {
    const dev = await new SoftAuthenticator().init();
    await register(dev);
    now += 6 * 60_000;
    expect((await call('POST', '/api/account/security/passkeys/remove', { id: dev.id })).body.code).toBe('MFA_CODE_REQUIRED');
    expect((await call('POST', '/api/account/security/passkeys/remove', { id: dev.id, code: await fresh() })).status).toBe(200);
    expect((await loginWith(dev)).body.code).toBe('PASSKEY_UNKNOWN');
  });

  it('PD-06: 5 failed passkey checks in 15 minutes turn passkeys off for 15 minutes and alert Security', async () => {
    const dev = await new SoftAuthenticator().init();
    await register(dev);
    const tamper = (x: AssertionJson) => ({ ...x, signature: b64urlEncode(b64urlDecode(x.signature).map((v, i) => (i === 10 ? v ^ 1 : v))) });
    for (let i = 0; i < 5; i++) expect((await loginWith(dev, 'internal', tamper)).body.code).toBe('PASSKEY_INVALID');
    expect((await loginWith(dev)).body).toEqual({ code: 'PASSKEY_LOCKED', retryAfterSec: 900 });
    // Password + code still work.
    expect((await auth.handle('POST', '/api/auth/login', { loginId: 'MOBI-CS', password: 'Mobi@123' }, null)).status).toBe(200);
    const db = JSON.parse((auth as any).opts.storage.getItem('mobi.gp.mockdb'));
    expect(db.alerts[0]).toMatchObject({ type: 'PASSKEY_FAILURES', status: 'open' });
    now += 15 * 60_000 + 1;
    expect((await loginWith(dev)).status).toBe(200);
  });

  it('PD-25: a counter that goes backwards is recorded as a risk signal, not refused', async () => {
    const dev = await new SoftAuthenticator().init();
    await register(dev);
    expect((await loginWith(dev)).status).toBe(200);
    expect((await loginWith(dev)).status).toBe(200);
    dev.counter = 0;
    expect((await loginWith(dev)).status).toBe(200);
    const db = JSON.parse((auth as any).opts.storage.getItem('mobi.gp.mockdb'));
    expect(db.audit.some((e: any) => e.type === 'PASSKEY_COUNTER_ANOMALY')).toBe(true);
    expect(db.alerts[0]).toMatchObject({ type: 'PASSKEY_COUNTER' });
  });

  it('PD-22: the passkey suggestion is offered once; dismissing it is remembered by the server', async () => {
    expect((await call('GET', '/api/auth/session')).body.passkeyPrompt).toBe(true);
    expect((await call('POST', '/api/account/security/passkey-prompt/dismiss', {})).status).toBe(204);
    expect((await call('GET', '/api/auth/session')).body.passkeyPrompt).toBe(false);
  });

  it('PD-05 / PD-21: 10 failed attempts on one ID within 30 minutes alert Security once', async () => {
    const tryLogin = (id: string) => auth.handle('POST', '/api/auth/login', { loginId: id, password: 'nope' }, null);
    for (let i = 0; i < 10; i++) {
      await tryLogin('NOBODY-HERE');
      now += 60_000;
    }
    const db = JSON.parse((auth as any).opts.storage.getItem('mobi.gp.mockdb'));
    const alerts = db.alerts.filter((a: any) => a.type === 'PASSWORD_FAILURES');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ userId: null, subject: 'NOBODY-HERE' });
  });
});
