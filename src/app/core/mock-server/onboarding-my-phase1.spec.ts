import { beforeEach, describe, expect, it } from 'vitest';
import { validateApplication } from '../merchants/application-rules';
import { ApplicationSummary, CountryApplication, readinessSummary, StaffRole } from '../merchants/merchant-models';
import { AuthServer } from './auth-server';
import { MerchantDb, MerchantServer } from './merchant-server';
import { completeApplicationData, FlakyStorage } from './testing/merchant-test-data';
import { signIn } from './testing/sign-in';

const KEY = 'mobi.gp.merchantdb';

/** Merchant Onboarding — Malaysia Phase 1: readiness statuses, explicit choices, Direct, snapshot, callback gate. */
describe('Merchant onboarding — Malaysia Phase 1 rules', () => {
  let now: number;
  let storage: FlakyStorage;
  let auth: AuthServer;
  let server: MerchantServer;
  let token: string;

  const call = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'cs') => server.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;
  const ready = (id: string, action: object) => call<CountryApplication & { code?: string; errors?: { field: string }[] }>('POST', `/api/applications/${id}/readiness`, action);
  const db = () => JSON.parse(storage.getItem(KEY)!) as MerchantDb;
  const app = (id: string) => db().applications.find((a) => a.id === id)!;

  beforeEach(async () => {
    now = Date.UTC(2026, 9, 28);
    storage = new FlakyStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new MerchantServer({ storage, now: () => now, auth });
    token = await signIn(auth, '123');
    await call('GET', '/api/merchants');
  });

  describe('CS readiness item statuses (RD-01..RD-05)', () => {
    // APP-2026-0007 (Vietnam) is in go-live verification with one check done.
    const id = 'APP-2026-0007';

    it('needs evidence for Complete, and owner + next action for Blocked', async () => {
      const noEvidence = await ready(id, { action: 'update_item', stage: 'go_live', key: 'settlement_test', state: 'complete', evidence: '' });
      expect(noEvidence).toMatchObject({ status: 422, body: { errors: [expect.objectContaining({ field: 'readiness.settlement_test.evidence' })] } });

      const blockedNoOwner = await ready(id, { action: 'update_item', stage: 'go_live', key: 'settlement_test', state: 'blocked', blocker: { description: 'Report missing', owner: '', nextAction: 'Ask finance' } });
      expect(blockedNoOwner.body.errors![0].field).toBe('readiness.settlement_test.blocker.owner');

      const blocked = (await ready(id, { action: 'update_item', stage: 'go_live', key: 'settlement_test', state: 'blocked', blocker: { description: 'Settlement report not received', owner: 'FinOps', nextAction: 'FinOps re-sends the report' } })).body;
      const item = blocked.readiness.go_live.find((i) => i.key === 'settlement_test')!;
      expect(item).toMatchObject({ state: 'blocked', done: false, blocker: { owner: 'FinOps' } });
      expect(blocked.history.at(-1)!.action).toMatch(/Settlement report reconciled: Not started → Blocked · Settlement report not received · owner FinOps/);

      const done = (await ready(id, { action: 'update_item', stage: 'go_live', key: 'settlement_test', state: 'complete', evidence: 'REC-2026-118' })).body;
      expect(done.readiness.go_live.find((i) => i.key === 'settlement_test')).toMatchObject({ state: 'complete', done: true, evidence: 'REC-2026-118', blocker: null });
    });

    it('allows Not applicable only where configured, with a reason', async () => {
      expect(await ready(id, { action: 'update_item', stage: 'go_live', key: 'merchant_signoff', state: 'not_applicable', naReason: 'Not needed here' })).toMatchObject({ status: 409, body: { code: 'NOT_APPLICABLE_NOT_ALLOWED' } });
    });

    it('a blocked item stops go-live in strict mode', async () => {
      await ready(id, { action: 'update_item', stage: 'go_live', key: 'settlement_test', state: 'complete', evidence: 'REC-1' });
      await ready(id, { action: 'update_item', stage: 'go_live', key: 'merchant_signoff', state: 'blocked', blocker: { description: 'Sign-off form unsigned', owner: 'Merchant', nextAction: 'Merchant signs the form' } });
      expect(readinessSummary(app(id).readiness.go_live)).toMatchObject({ blocked: 1, ready: false });
      expect((await ready(id, { action: 'confirm_go_live' })).body.code).toBe('CHECKLIST_INCOMPLETE');
    });

    it('marks guided-mode auto-completion as prototype only, never as evidence', async () => {
      const guided = new MerchantServer({ storage, now: () => now, auth, strictValidation: () => false });
      const live = (await guided.handle('POST', `/api/applications/${id}/readiness`, { action: 'confirm_go_live' }, token, 'cs')) as { body: CountryApplication };
      expect(live.body.status).toBe('operational');
      const auto = live.body.readiness.go_live.filter((i) => i.autoCompleted);
      expect(auto.length).toBeGreaterThan(0);
      expect(auto.every((i) => /prototype only/.test(i.evidence ?? ''))).toBe(true);
      expect(live.body.history.some((h) => /^Auto-completed \(prototype only\)/.test(h.action))).toBe(true);
    });
  });

  describe('callback before go-live', () => {
    it('needs a successful test to the current URL; changing the URL invalidates the test', async () => {
      const id = 'APP-2026-0007';
      for (const key of ['settlement_test', 'merchant_signoff']) await ready(id, { action: 'update_item', stage: 'go_live', key, state: 'complete', evidence: 'REF-1' });
      await ready(id, { action: 'set_ipn', url: 'https://hanoilearning.example/ipn/v2' });
      expect(app(id).webhookTest).toBeNull();
      expect((await ready(id, { action: 'confirm_go_live' })).body.code).toBe('CALLBACK_TEST_REQUIRED');
      await ready(id, { action: 'test_callback' });
      expect(app(id).webhookTest).toMatchObject({ ok: true, url: 'https://hanoilearning.example/ipn/v2' });
      expect((await ready(id, { action: 'confirm_go_live' })).body.status).toBe('operational');
    });
  });

  describe('application form', () => {
    it('needs an explicit receipt choice and NRIC or passport for each director', () => {
      const data = completeApplicationData('MY', 'Test Sdn Bhd');
      const merchant = { legalName: 'Test Sdn Bhd', registrationCountry: 'MY', registrationNumber: '202001000001' };
      const fields = (d: typeof data) => validateApplication('MY', d, merchant).map((i) => i.field);
      expect(fields(data)).toEqual([]);
      expect(fields({ ...data, transaction: { ...data.transaction, sendReceipts: null } })).toContain('transaction.sendReceipts');
      const dir = data.directors[0];
      expect(fields({ ...data, directors: [{ ...dir, idType: undefined }] })).toContain('directors.0.idType');
      expect(fields({ ...data, directors: [{ ...dir, idType: 'national', idNumber: '12345' }] })).toContain('directors.0.idNumber');
      expect(fields({ ...data, directors: [{ ...dir, idType: 'national', idNumber: '850101-14-5678' }] })).toEqual([]);
    });
  });

  describe('submission snapshot', () => {
    it('freezes each submission; later corrections do not change it', async () => {
      const id = (await call<CountryApplication>('POST', '/api/merchants/GM-109001/applications', { country: 'VN' })).body.id;
      await call('POST', `/api/applications/${id}/submit`, { data: completeApplicationData('VN', 'Nusantara Home Retail Sdn Bhd') });
      expect(app(id).submissions).toHaveLength(1);
      const first = app(id).submissions![0];
      expect(first).toMatchObject({ number: 1, fingerprint: expect.stringMatching(/^[0-9A-F]{8}$/) });
      expect((await call('PUT', `/api/applications/${id}`, { data: app(id).data })).status).toBe(409);
      await call('POST', `/api/applications/${id}/review`, { decision: 'return', comment: 'Please fix the website address.', sections: ['business'], evidenceReviewed: true }, 'risk');
      const fixed = { ...app(id).data, business: { ...app(id).data.business, website: 'https://fixed.example' } };
      await call('POST', `/api/applications/${id}/submit`, { data: fixed });
      const after = app(id);
      expect(after.id).toBe(id);
      expect(after.submissions!.map((s) => s.number)).toEqual([1, 2]);
      expect(after.submissions![0]).toEqual(first);
      expect(after.submissions![1].data.business.website).toBe('https://fixed.example');
    });
  });

  describe('Direct connection type', () => {
    it('cannot have sub-merchants (server-side)', async () => {
      const d = db();
      const vn = d.applications.find((a) => a.id === 'APP-2026-0007')!;
      vn.data.transaction.connectionType = 'direct';
      storage.setItem(KEY, JSON.stringify(d));
      const res = await call('POST', '/api/merchants/GM-100106/sub-merchants', { country: 'VN', displayName: 'Hanoi Outlet', email: 'o@h.test', website: 'https://o.example' });
      expect(res).toMatchObject({ status: 409, body: { code: 'DIRECT_NO_SUB_MERCHANTS' } });
    });
  });

  describe('queues', () => {
    it('lists the Regional ID and the legal company for filtering', async () => {
      const list = (await call<ApplicationSummary[]>('GET', '/api/applications')).body;
      const row = list.find((a) => a.id === 'APP-2026-0001')!;
      expect(row).toMatchObject({ regionalId: 'RID-MY-100101', legalCompany: 'Tanjung Global Trading Sdn Bhd' });
    });
  });
});
