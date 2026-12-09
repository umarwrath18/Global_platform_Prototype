import { beforeEach, describe, expect, it } from 'vitest';
import { CountryApplication, GlobalMerchant, MerchantDetail, MerchantSummary, StaffRole } from '../merchants/merchant-models';
import { AuthServer } from './auth-server';
import { MerchantServer } from './merchant-server';
import { completeApplicationData, completeProductConfig } from './testing/merchant-test-data';
import { currentCode, signIn } from './testing/sign-in';

class MemoryStorage {
  private data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
  removeItem = (k: string) => void this.data.delete(k);
}

const completeData = completeApplicationData;

describe('MerchantServer', () => {
  let now: number;
  let auth: AuthServer;
  let server: MerchantServer;
  let token: string;
  let storage: MemoryStorage;

  const call = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'sales') =>
    server.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;

  const newMerchant = async (legalName = 'Acme Learning Sdn Bhd', registrationNumber = '202401000001') =>
    (await call<GlobalMerchant>('POST', '/api/merchants', { legalName, registrationCountry: 'MY', registrationNumber, primaryContact: { name: 'Ana', email: 'ana@acme.test', phone: '+60 12 000 0000' } })).body;

  beforeEach(async () => {
    now = Date.UTC(2026, 9, 25);
    storage = new MemoryStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new MerchantServer({ storage, now: () => now, auth });
    token = await signIn(auth, '123');
  });

  it('requires a valid session', async () => {
    expect((await server.handle('GET', '/api/merchants', null, null, 'sales')).status).toBe(401);
  });

  it('seeds demo merchants consistent with the Batch 1 Global Accounts', async () => {
    const list = (await call<MerchantSummary[]>('GET', '/api/merchants')).body;
    expect(list).toHaveLength(9);
    const trading = list.find((m) => m.id === 'GM-100101')!;
    expect(trading.linkedAccountId).toBe('GA-1001');
    expect(trading.globalStatus).toBe('active');
    expect(Object.fromEntries(trading.applications.map((a) => [a.country, a.status]))).toEqual({
      MY: 'operational', ID: 'operational', VN: 'operational',
    });
    // Only launched countries have applications.
    expect(new Set(list.flatMap((m) => m.applications.map((a) => a.country)))).toEqual(new Set(['MY', 'ID', 'VN']));
    expect(list.find((m) => m.id === 'GM-100108')!.applications).toHaveLength(0);
  });

  it('creates a Global Merchant ID before any approval and blocks duplicates', async () => {
    const m = await newMerchant();
    expect(m.id).toBe('GM-100109');
    expect(m.globalStatus).toBe('onboarding');

    const dupReg = await call('POST', '/api/merchants', { legalName: 'Other name', registrationCountry: 'MY', registrationNumber: '202401000001', primaryContact: { name: 'B', email: 'b@b.test', phone: '+60 12 000 0001' } });
    expect(dupReg.status).toBe(409);
    expect(dupReg.body).toMatchObject({ code: 'DUPLICATE_MERCHANT', existingMerchantId: 'GM-100109' });

    const similar = { legalName: 'ACME Learning', registrationCountry: 'MY', registrationNumber: '202401000002', primaryContact: { name: 'B', email: 'b@b.test', phone: '+60 12 000 0001' } };
    expect((await call('POST', '/api/merchants', similar)).body).toMatchObject({ code: 'POSSIBLE_DUPLICATE' });
    expect((await call('POST', '/api/merchants', { ...similar, confirmNotDuplicate: true })).status).toBe(201);
  });

  it('validates the Global Merchant fields', async () => {
    const res = await call('POST', '/api/merchants', { legalName: '', registrationCountry: 'MY', registrationNumber: '123', primaryContact: { name: '', email: 'x', phone: '1' } });
    expect(res.status).toBe(422);
    expect(res.body.errors.map((e: any) => e.field)).toEqual(['legalName', 'registrationNumber', 'primaryContact.name', 'primaryContact.email', 'primaryContact.phone']);
  });

  it('only lets Customer Support create merchants and applications', async () => {
    expect((await call('POST', '/api/merchants', {}, 'risk')).body).toMatchObject({ code: 'ROLE_NOT_PERMITTED' });
    expect((await call('POST', '/api/merchants/GM-100108/applications', { country: 'MY' }, 'finops')).status).toBe(403);
  });

  it('prefills shared information and keeps one open application per country', async () => {
    const m = await newMerchant();
    const app = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body;
    expect(app.id).toMatch(/^APP-2026-\d{4}$/);
    expect(app.status).toBe('draft');
    expect(app.data.contact.email).toBe('ana@acme.test');
    expect(app.data.business.localRegistrationNumber).toBe('202401000001');
    expect(app.prefill.map((p) => p.field)).toContain('business.localRegistrationNumber');

    const again = await call('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' });
    expect(again.body).toMatchObject({ code: 'APPLICATION_EXISTS', existingApplicationId: app.id });

    // Country expansion: same merchant, new application, no new Global Merchant.
    const id = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'ID' })).body;
    expect(id.merchantId).toBe(m.id);
    expect(id.data.business.localRegistrationNumber).toBe('');
    expect(id.data.bank).toEqual({ bankName: '', accountName: '', accountNumber: '', bankCode: '' });
    const detail = (await call<MerchantDetail>('GET', `/api/merchants/${m.id}`)).body;
    expect(detail.applications.map((a) => a.country)).toEqual(['MY', 'ID']);
    expect((await call<MerchantSummary[]>('GET', '/api/merchants')).body).toHaveLength(10);
  });

  it('copies directors from an existing application when expanding', async () => {
    const res = await call<CountryApplication>('POST', '/api/merchants/GM-100105/applications', { country: 'VN' });
    expect(res.body.data.directors.map((d) => d.name)).toEqual(['Made Wirawan']);
    expect(res.body.data.bank['accountNumber']).toBe('');
    expect(res.body.data.documents).toEqual([]);
  });

  it('blocks incomplete submissions, including missing required documents', async () => {
    const m = await newMerchant();
    const app = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body;
    const res = await call('POST', `/api/applications/${app.id}/submit`, {});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('APPLICATION_INCOMPLETE');
    const fields = res.body.errors.map((e: any) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['documents.ssm_profile', 'bank.accountNumber', 'business.incorporationDate', 'transaction.dailyLimit', 'transaction.merchantCategory', 'transaction.connectionType', 'directors']));
    expect(fields).not.toContain('transaction.ipnCallbackUrl');

    const data = completeData('MY', m.legalName);
    data.transaction.minTransactionValue = 999_999;
    const bad = await call('POST', `/api/applications/${app.id}/submit`, { data });
    expect(bad.body.errors).toEqual([expect.objectContaining({ field: 'transaction.minTransactionValue' })]);
  });

  it('stores the transaction settings with the application and keeps them in what Risk reviews', async () => {
    const m = await newMerchant();
    const id = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body.id;
    const data = completeData('MY', m.legalName);
    (data.transaction as any).merchantCategory = 'not-a-category';
    (data.transaction as any).connectionType = 'nope';
    const saved = (await call<CountryApplication>('PUT', `/api/applications/${id}`, { data })).body.data.transaction;
    expect([saved.merchantCategory, saved.connectionType]).toEqual(['', '']);
    data.transaction.merchantCategory = 'enterprise';
    data.transaction.connectionType = 'payfac';
    data.transaction.sendReceipts = true;
    await call('PUT', `/api/applications/${id}`, { data });
    const submitted = (await call<CountryApplication>('POST', `/api/applications/${id}/submit`, {})).body;
    expect(submitted.status).toBe('pending_risk_review');
    const risk = (await call<any>('GET', `/api/applications/${id}`, null, 'risk')).body.application as CountryApplication;
    expect(risk.data.transaction).toEqual(expect.objectContaining({ merchantCategory: 'enterprise', connectionType: 'payfac', sendReceipts: true }));
  });

  it('validates country-specific fields, dates, settlement emails and the IPN URL', async () => {
    const m = await newMerchant();
    const id = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body.id;
    const data = completeData('MY', m.legalName);
    data.business.incorporationDate = '2999-01-01';
    data.contact.settlementEmails = ['a@x.test', 'a@x.test', 'b@x.test', 'c@x.test', 'd@x.test'];
    data.transaction.ipnCallbackUrl = 'http://insecure.test/ipn';
    const res = await call<CountryApplication>('PUT', `/api/applications/${id}`, { data });
    expect(res.body.data.contact.settlementEmails).toHaveLength(4);
    const fields = (await call('POST', `/api/applications/${id}/submit`, {})).body.errors.map((e: any) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['business.incorporationDate', 'contact.settlementEmails.1']));
    // The IPN callback URL isn't checked at onboarding: it's set during integration.
    expect(fields).not.toContain('transaction.ipnCallbackUrl');
  });

  it('keeps one file per document type', async () => {
    const m = await newMerchant();
    const id = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body.id;
    const data = completeData('MY', m.legalName);
    data.documents.push({ id: 'new', type: 'ssm_profile', fileName: 'newer.pdf', sizeKb: 12, uploadedAt: 1, sample: false });
    const saved = (await call<CountryApplication>('PUT', `/api/applications/${id}`, { data })).body.data.documents;
    expect(saved.filter((d) => d.type === 'ssm_profile').map((d) => d.fileName)).toEqual(['newer.pdf']);
  });

  it('only offers launched countries', async () => {
    const m = await newMerchant();
    for (const country of ['TH', 'PH', 'IN', 'AE']) {
      expect((await call('POST', `/api/merchants/${m.id}/applications`, { country })).body.code).toBe('COUNTRY_NOT_SUPPORTED');
    }
  });

  it('runs the full journey: return, resubmit with the same ID, approve, CS readiness, go-live', async () => {
    const m = await newMerchant();
    const id = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body.id;
    await call('PUT', `/api/applications/${id}`, { data: completeData('MY', m.legalName) });
    expect((await call<CountryApplication>('POST', `/api/applications/${id}/submit`, {})).body.status).toBe('pending_risk_review');

    // Risk must explain a return and pick sections.
    expect((await call('POST', `/api/applications/${id}/review`, { decision: 'return', comment: '', evidenceReviewed: true }, 'risk')).status).toBe(422);
    expect((await call('POST', `/api/applications/${id}/review`, { decision: 'approve' }, 'sales')).status).toBe(403);
    const returned = (await call<CountryApplication>('POST', `/api/applications/${id}/review`, { decision: 'return', comment: 'Upload a clearer SSM profile.', sections: ['documents'], evidenceReviewed: true }, 'risk')).body;
    expect(returned.status).toBe('returned');
    expect(returned.corrections).toEqual({ reason: 'Upload a clearer SSM profile.', sections: ['documents'] });

    const resubmitted = (await call<CountryApplication>('POST', `/api/applications/${id}/submit`, { comment: 'Replaced the SSM profile.' })).body;
    expect(resubmitted.id).toBe(id);
    expect(resubmitted.submissionCount).toBe(2);
    expect(resubmitted.history.map((h) => h.action)).toEqual(expect.arrayContaining(['Submitted for Risk review', 'Returned for correction', 'Resubmitted after correction']));

    const approved = (await call<CountryApplication>('POST', `/api/applications/${id}/review`, { decision: 'approve', comment: '', evidenceReviewed: true }, 'risk')).body;
    expect(approved.status).toBe('risk_approved');
    expect((await call<GlobalMerchant>('GET', `/api/merchants/${m.id}`)).body).toMatchObject({ merchant: { globalStatus: 'onboarding', linkedAccountId: expect.stringMatching(/^GA-\d+$/) } });
    // The first Risk approval invites the primary contact to the Merchant Portal (sandbox).
    expect((await call<any>('GET', `/api/merchants/${m.id}/portal-access`)).body).toMatchObject({ state: 'invited', email: m.primaryContact.email });

    // CS steps must happen in order.
    expect((await call('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs')).status).toBe(409);
    await call('POST', `/api/applications/${id}/readiness`, { action: 'start_configuration' }, 'cs');
    // Product & Payment Config must be complete first (settlement isn't set yet), then the checklist.
    expect((await call('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs')).body.code).toBe('PRODUCT_CONFIG_INCOMPLETE');
    await completeProductConfig(call, id, () => ((now += 31_000), currentCode(auth, token)));
    expect((await call('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs')).body.code).toBe('CHECKLIST_INCOMPLETE');
    for (const key of ['settlement_account', 'merchant_portal']) {
      await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'configuration', key, done: true }, 'cs');
    }
    const keyed = (await call<CountryApplication>('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs')).body;
    expect(keyed.status).toBe('keys_generated');
    expect(keyed.readiness.keySet).toMatchObject({ reference: expect.stringMatching(/^KS-[0-9A-F]{6}$/), simulated: true });

    await call('POST', `/api/applications/${id}/readiness`, { action: 'start_integration' }, 'cs');
    for (const key of ['docs_shared', 'sandbox_tests', 'webhook_verified']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'integration', key, done: true }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'request_go_live' }, 'cs');
    for (const key of ['live_transaction', 'settlement_test', 'merchant_signoff']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'go_live', key, done: true }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'test_callback' }, 'cs');
    const live = (await call<CountryApplication>('POST', `/api/applications/${id}/readiness`, { action: 'confirm_go_live' }, 'cs')).body;
    expect(live.status).toBe('operational');

    const detail = (await call<MerchantDetail>('GET', `/api/merchants/${m.id}`)).body;
    expect(detail.merchant.globalStatus).toBe('active');
    expect(detail.merchant.linkedAccountId).toMatch(/^GA-\d+$/);

    const notes = (await call<any[]>('GET', '/api/notifications')).body.filter((n) => n.applicationId === id).map((n) => n.event);
    expect(notes).toEqual(['go_live', 'configuration_ready', 'portal_invited', 'approved', 'resubmitted', 'returned', 'submitted']);
  });

  it('activates the country on the linked Global Account at go-live only', async () => {
    const countries = () => JSON.parse(storage.getItem('mobi.gp.mockdb')!).accounts.find((x: any) => x.id === 'GA-4004').countries.map((c: any) => `${c.code}:${c.status}`);
    expect(countries()).toContain('MY:pending');
    const id = 'APP-2026-0012';
    await call('POST', `/api/applications/${id}/review`, { decision: 'approve', evidenceReviewed: true }, 'risk');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'start_configuration' }, 'cs');
    await completeProductConfig(call, id, () => ((now += 31_000), currentCode(auth, token)));
    for (const key of ['settlement_account', 'merchant_portal']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'configuration', key, done: true }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'start_integration' }, 'cs');
    expect(countries()).toContain('MY:pending');
    for (const key of ['docs_shared', 'sandbox_tests', 'webhook_verified']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'integration', key, done: true }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'request_go_live' }, 'cs');
    for (const key of ['live_transaction', 'settlement_test', 'merchant_signoff']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'go_live', key, done: true }, 'cs');

    // The IPN callback URL is required before go-live; CS can set it during readiness.
    expect((await call('POST', `/api/applications/${id}/readiness`, { action: 'confirm_go_live' }, 'cs')).body).toMatchObject({ code: 'IPN_REQUIRED' });
    expect((await call('POST', `/api/applications/${id}/readiness`, { action: 'set_ipn', url: 'http://lumihome.example/ipn' }, 'cs')).status).toBe(422);
    expect((await call('POST', `/api/applications/${id}/readiness`, { action: 'set_ipn', url: 'https://lumihome.example/ipn' }, 'risk')).status).toBe(403);
    const set = (await call<CountryApplication>('POST', `/api/applications/${id}/readiness`, { action: 'set_ipn', url: 'https://lumihome.example/ipn' }, 'cs')).body;
    expect(set.data.transaction.ipnCallbackUrl).toBe('https://lumihome.example/ipn');
    expect(set.history.map((h) => h.action)).toContain('IPN callback URL set');

    await call('POST', `/api/applications/${id}/readiness`, { action: 'test_callback' }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'confirm_go_live' }, 'cs');
    expect(countries()).toContain('MY:active');
    // Other countries are untouched.
    expect(countries()).toContain('VN:failed');
  });

  it('needs a different Customer Support person to confirm go-live than the one who submitted the application', async () => {
    server = new MerchantServer({ storage, now: () => now, auth, goLiveFourEyes: true });
    const id = 'APP-2026-0012';
    await call('POST', `/api/applications/${id}/review`, { decision: 'approve', evidenceReviewed: true }, 'risk');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'start_configuration' }, 'cs');
    await completeProductConfig(call, id, () => ((now += 31_000), currentCode(auth, token)));
    for (const key of ['settlement_account', 'merchant_portal']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'configuration', key, done: true }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'start_integration' }, 'cs');
    for (const key of ['docs_shared', 'sandbox_tests', 'webhook_verified']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'integration', key, done: true }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'request_go_live' }, 'cs');
    for (const key of ['live_transaction', 'settlement_test', 'merchant_signoff']) await call('POST', `/api/applications/${id}/readiness`, { action: 'set_item', stage: 'go_live', key, done: true }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'set_ipn', url: 'https://lumihome.example/ipn' }, 'cs');
    await call('POST', `/api/applications/${id}/readiness`, { action: 'test_callback' }, 'cs');
    // Sarah Lim (login 123) submitted it.
    const db = JSON.parse(storage.getItem('mobi.gp.merchantdb')!);
    db.applications.find((a: any) => a.id === id).preparedBy = { userId: 'U-1', name: 'Sarah Lim' };
    storage.setItem('mobi.gp.merchantdb', JSON.stringify(db));
    expect((await call('POST', `/api/applications/${id}/readiness`, { action: 'confirm_go_live' }, 'cs')).body).toMatchObject({
      code: 'SAME_PERSON', message: 'Sarah Lim prepared and submitted this application, so a different Customer Support colleague must confirm go-live.',
    });
    token = await signIn(auth, 'MOBI-CS');
    expect((await call<CountryApplication>('POST', `/api/applications/${id}/readiness`, { action: 'confirm_go_live' }, 'cs')).body.status).toBe('operational');
  });

  it('keeps rejected applications and starts a new one on retry', async () => {
    const res = await call<CountryApplication>('POST', '/api/merchants/GM-100102/applications', { country: 'VN' });
    expect(res.status).toBe(201);
    expect(res.body.id).not.toBe('APP-2026-0008');
    expect(res.body.previousApplicationId).toBe('APP-2026-0008');
    const old = (await call<any>('GET', '/api/applications/APP-2026-0008')).body.application as CountryApplication;
    expect(old.status).toBe('rejected');

    // A rejected application is final.
    expect((await call('POST', '/api/applications/APP-2026-0008/submit', {})).status).toBe(409);
    expect((await call('PUT', '/api/applications/APP-2026-0008', { data: old.data })).status).toBe(409);
  });

  it('rejects and approves independently per country', async () => {
    await call('POST', '/api/applications/APP-2026-0012/review', { decision: 'reject', comment: 'Not within risk appetite.', evidenceReviewed: true }, 'risk');
    const detail = (await call<MerchantDetail>('GET', '/api/merchants/GM-100102')).body;
    expect(detail.applications.map((a) => a.status).sort()).toEqual(['rejected', 'rejected']);
    expect(detail.merchant.globalStatus).toBe('no_active_applications');
    const trading = (await call<MerchantDetail>('GET', '/api/merchants/GM-100101')).body;
    expect(trading.applications.filter((a) => a.status === 'operational')).toHaveLength(3);
  });

  it('flags screening matches as evidence without deciding', async () => {
    const app = (await call<any>('GET', '/api/applications/APP-2026-0013')).body.application as CountryApplication;
    expect(app.status).toBe('pending_risk_review');
    expect(app.verification?.checks.find((c) => c.name.startsWith('Sanctions'))?.result).toBe('review');
  });

  it('guided mode records gaps but never blocks a step', async () => {
    const guided = new MerchantServer({ storage: new MemoryStorage(), now: () => now, auth, strictValidation: () => false });
    const g = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'sales') =>
      guided.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;

    const m = (await g<GlobalMerchant>('POST', '/api/merchants', {})).body;
    expect(m.legalName).toBe('Untitled merchant');
    const id = (await g<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body.id;

    const submitted = (await g<CountryApplication>('POST', `/api/applications/${id}/submit`, {})).body;
    expect(submitted.status).toBe('pending_risk_review');
    expect(submitted.history.find((h) => h.action === 'Submitted for Risk review')?.comment).toMatch(/incomplete item/);

    // A decision is still required; everything else gets a sensible default.
    expect((await g('POST', `/api/applications/${id}/review`, {}, 'risk')).status).toBe(422);
    const returned = (await g<CountryApplication>('POST', `/api/applications/${id}/review`, { decision: 'return' }, 'risk')).body;
    expect(returned.corrections?.reason).toMatch(/resubmit/);
    expect(returned.corrections?.sections.length).toBeGreaterThan(0);

    await g('POST', `/api/applications/${id}/submit`, {});
    await g('POST', `/api/applications/${id}/review`, { decision: 'approve' }, 'risk');
    await g('POST', `/api/applications/${id}/readiness`, { action: 'start_configuration' }, 'cs');
    // Product & Payment Config is a configuration rule, not data entry: it applies in guided mode too.
    expect((await g('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs')).body.code).toBe('PRODUCT_CONFIG_INCOMPLETE');
    await completeProductConfig(g, id, () => ((now += 31_000), currentCode(auth, token)));
    const keyed = (await g<CountryApplication>('POST', `/api/applications/${id}/readiness`, { action: 'generate_keys' }, 'cs')).body;
    expect(keyed.status).toBe('keys_generated');
    expect(keyed.readiness.configuration.every((i) => i.done)).toBe(true);

    // Order is still enforced.
    expect((await g('POST', `/api/applications/${id}/readiness`, { action: 'confirm_go_live' }, 'cs')).status).toBe(409);
  });

  it('marks notifications as read per role', async () => {
    const before = (await call<any[]>('GET', '/api/notifications')).body.filter((n) => n.audience.includes('risk') && !n.readBy.includes('risk'));
    expect(before.length).toBeGreaterThan(0);
    await call('POST', '/api/notifications/read', {}, 'risk');
    const after = (await call<any[]>('GET', '/api/notifications')).body;
    expect(after.filter((n) => n.audience.includes('risk') && !n.readBy.includes('risk'))).toHaveLength(0);
    expect(after.some((n) => n.audience.includes('sales') && !n.readBy.includes('sales'))).toBe(true);
  });

  describe('merchant lifecycle', () => {
    const lifecycle = (id: string, action: string, role: StaffRole, reason = 'Chargeback ratio above threshold') =>
      call<GlobalMerchant>('POST', `/api/merchants/${id}/lifecycle`, { action, reason }, role);

    it('lets Customer Support or Risk suspend and only Risk reactivate, with a recorded reason', async () => {
      expect((await lifecycle('GM-100101', 'suspend', 'finops')).status).toBe(403);
      expect((await lifecycle('GM-100101', 'suspend', 'sales', 'no')).status).toBe(400);
      // A merchant with no operational country cannot be suspended.
      expect((await lifecycle('GM-100103', 'suspend', 'risk')).body).toMatchObject({ code: 'INVALID_TRANSITION' });

      const suspended = await lifecycle('GM-100101', 'suspend', 'sales');
      expect(suspended.body).toMatchObject({ lifecycleStatus: 'suspended', lifecycleReason: 'Chargeback ratio above threshold', globalStatus: 'active' });
      expect((await lifecycle('GM-100101', 'suspend', 'risk')).status).toBe(409);
      expect((await lifecycle('GM-100101', 'reactivate', 'sales')).status).toBe(403);
      expect((await lifecycle('GM-100101', 'reactivate', 'risk', 'Reviewed and cleared')).body).toMatchObject({ lifecycleStatus: 'active', lifecycleReason: null });

      const events = (await call<MerchantDetail>('GET', '/api/merchants/GM-100101')).body.lifecycleEvents;
      expect(events.map((e) => `${e.action}:${e.role}`)).toEqual(['reactivated:risk', 'suspended:cs']);
    });

    it('blocks new countries and go-live while suspended, but lets existing applications continue review', async () => {
      // GM-109001 (Nusantara) is live in MY and ID; it applies for VN, then is suspended.
      const vn = (await call<CountryApplication>('POST', '/api/merchants/GM-109001/applications', { country: 'VN' })).body.id;
      const data = completeData('VN', 'Nusantara Home Retail Sdn Bhd');
      await lifecycle('GM-109001', 'suspend', 'risk');

      // New merchant-level activity is refused.
      expect((await call('POST', '/api/merchants/GM-109001/applications', { country: 'MY' })).body).toMatchObject({ code: 'MERCHANT_SUSPENDED' });

      // The existing VN application can be edited, submitted and approved by Risk.
      expect((await call('PUT', `/api/applications/${vn}`, { data })).status).toBe(200);
      expect((await call<CountryApplication>('POST', `/api/applications/${vn}/submit`, {})).body.status).toBe('pending_risk_review');
      expect((await call<CountryApplication>('POST', `/api/applications/${vn}/review`, { decision: 'approve', evidenceReviewed: true }, 'risk')).body.status).toBe('risk_approved');

      // CS can work through readiness, up to go-live.
      const ready = (action: object) => call<CountryApplication>('POST', `/api/applications/${vn}/readiness`, action, 'cs');
      const tick = async (stage: string, keys: string[]) => {
        for (const key of keys) expect((await ready({ action: 'set_item', stage, key, done: true })).status).toBe(200);
      };
      expect((await ready({ action: 'start_configuration' })).body.status).toBe('cs_configuration');
      // Pricing is read-only while the MID is suspended (Pricing Engine §2.2).
      const products = (await call<any>('GET', `/api/applications/${vn}/products`, null, 'cs')).body;
      expect(products).toMatchObject({ mode: 'read_only', notice: 'This MID is suspended. Pricing cannot change until it is reactivated.' });
      await lifecycle('GM-109001', 'reactivate', 'risk', 'Reviewed and cleared');
      await completeProductConfig(call, vn, () => ((now += 31_000), currentCode(auth, token)));
      await lifecycle('GM-109001', 'suspend', 'risk');
      await tick('configuration', ['settlement_account', 'merchant_portal']);
      expect((await ready({ action: 'generate_keys' })).body.status).toBe('keys_generated');
      expect((await ready({ action: 'start_integration' })).body.status).toBe('integration');
      await tick('integration', ['docs_shared', 'sandbox_tests', 'webhook_verified']);
      expect((await ready({ action: 'request_go_live' })).body.status).toBe('go_live_verification');
      await tick('go_live', ['live_transaction', 'settlement_test', 'merchant_signoff']);

      // Go-live itself is refused and changes nothing.
      expect(await ready({ action: 'confirm_go_live' })).toMatchObject({ status: 409, body: { code: 'MERCHANT_SUSPENDED' } });
      const held = (await call<any>('GET', `/api/applications/${vn}`)).body.application as CountryApplication;
      expect(held.status).toBe('go_live_verification');
      expect(held.history.some((h) => /activated on Global Account/.test(h.action))).toBe(false);

      await lifecycle('GM-109001', 'reactivate', 'risk', 'Reviewed and cleared');
      await ready({ action: 'test_callback' });
      expect((await ready({ action: 'confirm_go_live' })).body.status).toBe('operational');
      expect((await call<MerchantDetail>('GET', '/api/merchants/GM-109001')).body.merchant.lifecycleStatus).toBe('active');
    });

    it('lets Risk return or reject applications of a suspended merchant', async () => {
      const id = (await call<CountryApplication>('POST', '/api/merchants/GM-109001/applications', { country: 'VN' })).body.id;
      const data = completeData('VN', 'Nusantara Home Retail Sdn Bhd');
      await call('POST', `/api/applications/${id}/submit`, { data });
      await lifecycle('GM-109001', 'suspend', 'sales');
      const returned = await call<CountryApplication>('POST', `/api/applications/${id}/review`, { decision: 'return', comment: 'Hold until the suspension review ends.', sections: ['documents'], evidenceReviewed: true }, 'risk');
      expect(returned.body.status).toBe('returned');
      expect((await call<CountryApplication>('POST', `/api/applications/${id}/submit`, {})).body.status).toBe('pending_risk_review');
      const rejected = await call<CountryApplication>('POST', `/api/applications/${id}/review`, { decision: 'reject', comment: 'Merchant exited during suspension review.', evidenceReviewed: true }, 'risk');
      expect(rejected.body.status).toBe('rejected');
      // Starting a replacement application is new activity, so it waits for reactivation.
      expect((await call('POST', '/api/merchants/GM-109001/applications', { country: 'VN' })).body).toMatchObject({ code: 'MERCHANT_SUSPENDED' });
    });
  });
});
