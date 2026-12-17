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
  let token2: string;
  let now = Date.UTC(2026, 9, 25);
  const call = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'cs') => server.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;
  const ready = (id: string, action: object) => call<CountryApplication>('POST', `/api/applications/${id}/readiness`, action, 'cs');

  beforeEach(async () => {
    const storage = new MemoryStorage();
    const auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new MerchantServer({ storage, now: () => now, auth });
    token = await signIn(auth, '123');
    token2 = await signIn(auth, 'MOBI-CS');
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

  it('rename after approval goes through Risk, with the 3-100 and unique-name rules', async () => {
    const id = 'APP-2026-0007';
    const cur = (await call<any>('GET', `/api/applications/${id}`)).body.application;
    const ask = (name: string) => call<any>('POST', `/api/applications/${id}/changes`, { section: 'businessName', value: { name }, reason: 'Brand renamed this year' });
    expect((await ask('ab')).status).toBe(422);
    const made = await ask('Renamed Vietnam Store');
    expect(made.status).toBe(201);
    expect(made.body.changes[0]).toMatchObject({ label: 'Business name', to: 'Renamed Vietnam Store' });
    expect((await ask('Another Name Here')).status).toBe(409); // one pending at a time
    expect((await call('POST', `/api/changes/${made.body.id}/decision`, { decision: 'approve' }, 'cs')).status).toBe(403);
    expect((await call('POST', `/api/changes/${made.body.id}/decision`, { decision: 'approve' }, 'risk')).status).toBe(200);
    const after = (await call<any>('GET', `/api/applications/${id}`)).body.application;
    expect(after.account?.name ?? after.data.business.tradingName).toBe('Renamed Vietnam Store');
    expect(cur.id).toBe(after.id);
  });

  it('warns, without clearing anything, when a business switches company (D8)', async () => {
    const app = (await call<any>('POST', '/api/merchants/GM-100101/applications', { country: 'ID', accountName: 'Second brand' })).body;
    const data = (await call<any>('GET', `/api/applications/${app.id}`)).body.application.data;
    data.directors = [{ id: 'd1', name: 'Budi', idNumber: '123', nationality: 'ID', dateOfBirth: '1980-01-01', ownershipPercent: 50 }];
    data.business.legalName = 'Other Company PT';
    data.business.localRegistrationNumber = '9999999999999';
    const saved = (await call<any>('PUT', `/api/applications/${app.id}`, { data })).body;
    expect(saved.account.legalEntity).toBeTruthy();
    expect(saved.companyChangeWarning).toContain('directors');
    expect(saved.data.directors.length).toBe(1);
  });

  it('refuses a draft save or submit when someone else changed the application since it was opened', async () => {
    const as = (t: string, method: string, path: string, body: unknown = null) => server.handle(method, path, body, t, 'cs') as Promise<{ status: number; body: any }>;
    const app = (await as(token, 'POST', '/api/merchants/GM-100101/applications', { country: 'ID', accountName: 'Version test shop' })).body;
    const opened = (await as(token, 'GET', `/api/applications/${app.id}`)).body.application;
    now += 60_000;
    expect((await as(token2, 'PUT', `/api/applications/${app.id}`, { data: opened.data })).status).toBe(200); // a colleague saves
    now += 60_000;
    const stale = await as(token, 'PUT', `/api/applications/${app.id}`, { data: opened.data, expectedVersion: opened.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_VERSION');
    expect((await as(token, 'POST', `/api/applications/${app.id}/submit`, { data: opened.data, expectedVersion: opened.updatedAt })).status).toBe(409);
    const fresh = (await as(token, 'GET', `/api/applications/${app.id}`)).body.application;
    expect((await as(token, 'PUT', `/api/applications/${app.id}`, { data: fresh.data, expectedVersion: fresh.updatedAt })).status).toBe(200);
  });

  it('does not allow sub-merchants under a Direct Merchant account', async () => {
    const res = await server.handle('POST', '/api/merchants/GM-100101/sub-merchants', { country: 'MY', displayName: 'Outlet', email: 'o@x.test', website: 'https://o.example' }, token, 'cs');
    expect(res.status).toBe(409);
  });
});
