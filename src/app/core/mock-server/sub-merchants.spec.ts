import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toConfigInput } from '../merchants/country-config';
import { CountryApplication, MerchantDetail, StaffRole } from '../merchants/merchant-models';
import { ONBOARDING_COUNTRIES, resetCountryConfigs } from '../merchants/onboarding-config';
import { SubMerchantView } from '../merchants/sub-merchants';
import { AuthServer } from './auth-server';
import { CountryConfigServer } from './country-config-server';
import { entityProblems } from './merchant-identity';
import { MerchantDb, MerchantServer } from './merchant-server';
import { FlakyStorage } from './testing/merchant-test-data';
import { currentCode, signIn } from './testing/sign-in';

const KEY = 'mobi.gp.merchantdb';

// Seed: GM-100101 is live in MY, ID and VN. GM-100102 was rejected in VN. GM-100106 (Hanoi) is in
// go-live verification in VN with a MY draft. GM-100108 has no applications.

describe('Sub-merchants', () => {
  let now: number;
  let storage: FlakyStorage;
  let auth: AuthServer;
  let config: CountryConfigServer;
  let server: MerchantServer;
  let guided: MerchantServer;
  let token: string;

  const callOn = (s: MerchantServer) => <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'sales') => s.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;
  let call: ReturnType<typeof callOn>;
  /** Registration details default to valid values; each test sets what it checks. */
  const create = (gmid: string, body: object, role: StaffRole = 'sales') =>
    call<any>('POST', `/api/merchants/${gmid}/sub-merchants`, { email: 'outlet@shop.test', website: 'https://outlet.example', ...body }, role);
  const act = (id: string, action: string, body: object = {}, role: StaffRole = 'sales', s = call) => s<any>('POST', `/api/sub-merchants/${id}/${action}`, body, role);
  const db = () => JSON.parse(storage.getItem(KEY)!) as MerchantDb;
  const subs = async (gmid: string) => (await call<MerchantDetail>('GET', `/api/merchants/${gmid}`)).body.subMerchants;
  /** A sub-merchant of GM-100106 in Vietnam, approved by Risk. */
  const approvedPh = async (name = 'Hanoi Learning Hub – Cau Giay') => {
    const s = (await create('GM-100106', { country: 'VN', displayName: name, submit: true })).body as SubMerchantView;
    await act(s.id, 'review', { decision: 'approve' }, 'risk');
    return s;
  };
  /** Takes the parent's Vietnam application (APP-2026-0007) live. */
  const parentLiveInPh = async () => {
    for (const key of ['settlement_test', 'merchant_signoff']) await call('POST', '/api/applications/APP-2026-0007/readiness', { action: 'set_item', stage: 'go_live', key, done: true }, 'cs');
    expect((await call<CountryApplication>('POST', '/api/applications/APP-2026-0007/readiness', { action: 'confirm_go_live' }, 'cs')).body.status).toBe('operational');
  };

  beforeEach(async () => {
    now = Date.UTC(2026, 9, 28, 9);
    storage = new FlakyStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    config = new CountryConfigServer({ storage, now: () => now, auth });
    server = new MerchantServer({ storage, now: () => now, auth, countryConfig: config });
    guided = new MerchantServer({ storage, now: () => now, auth, countryConfig: config, strictValidation: () => false });
    call = callOn(server);
    token = await signIn(auth, '123');
    await call('GET', '/api/merchants');
    // Direct Merchant accounts don't use sub-merchants: these tests need payment-facilitator parents.
    const seeded = db();
    for (const a of seeded.applications) if (a.data.transaction?.connectionType === 'direct') a.data.transaction.connectionType = 'payfac';
    storage.setItem(KEY, JSON.stringify(seeded));
  });

  afterEach(() => resetCountryConfigs());

  describe('connection type', () => {
    it('cannot be switched to Direct Merchant while the account has sub-merchants', async () => {
      await approvedPh();
      // The parent account is a payment facilitator, so it can host sub-merchants.
      const d = db();
      d.applications.find((a) => a.id === 'APP-2026-0007')!.data.transaction.connectionType = 'payfac';
      storage.setItem(KEY, JSON.stringify(d));
      const app = (await call<{ application: CountryApplication }>('GET', '/api/applications/APP-2026-0007')).body.application;
      const res = await call('POST', '/api/applications/APP-2026-0007/changes', { section: 'transaction', value: { ...app.data.transaction, connectionType: 'direct' }, reason: 'Merchant now sells directly.' }, 'cs');
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONNECTION_TYPE_LOCKED' });
      // A different non-Direct type is still allowed.
      const other = await call('POST', '/api/applications/APP-2026-0007/changes', { section: 'transaction', value: { ...app.data.transaction, connectionType: 'marketplace' }, reason: 'Re-classified as a marketplace.' }, 'cs');
      expect(other.status).not.toBe(409);
    });
  });

  describe('creation', () => {
    it('creates a lightweight child of the parent with its registration details', async () => {
      const plain = await create('GM-100101', { country: 'MY', displayName: 'Tanjung Outlet KL', email: 'kl@tanjung.test', website: 'https://kl.tanjung.example', tradingLicenseUrl: 'https://license.example/kl' });
      expect(plain.status).toBe(201);
      expect(plain.body).toMatchObject({ status: 'draft', country: 'MY', legalEntity: null, email: 'kl@tanjung.test', website: 'https://kl.tanjung.example', tradingLicenseUrl: 'https://license.example/kl', createdVia: 'ops', lifecycleStatus: 'active', mid: null });
      const noLicense = await create('GM-100101', { country: 'MY', displayName: 'Tanjung Penang', tradingLicenseUrl: '  ' });
      expect(noLicense.body.tradingLicenseUrl).toBeNull();

      const d = db();
      const parent = d.entities!.find((e) => e.gmid === 'GM-100101' && e.kind === 'parent')!;
      const children = d.entities!.filter((e) => e.kind === 'sub' && e.gmid === 'GM-100101');
      expect(children.map((c) => [c.gmid, c.parentEntityId])).toEqual([['GM-100101', parent.id], ['GM-100101', parent.id]]);
      for (const c of children) {
        expect(entityProblems(c, d.entities!)).toEqual([]);
        expect('mcc' in c).toBe(false); // the parent's MCC applies
      }
      expect((await subs('GM-100101')).map((s) => s.displayName)).toEqual(['Tanjung Outlet KL', 'Tanjung Penang']);
      expect((await create('GM-100101', { country: 'MY', displayName: 'tanjung outlet kl' })).body.code).toBe('DUPLICATE_MERCHANT');
    });

    it('validates the business name, email, website, trading license link and country, and only Sales / Operations can create', async () => {
      for (const role of ['risk', 'finops'] as StaffRole[]) expect((await create('GM-100101', { country: 'MY', displayName: 'Outlet' }, role)).status).toBe(403);
      expect((await create('GM-100108', { country: 'MY', displayName: 'Outlet' })).body.message).toMatch(/has no application in Malaysia/);
      expect((await create('GM-100102', { country: 'VN', displayName: 'Outlet' })).body.message).toMatch(/has no application in Vietnam/); // only rejected there
      expect((await create('GM-100101', { country: 'MY', displayName: 'X' })).body.errors).toEqual([expect.objectContaining({ field: 'displayName' })]);
      const missing = await create('GM-100101', { country: 'MY', displayName: 'Outlet', email: '', website: '' });
      expect(missing.body.errors.map((e: any) => e.message)).toEqual(['Enter the email address.', 'Enter the website.']);
      const bad = await create('GM-100101', { country: 'MY', displayName: 'Outlet', email: 'not-an-email', website: 'outlet.example', tradingLicenseUrl: 'license' });
      expect(bad.body.errors.map((e: any) => e.field)).toEqual(['email', 'website', 'tradingLicenseUrl']);
    });

    it('is blocked while the parent is suspended', async () => {
      await call('POST', '/api/merchants/GM-100101/lifecycle', { action: 'suspend', reason: 'Chargeback ratio above threshold' }, 'risk');
      expect((await create('GM-100101', { country: 'MY', displayName: 'Outlet' })).body.code).toBe('MERCHANT_SUSPENDED');
    });

    it('follows the creation routes in Country configuration, with each change audited', async () => {
      const put = (routes: object, version: number) =>
        config.handle('PUT', '/api/config/countries/MY', { ...toConfigInput(ONBOARDING_COUNTRIES['MY']), subMerchantCreation: routes, version, reason: 'Sub-merchant policy update' }, token, 'sales');
      // Parent-created is allowed by default, but only from the Merchant Portal.
      expect((await create('GM-100101', { country: 'MY', displayName: 'Outlet', route: 'parent' })).body.message).toMatch(/Merchant Portal/);

      expect((await put({ opsInitiated: false, parentInitiated: true }, 1)).status).toBe(200);
      expect((await create('GM-100101', { country: 'MY', displayName: 'Outlet' })).body.code).toBe('SUB_MERCHANT_ROUTE_NOT_ALLOWED');
      expect((await create('GM-100101', { country: 'MY', displayName: 'Outlet', route: 'parent' })).body.message).toMatch(/Merchant Portal/);
      const history = ((await config.handle('GET', '/api/config/countries/MY', null, token, 'sales')).body as any).history;
      expect(history[0]).toMatchObject({ reason: 'Sub-merchant policy update', changes: ['Sub-merchant creation routes: parent merchant'] });

      await put({ opsInitiated: true, parentInitiated: false }, 2);
      expect((await create('GM-100101', { country: 'MY', displayName: 'Outlet', route: 'parent' })).body.code).toBe('SUB_MERCHANT_ROUTE_NOT_ALLOWED');
      expect((await create('GM-100101', { country: 'MY', displayName: 'Outlet' })).status).toBe(201);
    });
  });

  describe('Risk review', () => {
    it('submits to Risk, who approves or rejects with a reason; Risk sees it on the Approvals page', async () => {
      const s = (await create('GM-100101', { country: 'MY', displayName: 'Tanjung Outlet KL' })).body;
      expect((await act(s.id, 'submit', {}, 'risk')).status).toBe(403);
      expect((await act(s.id, 'submit')).body.status).toBe('pending_risk_review');
      expect(db().notifications[0]).toMatchObject({ event: 'sub_merchant_submitted', audience: ['risk'], merchantId: 'GM-100101' });
      const risk = (await call<any>('GET', '/api/approvals', null, 'risk')).body;
      expect(risk.pending).toEqual([expect.objectContaining({ kind: 'sub_merchant', id: s.id, summary: 'Tanjung Outlet KL (trades under the parent)', link: ['/merchants', 'GM-100101'] })]);

      expect((await act(s.id, 'review', { decision: 'approve' }, 'sales')).status).toBe(403);
      expect((await act(s.id, 'review', { decision: 'reject', comment: 'short' }, 'risk')).status).toBe(422);
      const rejected = (await act(s.id, 'review', { decision: 'reject', comment: 'Outlet is not part of the approved group structure' }, 'risk')).body;
      expect(rejected.status).toBe('rejected');
      expect(rejected.history[0]).toMatchObject({ action: 'Rejected by Risk', role: 'risk', comment: 'Outlet is not part of the approved group structure' });
      expect((await act(s.id, 'review', { decision: 'approve' }, 'risk')).body.code).toBe('INVALID_TRANSITION');
      expect((await call<any>('GET', '/api/approvals', null, 'risk')).body.recent[0]).toMatchObject({ kind: 'sub_merchant', status: 'rejected' });
    });
  });

  describe('go-live', () => {
    it('needs the parent live in the country, then issues the child its own MID without touching Global Accounts', async () => {
      const s = await approvedPh();
      expect((await act(s.id, 'go-live', {}, 'cs')).body.code).toBe('PARENT_NOT_OPERATIONAL');
      expect((await subs('GM-100106'))[0].goLiveBlocker).toMatch(/can't go live until Hanoi Learning Hub JSC is operational/);
      await parentLiveInPh();

      for (const role of ['risk', 'finops'] as StaffRole[]) expect((await act(s.id, 'go-live', {}, role)).status).toBe(403);
      expect((await act(s.id, 'go-live', {}, 'cs')).body.code).toBe('CHECKLIST_INCOMPLETE');
      for (const key of ['live_transaction', 'merchant_signoff']) await act(s.id, 'checks', { key, done: true }, 'cs');
      const accounts = JSON.parse(storage.getItem('mobi.gp.mockdb')!).accounts;
      const live = (await act(s.id, 'go-live', {}, 'cs')).body as SubMerchantView;
      expect(live.status).toBe('live');
      const mids = db().mids!.filter((m) => m.regionCode === 'VN' && m.gmid === 'GM-100106');
      expect(mids).toHaveLength(2);
      expect(new Set(mids.map((m) => m.mid)).size).toBe(2);
      expect(mids.find((m) => m.entityId === s.id)).toMatchObject({ applicationId: null, country: 'VN', source: 'go_live' });
      expect(live.mid?.mid).toBe(mids.find((m) => m.entityId === s.id)!.mid);
      expect(JSON.parse(storage.getItem('mobi.gp.mockdb')!).accounts).toEqual(accounts);

      // Repeating go-live returns the same result and writes nothing.
      const before = storage.getItem(KEY);
      expect((await act(s.id, 'go-live', {}, 'cs')).body.mid.mid).toBe(live.mid!.mid);
      expect(storage.getItem(KEY)).toBe(before);
    });

    it('in guided mode completes open checks, recording who did it', async () => {
      await parentLiveInPh();
      const s = await approvedPh();
      const live = (await act(s.id, 'go-live', {}, 'cs', callOn(guided))).body as SubMerchantView;
      expect(live.status).toBe('live');
      expect(live.goLiveChecks.every((c) => c.done && c.doneBy === 'Sarah Lim')).toBe(true);
    });

    it('is blocked while the parent or the child is suspended; suspensions stay separate', async () => {
      await parentLiveInPh();
      const a = await approvedPh('Makati');
      const b = await approvedPh('Cebu');

      expect((await act(a.id, 'lifecycle', { action: 'suspend', reason: 'x' }, 'sales')).status).toBe(400);
      expect((await act(a.id, 'lifecycle', { action: 'suspend', reason: 'Unusual refunds' }, 'finops')).status).toBe(403);
      expect((await act(a.id, 'lifecycle', { action: 'suspend', reason: 'Unusual refunds' }, 'sales')).body.lifecycleStatus).toBe('suspended');
      expect((await act(a.id, 'go-live', {}, 'cs')).body.code).toBe('MERCHANT_SUSPENDED');
      const detail = (await call<MerchantDetail>('GET', '/api/merchants/GM-100106')).body;
      expect(detail.merchant.lifecycleStatus).toBe('active');
      expect(detail.subMerchants.find((s) => s.id === b.id)!.lifecycleStatus).toBe('active');
      expect((await act(a.id, 'lifecycle', { action: 'reactivate', reason: 'Reviewed and cleared' }, 'sales')).status).toBe(403);
      expect((await act(a.id, 'lifecycle', { action: 'reactivate', reason: 'Reviewed and cleared' }, 'risk')).body.lifecycleStatus).toBe('active');

      await call('POST', '/api/merchants/GM-100106/lifecycle', { action: 'suspend', reason: 'Card scheme investigation' }, 'risk');
      expect((await act(b.id, 'go-live', {}, 'cs')).body.code).toBe('MERCHANT_SUSPENDED');
      expect((await subs('GM-100106')).map((s) => s.lifecycleStatus)).toEqual(['active', 'active']); // no cascade
    });
  });

  it('shows the parent’s products, pricing and settlement for that country', async () => {
    await call('PUT', '/api/applications/APP-2026-0001/products', { products: [{ methodCode: 'fpx', enabled: true }, { methodCode: 'duitnow_qr', enabled: true }, { methodCode: 'tng', enabled: true }, { methodCode: 'cards', enabled: true }, { methodCode: 'bank_transfer_payout', enabled: true }, { methodCode: 'tng_payout', enabled: true }], settlement: { fpx: 'T+1', duitnow_qr: 'T+1', tng: 'T+1', cards: 'T+2' }, revision: 1, code: await ((now += 31_000), currentCode(auth, token)) }, 'sales');
    const s = (await create('GM-100101', { country: 'MY', displayName: 'Tanjung Outlet KL' })).body as SubMerchantView;
    expect(s.parentApplicationId).toBe('APP-2026-0001');
    expect(s.inherited.products).toEqual([
      { name: 'FPX', pricing: 'Percentage: 1%', settlement: 'T+1' },
      { name: 'DuitNow QR', pricing: 'Percentage: 0.8%', settlement: 'T+1' },
      { name: "Touch 'n Go", pricing: 'Percentage: 1.5%', settlement: 'T+1' },
      { name: 'Cards', pricing: 'Percentage: 2.2%', settlement: 'T+2' },
      { name: 'Bank Transfer', pricing: 'Fixed Fee: MYR 1', settlement: null },
      { name: "Touch 'n Go", pricing: 'Fixed Fee: MYR 1', settlement: null },
    ]);
  });

  it('leaves the parent’s applications, MIDs and data upgrade untouched', async () => {
    const keep = () => JSON.stringify({ apps: db().applications, mids: db().mids });
    const before = keep();
    const s = (await create('GM-100101', { country: 'MY', displayName: 'Outlet', submit: true })).body;
    await act(s.id, 'review', { decision: 'approve' }, 'risk');
    expect(keep()).toBe(before);
    expect(server.dataReport().flags).toEqual([]);
  });

  // Regression: parent-child relationships weren't visible outside the parent page.
  it('counts sub-merchants on the merchant list and links Risk straight to the one to review', async () => {
    const s = (await create('GM-100101', { country: 'MY', displayName: 'Tanjung Outlet KL', submit: true })).body;
    const list = (await call<any[]>('GET', '/api/merchants')).body;
    expect(list.find((m) => m.id === 'GM-100101').subMerchantCount).toBe(1);
    expect(list.find((m) => m.id === 'GM-100102').subMerchantCount).toBe(0);
    const item = (await call<any>('GET', '/api/approvals', null, 'risk')).body.pending.find((i: any) => i.kind === 'sub_merchant');
    expect(item).toMatchObject({ link: ['/merchants', 'GM-100101'], query: { sub: s.id } });
  });
});
