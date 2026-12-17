import { beforeEach, describe, expect, it } from 'vitest';
import { KeySetView, RevealedSecrets } from '../merchants/api-keys';
import { CountryApplication, GlobalMerchant, StaffRole } from '../merchants/merchant-models';
import { PortalSubMerchantOptions, SubMerchantView } from '../merchants/sub-merchants';
import { AuthServer, DemoEmail, MerchantAccess } from './auth-server';
import { MerchantServer } from './merchant-server';
import { completeApplicationData, completeProductConfig } from './testing/merchant-test-data';
import { currentCode, signIn } from './testing/sign-in';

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

/** A fresh code (the previous 30-second code may already be used). */
const tokenOf = (link: string) => new URL(link, 'https://x.test').searchParams.get('token')!;

describe('Merchant Portal self-service: invitation, API keys, sub-merchants', () => {
  let now: number;
  let storage: MemoryStorage;
  let auth: AuthServer;
  let server: MerchantServer;
  let staff: string;
  let staff2: string;
  let mail: DemoEmail[];

  const call = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'cs', token = staff) => server.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;
  const self = <T = any>(token: string, method: string, path: string, body: unknown = null) => server.handleSelf(method, path, body, token) as Promise<{ status: number; body: T }>;
  const fresh = async (t: string) => {
    now += 31_000;
    return currentCode(auth, t);
  };
  const lastMail = (match: (e: DemoEmail) => boolean) => [...mail].reverse().find(match)!;

  /** A new merchant with a Malaysia application approved by Risk (the first approval). */
  async function approvedMerchant() {
    const m = (await call<GlobalMerchant>('POST', '/api/merchants', { legalName: 'Acme Learning Sdn Bhd', registrationCountry: 'MY', registrationNumber: '202401000001', primaryContact: { name: 'Ana Lee', email: 'ana@acme.test', phone: '+60 19 700 6789' } })).body;
    const id = (await call<CountryApplication>('POST', `/api/merchants/${m.id}/applications`, { country: 'MY' })).body.id;
    await call('PUT', `/api/applications/${id}`, { data: completeApplicationData('MY', m.legalName) });
    await call('POST', `/api/applications/${id}/submit`, {});
    await call('POST', `/api/applications/${id}/review`, { decision: 'approve', evidenceReviewed: true }, 'risk');
    return { m, appId: id };
  }

  /** The invited owner sets a password and signs in (authenticator set up at first sign-in). */
  async function acceptAndSignIn(password = 'Sunny-Harbour-2048!') {
    const invite = lastMail((e) => !!e.link?.includes('/accept-invite'));
    const info = await auth.handle('GET', `/api/auth/invite?token=${tokenOf(invite.link!)}`, null, null);
    expect(info.status).toBe(200);
    const ok = await auth.handle('POST', '/api/auth/invite/accept', { token: tokenOf(invite.link!), password, confirmPassword: password }, null);
    expect(ok.status).toBe(200);
    return signIn(auth, (info.body as any).loginId, password);
  }

  /** CS readiness through go-live for an approved application. */
  async function goLive(appId: string) {
    const cs = (action: object, role: StaffRole = 'cs', token = staff) => call('POST', `/api/applications/${appId}/readiness`, action, role, token);
    await cs({ action: 'start_configuration' });
    await completeProductConfig((method, path, body, role) => call(method, path, body, role ?? 'cs'), appId, () => ((now += 31_000), currentCode(auth, staff)));
    for (const key of ['settlement_account', 'merchant_portal']) await cs({ action: 'set_item', stage: 'configuration', key, done: true });
    await cs({ action: 'generate_keys' });
    await cs({ action: 'start_integration' });
    for (const key of ['docs_shared', 'sandbox_tests', 'webhook_verified']) await cs({ action: 'set_item', stage: 'integration', key, done: true });
    await cs({ action: 'request_go_live' });
    for (const key of ['live_transaction', 'settlement_test', 'merchant_signoff']) await cs({ action: 'set_item', stage: 'go_live', key, done: true });
    // A different Customer Support colleague confirms go-live.
    const live = await cs({ action: 'confirm_go_live' }, 'cs', staff2);
    expect(live.body.status).toBe('operational');
  }

  beforeEach(async () => {
    now = Date.UTC(2026, 10, 2, 9);
    storage = new MemoryStorage();
    mail = [];
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: (e) => mail.push(e) });
    server = new MerchantServer({ storage, now: () => now, auth, portalLinkBase: () => 'https://gp.test/merchant', sendMessage: (e) => mail.push(e) });
    staff = await signIn(auth, '123');
    staff2 = await signIn(auth, 'MOBI-CS');
  });

  describe('portal invitation', () => {
    it('invites the primary contact at the first Risk approval; they set their own password once', async () => {
      const { m } = await approvedMerchant();
      const invite = lastMail((e) => !!e.link?.includes('/accept-invite'));
      expect(invite.to).toBe('ana@acme.test');
      expect(invite.link).toMatch(/^https:\/\/gp\.test\/merchant\/accept-invite\?token=/);
      expect(JSON.stringify(invite)).not.toMatch(/password:/i);
      expect((await call<MerchantAccess>('GET', `/api/merchants/${m.id}/portal-access`)).body).toMatchObject({ state: 'invited', name: 'Ana Lee', mfaSetUp: false });

      // No password works before the invitation is accepted.
      expect((await auth.handle('POST', '/api/auth/login', { loginId: 'ana@acme.test', password: 'anything-at-all' }, null)).status).toBe(401);
      const merchantToken = await acceptAndSignIn();
      expect(merchantToken).toBeTruthy();
      expect((await call<MerchantAccess>('GET', `/api/merchants/${m.id}/portal-access`)).body).toMatchObject({ state: 'active', mfaSetUp: true });

      // The link works once.
      const used = await auth.handle('POST', '/api/auth/invite/accept', { token: tokenOf(invite.link!), password: 'Another-Pass-9911!', confirmPassword: 'Another-Pass-9911!' }, null);
      expect((used.body as any).code).toBe('INVITE_USED');
    });

    it('does not send or resend an invitation while the merchant is suspended', async () => {
      // GM-100101 is live (operational) in the seed, so it can be suspended.
      expect((await call('POST', '/api/merchants/GM-100101/lifecycle', { action: 'suspend', reason: 'Risk hold while checking.' }, 'risk')).status).toBe(200);
      const res = await call('POST', '/api/merchants/GM-100101/portal-access/invite', {});
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'MERCHANT_SUSPENDED' });
      expect(JSON.stringify(res.body)).not.toMatch(/Risk hold/); // the reason stays internal
      expect((await call('POST', '/api/merchants/GM-100101/lifecycle', { action: 'reactivate', reason: 'Cleared by Risk.' }, 'risk')).status).toBe(200);
      expect((await call('POST', '/api/merchants/GM-100101/portal-access/invite', {})).body).not.toMatchObject({ code: 'MERCHANT_SUSPENDED' });
    });

    it('expires after 72 hours; Customer Support resends a new link and the old one stops working', async () => {
      const { m } = await approvedMerchant();
      const first = lastMail((e) => !!e.link?.includes('/accept-invite'));
      now += 73 * 3600_000;
      staff = await signIn(auth, '123');
      expect(((await auth.handle('GET', `/api/auth/invite?token=${tokenOf(first.link!)}`, null, null)).body as any).code).toBe('INVITE_EXPIRED');
      expect((await call<MerchantAccess>('GET', `/api/merchants/${m.id}/portal-access`)).body.state).toBe('expired');
      expect((await call('POST', `/api/merchants/${m.id}/portal-access/invite`, {}, 'risk')).status).toBe(403);
      expect((await call<MerchantAccess>('POST', `/api/merchants/${m.id}/portal-access/invite`)).body).toMatchObject({ state: 'invited', sends: 2 });
      const second = lastMail((e) => !!e.link?.includes('/accept-invite'));
      expect(second.link).not.toBe(first.link);
      expect(((await auth.handle('GET', `/api/auth/invite?token=${tokenOf(first.link!)}`, null, null)).body as any).code).toBe('INVITE_INVALID');
    });

    it('moves the login to a new contact only with an authenticator code; the old login is disabled', async () => {
      const { m } = await approvedMerchant();
      const old = await acceptAndSignIn();
      const body = { name: 'Ben Tan', email: 'ben@acme.test', reason: 'Ana left the company; CEO request, case 4821' };
      expect((await call('POST', `/api/merchants/${m.id}/portal-access/transfer`, body)).body.code).toBe('MFA_CODE_REQUIRED');
      const moved = await call<MerchantAccess>('POST', `/api/merchants/${m.id}/portal-access/transfer`, { ...body, code: await fresh(staff) });
      expect(moved.body).toMatchObject({ state: 'invited', name: 'Ben Tan', email: 'ben@acme.test' });
      expect((await self(old, 'GET', '/api/merchant-self/overview')).status).toBe(401);
      expect(lastMail((e) => !!e.link?.includes('/accept-invite')).to).toBe('ben@acme.test');
    });
  });

  describe('API keys', () => {
    it('issues sandbox keys at invitation and production keys at go-live; secrets are shown once', async () => {
      const { appId } = await approvedMerchant();
      const owner = await acceptAndSignIn();
      let keys = (await self<KeySetView[]>(owner, 'GET', '/api/merchant-self/api-keys')).body;
      expect(keys.map((k) => [k.environment, k.status])).toEqual([['sandbox', 'ready']]);
      expect(keys[0].publicKey).toMatch(/^pk_test_/);

      // A fresh authenticator code is needed.
      expect((await self(owner, 'POST', `/api/merchant-self/api-keys/${keys[0].id}/collect`, {})).body.code).toBe('MFA_CODE_REQUIRED');
      const secrets = (await self<RevealedSecrets>(owner, 'POST', `/api/merchant-self/api-keys/${keys[0].id}/collect`, { code: await fresh(owner) })).body;
      expect(secrets.secretKey).toMatch(/^sk_test_/);
      expect(secrets.webhookSecret).toMatch(/^whsec_/);
      // Only the last 4 characters are kept; the full secret is never stored.
      expect(storage.getItem('mobi.gp.merchantdb')).not.toContain(secrets.secretKey);
      keys = (await self<KeySetView[]>(owner, 'GET', '/api/merchant-self/api-keys')).body;
      expect(keys[0]).toMatchObject({ status: 'active', secretLast4: secrets.secretKey.slice(-4) });
      expect((await self(owner, 'POST', `/api/merchant-self/api-keys/${keys[0].id}/collect`, { code: await fresh(owner) })).body.code).toBe('KEY_ALREADY_COLLECTED');

      // Sandbox until go-live, then production keys for the live country.
      expect((await self(owner, 'GET', '/api/merchant-self/overview')).body.live).toBe(false);
      await goLive(appId);
      keys = (await self<KeySetView[]>(owner, 'GET', '/api/merchant-self/api-keys')).body;
      expect(keys.find((k) => k.environment === 'production')).toMatchObject({ country: 'MY', status: 'ready', mid: expect.any(String), publicKey: expect.stringMatching(/^pk_live_/) });
      expect((await self(owner, 'GET', '/api/merchant-self/overview')).body.live).toBe(true);
    });

    it('rolls with a 24-hour overlap, and revokes, each with a code and an email alert', async () => {
      await approvedMerchant();
      let owner = await acceptAndSignIn();
      const [sandbox] = (await self<KeySetView[]>(owner, 'GET', '/api/merchant-self/api-keys')).body;
      await self(owner, 'POST', `/api/merchant-self/api-keys/${sandbox.id}/collect`, { code: await fresh(owner) });
      const rolled = (await self<RevealedSecrets>(owner, 'POST', `/api/merchant-self/api-keys/${sandbox.id}/roll`, { overlap: true, code: await fresh(owner) })).body;
      expect(rolled.keySetId).not.toBe(sandbox.id);
      let keys = (await self<KeySetView[]>(owner, 'GET', '/api/merchant-self/api-keys')).body;
      expect(keys.find((k) => k.id === sandbox.id)).toMatchObject({ status: 'expiring', replacedBy: rolled.keySetId });
      expect(lastMail((e) => /rolled/.test(e.subject)).to).toBe('ana@acme.test');
      now += 25 * 3600_000;
      owner = await signIn(auth, 'ana@acme.test', 'Sunny-Harbour-2048!');
      keys = (await self<KeySetView[]>(owner, 'GET', '/api/merchant-self/api-keys')).body;
      expect(keys.find((k) => k.id === sandbox.id)!.status).toBe('revoked');

      const revoked = await self<KeySetView>(owner, 'POST', `/api/merchant-self/api-keys/${rolled.keySetId}/revoke`, { code: await fresh(owner) });
      expect(revoked.body.status).toBe('revoked');
      expect(lastMail((e) => /revoked/.test(e.subject))).toBeTruthy();
    });

    it('Share securely: one-time link by email and SMS code; staff never see the keys', async () => {
      const { m } = await approvedMerchant();
      const [sandbox] = (await call<KeySetView[]>('GET', `/api/merchants/${m.id}/api-keys`)).body;
      expect((await call('POST', `/api/merchants/${m.id}/api-keys/${sandbox.id}/share`, {}, 'risk')).status).toBe(403);
      expect((await call('POST', `/api/merchants/${m.id}/api-keys/${sandbox.id}/share`, {})).body.code).toBe('MFA_CODE_REQUIRED');
      const shared = await call<KeySetView>('POST', `/api/merchants/${m.id}/api-keys/${sandbox.id}/share`, { code: await fresh(staff) });
      expect(shared.body).not.toHaveProperty('secretKey');
      expect(shared.body.share).toMatchObject({ to: 'ana@acme.test', openedAt: null });

      const link = lastMail((e) => !!e.link?.includes('/key-share'));
      const sms = lastMail((e) => e.channel === 'sms');
      expect(link.body).not.toMatch(/sk_/);
      const token = tokenOf(link.link!);
      expect((await self('', 'GET', `/api/key-share?token=${token}`)).body).toMatchObject({ environment: 'sandbox', phone: expect.stringMatching(/6789$/) });
      const wrong = sms.code === '000000' ? '111111' : '000000';
      expect((await self('', 'POST', '/api/key-share/open', { token, code: wrong })).body.code).toBe('SHARE_CODE_INVALID');
      const opened = await self<RevealedSecrets>('', 'POST', '/api/key-share/open', { token, code: sms.code });
      expect(opened.body.secretKey).toMatch(/^sk_test_/);
      expect((await self('', 'POST', '/api/key-share/open', { token, code: sms.code })).body.code).toBe('SHARE_USED');
      const after = (await call<KeySetView[]>('GET', `/api/merchants/${m.id}/api-keys`)).body[0];
      expect(after).toMatchObject({ status: 'active', revealedVia: 'secure_share' });
      expect(JSON.stringify(after)).not.toContain(opened.body.secretKey);
    });
  });

  describe('sub-merchants from the Merchant Portal', () => {
    const base = { structure: 'trades_under_parent', displayName: 'Acme Kids Club', email: 'kids@acme.test', website: 'https://kids.acme.example', description: 'After-school coding classes for children aged 8 to 14, sold online.', jurisdiction: 'SG', country: 'MY' };

    it('waits for go-live, then uses only the parent’s live countries and methods; Risk reviews; the merchant resubmits after a rejection', async () => {
      const { appId } = await approvedMerchant();
      const owner = await acceptAndSignIn();
      let list = (await self<{ items: SubMerchantView[]; options: PortalSubMerchantOptions }>(owner, 'GET', '/api/merchant-self/sub-merchants')).body;
      expect(list.options.blocked).toMatch(/once you’re live/);
      await goLive(appId);
      list = (await self(owner, 'GET', '/api/merchant-self/sub-merchants')).body;
      expect(list.options.blocked).toBeNull();
      const methods = list.options.countries[0].methods.map((x) => x.code);
      expect(list.options.countries.map((c) => c.code)).toEqual(['MY']);

      const bad = await self(owner, 'POST', '/api/merchant-self/sub-merchants', { ...base, country: 'VN', methods: ['not_a_method'], jurisdiction: 'x' });
      expect(bad.body.errors.map((e: any) => e.field)).toEqual(['jurisdiction', 'country']);
      const noDocs = await self(owner, 'POST', '/api/merchant-self/sub-merchants', { ...base, structure: 'separate_entity', methods: [methods[0]] });
      expect(noDocs.body.errors.map((e: any) => e.field)).toEqual(['legalName', 'registrationNumber', 'documents']);

      const created = await self<SubMerchantView>(owner, 'POST', '/api/merchant-self/sub-merchants', { ...base, methods: [methods[0]] });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ portalStatus: 'submitted', submittedRole: 'merchant', createdVia: 'parent', jurisdiction: 'SG', country: 'MY', methods: [methods[0]] });
      expect(created.body.inherited.products.length).toBe(1);

      // Risk opens it (Under review), then rejects with a reason.
      expect((await call<SubMerchantView>('POST', `/api/sub-merchants/${created.body.id}/review-start`, {}, 'risk')).body.portalStatus).toBe('under_review');
      const approvals = (await call<any>('GET', '/api/approvals', null, 'risk')).body;
      expect(JSON.stringify(approvals)).toContain(created.body.id);
      await call('POST', `/api/sub-merchants/${created.body.id}/review`, { decision: 'reject', comment: 'Website does not show the business yet.' }, 'risk');
      list = (await self(owner, 'GET', '/api/merchant-self/sub-merchants')).body;
      expect(list.items[0]).toMatchObject({ portalStatus: 'rejected', decisionComment: 'Website does not show the business yet.' });

      const again = await self<SubMerchantView>(owner, 'POST', `/api/merchant-self/sub-merchants/${created.body.id}/resubmit`, { ...base, website: 'https://acme.example/kids', methods: [methods[0]] });
      expect(again.body).toMatchObject({ id: created.body.id, portalStatus: 'submitted', resubmissions: 1, website: 'https://acme.example/kids' });
      const approved = await call<SubMerchantView>('POST', `/api/sub-merchants/${created.body.id}/review`, { decision: 'approve' }, 'risk');
      expect(approved.body.portalStatus).toBe('approved');
    });

    it('Customer Support can still create sub-merchants internally, but not under a Direct Merchant account', async () => {
      // The seeded Tanjung accounts are Direct Merchants: no sub-merchants.
      const direct = await call('POST', '/api/merchants/GM-100101/sub-merchants', { country: 'MY', displayName: 'Tanjung Outlet', email: 'o@t.test', website: 'https://o.example' });
      expect(direct.status).toBe(409);
      expect(direct.body.message).toMatch(/Direct Merchant/);
      const db = JSON.parse(storage.getItem('mobi.gp.merchantdb')!);
      for (const a of db.applications) if (a.merchantId === 'GM-100101') a.data.transaction.connectionType = 'payfac';
      storage.setItem('mobi.gp.merchantdb', JSON.stringify(db));
      const r = await call('POST', '/api/merchants/GM-100101/sub-merchants', { country: 'MY', displayName: 'Tanjung Outlet', email: 'o@t.test', website: 'https://o.example' });
      expect(r.status).toBe(201);
    });
  });

  describe('webhooks (IPN callback URL)', () => {
    it('the merchant sets it after Risk approval (with a code), tests it, and Customer Support sees the result', async () => {
      const { appId } = await approvedMerchant();
      const owner = await acceptAndSignIn();
      // Approved but setup not started yet: not offered.
      expect((await self<any[]>(owner, 'GET', '/api/merchant-self/webhooks')).body).toEqual([]);
      await call('POST', `/api/applications/${appId}/readiness`, { action: 'start_configuration' });
      let list = (await self<any[]>(owner, 'GET', '/api/merchant-self/webhooks')).body;
      expect(list).toEqual([expect.objectContaining({ applicationId: appId, country: 'MY', live: false, lastTest: null })]);

      expect((await self(owner, 'PUT', `/api/merchant-self/webhooks/${appId}`, { url: 'https://acme.test/mobi/ipn' })).body.code).toBe('MFA_CODE_REQUIRED');
      expect((await self(owner, 'PUT', `/api/merchant-self/webhooks/${appId}`, { url: 'http://acme.test/ipn', code: await fresh(owner) })).body.code).toBe('VALIDATION_FAILED');
      const saved = await self(owner, 'PUT', `/api/merchant-self/webhooks/${appId}`, { url: 'https://acme.test/mobi/ipn', code: await fresh(owner) });
      expect(saved.body).toMatchObject({ url: 'https://acme.test/mobi/ipn', lastTest: null });
      expect(lastMail((e) => /callback URL changed/.test(e.subject)).to).toBe('ana@acme.test');

      const tested = await self(owner, 'POST', `/api/merchant-self/webhooks/${appId}/test`);
      expect(tested.body.lastTest).toMatchObject({ ok: true, detail: expect.stringMatching(/HTTP 200 \(simulated\)/) });
      const app = (await call<CountryApplication>('GET', `/api/applications/${appId}`)).body as any;
      const a = app.application ?? app;
      expect(a.data.transaction.ipnCallbackUrl).toBe('https://acme.test/mobi/ipn');
      expect(a.webhookTest.ok).toBe(true);
      expect(a.history.map((h: any) => [h.action, h.role])).toEqual(expect.arrayContaining([['IPN callback URL changed', 'merchant'], ['Test notification delivered to the callback URL', 'merchant']]));

      // A host that can't exist fails the test.
      await self(owner, 'PUT', `/api/merchant-self/webhooks/${appId}`, { url: 'https://acme.invalid/ipn', code: await fresh(owner) });
      list = (await self<any[]>(owner, 'POST', `/api/merchant-self/webhooks/${appId}/test`)).body as any;
      expect((list as any).lastTest.ok).toBe(false);
    });

    it('uses one URL for every payment method, or a different one per method (CS and the merchant)', async () => {
      const { appId } = await approvedMerchant();
      const owner = await acceptAndSignIn();
      await call('POST', `/api/applications/${appId}/readiness`, { action: 'start_configuration' });
      const view = (await call<any>('GET', `/api/applications/${appId}/products`)).body;
      const payins = view.methods.filter((x: any) => x.flow === 'payin').slice(0, 2).map((x: any) => x.code) as string[];
      const products = view.config.products.map((p: any) => ({ methodCode: p.methodCode, enabled: payins.includes(p.methodCode) }));
      expect((await call('PUT', `/api/applications/${appId}/products`, { products, settlement: {}, revision: view.config.revision })).status).toBe(200);
      const [first, second] = payins;

      // CS sets the default: every method uses it.
      await call('PUT', `/api/applications/${appId}/ipn`, { url: 'https://acme.test/ipn' });
      let detail = (await call<any>('GET', `/api/applications/${appId}`)).body;
      expect(detail.ipnMethods.map((x: any) => [x.code, x.url, x.effectiveUrl])).toEqual([[first, null, 'https://acme.test/ipn'], [second, null, 'https://acme.test/ipn']]);

      // CS gives one method its own URL; a method that isn't switched on is refused.
      expect((await call('PUT', `/api/applications/${appId}/ipn`, { url: 'https://acme.test/ipn/wallet', method: second })).status).toBe(200);
      expect((await call('PUT', `/api/applications/${appId}/ipn`, { url: 'https://acme.test/x', method: 'nope' })).status).toBe(422);
      expect((await call('PUT', `/api/applications/${appId}/ipn`, { url: 'http://acme.test/x', method: first })).status).toBe(422);
      detail = (await call<any>('GET', `/api/applications/${appId}`)).body;
      expect(detail.ipnMethods.find((x: any) => x.code === second)).toMatchObject({ url: 'https://acme.test/ipn/wallet', effectiveUrl: 'https://acme.test/ipn/wallet' });
      expect(detail.application.history.at(-1).action).toMatch(/^IPN callback URL for .+ set$/);

      // The merchant sees it, tests that method's URL (with a code to change it) and can go back to the default.
      let hooks = (await self<any[]>(owner, 'GET', '/api/merchant-self/webhooks')).body;
      expect(hooks[0].methods.find((x: any) => x.code === second).url).toBe('https://acme.test/ipn/wallet');
      const tested = (await self<any>(owner, 'POST', `/api/merchant-self/webhooks/${appId}/test`, { method: second })).body;
      expect(tested.methods.find((x: any) => x.code === second).lastTest).toMatchObject({ ok: true, url: 'https://acme.test/ipn/wallet' });
      expect(tested.lastTest).toBeNull();
      expect((await self(owner, 'PUT', `/api/merchant-self/webhooks/${appId}`, { url: 'https://acme.test/ipn/fpx', method: first })).body.code).toBe('MFA_CODE_REQUIRED');
      await self(owner, 'PUT', `/api/merchant-self/webhooks/${appId}`, { url: 'https://acme.test/ipn/fpx', method: first, code: await fresh(owner) });
      hooks = (await self<any>(owner, 'PUT', `/api/merchant-self/webhooks/${appId}`, { url: '', method: second, code: await fresh(owner) })).body.methods;
      expect(hooks.map((x: any) => [x.code, x.url, x.lastTest])).toEqual([[first, 'https://acme.test/ipn/fpx', null], [second, null, null]]);

      // Changing the default to a method's own URL folds that method back into the default.
      await call('PUT', `/api/applications/${appId}/ipn`, { url: 'https://acme.test/ipn/fpx' });
      const a = (await call<any>('GET', `/api/applications/${appId}`)).body.application;
      expect(a.data.transaction.ipnByMethod).toBeUndefined();
    });
  });
});
