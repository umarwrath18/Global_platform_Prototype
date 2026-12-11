import { beforeEach, describe, expect, it } from 'vitest';
import { StaffRole } from '../merchants/merchant-models';
import { addDays, chargeInEffect, ChargeDraft, MdrHistoryRow, PricingApprovalsView, PricingAuditEvent, PricingVersion, ProductPricingView, SecondaryCharge, todayIso } from '../merchants/products';
import { AuthServer } from './auth-server';
import { MerchantDb, MerchantServer } from './merchant-server';
import { FlakyStorage } from './testing/merchant-test-data';
import { currentCode, signIn } from './testing/sign-in';

// Pricing Engine PRD v1.0, Feature 4: subscription fees and promotions are secondary charges with
// their own versions, separate from primary pricing.
// Seed: APP-2026-0010 (Malaysia) is in onboarding (CS applies at once); APP-2026-0009 (Indonesia:
// VA, QRIS, DANA) is in change mode (FinOps approves).

const KEY = 'mobi.gp.merchantdb';
const DAY = 24 * 60 * 60_000;

describe('Secondary charges (subscription fees and promotions)', () => {
  let now: number;
  let storage: FlakyStorage;
  let auth: AuthServer;
  let server: MerchantServer;
  let maker: string; // Sarah Lim
  let checker: string; // Aisyah Rahman

  const callAs = (token: () => string) => <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'cs') =>
    server.handle(method, path, body, token(), role) as Promise<{ status: number; body: T }>;
  let call: ReturnType<typeof callAs>;
  let asChecker: ReturnType<typeof callAs>;
  const today = () => todayIso(now);
  const db = () => JSON.parse(storage.getItem(KEY)!) as MerchantDb;
  const charges = (id: string) => (db().secondaryCharges ?? []).filter((c) => c.applicationId === id);
  const draft = (over: Partial<ChargeDraft> = {}): ChargeDraft => ({
    kind: 'promotion', flow: 'payin', methodCode: 'cards', subMerchantId: null, enabled: true, subscription: null,
    promotion: { type: 'unconditional', mdrPct: 0.5 }, startDate: today(), endDate: addDays(today(), 30), ...over,
  });
  const setCharge = (id: string, d: ChargeDraft, role: StaffRole = 'cs', editOf: string | null = null) =>
    call<{ charge: SecondaryCharge; message?: string; code?: string }>('POST', `/api/applications/${id}/charges`, { draft: d, editOf }, role);
  const code = async (token = checker) => {
    now += 31_000;
    return (await auth.demoAuthenticator('session', token))!.code;
  };
  const decide = async (id: string, cid: string, decision: 'approve' | 'reject', reason = '') =>
    asChecker<any>('POST', `/api/applications/${id}/charges/${cid}/decision`, { decision, reason, code: await code() }, 'finops');

  beforeEach(async () => {
    now = Date.UTC(2026, 10, 10, 9);
    storage = new FlakyStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new MerchantServer({ storage, now: () => now, auth });
    maker = await signIn(auth, '123');
    now += 31_000;
    checker = await signIn(auth, 'TANJUNG-ADMIN');
    now += 31_000;
    await auth.stepUp(maker, await currentCode(auth, maker));
    call = callAs(() => maker);
    asChecker = callAs(() => checker);
    await call('GET', '/api/merchants');
  });

  it('onboarding: CS sets a promotion and a subscription fee that apply at once; one promotion per scope', async () => {
    const promo = await setCharge('APP-2026-0010', draft());
    expect(promo.status).toBe(201);
    expect(promo.body.charge).toMatchObject({ kind: 'promotion', status: 'active', version: 1, source: 'onboarding' });
    const sub = await setCharge('APP-2026-0010', draft({ kind: 'subscription', promotion: null, subscription: { monthlyFee: 99, currency: 'MYR' }, endDate: null }));
    expect(sub.body.charge).toMatchObject({ kind: 'subscription', status: 'active', subscription: { monthlyFee: 99, currency: 'MYR' } });
    // A second promotion for the same period is refused.
    const clash = await setCharge('APP-2026-0010', draft({ promotion: { type: 'unconditional', mdrPct: 0.4 }, startDate: addDays(today(), 5), endDate: addDays(today(), 10) }));
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('PRICING_OVERLAP');
    expect(clash.body.message).toContain('Only one promotion can be active or scheduled for a payment method at a time.');
    // Validation is server-side: a promotion needs an end date.
    expect((await setCharge('APP-2026-0010', draft({ methodCode: 'tng', endDate: null }))).body.message).toBe('A promotion needs an end date');
    const view = (await call<ProductPricingView>('GET', '/api/applications/APP-2026-0010/products')).body;
    expect(view.charges.map((c) => c.kind).sort()).toEqual(['promotion', 'subscription']);
    const audit = (await call<PricingAuditEvent[]>('GET', '/api/pricing/audit')).body[0];
    expect(audit).toMatchObject({ action: 'set', item: 'subscription', next: 'MYR 99.00 per month' });
  });

  it('change mode: submitted for FinOps; maker ≠ checker; approval activates; turning off also needs approval', async () => {
    const d = draft({ methodCode: 'qris', promotion: { type: 'conditional', mdrPct: 0, evaluationPeriod: 'quarterly', metric: 'gpv', conditions: [{ op: '>=', value: 1_000_000, mdrPct: 0.5 }] } });
    const res = await setCharge('APP-2026-0009', d, 'sales');
    expect(res.body.charge).toMatchObject({ status: 'pending_approval', source: 'change', promotion: { evaluationPeriod: 'quarterly' } });
    const id = res.body.charge.id;
    expect(db().notifications[0]).toMatchObject({ event: 'pricing_approval_requested', audience: ['finops'] });
    expect((await setCharge('APP-2026-0009', { ...d, startDate: addDays(today(), 40), endDate: addDays(today(), 50) }, 'sales')).body.code).toBe('PRICING_PENDING');

    const queue = (await asChecker<PricingApprovalsView>('GET', '/api/pricing/approvals', null, 'finops')).body;
    expect(queue.charges.some((c) => c.charge.id === id)).toBe(true);

    const own = await call<any>('POST', `/api/applications/APP-2026-0009/charges/${id}/decision`, { decision: 'approve', code: await code(maker) }, 'finops');
    expect(own.status).toBe(403);
    expect((await decide('APP-2026-0009', id, 'reject', '')).body.message).toBe('A rejection reason is required.');
    const approved = await decide('APP-2026-0009', id, 'approve');
    expect(approved.body.charge).toMatchObject({ status: 'active', approvedBy: 'Aisyah Rahman' });

    // Active charges are not cancelled in change mode: they are turned off from a date, with approval.
    expect((await call<any>('POST', `/api/applications/APP-2026-0009/charges/${id}/cancel`, {}, 'sales')).body.message).toBe('An active charge is turned off with FinOps approval, not cancelled.');
    const from = addDays(today(), 3);
    const off = await setCharge('APP-2026-0009', { ...d, enabled: false, promotion: null, startDate: from, endDate: null }, 'sales', id);
    expect(off.body.charge).toMatchObject({ enabled: false, status: 'pending_approval', version: 2, editOf: id });
    expect((await decide('APP-2026-0009', off.body.charge.id, 'approve')).body.charge.status).toBe('scheduled');
    const all = charges('APP-2026-0009');
    expect(all.find((c) => c.id === id)).toMatchObject({ status: 'active', endDate: addDays(from, -1) });
    expect(chargeInEffect(all, 'promotion', 'qris', 'payin', addDays(from, 1), null)).toBeNull();
    const audit = (await call<PricingAuditEvent[]>('GET', '/api/pricing/audit')).body;
    expect(audit.filter((a) => a.item === 'promotion').map((a) => a.action)).toEqual(expect.arrayContaining(['submitted', 'approved', 'turned_off']));
  });

  it('a promotion alone prices transactions; with neither, the daily job alerts CS and FinOps once a day', async () => {
    const d = db();
    for (const v of d.pricingVersions ?? []) if (v.applicationId === 'APP-2026-0009' && v.methodCode === 'dana') v.status = 'cancelled';
    storage.setItem(KEY, JSON.stringify(d));
    await call('GET', '/api/merchants');
    // Any write saves the simulated daily job's alerts.
    await setCharge('APP-2026-0009', draft({ kind: 'subscription', methodCode: 'va', promotion: null, subscription: { monthlyFee: 50_000, currency: 'IDR' }, endDate: null, startDate: addDays(today(), 1) }), 'sales');
    const alerts = () => db().notifications.filter((n) => n.event === 'pricing_alert' && n.applicationId === 'APP-2026-0009');
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ audience: ['cs', 'finops'], email: { to: ['cs@mobi.xyz', 'product@mobi.xyz', 'finops@mobi.xyz'], status: 'simulated' } });
    expect(alerts()[0].title).toContain('No pricing applies');
    // A promotion is enough: once it applies, no new alert the next day.
    const promo = (await setCharge('APP-2026-0009', draft({ methodCode: 'dana', startDate: addDays(today(), 1) }), 'sales')).body.charge;
    await decide('APP-2026-0009', promo.id, 'approve');
    now += DAY;
    maker = await signIn(auth, '123');
    await call('GET', '/api/merchants');
    await setCharge('APP-2026-0009', draft({ kind: 'subscription', methodCode: 'qris', promotion: null, subscription: { monthlyFee: 50_000, currency: 'IDR' }, endDate: null, startDate: addDays(today(), 1) }), 'sales');
    expect(alerts()).toHaveLength(1);
  });

  it('upgrades old data: embedded charges move out; Historical Volume is retired with a System audit entry', async () => {
    const d = db();
    const v = (d.pricingVersions ?? []).find((x) => x.applicationId === 'APP-2026-0009' && x.methodCode === 'qris' && x.status === 'active')! as PricingVersion & Record<string, unknown>;
    v['subscription'] = { monthlyFee: 75_000, currency: 'IDR' };
    v['promotion'] = { type: 'unconditional', mdrPct: 0.3, startDate: v.startDate, endDate: addDays(today(), 20) };
    const hv = (d.pricingVersions ?? []).find((x) => x.applicationId === 'APP-2026-0009' && x.methodCode === 'va' && x.status === 'active')!;
    Object.assign(hv, { technique: 'historical_volume', mdrPct: null, historical: { referencePeriod: 'previous_month', evaluationMetric: 'gmv', volumeThreshold: 1, thresholdDirection: '>=', resultingMdr: 1, resultingFixedFee: 0, defaultMdr: 2, defaultFixedFee: 0, targetPeriod: 'current_month' } });
    storage.setItem(KEY, JSON.stringify(d));
    await setCharge('APP-2026-0009', draft({ methodCode: 'dana', startDate: addDays(today(), 60), endDate: addDays(today(), 70) }), 'sales'); // a write saves the upgrade

    const moved = charges('APP-2026-0009').filter((c) => c.migratedFrom === v.id);
    expect(moved.map((c) => [c.kind, c.status]).sort()).toEqual([['promotion', 'active'], ['subscription', 'active']]);
    const after = db().pricingVersions!.find((x) => x.id === v.id)! as PricingVersion & Record<string, unknown>;
    expect('subscription' in after || 'promotion' in after).toBe(false);
    const retired = db().pricingVersions!.find((x) => x.id === hv.id)!;
    // Active since before today: it ends yesterday (Expired); history keeps it.
    expect(retired).toMatchObject({ status: 'expired', endDate: addDays(today(), -1) });
    const audit = (await call<PricingAuditEvent[]>('GET', '/api/pricing/audit')).body;
    expect(audit.find((a) => a.action === 'retired')).toMatchObject({ user: 'System (data upgrade)' });
    // New Historical Volume pricing is refused.
    const res = await call<any>('POST', '/api/applications/APP-2026-0009/pricing', { draft: { ...hv, startDate: addDays(today(), 1) }, editOf: null }, 'sales');
    expect(res.status).toBe(422);
  });

  it('MDR History lists only versions that took effect, marking the current one', async () => {
    const pending = await call<any>('POST', '/api/applications/APP-2026-0009/pricing', { draft: { flow: 'payin', methodCode: 'qris', vaBanks: [], technique: 'variable_rate', currency: 'IDR', mdrPct: 0.6, fixedFee: null, minimumFee: 0, volumePeriod: null, tiers: null, historical: null, startDate: addDays(today(), 1), endDate: null }, editOf: null }, 'sales');
    expect(pending.status).toBe(201);
    const rows = (await call<MdrHistoryRow[]>('GET', '/api/pricing/history?country=ID')).body.filter((r) => r.methodName === 'QRIS' && r.merchantName.startsWith('PT'));
    expect(rows.some((r) => r.version.id === pending.body.version.id)).toBe(false);
    expect(rows.filter((r) => r.current).length).toBeGreaterThan(0);
  });
});
