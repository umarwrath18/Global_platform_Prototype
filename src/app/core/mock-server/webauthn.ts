// WebAuthn (passkeys) server-side checks for the simulated backend, using WebCrypto.
//
// PROTOTYPE NOTE for developers: in production these checks run on Mobi's server, ideally with a
// maintained library (e.g. @simplewebauthn/server, py_webauthn, webauthn4j, Fido2NetLib). The
// rules below are the ones that library must enforce: challenge, origin, RP ID, user presence and
// verification, signature, and the signature counter.

export const COSE_ES256 = -7;
export const COSE_RS256 = -257;

export function b64urlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class WebAuthnError extends Error {}

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

/** Checks clientDataJSON: ceremony type, the challenge we issued, and the site it came from. */
export function checkClientData(clientDataB64: string, type: 'webauthn.create' | 'webauthn.get', challenge: string, origin: string) {
  let c: { type?: string; challenge?: string; origin?: string };
  try {
    c = JSON.parse(new TextDecoder().decode(b64urlDecode(clientDataB64)));
  } catch {
    throw new WebAuthnError('client data unreadable');
  }
  if (c.type !== type) throw new WebAuthnError('wrong ceremony type');
  if (c.challenge !== challenge) throw new WebAuthnError('challenge mismatch');
  if (c.origin !== origin) throw new WebAuthnError(`origin mismatch (${c.origin})`);
}

/** Checks authenticatorData: it is for our RP ID, the user was present and verified (biometric / PIN). Returns the counter. */
export async function checkAuthData(authDataB64: string, rpId: string): Promise<{ signCount: number; bytes: Uint8Array<ArrayBuffer> }> {
  const a = b64urlDecode(authDataB64);
  if (a.length < 37) throw new WebAuthnError('authenticator data too short');
  const expected = await sha256(new TextEncoder().encode(rpId) as Uint8Array<ArrayBuffer>);
  for (let i = 0; i < 32; i++) if (a[i] !== expected[i]) throw new WebAuthnError('RP ID mismatch');
  const flags = a[32];
  if (!(flags & 0x01)) throw new WebAuthnError('user not present');
  if (!(flags & 0x04)) throw new WebAuthnError('user not verified');
  const signCount = ((a[33] << 24) | (a[34] << 16) | (a[35] << 8) | a[36]) >>> 0;
  return { signCount, bytes: a };
}

/** ES256 signatures arrive DER-encoded; WebCrypto wants r||s (64 bytes). */
function derToRaw(der: Uint8Array): Uint8Array<ArrayBuffer> {
  if (der[0] !== 0x30) throw new WebAuthnError('bad signature');
  let i = 2;
  const read = () => {
    if (der[i++] !== 0x02) throw new WebAuthnError('bad signature');
    const len = der[i++];
    let v = der.slice(i, i + len);
    i += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = read();
  const s = read();
  const raw = new Uint8Array(new ArrayBuffer(64));
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

/** Verifies an assertion signature over authenticatorData || SHA-256(clientDataJSON) with the stored public key (SPKI). */
export async function verifyAssertionSignature(alg: number, publicKeySpkiB64: string, authData: Uint8Array<ArrayBuffer>, clientDataB64: string, signatureB64: string): Promise<boolean> {
  const clientHash = await sha256(b64urlDecode(clientDataB64));
  const data = new Uint8Array(new ArrayBuffer(authData.length + clientHash.length));
  data.set(authData, 0);
  data.set(clientHash, authData.length);
  const spki = b64urlDecode(publicKeySpkiB64);
  const sig = b64urlDecode(signatureB64);
  try {
    if (alg === COSE_ES256) {
      const key = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(sig), data);
    }
    if (alg === COSE_RS256) {
      const key = await crypto.subtle.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, data);
    }
  } catch {
    return false;
  }
  return false;
}

/** The credential the browser sends at sign-in or step-up (all fields base64url). */
export interface AssertionJson {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle?: string | null;
}

/** The credential the browser sends when a passkey is created (all fields base64url). */
export interface AttestationJson {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  /** SPKI public key from AuthenticatorAttestationResponse.getPublicKey(). */
  publicKey: string;
  alg: number;
  transports?: string[];
}

/** A passkey used as the "code" for step-up: "passkey:" + base64url(JSON assertion). */
export const PASSKEY_CODE_PREFIX = 'passkey:';
export function encodePasskeyCode(a: AssertionJson): string {
  return PASSKEY_CODE_PREFIX + b64urlEncode(new TextEncoder().encode(JSON.stringify(a)));
}
export function decodePasskeyCode(code: string): AssertionJson | null {
  if (!code.startsWith(PASSKEY_CODE_PREFIX)) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(code.slice(PASSKEY_CODE_PREFIX.length))));
  } catch {
    return null;
  }
}
