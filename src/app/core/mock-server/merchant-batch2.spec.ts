import { beforeEach, describe, expect, it } from 'vitest';
import { CountryApplication, StaffRole } from '../merchants/merchant-models';
import { AuthServer } from './auth-server';
import { MerchantServer } from './merchant-server';
import { signIn } from './testing/sign-in';

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

// Onboarding Batch 2: CS step back (D2) and separate sandbox callback URL (D5).
describe('Onboarding Batch 2 rules', () => {
  let server: MerchantServer;
  let token: string;
  const call = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'cs') => server.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;
  const ready = (id: string, action: object) => call<CountryApplication>('POST', `/api/applications/${id}/readiness`, action, 'cs');

  beforeEach(async () => {
    const storage = new MemoryStorage();
    const auth = new AuthServer({ storage, now: () => Date.UTC(2026, 9, 25), pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new MerchantServer({ storage, now: () => Date.UTC(2026, 9, 25), auth });
    token = await signIn(auth, '123');
  });

  it('CS steps back from go-live verification to configuration with a reason, reopening the checks', async () => {
    const id = 'APP-2026-0007'; // Vietnam, in go-live verification
    expect((await ready(id, { action: 'step_back', reason: 'x' })).status).toBe(422);
    const res = await ready(id, { action: 'step_back', reason: 'Settlement account changed' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('cs_configuration');
    expect(res.body.history.map((h) => h.action).join('|')).toContain('Stepped back to Product & Payment Config');
    // Not allowed once back in configuration.
    expect((await ready(id, { action: 'step_back', reason: 'Again please' })).status).toBe(409);
  });

  it('keeps the sandbox callback URL separate from the production one', async () => {
    const id = 'APP-2026-0007';
    const before = (await call<any>('GET', `/api/applications/${id}`)).body.application;
    const prod = before.data.transaction.ipnCallbackUrl;
    const res = await ready(id, { action: 'set_ipn', url: 'https://sandbox.example.com/hook', environment: 'sandbox' });
    expect(res.status).toBe(200);
    expect(res.body.data.transaction.ipnCallbackUrlSandbox).toBe('https://sandbox.example.com/hook');
    expect(res.body.data.transaction.ipnCallbackUrl).toBe(prod);
    expect((await ready(id, { action: 'set_ipn', url: 'http://insecure.example.com', environment: 'sandbox' })).status).toBeGreaterThanOrEqual(400);
  });
});
