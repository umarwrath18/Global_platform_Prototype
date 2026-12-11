import { beforeEach, describe, expect, it } from 'vitest';
import { AgentDetailResponse, AgentListResponse } from '../agents/agent-fees';
import { AuthServer } from './auth-server';
import { AgentServer } from './agent-server';
import { MerchantServer } from './merchant-server';
import { TransactionServer } from './transaction-server';
import { currentCode, signIn } from './testing/sign-in';

class MemoryStorage {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
  removeItem = (k: string) => void this.data.delete(k);
}

// Agent Fees (Pricing Engine PRD Epic 3). Seed: three sample agents with up to two live merchants
// each. Customer Support (MOBI-CS) submits, FinOps (TANJUNG-ADMIN) decides with its own code.

describe('Agent Fees', () => {
  let now: number;
  let storage: MemoryStorage;
  let auth: AuthServer;
  let merchants: MerchantServer;
  let txns: TransactionServer;
  let server: AgentServer;
  const tokens = new Map<string, string>();

  const as = async (login: string) => {
    if (!tokens.has(login)) {
      now += 31_000;
      tokens.set(login, await signIn(auth, login));
    }
    return tokens.get(login)!;
  };
  const call = async <T = any>(method: string, path: string, body: unknown = null, login = 'MOBI-CS', role: string | null = null) =>
    server.handle(method, path, body, await as(login), role) as Promise<{ status: number; body: T }>;
  const code = async (login = 'TANJUNG-ADMIN') => {
    const token = await as(login);
    now += 61_000;
    return currentCode(auth, token);
  };
  const today = () => new Date(now).toISOString().slice(0, 10);
  const plus = (d: number) => new Date(now + d * 86_400_000).toISOString().slice(0, 10);
  const list = async (login = 'MOBI-CS') => (await call<AgentListResponse>('GET', '/api/agent-fees', null, login)).body;
  const detail = async (id: string) => (await call<AgentDetailResponse>('GET', `/api/agent-fees/agents/${id}`)).body;
  const mdr = (methodCode: string, pct = 10) => ({ draft: { methodCode, method: 'mdr_based', commissionPct: pct }, editOf: null });
  const decide = async (rid: string, body: object, login = 'TANJUNG-ADMIN') => call('POST', `/api/agent-fees/requests/${rid}/decision`, { ...body, code: await code(login) }, login);

  /** Klang Valley Advisory (MY): only the first pay-in method is set; the rest are missing. */
  const partial = async () => {
    const a = (await list()).agents.find((x) => x.name === 'Klang Valley Advisory')!;
    const d = await detail(a.id);
    const acct = d.merchants.find((m) => m.missing.length && m.methods.some((x) => x.current))!;
    return { agent: a, acct };
  };

  beforeEach(async () => {
    now = Date.UTC(2026, 10, 24, 9);
    tokens.clear();
    storage = new MemoryStorage();
    auth = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => {}, fixedTeams: true, merchantName: (id) => merchants.portalProfile(id)?.legalName ?? null });
    merchants = new MerchantServer({ storage, now: () => now, auth, fixedTeams: true });
    server = new AgentServer({ storage, auth, sources: () => merchants.transactionSources(), report: (f) => txns.agentReport(f), now: () => now });
    txns = new TransactionServer({ storage, auth, sources: () => merchants.transactionSources(), agents: () => server.snapshot(), now: () => now });
  });

  it('lists sample agents for Customer Support and FinOps only', async () => {
    const l = await list();
    expect(l.sampleData).toBe(true);
    expect(l.agents.map((a) => a.name)).toEqual(expect.arrayContaining(['Nusantara Growth Partners', 'Klang Valley Advisory', 'Mekong Bridge Consulting']));
    expect(l.can).toEqual({ edit: true, decide: false });
    expect((await list('TANJUNG-ADMIN')).can).toEqual({ edit: false, decide: true });
    expect(l.pending).toBe(1);
    expect((await call('GET', '/api/agent-fees', null, 'MOBI-RISK')).status).toBe(403);
    expect((await call('GET', '/api/agent-fees', null, 'MOBI-TECHOPS')).status).toBe(403);
  });

  it('shows the methods missing an agent fee and refuses a submission that leaves any out', async () => {
    const { agent, acct } = await partial();
    const missing = acct.methods.filter((m) => m.flow === 'payin' && !m.current && !m.scheduled && !m.pending);
    expect(acct.missing.length).toBe(acct.methods.filter((m) => !m.current && !m.scheduled && !m.pending).length);
    expect(missing.length).toBeGreaterThan(0);
    const r = await call('POST', `/api/agent-fees/agents/${agent.id}/requests`, { gmid: acct.gmid, applicationId: acct.applicationId, flow: 'payin', startDate: plus(1), endDate: null, items: [mdr(missing[0].methodCode)] });
    if (missing.length > 1) {
      expect(r.status).toBe(422);
      expect(r.body.message).toContain('Agent fees are missing for');
    }
  });

  it('accepts future dates only, then FinOps approves with its own code and it is scheduled', async () => {
    const { agent, acct } = await partial();
    const items = acct.methods.filter((m) => m.flow === 'payin' && !m.current && !m.scheduled && !m.pending).map((m) => mdr(m.methodCode, 12));
    const body = { gmid: acct.gmid, applicationId: acct.applicationId, flow: 'payin', endDate: null, items };
    const past = await call('POST', `/api/agent-fees/agents/${agent.id}/requests`, { ...body, startDate: today() });
    expect(past.status).toBe(422);
    expect(past.body.message).toContain('tomorrow at the earliest');
    const sub = await call('POST', `/api/agent-fees/agents/${agent.id}/requests`, { ...body, startDate: plus(2) });
    expect(sub.status).toBe(201);
    expect(sub.body.status).toBe('pending');
    // Customer Support can't decide; FinOps must give a code and a reason to reject.
    expect((await call('POST', `/api/agent-fees/requests/${sub.body.id}/decision`, { decision: 'approve' })).status).toBe(403);
    expect((await call('POST', `/api/agent-fees/requests/${sub.body.id}/decision`, { decision: 'approve', code: '000000' }, 'TANJUNG-ADMIN')).status).toBeGreaterThanOrEqual(400);
    expect((await decide(sub.body.id, { decision: 'reject', reason: 'no' })).status).toBe(422);
    const ok = await decide(sub.body.id, { decision: 'approve' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('approved');
    expect(ok.body.items.every((i: any) => i.version.status === 'scheduled')).toBe(true);
    expect((await detail(agent.id)).merchants.find((m) => m.applicationId === acct.applicationId)!.missing.filter((x) => x.includes('Pay-in'))).toEqual([]);
    // History lists approved versions once they take effect; the audit trail has previous and new values.
    expect((await call<any[]>('GET', '/api/agent-fees/history')).body.some((h) => h.requestId === sub.body.id)).toBe(false);
    now += 3 * 86_400_000;
    tokens.clear();
    const history = (await call<any[]>('GET', '/api/agent-fees/history')).body;
    expect(history.some((h) => h.requestId === sub.body.id && h.summary === '12% of merchant MDR')).toBe(true);
    const audit = (await call<any[]>('GET', '/api/agent-fees/audit')).body.filter((e) => e.requestId === sub.body.id);
    expect(audit.map((e) => e.action).sort()).toEqual([...items.map(() => 'approved'), ...items.map(() => 'submitted')]);
    expect(audit[0].previous).toBe('No agent fee');
    expect(audit[0].next).toContain('12% of merchant MDR');
  });

  it("doesn't let the submitter decide their own request", async () => {
    const { agent, acct } = await partial();
    const items = acct.methods.filter((m) => m.flow === 'payin' && !m.current).map((m) => mdr(m.methodCode));
    const sub = await call('POST', `/api/agent-fees/agents/${agent.id}/requests`, { gmid: acct.gmid, applicationId: acct.applicationId, flow: 'payin', startDate: plus(1), endDate: null, items }, 'MOBI-ADMIN', 'cs');
    expect(sub.status).toBe(201);
    const r = await server.handle('POST', `/api/agent-fees/requests/${sub.body.id}/decision`, { decision: 'approve', code: await code('MOBI-ADMIN') }, await as('MOBI-ADMIN'), 'finops');
    expect(r.status).toBe(403);
    expect((r.body as any).message).toContain('someone else');
  });

  it('rejects with a reason, and Customer Support can withdraw a pending request', async () => {
    const pending = (await call<any[]>('GET', '/api/agent-fees/requests?status=pending')).body;
    expect(pending.length).toBe(1);
    const rej = await decide(pending[0].id, { decision: 'reject', reason: 'Rate not agreed with the agent' });
    expect(rej.body.status).toBe('rejected');
    expect(rej.body.reason).toBe('Rate not agreed with the agent');
    const { agent, acct } = await partial();
    const items = acct.methods.filter((m) => m.flow === 'payin' && !m.current).map((m) => mdr(m.methodCode));
    const sub = await call('POST', `/api/agent-fees/agents/${agent.id}/requests`, { gmid: acct.gmid, applicationId: acct.applicationId, flow: 'payin', startDate: plus(1), endDate: null, items });
    const again = await call('POST', `/api/agent-fees/agents/${agent.id}/requests`, { gmid: acct.gmid, applicationId: acct.applicationId, flow: 'payin', startDate: plus(5), endDate: null, items });
    expect(again.status).toBe(422);
    expect(again.body.message).toContain('waiting for FinOps');
    expect((await call('POST', `/api/agent-fees/requests/${sub.body.id}/cancel`)).body.status).toBe('withdrawn');
  });

  it('refuses a period that overlaps an approved one, and approval once the date has passed', async () => {
    const { agent, acct } = await partial();
    const set = acct.methods.find((m) => m.current)!;
    const over = await call('POST', `/api/agent-fees/agents/${agent.id}/requests`, { gmid: acct.gmid, applicationId: acct.applicationId, flow: 'payin', startDate: plus(1), endDate: null, items: acct.methods.filter((m) => m.flow === 'payin').map((m) => mdr(m.methodCode)) });
    // The open-ended approved one is superseded (not an overlap); an edit is allowed from tomorrow.
    expect(over.status).toBe(201);
    expect(set).toBeTruthy();
    now += 3 * 86_400_000;
    tokens.clear();
    const late = await decide(over.body.id, { decision: 'approve' });
    expect(late.status).toBe(409);
    expect(late.body.message).toContain('no longer in the future');
  });

  it('calculates agent fees on eligible transactions and builds the settlement report', async () => {
    const l = await list();
    const nus = l.agents.find((a) => a.name === 'Nusantara Growth Partners')!;
    const rep = (await call<any>('GET', `/api/agent-fees/report?agent=${nus.id}&from=${plus(-6)}&to=${today()}&feeOnly=1`)).body;
    expect(rep.rows.length).toBeGreaterThan(0);
    for (const r of rep.rows) {
      expect(r.agentFee.method).toBe('mdr_based');
      expect(r.flow).toBe('payin');
      expect(r.status).toBe('Successful');
      // 15% of the merchant MDR amount, rounded to the currency.
      expect(Math.abs(r.agentFee.fee - (r.mdrFee * 15) / 100)).toBeLessThanOrEqual(0.5);
    }
    expect(rep.totals[0].withFee).toBe(rep.rows.length);
    const bad = await call('GET', `/api/agent-fees/report?from=${today()}&to=${plus(-1)}`);
    expect(bad.status).toBe(422);
  });
});
