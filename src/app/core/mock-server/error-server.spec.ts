import { beforeEach, describe, expect, it } from 'vitest';
import { ErrorTaxonomyResponse, MappingView, MobiErrorView, resolveMapping, UnmappedView } from '../errors/error-taxonomy';
import { AuthServer } from './auth-server';
import { ErrorHostSnapshot, ErrorServer, ErrorTxn } from './error-server';
import { FlakyStorage } from './testing/merchant-test-data';
import { signIn } from './testing/sign-in';

// Error taxonomy (FR-01 … FR-13): Mobi errors, host mappings, the unmapped register and the
// per-transaction snapshot. Classification and retriable are reference data only.

const SNAP: ErrorHostSnapshot = {
  hosts: [
    { id: 'PTR-MY-001', name: 'Public Bank Berhad', hostCode: 'PBB', status: 'active' },
    { id: 'PTR-MY-002', name: 'CIMB Collect', hostCode: 'CIMBCOLLECT', status: 'maintenance' },
    { id: 'PTR-ID-001', name: 'Harsya', hostCode: 'HARSYA', status: 'active' },
    { id: 'PTR-ID-002', name: 'Winpay', hostCode: 'WINPAY', status: 'active' },
    { id: 'PTR-ID-003', name: 'LinkQu', hostCode: 'LINKQU', status: 'disabled' },
  ],
  capabilities: [
    { hostId: 'PTR-MY-001', countryCode: 'MY', paymentMethodCode: 'cards', paymentFlow: 'payin', availabilityStatus: 'available' },
    { hostId: 'PTR-MY-001', countryCode: 'MY', paymentMethodCode: 'fpx', paymentFlow: 'payin', availabilityStatus: 'available' },
    { hostId: 'PTR-MY-002', countryCode: 'MY', paymentMethodCode: 'duitnow_qr', paymentFlow: 'payin', availabilityStatus: 'available' },
    { hostId: 'PTR-ID-001', countryCode: 'ID', paymentMethodCode: 'va', paymentFlow: 'payin', availabilityStatus: 'available' },
    { hostId: 'PTR-ID-003', countryCode: 'ID', paymentMethodCode: 'bank_transfer_payout', paymentFlow: 'payout', availabilityStatus: 'available' },
  ],
};

describe('Error taxonomy', () => {
  let now: number;
  let storage: FlakyStorage;
  let auth: AuthServer;
  let server: ErrorServer;
  let failures: ErrorTxn[];
  const tokens = new Map<string, string>();

  const as = async (login: string) => {
    if (!tokens.has(login)) {
      now += 31_000;
      tokens.set(login, await signIn(auth, login));
    }
    return tokens.get(login)!;
  };
  const call = async <T = any>(method: string, path: string, body: unknown = null, login = 'MOBI-TECHOPS') =>
    server.handle(method, path, body, await as(login), null) as Promise<{ status: number; body: T }>;
  const overview = async (login = 'MOBI-TECHOPS') => (await call<ErrorTaxonomyResponse>('GET', '/api/errors', null, login)).body;
  const txn = (over: Partial<ErrorTxn>): ErrorTxn => ({ id: 'T-1', flow: 'payin', createdAt: now, country: 'MY', methodCode: 'cards', hostId: 'PTR-MY-001', providerName: 'Public Bank Berhad', raisedByMobi: false, code: '51', message: 'Insufficient funds', ...over });
  const mapping = (over: Record<string, unknown>) => ({ hostId: 'PTR-MY-002', country: '', methodCode: '', flow: '', matchType: 'code', hostCode: 'PRV-96', hostMessage: 'Provider system error', mobiErrorCode: 'ME-1008', status: 'active', reason: 'Confirmed with CIMB integration guide.', ...over });

  beforeEach(() => {
    now = Date.UTC(2026, 11, 1, 9);
    tokens.clear();
    storage = new FlakyStorage();
    failures = [];
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new ErrorServer({ storage, auth, now: () => now, hosts: () => SNAP, failures: () => failures });
  });

  it('seeds a sample catalogue and gives Tech Ops manage, other teams request-only, Security none', async () => {
    const t = await overview();
    expect(t.errors.length).toBe(20);
    expect(t.errors.find((e) => e.code === 'ME-1020')!.status).toBe('inactive');
    expect(t.can).toEqual({ manage: true, requestMapping: false });
    expect(t.sampleData).toBe(true);
    expect((await overview('MOBI-CS')).can).toEqual({ manage: false, requestMapping: true });
    expect((await overview('MOBI-SUPPORT')).can).toEqual({ manage: false, requestMapping: true });
    expect((await call('GET', '/api/errors', null, 'MOBI-SECURITY')).status).toBe(403);
    expect((await call('POST', '/api/errors/mappings', mapping({}), 'MOBI-CS')).status).toBe(403);
  });

  it('resolves by host code first, then by exact message, and the most specific scope wins', async () => {
    const t = await overview();
    const errors = t.errors;
    const maps = t.mappings;
    // PBB code 51 on MY cards pay-in.
    expect(resolveMapping({ hostId: 'PTR-MY-001', country: 'MY', methodCode: 'cards', flow: 'payin', hostCode: '51', hostMessage: 'whatever' }, maps, errors)?.mobiErrorCode).toBe('ME-1001');
    // Same code on another scope: no PBB mapping covers it.
    expect(resolveMapping({ hostId: 'PTR-MY-001', country: 'MY', methodCode: 'fpx', flow: 'payin', hostCode: '51', hostMessage: '' }, maps, errors)).toBeNull();
    // LinkQu sends no stable code: exact message, case and spacing ignored.
    expect(resolveMapping({ hostId: 'PTR-ID-003', country: 'ID', methodCode: 'bank_transfer_payout', flow: 'payout', hostCode: null, hostMessage: '  nomor rekening  TUJUAN tidak valid ' }, maps, errors)?.mobiErrorCode).toBe('ME-1011');
    // Not fuzzy.
    expect(resolveMapping({ hostId: 'PTR-ID-003', country: 'ID', methodCode: 'bank_transfer_payout', flow: 'payout', hostCode: null, hostMessage: 'Nomor rekening tujuan tidak valid.' }, maps, errors)).toBeNull();

    // A narrower PBB mapping for PRV-96 on FPX beats the host-wide one.
    const res = await call<MappingView>('POST', '/api/errors/mappings', mapping({ hostId: 'PTR-MY-001', country: 'MY', methodCode: 'fpx', mobiErrorCode: 'ME-1010' }));
    expect(res.status).toBe(201);
    const t2 = await overview();
    expect(resolveMapping({ hostId: 'PTR-MY-001', country: 'MY', methodCode: 'fpx', flow: 'payin', hostCode: 'PRV-96', hostMessage: '' }, t2.mappings, t2.errors)?.mobiErrorCode).toBe('ME-1010');
    expect(resolveMapping({ hostId: 'PTR-MY-001', country: 'MY', methodCode: 'cards', flow: 'payin', hostCode: 'PRV-96', hostMessage: '' }, t2.mappings, t2.errors)?.mobiErrorCode).toBe('ME-1008');
  });

  it('validates Mobi errors: conditional needs conditions, one active message per scenario, reason required', async () => {
    const bad = await call('POST', '/api/errors/mobi', { message: 'Insufficient funds', description: 'Duplicate of an existing one.', classification: 'non_technical', retriable: 'conditional', retryConditions: '', certainty: 'final', category: 'Funds', reason: 'x' });
    expect(bad.status).toBe(422);
    const fields = (bad.body as any).errors.map((e: any) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['message', 'retryConditions', 'reason']));

    const good = await call<MobiErrorView>('POST', '/api/errors/mobi', { message: 'Card blocked', description: 'The issuer has blocked the card.', classification: 'non_technical', retriable: 'no', certainty: 'final', category: 'Card / account', reason: 'New scenario from PBB spec.' });
    expect(good.status).toBe(201);
    expect(good.body.code).toBe('ME-1021');
    expect(good.body.version).toBe(1);
  });

  it("won't deactivate a Mobi error that active mappings use, or map to an inactive one", async () => {
    const t = await overview();
    const e = t.errors.find((x) => x.code === 'ME-1001')!;
    const res = await call('PUT', '/api/errors/mobi/ME-1001', { ...e, status: 'inactive', reason: 'Retiring this definition.' });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain('HM-');
    const toInactive = await call('POST', '/api/errors/mappings', mapping({ mobiErrorCode: 'ME-1020' }));
    expect(toInactive.status).toBe(422);
    expect((toInactive.body as any).errors.some((x: any) => x.field === 'mobiErrorCode')).toBe(true);
  });

  it('rejects a duplicate rule, an unknown host and a too-short message rule', async () => {
    const dup = await call('POST', '/api/errors/mappings', mapping({ hostId: 'PTR-MY-001', hostCode: '51', country: 'MY', methodCode: 'cards', mobiErrorCode: 'ME-1002' }));
    expect(dup.status).toBe(422);
    expect((await call('POST', '/api/errors/mappings', mapping({ hostId: 'PTR-XX-999' }))).status).toBe(422);
    expect((await call('POST', '/api/errors/mappings', mapping({ matchType: 'message', hostCode: '', hostMessage: 'Error' }))).status).toBe(422);
  });

  it('edits bump the version and keep an audit trail with the reason', async () => {
    const created = (await call<MappingView>('POST', '/api/errors/mappings', mapping({}))).body;
    const edited = await call<MappingView>('PUT', `/api/errors/mappings/${created.id}`, mapping({ mobiErrorCode: 'ME-1009', reason: 'CIMB confirmed it is a timeout.' }));
    expect(edited.status).toBe(200);
    expect(edited.body.version).toBe(2);
    const audit = (await call<any[]>('GET', `/api/errors/audit?entity=mapping&id=${created.id}`)).body;
    expect(audit[0].reason).toBe('CIMB confirmed it is a timeout.');
    expect(audit[0].changes).toContainEqual({ field: 'Mobi error', from: 'ME-1008', to: 'ME-1009' });
  });

  it('imports with a preview first, saves only valid rows, and reports duplicates and errors', async () => {
    const rows = [
      { host: 'CIMBCOLLECT', country: '', method: '', flow: '', match: 'code', host_error_code: 'PRV-96', host_error_message: 'Provider system error', mobi_error_code: 'ME-1008' },
      { host: 'PBB', country: 'MY', method: 'cards', flow: 'payin', match: 'code', host_error_code: '51', host_error_message: 'Insufficient funds', mobi_error_code: 'ME-1001' },
      { host: 'NOPE', country: '', method: '', flow: '', match: 'code', host_error_code: 'X1', host_error_message: 'Something', mobi_error_code: 'ME-1001' },
    ];
    const before = (await overview()).mappings.length;
    const preview = (await call('POST', '/api/errors/mappings/import', { rows, commit: false })).body as any;
    expect(preview.rows.map((r: any) => r.result)).toEqual(['ok', 'duplicate', 'error']);
    expect((await overview()).mappings.length).toBe(before);
    expect((await call('POST', '/api/errors/mappings/import', { rows, commit: true, reason: '' })).status).toBe(422);
    const done = (await call('POST', '/api/errors/mappings/import', { rows, commit: true, reason: 'CIMB error list v2.' })).body as any;
    expect(done.saved).toBe(1);
    expect((await overview()).mappings.length).toBe(before + 1);
  });

  it('collects unmapped host errors into the register: request, ignore, reopen, then mapped', async () => {
    failures = [
      txn({ id: 'T-10', country: 'MY', methodCode: 'duitnow_qr', hostId: 'PTR-MY-002', providerName: 'CIMB Collect', code: 'PRV-96', message: 'Provider system error ref 1234567890' }),
      txn({ id: 'T-11', country: 'MY', methodCode: 'duitnow_qr', hostId: 'PTR-MY-002', providerName: 'CIMB Collect', code: 'PRV-96', message: 'Provider system error ref 1234567890', createdAt: now + 1000 }),
      txn({ id: 'T-12' }), // mapped: not in the register
    ];
    let u = (await overview()).unmapped;
    expect(u.length).toBe(1);
    expect(u[0]).toMatchObject({ status: 'new', count: 2, hostKnown: true, hostCode: 'PRV-96' });
    expect(u[0].hostMessage).not.toContain('1234567890');
    const id = u[0].id;

    expect((await call('POST', `/api/errors/unmapped/${id}/request`, { note: 'Tanjung asked about it.' }, 'MOBI-TECHOPS')).status).toBe(403);
    const req = await call<UnmappedView>('POST', `/api/errors/unmapped/${id}/request`, { note: 'Tanjung asked about it.' }, 'MOBI-CS');
    expect(req.body.status).toBe('under_review');
    expect((await call<UnmappedView>('POST', `/api/errors/unmapped/${id}/ignore`, { reason: 'Host test code only.' })).body.status).toBe('ignored');
    expect((await call<UnmappedView>('POST', `/api/errors/unmapped/${id}/reopen`, { reason: 'Seen in production.' })).body.status).toBe('new');

    await call('POST', '/api/errors/mappings', mapping({}));
    u = (await overview()).unmapped;
    expect(u.find((x) => x.id === id)!.status).toBe('mapped');
    expect((await overview()).summary.unmappedOpen).toBe(0);
  });

  it('stores the result on the transaction; later mapping changes show alongside, never instead', async () => {
    const t = txn({ id: 'T-20', country: 'MY', methodCode: 'duitnow_qr', hostId: 'PTR-MY-002', code: 'PRV-96', message: 'Provider system error' });
    failures = [t];
    const first = server.resolveTransaction(t);
    expect(first.mapped).toBe(false);
    expect(first.mobiError).toBeNull();
    expect(first.unmappedId).toMatch(/^UE-/);

    await call('POST', '/api/errors/mappings', mapping({}));
    const again = server.resolveTransaction(t);
    expect(again.mobiError).toBeNull();
    expect(again.currentDiffers).toEqual({ mobiErrorCode: 'ME-1008' });

    const mapped = server.resolveTransaction(txn({ id: 'T-21' }));
    expect(mapped.mobiError).toMatchObject({ code: 'ME-1001', classification: 'non_technical', retriable: 'conditional', certainty: 'final' });
    expect(mapped.mapping?.version).toBe(1);
    expect(mapped.currentDiffers).toBeNull();
  });

  it('marks Mobi-raised failures with the Mobi host and maps them through MOBI mappings', () => {
    const v = server.resolveTransaction(txn({ id: 'T-30', raisedByMobi: true, hostId: null, code: 'MOBI-MIN', message: 'Below the minimum transaction value' }));
    expect(v.raisedByMobi).toBe(true);
    expect(v.mobiError?.code).toBe('ME-1015');
  });

  it('retriable is metadata only: the API has no retry or re-route action', async () => {
    for (const p of ['/api/errors/retry', '/api/errors/mappings/HM-0001/retry', '/api/errors/unmapped/UE-1/retry']) {
      expect((await call('POST', p, {})).status).toBe(404);
    }
  });
});
