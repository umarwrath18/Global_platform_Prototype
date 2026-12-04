import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { PasskeyOptions, PasskeyView, SignedInResponse } from '../api/models';
import { APP_PORTAL } from '../app-portal';
import { b64urlDecode, b64urlEncode, encodePasskeyCode } from '../mock-server/webauthn';

/** Why a passkey ceremony didn't complete, in words for the user. */
export class PasskeyCancelled extends Error {}

/**
 * Passkeys (WebAuthn) in the browser: Touch ID / Face ID, Windows Hello, Android biometrics or a
 * phone nearby. The private key never leaves the device; the server keeps only the public key.
 */
@Injectable({ providedIn: 'root' })
export class PasskeyService {
  private readonly http = inject(HttpClient);
  private readonly app = inject(APP_PORTAL);

  /** True when this browser can create and use passkeys. */
  readonly supported = typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials && window.isSecureContext;

  private options(purpose: 'login' | 'register' | 'step_up', code?: string) {
    return firstValueFrom(this.http.post<PasskeyOptions>('/api/auth/passkey/options', { purpose, ...(code ? { code } : {}) }));
  }

  private async get(o: PasskeyOptions) {
    let cred: PublicKeyCredential | null;
    try {
      cred = (await navigator.credentials.get({
        publicKey: {
          challenge: b64urlDecode(o.challenge),
          rpId: o.rpId,
          timeout: o.timeoutMs,
          userVerification: 'required',
          allowCredentials: o.credentialIds.map((id) => ({ type: 'public-key' as const, id: b64urlDecode(id) })),
        },
      })) as PublicKeyCredential | null;
    } catch (e) {
      throw new PasskeyCancelled(this.reason(e));
    }
    if (!cred) throw new PasskeyCancelled('No passkey was chosen.');
    const r = cred.response as AuthenticatorAssertionResponse;
    return {
      id: cred.id,
      clientDataJSON: b64urlEncode(r.clientDataJSON),
      authenticatorData: b64urlEncode(r.authenticatorData),
      signature: b64urlEncode(r.signature),
      userHandle: r.userHandle ? b64urlEncode(r.userHandle) : null,
    };
  }

  /** Full sign-in with a passkey (no password or code). */
  async signIn(): Promise<SignedInResponse> {
    const o = await this.options('login');
    const credential = await this.get(o);
    return firstValueFrom(this.http.post<SignedInResponse>('/api/auth/passkey/login', { portal: this.app.portal, credential }));
  }

  /** A passkey confirmation for a sensitive action, sent where a 6-digit code would go. */
  async stepUpCode(): Promise<string> {
    const o = await this.options('step_up');
    if (!o.credentialIds.length) throw new PasskeyCancelled('You have no passkeys yet.');
    return encodePasskeyCode(await this.get(o));
  }

  /** Creates a passkey on this device. `code`: fresh authenticator code (or a passkey code) when asked. */
  async register(name: string, code?: string): Promise<PasskeyView> {
    const o = await this.options('register', code);
    let cred: PublicKeyCredential | null;
    try {
      cred = (await navigator.credentials.create({
        publicKey: {
          challenge: b64urlDecode(o.challenge),
          rp: { id: o.rpId, name: 'Mobi' },
          user: { id: b64urlDecode(o.user!.id), name: o.user!.name, displayName: o.user!.displayName },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
          excludeCredentials: o.credentialIds.map((id) => ({ type: 'public-key' as const, id: b64urlDecode(id) })),
          attestation: 'none',
          timeout: o.timeoutMs,
        },
      })) as PublicKeyCredential | null;
    } catch (e) {
      throw new PasskeyCancelled(this.reason(e, true));
    }
    if (!cred) throw new PasskeyCancelled('The passkey wasn’t created.');
    const r = cred.response as AuthenticatorAttestationResponse;
    const publicKey = r.getPublicKey?.();
    if (!publicKey) throw new PasskeyCancelled('This browser can’t create passkeys for Mobi. Try the latest Chrome, Safari, Edge or Firefox.');
    const credential = {
      id: cred.id,
      clientDataJSON: b64urlEncode(r.clientDataJSON),
      authenticatorData: b64urlEncode(r.getAuthenticatorData()),
      publicKey: b64urlEncode(publicKey),
      alg: r.getPublicKeyAlgorithm(),
      transports: r.getTransports?.() ?? [],
    };
    return firstValueFrom(this.http.post<PasskeyView>('/api/account/security/passkeys', { name, credential }));
  }

  remove(id: string, code?: string) {
    return firstValueFrom(this.http.post<{ removed: string }>('/api/account/security/passkeys/remove', { id, ...(code ? { code } : {}) }));
  }

  /** A device name suggestion from the browser, e.g. "Mac (Chrome)". */
  suggestedName() {
    const ua = navigator.userAgent;
    const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'This device';
    const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
    return `${os} (${br})`;
  }

  private reason(e: unknown, creating = false): string {
    const name = (e as DOMException)?.name;
    if (name === 'NotAllowedError') return creating ? 'The passkey wasn’t created (cancelled or timed out).' : 'Cancelled or timed out. Try again, or use your password and code.';
    if (name === 'InvalidStateError') return 'This device already has a passkey for your account.';
    if (name === 'SecurityError') return 'Passkeys need the secure Mobi site (https).';
    return 'The passkey didn’t work on this device. Try again, or use your password and code.';
  }
}
