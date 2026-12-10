import { beforeEach, describe, expect, it } from 'vitest';
import { ApprovalsView } from '../merchants/change-requests';
import { BlockEntryView } from '../merchants/block-list';
import { GlobalMerchant, MerchantDetail, StaffRole } from '../merchants/merchant-models';
import { SuspensionView } from '../merchants/suspensions';
import { DAY_MS, TerminationImpact, TerminationView } from '../merchants/terminations';
import { TxnListResponse } from '../transactions/transactions';
import { AuthServer } from './auth-server';
import { MerchantDb, MerchantServer } from './merchant-server';
import { FlakyStorage } from './testing/merchant-test-data';
import { currentCode, signIn } from './testing/sign-in';
import { TransactionServer } from './transaction-server';

const KEY = 'mobi.gp.merchantdb';

// Termination and the block list (PRD: Merchant Management 4.4). Seed: Tanjung Global Trading
// (GM-100101) is live in Malaysia, Indonesia and Vietnam.

describe('Termination', () => {
  let now: number;
  let storage: FlakyStorage;
  let auth: AuthServer;
  let server: MerchantServer;
  let txns: TransactionServer;
  const tokens = new Map<string, string>();

  const as = async (login: string) => {
    if (!tokens.has(login)) {
      now += 31_000;
      tokens.set(login, await signIn(auth, login));
    }
    return tokens.get(login)!;
  };
  const code = async (login: string) => {
    const token = await as(login);
    now += 61_000;
    return currentCode(auth, token);
  };
  const call = async <T = any>(login: string, role: StaffRole, method: string, path: string, body: unknown = null) =>
    server.handle(method, path, body, await as(login), role) as Promise<{ status: number; body: T }>;
  const db = () => JSON.parse(storage.getItem(KEY)!) as MerchantDb;
  const detail = async (gmid = 'GM-100101') => (await call<MerchantDetail>('123', 'cs', 'GET', `/api/merchants/${gmid}`)).body;
  const request = (over: object = {}) => ({ scope: 'merchant', type: 'fraud', caseRef: 'RISK-2026-0200', note: 'Confirmed card testing ring across all MIDs.', ...over });
  const submit = async (login: string, role: StaffRole, body: object, gmid = 'GM-100101') => call<TerminationView>(login, role, 'POST', `/api/merchants/${gmid}/terminations`, { ...body, code: await code(login) });
  const decide = async (login: string, role: StaffRole, id: string, body: object) => call<TerminationView>(login, role, 'POST', `/api/terminations/${id}/decision`, { ...body, code: await code(login) });
  /** Risk submits, Customer Support approves. */
  const terminate = async (over: object = {}) => {
    const t = (await submit('MOBI-RISK', 'risk', request(over))).body;
    return (await decide('123', 'cs', t.id, { decision: 'approve' })).body;
  };

  beforeEach(async () => {
    now = new Date(2026, 10, 13, 10, 0).getTime();
    tokens.clear();
    storage = new FlakyStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {}, merchantName: (id) => server.portalProfile(id)?.legalName ?? null });
    server = new MerchantServer({ storage, now: () => now, auth, balances: (g, f) => txns.balances(g, f) });
    txns = new TransactionServer({ storage, auth, sources: () => server.transactionSources(), now: () => now, fixedTeams: false });
    await detail();
  });

  describe('submitting', () => {
    it('Risk or Customer Support submits with an MFA code, a note and (for fraud) a case reference', async () => {
      expect((await call('TANJUNG-ADMIN', 'finops', 'POST', '/api/merchants/GM-100101/terminations', { ...request(), code: await code('TANJUNG-ADMIN') })).body).toMatchObject({ code: 'ROLE_NOT_PERMITTED' });
      expect((await call('MOBI-RISK', 'risk', 'POST', '/api/merchants/GM-100101/terminations', request())).body).toMatchObject({ code: 'MFA_CODE_REQUIRED' });
      expect((await submit('MOBI-RISK', 'risk', request({ caseRef: '' }))).body).toMatchObject({ message: 'Enter a case reference.' });
      expect((await submit('MOBI-RISK', 'risk', request({ note: 'too short' }))).body).toMatchObject({ message: 'Enter an internal note of 10 to 1000 characters.' });
      const res = await submit('123', 'cs', request({ type: 'commercial', caseRef: '' }));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ id: 'TRM-0001', status: 'pending', scopeText: 'Whole merchant' });
      expect((await submit('MOBI-RISK', 'risk', request())).body).toMatchObject({ message: 'A termination is already waiting for approval.' });
      // Nothing changes until it is approved.
      expect((await detail()).merchant.lifecycleStatus).toBe('active');
    });

    it('shows the impact: businesses, keys, unsettled sample money and block list entries (masked)', async () => {
      const i = (await call<TerminationImpact>('MOBI-RISK', 'risk', 'GET', '/api/merchants/GM-100101/termination-impact?scope=merchant')).body;
      expect(i.businesses).toBeGreaterThanOrEqual(3);
      expect(i.blockEntries.length).toBeGreaterThan(0);
      expect(i.blockEntries.every((b) => /^••••.{4}$/.test(b.masked))).toBe(true);
      const country = (await call<TerminationImpact>('MOBI-RISK', 'risk', 'GET', '/api/merchants/GM-100101/termination-impact?scope=country&country=VN')).body;
      expect(country.blockEntries).toEqual([]);
    });
  });

  describe('approval', () => {
    it('needs a different person; rejecting needs a reason', async () => {
      const t = (await submit('MOBI-RISK', 'risk', request())).body;
      expect((await decide('MOBI-RISK', 'risk', t.id, { decision: 'approve' })).body).toMatchObject({ code: 'SAME_PERSON', message: 'You submitted this. A different person must approve it.' });
      const items = (await call<ApprovalsView>('123', 'cs', 'GET', '/api/approvals')).body.pending;
      expect(items.some((x) => x.kind === 'termination' && x.query?.['termination'] === t.id)).toBe(true);
      expect((await decide('123', 'cs', t.id, { decision: 'reject', note: 'no' })).status).toBe(400);
      const r = await decide('123', 'cs', t.id, { decision: 'reject', note: 'Evidence is not conclusive yet.' });
      expect(r.body.status).toBe('rejected');
      expect((await detail()).merchant.lifecycleStatus).toBe('active');
    });

    it('the submitter can withdraw it', async () => {
      const t = (await submit('MOBI-RISK', 'risk', request())).body;
      expect((await call('123', 'cs', 'POST', `/api/terminations/${t.id}/withdraw`)).status).toBe(403);
      expect((await call<TerminationView>('MOBI-RISK', 'risk', 'POST', `/api/terminations/${t.id}/withdraw`)).body.status).toBe('withdrawn');
    });

    it('applies everything at once: status, keys, waiting requests, settlement hold, block list, merchant message', async () => {
      const keysBefore = (db().apiKeys ?? []).filter((k) => k.merchantId === 'GM-100101' && k.status !== 'revoked').length;
      const t = await terminate();
      expect(t).toMatchObject({ status: 'terminated', day: 1, due: false });
      expect(t.holdEndsAt! - t.terminatedAt!).toBe(90 * DAY_MS);
      expect(t.keysRevoked.length).toBe(keysBefore);
      expect(t.blockEntryIds.length).toBeGreaterThan(0);
      const d = await detail();
      expect(d.merchant.lifecycleStatus).toBe('terminated');
      expect(Object.values(d.terminationEffects.countries).every((e) => e.terminated && e.via === 'merchant')).toBe(true);
      expect((db().apiKeys ?? []).filter((k) => k.merchantId === 'GM-100101' && k.status !== 'revoked')).toEqual([]);
      expect(d.lifecycleEvents[0].action).toBe('terminated');
      const note = db().notifications.find((n) => n.title === 'Your Mobi account has been closed');
      expect(note?.body).not.toMatch(/fraud|RISK-2026/i);
    });
  });

  describe('after termination', () => {
    it('refuses payments with MERCHANT_TERMINATED and blocks every change', async () => {
      await terminate();
      now += 6 * 3_600_000;
      tokens.clear();
      const list = (await txns.handle('GET', '/api/transactions/payin?range=1h&merchant=GM-100101&pageSize=50', null, await as('123'), 'cs')).body as TxnListResponse;
      expect(list.items.length).toBeGreaterThan(0);
      expect(list.items.every((t) => t.status === 'failed')).toBe(true);
      expect((await call('123', 'cs', 'PATCH', '/api/merchants/GM-100101', { primaryContact: { name: 'X', email: 'x@y.test', phone: '+60 12 000 0000' } })).body).toMatchObject({ code: 'MERCHANT_TERMINATED' });
      expect((await call('MOBI-RISK', 'risk', 'POST', '/api/merchants/GM-100101/suspensions', { type: 'commercial', scope: 'merchant', reason: 'Late fees', code: await code('MOBI-RISK') })).body).toMatchObject({ code: 'MERCHANT_TERMINATED' });
      expect((await submit('MOBI-RISK', 'risk', request())).body).toMatchObject({ code: 'MERCHANT_TERMINATED' });
    });

    it('an active suspension can no longer be reactivated once its level is terminated', async () => {
      const s = (await call<SuspensionView>('MOBI-RISK', 'risk', 'POST', '/api/merchants/GM-100101/suspensions', { type: 'suspected_fraud', scope: 'merchant', controls: { payins: true }, caseRef: 'RISK-1', detectedBy: 'Transaction monitoring', reason: 'Card testing', code: await code('MOBI-RISK') })).body;
      await terminate();
      expect((await call('123', 'cs', 'POST', `/api/suspensions/${s.id}/reactivation`, { outcome: 'No issue found', reason: 'Cleared after review', code: await code('123') })).body).toMatchObject({ code: 'MERCHANT_TERMINATED' });
    });

    it('a country termination leaves the other countries trading and adds no block list entries', async () => {
      const t = await terminate({ scope: 'country', country: 'VN', type: 'commercial', caseRef: '' });
      expect(t.blockEntryIds).toEqual([]);
      const d = await detail();
      expect(d.merchant.lifecycleStatus).toBe('active');
      expect(d.terminationEffects.countries['VN']).toMatchObject({ terminated: true, via: 'country' });
      expect(d.terminationEffects.countries['MY'].terminated).toBe(false);
    });
  });

  describe('final payment', () => {
    it('FinOps only; early needs a reason; day 90 can be simulated; payment closes the merchant', async () => {
      const t = await terminate();
      expect((await call('123', 'cs', 'POST', `/api/terminations/${t.id}/final-payment`, { code: await code('123') })).body).toMatchObject({ code: 'ROLE_NOT_PERMITTED' });
      expect((await call('TANJUNG-ADMIN', 'finops', 'POST', `/api/terminations/${t.id}/final-payment`, { code: await code('TANJUNG-ADMIN') })).status).toBe(400);
      const sim = (await call<TerminationView>('MOBI-RISK', 'risk', 'POST', `/api/terminations/${t.id}/simulate-day-90`)).body;
      expect(sim).toMatchObject({ due: true, day: 90 });
      expect(sim.simulatedDays).toBeGreaterThan(0);
      const items = (await call<ApprovalsView>('TANJUNG-ADMIN', 'finops', 'GET', '/api/approvals')).body.pending;
      expect(items.some((x) => x.kind === 'final_payment')).toBe(true);
      const paid = (await call<TerminationView>('TANJUNG-ADMIN', 'finops', 'POST', `/api/terminations/${t.id}/final-payment`, { reason: 'Nothing held after review of balances.', code: await code('TANJUNG-ADMIN') })).body;
      expect(paid.status).toBe('closed');
      expect(['paid', 'no_payment']).toContain(paid.finalPayment!.status);
      expect((await detail()).merchant.lifecycleStatus).toBe('closed');
    });
  });

  describe('block list', () => {
    it('refuses a new merchant with a blocked registration number, masks numbers and needs two people to remove', async () => {
      const reg = db().merchants.find((m) => m.id === 'GM-100101')!.registrationNumber;
      await terminate();
      const refused = await call('123', 'cs', 'POST', '/api/merchants', { legalName: 'New Name Sdn Bhd', registrationCountry: 'MY', registrationNumber: ` ${reg} `, primaryContact: { name: 'Ana', email: 'ana@new.test', phone: '+60 12 000 0000' } });
      expect(refused.body).toMatchObject({ code: 'BLOCK_LIST_MATCH', message: "We can't accept this application. Contact support@mobi.xyz." });

      const list = (await call<BlockEntryView[]>('MOBI-RISK', 'risk', 'GET', '/api/block-list')).body;
      expect(list.length).toBeGreaterThan(0);
      expect(JSON.stringify(list)).not.toContain(reg.replace(/[\s-]/g, ''));
      expect((await call('TANJUNG-ADMIN', 'finops', 'GET', '/api/block-list')).status).toBe(403);

      const e = list.find((x) => x.type === 'registration')!;
      expect((await call('MOBI-RISK', 'risk', 'POST', `/api/block-list/${e.id}/removal`, { reason: 'short', code: await code('MOBI-RISK') })).status).toBe(400);
      expect((await call<BlockEntryView>('MOBI-RISK', 'risk', 'POST', `/api/block-list/${e.id}/removal`, { reason: 'Court ruling cleared the directors.', code: await code('MOBI-RISK') })).body.status).toBe('removal_pending');
      expect((await call('MOBI-RISK', 'risk', 'POST', `/api/block-list/${e.id}/removal/decision`, { decision: 'approve', code: await code('MOBI-RISK') })).body).toMatchObject({ code: 'SAME_PERSON' });
      expect((await call<BlockEntryView>('123', 'cs', 'POST', `/api/block-list/${e.id}/removal/decision`, { decision: 'approve', code: await code('123') })).body.status).toBe('removed');
      // No longer refused by the block list (the existing-merchant duplicate check still applies).
      const after = await call<GlobalMerchant>('123', 'cs', 'POST', '/api/merchants', { legalName: 'New Name Sdn Bhd', registrationCountry: 'MY', registrationNumber: reg, primaryContact: { name: 'Ana', email: 'ana@new.test', phone: '+60 12 000 0000' } });
      expect((after.body as unknown as { code?: string }).code).not.toBe('BLOCK_LIST_MATCH');
    });
  });
});
