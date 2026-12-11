import { beforeEach, describe, expect, it } from 'vitest';
import { HostDetailResponse, HostDraftInput, HostListResponse } from '../hosts/hosts';
import { AuthServer } from './auth-server';
import { HostServer } from './host-server';
import { FlakyStorage } from './testing/merchant-test-data';
import { currentCode, signIn } from './testing/sign-in';

// Host Management. Seed: six sample hosts (HARSYA, WINPAY, LINKQU, Public Bank, Saigon PayLink,
// CIMB Collect). One status per host (Draft · Active · Disabled · Maintenance) plus a setup
// checklist. MOBI-TECHOPS and Customer Support (MOBI-CS) manage; others view. Host pricing and
// cashback: Customer Support submits, FinOps (TANJUNG-ADMIN) decides with its own current code.

describe('Host Management', () => {
  let now: number;
  let storage: FlakyStorage;
  let auth: AuthServer;
  let server: HostServer;
  const tokens = new Map<string, string>();

  const as = async (login: string) => {
    if (!tokens.has(login)) {
      now += 31_000;
      tokens.set(login, await signIn(auth, login));
    }
    return tokens.get(login)!;
  };
  const code = async (login = 'MOBI-TECHOPS') => {
    const token = await as(login);
    now += 61_000;
    return currentCode(auth, token);
  };
  const call = async <T = any>(method: string, path: string, body: unknown = null, login = 'MOBI-TECHOPS', role: string | null = null) =>
    server.handle(method, path, body, await as(login), role) as Promise<{ status: number; body: T }>;
  const list = async () => (await call<HostListResponse>('GET', '/api/hosts')).body;
  const byCode = async (c: string) => (await list()).hosts.find((h) => h.hostCode === c)!;
  const detail = async (id: string) => (await call<HostDetailResponse>('GET', `/api/hosts/${id}`)).body;

  const today = () => new Date(now).toISOString().slice(0, 10);
  const draftFor = (methodCode: string, flow: 'payin' | 'payout', over: object = {}) => ({
    flow, methodCode, subMerchantId: null, vaBanks: [], technique: 'variable_rate', currency: 'VND', mdrPct: 0.6, fixedFee: null, minimumFee: null,
    volumePeriod: null, tiers: null, historical: null, subscription: null, promotion: null, startDate: today(), endDate: null, ...over,
  });
  /** FinOps decides with its own current authenticator code. */
  const decide = async (id: string, item: 'cost-pricing' | 'cashbacks', refId: string, body: object) =>
    call<any>('POST', `/api/hosts/${id}/${item}/${refId}/decision`, { ...body, code: await code('TANJUNG-ADMIN') }, 'TANJUNG-ADMIN');
  /** Customer Support submits host pricing for both sample methods; FinOps approves. */
  const priceAll = async (id: string) => {
    for (const [m, flow] of [['vietqr', 'payin'], ['bank_transfer_payout', 'payout']] as const) {
      const v = (await call<any>('POST', `/api/hosts/${id}/cost-pricing`, { country: 'VN', draft: draftFor(m, flow, flow === 'payout' ? { technique: 'fixed_fee', mdrPct: null, fixedFee: 5000 } : {}), editOf: null }, 'MOBI-CS')).body;
      expect(v.status).toBe('pending_approval');
      expect((await decide(id, 'cost-pricing', v.id, { decision: 'approve' })).body.status).toBe('active');
    }
  };
  const input = (over: Partial<HostDraftInput> = {}): HostDraftInput => ({
    draft: false,
    basic: { name: 'Mekong Pay', hostCode: 'MEKONG', description: 'Sample', hostType: 'payment_gateway', registrationCountry: 'VN', ownerTeam: 'Tech Ops – Vietnam', notes: '', contactEmail: 'ops@mekongpay.example', contactPhone: '+84 24 3974 8888', escalationContact: '' },
    capabilities: [
      { countryCode: 'VN', paymentMethodCode: 'vietqr', availabilityStatus: 'available' },
      { countryCode: 'VN', paymentMethodCode: 'bank_transfer_payout', availabilityStatus: 'available' },
    ],
    integration: { integrationName: 'Mekong API', adapterType: 'mobi_rest_v1', apiBaseUrl: 'https://api.mekongpay.example/v1', apiVersion: 'v1', environment: 'production', authenticationType: 'api_key', authConfig: { keyHeader: 'X-Api-Key' }, timeoutSeconds: 30, connectionConfig: '', notes: '', portalUsername: '' },
    ...over,
  });

  beforeEach(async () => {
    now = Date.UTC(2026, 10, 24, 9);
    tokens.clear();
    storage = new FlakyStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new HostServer({ storage, auth, now: () => now });
  });

  it('lists the sample hosts with one status each and a setup checklist', async () => {
    const l = await list();
    expect(l.hosts.map((h) => h.hostCode).sort()).toEqual(['CIMBCOLLECT', 'HARSYA', 'LINKQU', 'PBB', 'SAIGONPAY', 'WINPAY']);
    expect(l.hosts.every((h) => h.sample)).toBe(true);
    expect(l.summary).toEqual({ total: 6, active: 3, disabled: 2, maintenance: 1, draft: 0, costMissing: 2, costPending: 1 });
    expect(Object.fromEntries(l.hosts.map((h) => [h.hostCode, h.status]))).toEqual({ CIMBCOLLECT: 'maintenance', HARSYA: 'active', LINKQU: 'disabled', PBB: 'active', SAIGONPAY: 'disabled', WINPAY: 'active' });
    const open = (c: string) => l.hosts.find((h) => h.hostCode === c)!.checklist.filter((x) => !x.done).map((x) => x.id);
    expect(open('HARSYA')).toEqual([]);
    expect(open('LINKQU')).toEqual(['production', 'pricing']);
    expect(open('SAIGONPAY')).toEqual(['integration', 'production', 'pricing']);
    expect(l.hosts.find((h) => h.hostCode === 'WINPAY')!.cost).toEqual({ priced: 2, total: 2, pending: 1 });
    expect(l.hosts.find((h) => h.hostCode === 'HARSYA')!.categories).toEqual([{ category: 'QR', count: 1 }, { category: 'Online banking', count: 1 }, { category: 'E-wallets', count: 1 }]);
    // Nothing removed in this release comes back in the API.
    const raw = JSON.stringify(l);
    for (const gone of ['associatedPartner', 'credentialReference', 'health', 'integrationStatus', 'attention', 'lastValidation']) expect(raw).not.toContain(gone);
    expect(l.can.manage).toBe(true);
  });

  it('other teams can view but not change anything; merchant users have no access', async () => {
    const risk = await call<HostListResponse>('GET', '/api/hosts', null, 'MOBI-RISK');
    expect(risk.status).toBe(200);
    expect(risk.body.can.manage).toBe(false);
    expect((await call('POST', '/api/hosts', input(), 'MOBI-RISK')).body).toMatchObject({ code: 'ROLE_NOT_PERMITTED' });
    // The prototype admin manages only while viewing as Tech Ops or Customer Support.
    expect((await call<HostListResponse>('GET', '/api/hosts', null, 'MOBI-ADMIN', 'risk')).body.can.manage).toBe(false);
    expect((await call<HostListResponse>('GET', '/api/hosts', null, 'MOBI-ADMIN', 'sales')).body.can.manage).toBe(true);
    expect((await call<HostListResponse>('GET', '/api/hosts', null, 'MOBI-CS')).body.can.manage).toBe(true);
    expect((await call<HostListResponse>('GET', '/api/hosts', null, 'MOBI-ADMIN', 'techops')).body.can.manage).toBe(true);
    expect((await call('GET', '/api/hosts', null, 'NUSANTARA-MERCHANT')).status).toBe(403);
  });

  it('adds a host: required fields, unique host code, and it starts Disabled', async () => {
    const bad = await call('POST', '/api/hosts', input({ basic: { ...input().basic, name: '', hostCode: 'harsya', hostType: '' as never }, capabilities: [] }));
    expect(bad.status).toBe(422);
    const fields = (bad.body.errors as { field: string; message: string }[]).map((e) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['basic.name', 'basic.hostCode', 'basic.hostType', 'capabilities']));
    expect(bad.body.errors.find((e: any) => e.field === 'basic.hostCode').message).toBe('HARSYA is already used by another host. Choose a unique code.');

    const r = await call<HostDetailResponse>('POST', '/api/hosts', input());
    expect(r.status).toBe(201);
    expect(r.body.host).toMatchObject({ id: 'PTR-VN-002', hostCode: 'MEKONG', draft: false, status: 'disabled' });
    expect(r.body.host.checklist.filter((c) => !c.done).map((c) => c.id)).toEqual(['pricing']);
    expect(r.body.enableBlockers).toEqual(['Get host pricing approved by FinOps for every Available payment method.']);
    expect(r.body.capabilities.map((c) => [c.paymentMethodName, c.paymentFlow, c.supportedCurrencies])).toEqual([['VietQR', 'payin', ['VND']], ['Bank Transfer', 'payout', ['VND']]]);
    expect(r.body.integration!.missing).toEqual([]);
    expect(r.body.activity.map((a) => a.action)).toEqual(expect.arrayContaining(['Host created', 'Payment methods added', 'Integration details updated']));
    // Payment methods must come from the country catalogue.
    const unknown = await call('POST', '/api/hosts', input({ basic: { ...input().basic, hostCode: 'X2' }, capabilities: [{ countryCode: 'VN', paymentMethodCode: 'fpx', availabilityStatus: 'available' }] }));
    expect(unknown.body.errors[0].message).toBe('Choose a payment method configured for Vietnam.');
  });

  it('saves a draft with only a name and code, and completes it later', async () => {
    const d = await call<HostDetailResponse>('POST', '/api/hosts', { draft: true, basic: { name: 'Draft Host', hostCode: 'DRAFT1' }, capabilities: [], integration: null });
    expect(d.status).toBe(201);
    expect(d.body.host).toMatchObject({ draft: true, status: 'draft' });
    expect(d.body.enableBlockers[0]).toContain('draft');
    expect(d.body.host.checklist.filter((c) => c.done)).toEqual([]);
    const done = await call<HostDetailResponse>('PUT', `/api/hosts/${d.body.host.id}`, input({ basic: { ...input().basic, name: 'Draft Host', hostCode: 'DRAFT1' } }));
    expect(done.body.host.draft).toBe(false);
    expect(done.body.activity).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'Host set up', details: 'Draft completed and saved.' })]));
  });

  it('never stores credentials: anything that looks like a secret is refused', async () => {
    for (const extra of [{ secret: 'sk_live_123' }, { credentialReference: 'cred_ref_ABCD' }]) {
      const r = await call('POST', '/api/hosts', input({ integration: { ...input().integration!, ...(extra as object) } }));
      expect(r.status).toBe(422);
    }
    expect(storage.getItem('mobi.gp.hostdb') ?? '').not.toContain('sk_live_123');
  });

  it('checks the endpoint on save: valid URL; Production needs https and not a test URL', async () => {
    const at = async (apiBaseUrl: string, environment: 'sandbox' | 'production') =>
      (await call('POST', '/api/hosts', input({ integration: { ...input().integration!, apiBaseUrl, environment } }))).body.errors?.[0]?.message;
    expect(await at('not a url', 'sandbox')).toBe('Enter a valid URL, starting with https://.');
    expect(await at('http://api.mekongpay.example', 'production')).toBe('Production endpoints must use https.');
    expect(await at('https://sandbox.mekongpay.example', 'production')).toContain('looks like a test URL');
    const sandbox = (await call<HostDetailResponse>('POST', '/api/hosts', input({ integration: { ...input().integration!, apiBaseUrl: 'https://sandbox.mekongpay.example', environment: 'sandbox' } }))).body;
    expect(sandbox.enableBlockers).toEqual(['Set the Production endpoint: a Sandbox endpoint cannot take live payments.', 'Get host pricing approved by FinOps for every Available payment method.']);
  });

  it('manages capabilities one by one: disabling a method never disables the host', async () => {
    const h = await byCode('HARSYA');
    const before = await detail(h.id);
    const ovo = before.capabilities.find((c) => c.paymentMethodCode === 'ovo')!;
    const r = await call<HostDetailResponse>('PUT', `/api/hosts/${h.id}/capabilities/${ovo.id}`, { availabilityStatus: 'disabled' });
    expect(r.body.capabilities.find((c) => c.id === ovo.id)!.availabilityStatus).toBe('disabled');
    expect(r.body.host.status).toBe('active');
    expect(r.body.activity[0]).toMatchObject({ action: 'Payment method disabled', details: 'OVO · Pay-in · Indonesia · Disabled' });
    const back = await call<HostDetailResponse>('PUT', `/api/hosts/${h.id}/capabilities/${ovo.id}`, { availabilityStatus: 'available' });
    expect(back.body.activity[0]).toMatchObject({ action: 'Payment method updated', details: 'OVO · Pay-in · Indonesia · Available' });
    const add = await call<HostDetailResponse>('POST', `/api/hosts/${h.id}/capabilities`, { countryCode: 'ID', paymentMethodCode: 'dana', availabilityStatus: 'available' });
    expect(add.status).toBe(201);
    expect((await call('POST', `/api/hosts/${h.id}/capabilities`, { countryCode: 'ID', paymentMethodCode: 'dana' })).status).toBe(409);
  });

  it('enables only a host whose setup checklist is complete; disable and maintenance need a reason and a code', async () => {
    const saigon = await byCode('SAIGONPAY');
    expect((await call('POST', `/api/hosts/${saigon.id}/status`, { action: 'enable', code: await code() })).body.message).toContain('Complete the integration details.');
    const draft = (await call<HostDetailResponse>('POST', '/api/hosts', { draft: true, basic: { name: 'Draft Host', hostCode: 'DRAFT2' }, capabilities: [], integration: null })).body;
    expect((await call('POST', `/api/hosts/${draft.host.id}/status`, { action: 'disable', reason: 'Not needed now', confirm: true })).body.message).toContain('draft');

    const created = (await call<HostDetailResponse>('POST', '/api/hosts', input())).body;
    const id = created.host.id;
    expect((await call('POST', `/api/hosts/${id}/status`, { action: 'enable' })).body.message).toBe('Get host pricing approved by FinOps for every Available payment method.');
    await priceAll(id);
    expect((await call('POST', `/api/hosts/${id}/status`, { action: 'enable' })).body).toMatchObject({ code: 'MFA_CODE_REQUIRED' });
    const on = await call<HostDetailResponse>('POST', `/api/hosts/${id}/status`, { action: 'enable', code: await code() });
    expect(on.body.host.status).toBe('active');
    expect(on.body.activity[0]).toMatchObject({ action: 'Host enabled' });

    expect((await call('POST', `/api/hosts/${id}/status`, { action: 'maintenance', reason: 'x', code: await code() })).body.message).toBe('Enter a reason (at least 5 characters).');
    const m = await call<HostDetailResponse>('POST', `/api/hosts/${id}/status`, { action: 'maintenance', reason: 'Provider upgrade tonight', until: now + 3600_000, code: await code() });
    expect(m.body.host.status).toBe('maintenance');
    expect(m.body.host.maintenance).toMatchObject({ reason: 'Provider upgrade tonight' });
    const back = await call<HostDetailResponse>('POST', `/api/hosts/${id}/status`, { action: 'enable', code: await code() });
    expect(back.body.activity[0].action).toBe('Host re-enabled');

    expect((await call('POST', `/api/hosts/${id}/status`, { action: 'disable', reason: 'Provider outage on VA', code: await code() })).body.message).toBe('Confirm that the host stops being eligible for routing.');
    const off = await call<HostDetailResponse>('POST', `/api/hosts/${id}/status`, { action: 'disable', reason: 'Provider outage on VA', confirm: true, code: await code() });
    expect(off.body.host).toMatchObject({ status: 'disabled', disabledReason: 'Provider outage on VA' });
    expect(off.body.activity[0].details).toContain('No traffic is rerouted automatically.');
  });

  it('an active host stays ready: edits that would break its setup are refused until it is disabled', async () => {
    const h = await byCode('HARSYA');
    const d = await detail(h.id);
    const same = (over: Partial<HostDraftInput>): HostDraftInput => ({
      draft: false,
      basic: { name: h.name, hostCode: h.hostCode, description: h.description, hostType: h.hostType, registrationCountry: h.registrationCountry, ownerTeam: h.ownerTeam, notes: h.notes, contactEmail: h.contactEmail, contactPhone: h.contactPhone, escalationContact: h.escalationContact },
      capabilities: d.capabilities.map((c) => ({ countryCode: c.countryCode, paymentMethodCode: c.paymentMethodCode, availabilityStatus: c.availabilityStatus })),
      integration: { ...d.integration!, apiBaseUrl: d.integration!.apiBaseUrl },
      ...over,
    });
    const toSandbox = await call('PUT', `/api/hosts/${h.id}`, same({ integration: { ...d.integration!, environment: 'sandbox', apiBaseUrl: 'https://sandbox.harsya.example' } }));
    expect(toSandbox).toMatchObject({ status: 409, body: { code: 'INVALID_TRANSITION' } });
    expect(toSandbox.body.message).toContain('Disable it first');
    expect((await call('PUT', `/api/hosts/${h.id}`, same({ basic: { ...same({}).basic, description: 'Updated description' } }))).status).toBe(200);
  });

  it('host pricing: Customer Support submits with the merchant pricing rules, FinOps decides, versions never overlap', async () => {
    const id = (await call<HostDetailResponse>('POST', '/api/hosts', input())).body.host.id;
    const set = (draft: object, editOf: string | null = null, login = 'MOBI-CS', extra: object = {}) => call<any>('POST', `/api/hosts/${id}/cost-pricing`, { country: 'VN', draft, editOf, ...extra }, login);
    expect((await set(draftFor('vietqr', 'payin'), null, 'MOBI-RISK')).body.code).toBe('ROLE_NOT_PERMITTED');
    // Tech Ops manages the host but does not submit pricing (CS is the maker).
    expect((await set(draftFor('vietqr', 'payin'), null, 'MOBI-TECHOPS')).body.code).toBe('ROLE_NOT_PERMITTED');
    expect((await set(draftFor('momo', 'payin'))).body.message).toContain("isn't registered");
    expect((await set(draftFor('vietqr', 'payin', { startDate: '2020-01-01' }))).body.message).toContain("can't be in the past");
    const tiers = [{ minVolume: 0, maxVolume: 500_000_000, mdrPct: 0.6, fixedFee: 0 }, { minVolume: 500_000_000, maxVolume: null, mdrPct: 0.45, fixedFee: 0 }];
    // Host tiers need one basis, start at 0 and end open-ended.
    expect((await set(draftFor('vietqr', 'payin', { technique: 'volume_based', mdrPct: null, volumePeriod: 'monthly', tiers }))).body.message).toContain('percentage rate or a fixed fee');
    expect((await set(draftFor('vietqr', 'payin', { technique: 'volume_based', mdrPct: null, tiers: [{ ...tiers[0], minVolume: 1 }, tiers[1]] }), null, 'MOBI-CS', { tierBasis: 'percentage' })).body.message).toContain('must start at 0');
    const v1 = (await set(draftFor('vietqr', 'payin', { technique: 'volume_based', mdrPct: null, volumePeriod: 'daily', tiers }), null, 'MOBI-CS', { tierBasis: 'percentage' })).body;
    expect(v1).toMatchObject({ tierBasis: 'percentage', volumePeriod: 'monthly', createdRole: 'cs' });
    expect(v1).toMatchObject({ version: 1, status: 'pending_approval', hostId: id, country: 'VN', technique: 'volume_based' });
    expect((await set(draftFor('vietqr', 'payin'))).body.code).toBe('PRICING_PENDING');
    // Only FinOps decides, and a rejection needs a reason.
    expect((await call<any>('POST', `/api/hosts/${id}/cost-pricing/${v1.id}/decision`, { decision: 'approve' }, 'MOBI-CS')).body.code).toBe('ROLE_NOT_PERMITTED');
    expect((await decide(id, 'cost-pricing', v1.id, { decision: 'reject', reason: 'no' })).status).toBe(422);
    // The approver's own current code is required.
    expect((await call<any>('POST', `/api/hosts/${id}/cost-pricing/${v1.id}/decision`, { decision: 'approve', code: '000000' }, 'TANJUNG-ADMIN')).status).toBeGreaterThanOrEqual(400);
    expect((await decide(id, 'cost-pricing', v1.id, { decision: 'approve', reason: 'Matches the signed rate card' })).body).toMatchObject({ status: 'active', approvalComment: 'Matches the signed rate card' });
    let d = await detail(id);
    expect(d.methodCosts.find((c) => c.methodCode === 'vietqr')!.current!.id).toBe(v1.id);
    expect(d.host.cost).toEqual({ priced: 1, total: 2, pending: 0 });
    // A change keeps the model; it starts later and the version in effect ends the day before.
    expect((await set(draftFor('vietqr', 'payin'), v1.id)).body.message).toContain('cannot be changed');
    const later = new Date(now + 10 * 86_400_000).toISOString().slice(0, 10);
    const v2 = (await set(draftFor('vietqr', 'payin', { technique: 'volume_based', mdrPct: null, volumePeriod: 'monthly', tiers, startDate: later }), v1.id, 'MOBI-CS', { tierBasis: 'percentage' })).body;
    expect((await decide(id, 'cost-pricing', v2.id, { decision: 'approve' })).body.status).toBe('scheduled');
    d = await detail(id);
    expect(d.methodCosts.find((c) => c.methodCode === 'vietqr')).toMatchObject({ current: { id: v1.id }, scheduled: { id: v2.id } });
    // Withdraw a pending one.
    const v3 = (await set(draftFor('bank_transfer_payout', 'payout', { technique: 'fixed_fee', mdrPct: null, fixedFee: 5000 }))).body;
    expect((await call<any>('POST', `/api/hosts/${id}/cost-pricing/${v3.id}/cancel`, null, 'MOBI-CS')).body.status).toBe('cancelled');
    // Shown in the Approvals inbox while pending.
    const v4 = (await set(draftFor('bank_transfer_payout', 'payout', { technique: 'fixed_fee', mdrPct: null, fixedFee: 4800 }))).body;
    expect(server.costApprovals().find((a) => a.id === v4.id)).toMatchObject({ item: 'pricing', status: 'pending', hostName: 'Mekong Pay', country: 'VN', requestedRole: 'cs' });
    // USD is allowed for a fixed fee only; the local amount is fixed from the daily rate.
    expect((await call<any>('POST', `/api/hosts/${id}/cost-pricing/${v4.id}/cancel`, null, 'MOBI-CS')).body.status).toBe('cancelled');
    const usd = (await set(draftFor('bank_transfer_payout', 'payout', { technique: 'fixed_fee', mdrPct: null, fixedFee: 0.2, currency: 'USD' }))).body;
    expect(usd).toMatchObject({ currency: 'USD', usd: { fixedFeeUsd: 0.2 } });
    const pct = (await set(draftFor('vietqr', 'payin', { currency: 'USD', startDate: new Date(now + 30 * 86_400_000).toISOString().slice(0, 10) }), v2.id)).body;
    expect(pct.code ?? pct.currency).not.toBe('USD');
  });

  it('ends host pricing from a future date with FinOps approval; it never ends retroactively', async () => {
    const h = await byCode('HARSYA');
    const qris = (await detail(h.id)).methodCosts.find((c) => c.methodCode === 'qris')!.current!;
    const end = (startDate: string) => call<any>('POST', `/api/hosts/${h.id}/cost-pricing`, { country: 'ID', enabled: false, editOf: qris.id, draft: { ...draftFor('qris', 'payin'), startDate } }, 'MOBI-CS');
    expect((await end(today())).body.message).toContain('tomorrow at the earliest');
    const later = new Date(now + 5 * 86_400_000).toISOString().slice(0, 10);
    const off = (await end(later)).body;
    expect(off).toMatchObject({ enabled: false, status: 'pending_approval', technique: qris.technique });
    expect((await decide(h.id, 'cost-pricing', off.id, { decision: 'approve' })).body.status).toBe('scheduled');
    const c = (await detail(h.id)).methodCosts.find((x) => x.methodCode === 'qris')!;
    expect(c.current!.id).toBe(qris.id);
    expect(c.endsOn).toBe(later);
    const audit = (await call<any[]>('GET', '/api/hosts/pricing/audit', null, 'MOBI-RISK')).body;
    expect(audit[0]).toMatchObject({ action: 'turned_off', item: 'pricing', hostName: 'HARSYA', user: expect.stringContaining('FinOps') });
  });

  it('cashback: unconditional or conditional, FinOps approves, one at a time per method, forward only', async () => {
    const h = await byCode('PBB');
    const draft = (over: object = {}) => ({ country: 'MY', flow: 'payin', methodCode: 'fpx', enabled: true, type: 'unconditional', amount: 0.1, currency: 'MYR', condition: null, startDate: today(), endDate: null, ...over });
    const set = (d: object, editOf: string | null = null, login = 'MOBI-CS') => call<any>('POST', `/api/hosts/${h.id}/cashbacks`, { draft: d, editOf }, login);
    expect((await set(draft(), null, 'MOBI-TECHOPS')).body.code).toBe('ROLE_NOT_PERMITTED');
    expect((await set(draft({ amount: 0 }))).body.message).toContain('greater than 0');
    expect((await set(draft({ type: 'conditional' }))).status).toBe(422);
    const c1 = (await set(draft({ type: 'conditional', condition: { metric: 'transaction_count', op: '>', value: 1000, evaluationPeriod: 'quarterly' } }))).body;
    expect(c1).toMatchObject({ status: 'pending_approval', version: 1, type: 'conditional', condition: { evaluationPeriod: 'quarterly' } });
    expect((await set(draft())).body.code).toBe('PRICING_PENDING');
    expect((await decide(h.id, 'cashbacks', c1.id, { decision: 'approve' })).body.status).toBe('active');
    expect((await detail(h.id)).methodCosts.find((x) => x.methodCode === 'fpx')!.cashback.current!.id).toBe(c1.id);
    // Turning it off needs a future date and approval.
    expect((await set(draft({ enabled: false, startDate: today() }), c1.id)).body.message).toContain('tomorrow at the earliest');
    const off = (await set(draft({ enabled: false, startDate: new Date(now + 2 * 86_400_000).toISOString().slice(0, 10) }), c1.id)).body;
    expect(off).toMatchObject({ enabled: false, type: 'conditional' });
    expect((await decide(h.id, 'cashbacks', off.id, { decision: 'reject', reason: 'Contract still running' })).body).toMatchObject({ status: 'rejected', rejectionReason: 'Contract still running' });
    // The submitter cannot decide their own change.
    const c2 = (await set(draft({ methodCode: 'cards', amount: 0.5 }))).body;
    expect((await call<any>('POST', `/api/hosts/${h.id}/cashbacks/${c2.id}/cancel`, null, 'MOBI-CS')).body.status).toBe('cancelled');
    expect(server.costApprovals().filter((a) => a.item === 'cashback' && a.hostId === h.id).map((a) => a.status).sort()).toEqual(['approved', 'rejected']);
  });

  it('Host Pricing tab: every host and method with pricing and cashback; history shows only what took effect', async () => {
    const o = (await call<any>('GET', '/api/hosts/pricing', null, 'MOBI-CS')).body;
    expect(o.can).toEqual({ editPricing: true, decidePricing: false });
    expect(o.sampleData).toBe(true);
    expect(o.pending).toBe(2);
    const harsya = o.rows.find((r: any) => r.hostName === 'HARSYA' && r.methodCode === 'qris');
    expect(harsya.cost.cashback.current).toMatchObject({ type: 'conditional', amount: 150 });
    expect(o.rows.find((r: any) => r.hostName === 'WINPAY' && r.methodCode === 'va').cost.cashback.pending).toMatchObject({ type: 'unconditional' });
    expect((await call<any>('GET', '/api/hosts/pricing', null, 'TANJUNG-ADMIN')).body.can).toEqual({ editPricing: false, decidePricing: true });
    const hist = (await call<any[]>('GET', '/api/hosts/pricing/history')).body;
    expect(hist.every((r) => r.approvedBy)).toBe(true);
    expect(hist.some((r) => r.hostName === 'WINPAY' && r.version === 2)).toBe(false);
    expect(hist.filter((r) => r.item === 'cashback').map((r) => r.hostName)).toEqual(['HARSYA']);
    const audit = (await call<any[]>('GET', '/api/hosts/pricing/audit')).body;
    expect(new Set(audit.map((a) => a.action))).toEqual(new Set(['submitted', 'approved']));
    expect(audit.every((a) => a.previous && a.next && a.role)).toBe(true);
    expect((await call('GET', '/api/hosts/pricing', null, 'NUSANTARA-MERCHANT')).status).toBe(403);
  });

  it('upgrades stored v3 data without losing hosts or pricing', async () => {
    await list();
    const db = JSON.parse(storage.getItem('mobi.gp.hostdb')!);
    db.hosts[0].notes = 'Kept after upgrade';
    db.activity.push({ id: 'ACT-99999', hostId: db.hosts[0].id, hostName: db.hosts[0].name, action: 'Partner enabled', performedBy: 'x', timestamp: now, details: '' });
    delete db.cashbacks;
    delete db.audit;
    storage.setItem('mobi.gp.hostdb', JSON.stringify({ ...db, version: 3 }));
    server = new HostServer({ storage, auth, now: () => now });
    const h = (await detail(db.hosts[0].id));
    expect(h.host.notes).toBe('Kept after upgrade');
    expect(h.cashbacks).toEqual([]);
    expect(h.activity.some((a) => a.action === 'Host enabled')).toBe(true);
    expect((await call<any[]>('GET', '/api/hosts/pricing/audit')).body).toEqual([]);
  });

  it('secrets are write-only: only the last 4 characters are kept, and setting one needs a code', async () => {
    const h = await byCode('HARSYA');
    expect((await call('POST', `/api/hosts/${h.id}/secrets`, { kind: 'apiKey', value: 'short' })).status).toBe(422);
    expect((await call('POST', `/api/hosts/${h.id}/secrets`, { kind: 'apiKey', value: 'sk_live_9f8e7d6c5b4a' })).body).toMatchObject({ code: 'MFA_CODE_REQUIRED' });
    const r = await call<HostDetailResponse>('POST', `/api/hosts/${h.id}/secrets`, { kind: 'apiKey', value: 'sk_live_9f8e7d6c5b4a', code: await code() });
    expect(r.body.host.secrets.apiKey).toMatchObject({ last4: '5b4a', setBy: 'Wei Ling Tan (Tech Ops)' });
    expect(r.body.activity[0]).toMatchObject({ action: 'API key set', details: 'Ends in 5b4a. The value is never shown again.' });
    expect(JSON.stringify(r.body)).not.toContain('sk_live_9f8e7d6c5b4a');
    expect(storage.getItem('mobi.gp.hostdb') ?? '').not.toContain('sk_live_9f8e7d6c5b4a');
    expect((await call('POST', `/api/hosts/${h.id}/secrets`, { kind: 'apiKey', value: 'sk_live_other_value' }, 'MOBI-RISK')).body).toMatchObject({ code: 'ROLE_NOT_PERMITTED' });
  });

  it('keeps hosts after a reload (new server, same storage) and lists all activity', async () => {
    await call('POST', '/api/hosts', input());
    server = new HostServer({ storage, auth, now: () => now });
    expect((await list()).hosts.some((h) => h.hostCode === 'MEKONG')).toBe(true);
    const activity = (await call<{ hostName: string; action: string }[]>('GET', '/api/hosts/activity')).body;
    expect(activity[0]).toMatchObject({ hostName: 'Mekong Pay' });
  });
});
