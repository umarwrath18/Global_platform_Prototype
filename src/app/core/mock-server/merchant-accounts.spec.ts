import { beforeEach, describe, expect, it } from 'vitest';
import { KeySetView } from '../merchants/api-keys';
import { accountName, ApplicationDetail, CountryApplication, MerchantDetail, regionalId, StaffRole } from '../merchants/merchant-models';
import { TransactionPage } from '../merchants/merchant-portal';
import { AuthServer } from './auth-server';
import { MerchantPortalServer } from './merchant-portal-server';
import { MerchantServer } from './merchant-server';
import { completeApplicationData, completeProductConfig } from './testing/merchant-test-data';
import { currentCode, signIn } from './testing/sign-in';
import { TransactionServer } from './transaction-server';
import { MCC_TEST_FIXTURE } from './mcc-test-fixture';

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

// Several merchant accounts per country: each a full application with its own Risk review, MID,
// production keys, bank account and pricing; possibly a different company in the group.

describe('Merchant accounts (several per country)', () => {
  let now: number;
  let auth: AuthServer;
  let server: MerchantServer;
  let portal: MerchantPortalServer;
  let staff: string;
  const call = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'cs') => server.handle(method, path, body, staff, role) as Promise<{ status: number; body: T }>;

  beforeEach(async () => {
    now = new Date(2026, 10, 5, 15, 30).getTime();
    const storage = new MemoryStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {}, merchantName: (id) => server.portalProfile(id)?.legalName ?? null });
    server = new MerchantServer({ storage, now: () => now, auth, mcc: { catalogue: () => ({ source: null, entries: MCC_TEST_FIXTURE }) } });
    const transactions = new TransactionServer({ storage, auth, sources: () => server.transactionSources(), now: () => now });
    portal = new MerchantPortalServer({ storage, auth, profile: (id) => server.portalProfile(id), transactions, now: () => now });
    staff = await signIn(auth, 'MOBI-CS');
  });

  it('opens a further account in a country only with a unique name; a different company brings its own details', async () => {
    // Tanjung already has its main account in Malaysia.
    expect((await call('POST', '/api/merchants/GM-100101/applications', { country: 'MY' })).body).toMatchObject({ code: 'APPLICATION_EXISTS', message: expect.stringMatching(/give it an account name/) });
    // A business takes its trading name unless named: the same name can't be used twice in a country.
    const main = (await call<ApplicationDetail>('GET', '/api/applications/APP-2026-0001')).body.application;
    expect((await call('POST', '/api/merchants/GM-100101/applications', { country: 'MY', accountName: accountName(main) })).body.code).toBe('ACCOUNT_EXISTS');
    expect((await call('POST', '/api/merchants/GM-100101/applications', { country: 'MY', accountName: 'Kids', company: 'different' })).body.errors.map((e: any) => e.field)).toEqual(['legalName', 'registrationNumber']);

    const same = await call<CountryApplication>('POST', '/api/merchants/GM-100101/applications', { country: 'MY', accountName: 'Online store' });
    expect(same.status).toBe(201);
    expect(same.body.account).toMatchObject({ name: 'Online store', legalEntity: null });
    expect(same.body.data.business.tradingName).toBe('Online store');

    const other = await call<CountryApplication>('POST', '/api/merchants/GM-100101/applications', { country: 'MY', accountName: 'Tanjung Kids', company: 'different', legalName: 'Tanjung Kids Sdn Bhd', registrationNumber: '202401099999' });
    expect(other.body.account!.legalEntity).toEqual({ legalName: 'Tanjung Kids Sdn Bhd', registrationNumber: '202401099999' });
    // Its own company: name and number, nothing carried over from the group's company.
    expect(other.body.data.business).toMatchObject({ tradingName: 'Tanjung Kids Sdn Bhd', localRegistrationNumber: '202401099999' });
    expect(other.body.data.directors).toEqual([]);
    expect(other.body.history[0].action).toMatch(/business “Tanjung Kids” for Tanjung Kids Sdn Bhd/);

    // Its own MCC (draft only); the main account can't take one.
    expect((await call('PUT', `/api/applications/${other.body.id}/mcc`, { code: '5732' })).body.account.mcc.code).toBe('5732');
    expect((await call('PUT', '/api/applications/APP-2026-0001/mcc', { code: '5732' })).status).toBe(409);
  });

  it('turns a business into a different company when its registered name changes in the form', async () => {
    const id = (await call<CountryApplication>('POST', '/api/merchants/GM-100101/applications', { country: 'MY', accountName: 'Tanjung Kids' })).body.id;
    const data = completeApplicationData('MY', 'Tanjung Global Trading Sdn Bhd');
    data.business.legalName = 'Tanjung Kids Sdn Bhd';
    data.business.localRegistrationNumber = '202401099999';
    const saved = (await call<CountryApplication>('PUT', `/api/applications/${id}`, { data })).body;
    expect(saved.account).toMatchObject({ name: 'Tanjung Kids', legalEntity: { legalName: 'Tanjung Kids Sdn Bhd', registrationNumber: '202401099999' } });
    expect(saved.history.map((h) => h.action)).toContain('Different company: Tanjung Kids Sdn Bhd (full KYB)');
    // Back to the merchant's own company.
    data.business.legalName = 'Tanjung Global Trading Sdn Bhd';
    const main = (await call<ApplicationDetail>('GET', '/api/applications/APP-2026-0001')).body;
    data.business.localRegistrationNumber = main.merchant.registrationNumber;
    expect((await call<CountryApplication>('PUT', `/api/applications/${id}`, { data })).body.account!.legalEntity).toBeNull();
  });

  it('shows Risk the merchant’s other accounts and shared bank details', async () => {
    const created = (await call<CountryApplication>('POST', '/api/merchants/GM-100101/applications', { country: 'MY', accountName: 'Online store' })).body;
    const data = completeApplicationData('MY', 'Tanjung Global Trading Sdn Bhd');
    const main = (await call<ApplicationDetail>('GET', '/api/applications/APP-2026-0001')).body.application;
    data.bank = { ...data.bank, accountNumber: main.data.bank['accountNumber'] };
    await call('PUT', `/api/applications/${created.id}`, { data });
    const ctx = (await call<ApplicationDetail>('GET', `/api/applications/${created.id}`, null, 'risk')).body.accountContext!;
    expect(ctx.siblings.map((s) => [s.country, s.name])).toEqual(expect.arrayContaining([['MY', accountName(main)], ['ID', expect.any(String)]]));
    expect(ctx.duplicates.join(' ')).toMatch(/settlement bank account is also used by this merchant's “.+” \(APP-2026-0001\)/);
  });

  it('gives each live account its own MID and production keys', async () => {
    const id = (await call<CountryApplication>('POST', '/api/merchants/GM-100101/applications', { country: 'MY', accountName: 'Online store' })).body.id;
    await call('PUT', `/api/applications/${id}`, { data: completeApplicationData('MY', 'Tanjung Global Trading Sdn Bhd') });
    await call('PUT', `/api/applications/${id}/mcc`, { code: '5411' });
    expect((await call('POST', `/api/applications/${id}/submit`, {})).body.status).toBe('pending_risk_review');
    await call('POST', `/api/applications/${id}/review`, { decision: 'approve', evidenceReviewed: true }, 'risk');
    const cs = (action: object) => call('POST', `/api/applications/${id}/readiness`, action);
    await cs({ action: 'start_configuration' });
    await completeProductConfig((m, p, b, r) => call(m, p, b, r ?? 'cs'), id, () => ((now += 31_000), currentCode(auth, staff)));
    for (const key of ['settlement_account', 'merchant_portal']) await cs({ action: 'set_item', stage: 'configuration', key, done: true });
    await cs({ action: 'generate_keys' });
    await cs({ action: 'start_integration' });
    for (const key of ['docs_shared', 'sandbox_tests', 'webhook_verified']) await cs({ action: 'set_item', stage: 'integration', key, done: true });
    await cs({ action: 'request_go_live' });
    for (const key of ['live_transaction', 'settlement_test', 'merchant_signoff']) await cs({ action: 'set_item', stage: 'go_live', key, done: true });
    await cs({ action: 'test_callback' });
    const live = await cs({ action: 'confirm_go_live' });
    expect(live.body.status, JSON.stringify(live.body)).toBe('operational');

    const mids = (await call<MerchantDetail>('GET', '/api/merchants/GM-100101')).body.mids.filter((m) => m.country === 'MY');
    expect(mids).toHaveLength(2);
    expect(new Set(mids.map((m) => m.mid)).size).toBe(2);
    const keys = (await call<KeySetView[]>('GET', '/api/merchants/GM-100101/api-keys')).body.filter((k) => k.environment === 'production' && k.country === 'MY');
    const main = (await call<ApplicationDetail>('GET', '/api/applications/APP-2026-0001')).body.application;
    expect(keys.map((k) => k.accountName).sort()).toEqual([accountName(main), 'Online store'].sort());
    expect(new Set(keys.map((k) => k.mid)).size).toBe(2);
  });

  it('lets the merchant switch between accounts in the Merchant Portal', async () => {
    const t = await signIn(auth, 'NUSANTARA-MERCHANT');
    const get = <T>(path: string) => portal.handle('GET', path, t) as Promise<{ status: number; body: T }>;
    const accounts = (await get<any[]>('/api/merchant-portal/accounts')).body;
    expect(accounts.map((a) => a.country)).toEqual(['MY', 'ID', 'MY']);
    expect(accounts[2].accountName).toBe('Nusantara Kids');
    // One Regional ID per country, shared by its businesses.
    expect(accounts.map((a) => a.regionalId)).toEqual(['RID-MY-109001', 'RID-ID-109001', 'RID-MY-109001']);
    expect(regionalId('GM-109001', 'MY')).toBe('RID-MY-109001');
    const malaysia = (await get<TransactionPage>('/api/merchant-portal/transactions?flow=payin&range=30d&region=MY')).body;
    const kids = accounts.find((a) => a.accountName === 'Nusantara Kids')!;

    const all = (await get<TransactionPage>('/api/merchant-portal/transactions?flow=payin&range=30d')).body;
    const one = (await get<TransactionPage>(`/api/merchant-portal/transactions?flow=payin&range=30d&account=${kids.applicationId}`)).body;
    expect(one.total).toBeGreaterThan(0);
    expect(one.total).toBeLessThan(malaysia.total);
    expect(malaysia.total).toBeLessThan(all.total);
    expect((await get<any>('/api/merchant-portal/settings?region=MY')).body.countries.map((c: any) => c.applicationId)).toEqual([accounts[0].applicationId, kids.applicationId]);
    const settings = (await get<any>(`/api/merchant-portal/settings?account=${kids.applicationId}`)).body;
    expect(settings.countries.map((c: any) => [c.accountName, c.mid])).toEqual([['Nusantara Kids', kids.mid]]);
    // Another merchant's account can't be selected.
    expect((await get('/api/merchant-portal/settings?account=APP-2026-0001')).status).toBe(404);
  });
});
