import { beforeEach, describe, expect, it } from 'vitest';
import { todayIso } from '../merchants/application-rules';
import { CountryApplication, GlobalMerchant, MAX_BUSINESSES_PER_MERCHANT, normaliseBusinessName, StaffRole } from '../merchants/merchant-models';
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

// Onboarding Batch 1 decisions: duplicate contacts (warn + reason + Risk signal), business name
// rules and cap, Malaysia time, Direct blocked while sub-merchants exist.

describe('Onboarding Batch 1 rules', () => {
  let server: MerchantServer;
  let token: string;
  let storage: MemoryStorage;
  const now = Date.UTC(2026, 9, 25);
  const call = <T = any>(method: string, path: string, body: unknown = null, role: StaffRole = 'cs') => server.handle(method, path, body, token, role) as Promise<{ status: number; body: T }>;
  const person = { name: 'Ana', email: 'ana@acme.test', phone: '+60 12 000 0000' };
  const create = (over: object = {}) => call<GlobalMerchant & { code?: string; matches?: any[] }>('POST', '/api/merchants', { legalName: 'Acme Learning Sdn Bhd', registrationCountry: 'MY', registrationNumber: '202401000001', primaryContact: person, ...over });

  beforeEach(async () => {
    storage = new MemoryStorage();
    const auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {} });
    server = new MerchantServer({ storage, now: () => now, auth });
    token = await signIn(auth, '123');
  });

  describe('duplicate contacts (B1)', () => {
    it('warns on the same email, never blocks, and needs a reason that Risk then sees', async () => {
      const first = (await create()).body;
      const other = { legalName: 'Beta Foods Sdn Bhd', registrationNumber: '202401000002', primaryContact: { ...person, phone: '+60 13 111 2222' } };
      const warned = await create(other);
      expect(warned.status).toBe(409);
      expect(warned.body).toMatchObject({ code: 'POSSIBLE_DUPLICATE', matches: [{ kind: 'email', merchantId: first.id }] });

      expect((await create({ ...other, confirmNotDuplicate: true })).status).toBe(422); // no reason
      expect((await create({ ...other, confirmNotDuplicate: true, duplicateReason: 'x' })).status).toBe(422);
      const made = await create({ ...other, confirmNotDuplicate: true, duplicateReason: 'Shared finance contact for a sister company.' });
      expect(made.status).toBe(201);
      expect(made.body.duplicateOverride).toMatchObject({ reason: 'Shared finance contact for a sister company.' });

      // Risk sees the shared contact and the reason on the application.
      const app = (await call<CountryApplication>('POST', `/api/merchants/${made.body.id}/applications`, { country: 'MY' })).body;
      const ctx = (await call<any>('GET', `/api/applications/${app.id}`, null, 'risk')).body.accountContext;
      expect(ctx.duplicates.join(' ')).toContain(`main contact email is also used by Acme Learning Sdn Bhd (${first.id})`);
      expect(ctx.duplicates.join(' ')).toContain('Shared finance contact for a sister company.');
    });

    it('matches phone numbers across formats (+60 12 000 0000 = 012-000 0000)', async () => {
      await create();
      const res = await create({ legalName: 'Gamma Sdn Bhd', registrationNumber: '202401000003', primaryContact: { name: 'Bo', email: 'bo@gamma.test', phone: '012-000 0000' } });
      expect(res.body).toMatchObject({ code: 'POSSIBLE_DUPLICATE', matches: [{ kind: 'phone' }] });
    });

    it('still hard-blocks the same registration number in the same country', async () => {
      await create();
      const res = await create({ legalName: 'Different Name Sdn Bhd', primaryContact: { name: 'Bo', email: 'bo@x.test', phone: '+60 14 999 0000' }, confirmNotDuplicate: true, duplicateReason: 'It is different.' });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'DUPLICATE_MERCHANT' });
    });
  });

  describe('business names and cap (B2)', () => {
    const merchantWithMain = async () => {
      const m = (await create()).body;
      return m.id;
    };

    it('normalises case, accents, punctuation and spaces', () => {
      expect(normaliseBusinessName('  Café   Shop. ')).toBe(normaliseBusinessName('cafe shop'));
      expect(normaliseBusinessName('Online-Store')).toBe(normaliseBusinessName('online store'));
    });

    it('needs 3 to 100 characters and is unique per merchant and country, ignoring case, spaces and accents', async () => {
      const id = await merchantWithMain();
      const business = (name: string) => call('POST', `/api/merchants/${id}/applications`, { country: 'MY', accountName: name });
      expect((await business('ab')).status).toBe(422);
      expect((await business('x'.repeat(101))).status).toBe(422);
      expect((await business('Café  Shop')).status).toBe(201);
      const dup = await business('cafe shop');
      expect(dup.status).toBe(409);
      expect(dup.body).toMatchObject({ code: 'ACCOUNT_EXISTS' });
      // The same name under another Global Merchant is fine.
      const other = (await create({ legalName: 'Delta Sdn Bhd', registrationNumber: '202401000009', primaryContact: { name: 'Di', email: 'di@delta.test', phone: '+60 15 000 0009' } })).body;
      expect((await call('POST', `/api/merchants/${other.id}/applications`, { country: 'MY', accountName: 'Café Shop' })).status).toBe(201);
    });

    it(`stops at ${MAX_BUSINESSES_PER_MERCHANT} businesses per Global Merchant`, async () => {
      const id = await merchantWithMain();
      expect((await call('POST', `/api/merchants/${id}/applications`, { country: 'MY' })).status).toBe(201);
      for (let i = 2; i <= MAX_BUSINESSES_PER_MERCHANT; i++) expect((await call('POST', `/api/merchants/${id}/applications`, { country: 'MY', accountName: `Business ${i}` })).status).toBe(201);
      const over = await call('POST', `/api/merchants/${id}/applications`, { country: 'MY', accountName: 'One too many' });
      expect(over.status).toBe(409);
      expect(over.body).toMatchObject({ code: 'BUSINESS_LIMIT_REACHED' });
    });
  });

  describe('Malaysia time (B4)', () => {
    it('uses the Malaysian date wherever the user is', () => {
      expect(todayIso(Date.UTC(2026, 9, 25, 15, 59))).toBe('2026-10-25'); // 23:59 MYT
      expect(todayIso(Date.UTC(2026, 9, 25, 16, 0))).toBe('2026-10-26'); // 00:00 MYT the next day
    });
  });
});
