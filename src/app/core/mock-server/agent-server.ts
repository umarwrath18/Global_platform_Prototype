import {
  Agent,
  AgentAuditAction,
  AgentAuditEvent,
  AgentDetailResponse,
  AgentFeeDraft,
  AgentFeeRequest,
  AgentFeeVersion,
  agentFeeSummary,
  AgentFlow,
  AgentHistoryRow,
  AgentListResponse,
  AgentMerchantRow,
  AgentMethodState,
  AgentReport,
  AgentRequestStatus,
  RateFee,
  validateAgentFee,
} from '../agents/agent-fees';
import { countryName } from '../merchants/onboarding-config';
import { activateVersion, addDays, classifyPeriod, fmtDay, inEffect, PricingStatus, runStatusJob, todayIso } from '../merchants/products';
import type { TxnSource } from './merchant-server';

/**
 * Agent Fees, simulated backend (Pricing Engine PRD v1.0, Epic 3). Own localStorage key. Agents and
 * which merchants they brought are sample data (agent onboarding and assignment are out of scope).
 * Customer Support submits agent fees; FinOps approves with its own current authenticator code.
 * Only Customer Support and FinOps can see Agent Fees.
 */

const KEY = 'mobi.gp.agentdb';
/** 1: Pricing Engine PRD v1.0 Epic 3. */
const DB_VERSION = 1;
const DAY = 86_400_000;

interface RequestRecord {
  id: string;
  agentId: string;
  gmid: string;
  applicationId: string;
  flow: AgentFlow;
  status: AgentRequestStatus;
  createdBy: string;
  createdById: string;
  createdAt: number;
  decidedBy: string | null;
  decidedAt: number | null;
  reason: string | null;
}

interface AgentDb {
  version: number;
  seq: number;
  agents: Agent[];
  versions: AgentFeeVersion[];
  requests: RequestRecord[];
  audit: AgentAuditEvent[];
}

export interface AgentCaller {
  userId: string;
  name: string;
  team?: string | null;
  readOnly?: boolean;
  merchantId?: string | null;
}

interface Reply {
  status: number;
  body: unknown;
}

/** Filters for the Merchant-wise Agent Fees Settlement Report. */
export interface AgentReportFilter {
  agentId: string | null;
  gmid: string | null;
  country: string | null;
  flow: AgentFlow | null;
  from: string;
  to: string;
  feeOnly: boolean;
}

/** Approved agent fees and who brought which merchant (read by transactions). */
export interface AgentSnapshot {
  agents: { id: string; name: string; merchants: string[] }[];
  versions: AgentFeeVersion[];
}

export interface AgentServerOptions {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  auth: {
    authenticate(token: string | null, portal?: 'internal' | 'merchant'): Promise<{ ok: true; caller: AgentCaller } | { ok: false; response: Reply }>;
    /** The approver's own current authenticator code (FinOps decisions). */
    verifyCode?(token: string | null, code: unknown): Promise<void>;
  };
  /** Live merchant accounts (MID, enabled payment methods, sub-merchants). */
  sources: () => TxnSource[];
  /** The settlement report rows, built by the transaction service. */
  report?: (f: AgentReportFilter) => AgentReport;
  now?: () => number;
}

class AgentError {
  constructor(
    readonly status: number,
    readonly body: { code: string; message?: string; errors?: { field: string; message: string }[] },
  ) {}
}
const fail = (status: number, code: string, message?: string, errors?: { field: string; message: string }[]): never => {
  throw new AgentError(status, { code, ...(message ? { message } : {}), ...(errors ? { errors } : {}) });
};
const ok = (body: unknown, status = 200): Reply => ({ status, body });

interface Who {
  name: string;
  userId: string;
  /** Customer Support: the maker. */
  edit: boolean;
  /** FinOps: the checker (never the person who submitted). */
  decide: boolean;
  role: string;
  label: string;
}

export class AgentServer {
  private readonly now: () => number;

  constructor(private readonly opts: AgentServerOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  static handles(path: string) {
    return /^\/api\/agent-fees(\/|\?|$)/.test(path);
  }

  async handle(method: string, path: string, body: any, token: string | null, roleHeader: string | null): Promise<Reply> {
    const auth = await this.opts.auth.authenticate(token, 'internal');
    if (!auth.ok) return auth.response;
    try {
      const who = this.who(auth.caller, roleHeader);
      const [rawPath, rawQuery] = path.split('?');
      const q = new URLSearchParams(rawQuery ?? '');
      const [, , a, b, c] = rawPath.split('/').filter(Boolean);
      const m = method.toUpperCase();
      if (m === 'GET' && !a) return ok(this.list(who));
      if (m === 'GET' && a === 'agents' && b && !c) return ok(this.detail(who, b));
      if (m === 'POST' && a === 'agents' && b && c === 'requests') return ok(this.submit(who, b, body), 201);
      if (m === 'GET' && a === 'requests' && !b) return ok(this.requests(q.get('status')));
      if (m === 'POST' && a === 'requests' && b && c === 'decision') {
        this.checkDecision(who, b, body);
        const denied = await this.verifyCode(token, body?.code);
        if (denied) return denied;
        return ok(this.decide(who, b, body));
      }
      if (m === 'POST' && a === 'requests' && b && c === 'cancel') return ok(this.cancel(who, b));
      if (m === 'GET' && a === 'history') return ok(this.history());
      if (m === 'GET' && a === 'audit') return ok(this.auditLog());
      if (m === 'GET' && a === 'report') return ok(this.report(q));
      return fail(404, 'NOT_FOUND');
    } catch (e) {
      if (e instanceof AgentError) return { status: e.status, body: e.body };
      throw e;
    }
  }

  /** Read-only data for transactions: approved agent fees only. */
  snapshot(): AgentSnapshot {
    const db = this.load();
    return {
      agents: db.agents.map((x) => ({ id: x.id, name: x.name, merchants: [...x.merchants] })),
      versions: db.versions.filter((v) => v.status === 'active' || v.status === 'scheduled' || v.status === 'expired'),
    };
  }

  /** Agent fee requests for the shared Approvals inbox (server-side use only). */
  approvals(): AgentFeeRequest[] {
    return this.requests(null);
  }

  /** Prototype/QA: restores the sample agents. */
  resetAll() {
    this.opts.storage.removeItem(KEY);
  }

  // ------------------------------------------------------------- access

  private who(caller: AgentCaller, roleHeader: string | null): Who {
    if (caller.merchantId) fail(403, 'ROLE_NOT_PERMITTED', 'Merchant users have no access to Agent Fees.');
    const team = caller.team ?? null;
    const cs = team === 'cs' || team === 'sales' || (team === 'admin' && (roleHeader === 'cs' || roleHeader === 'sales' || !roleHeader));
    const finops = team === 'finops' || (team === 'admin' && roleHeader === 'finops');
    if (!cs && !finops) fail(403, 'ROLE_NOT_PERMITTED', 'Only Customer Support and FinOps can see Agent Fees.');
    const role = cs ? 'Customer Support' : 'FinOps';
    const writable = !caller.readOnly;
    return { name: caller.name, userId: caller.userId, edit: cs && writable, decide: finops && writable, role, label: `${caller.name} (${role})` };
  }

  private async verifyCode(token: string | null, code: unknown): Promise<Reply | null> {
    if (!this.opts.auth.verifyCode) return fail(503, 'SERVICE_UNAVAILABLE', 'Re-authentication is not available.');
    try {
      await this.opts.auth.verifyCode(token, code);
      return null;
    } catch (e: any) {
      if (e && typeof e.status === 'number' && e.body) return { status: e.status, body: e.body };
      throw e;
    }
  }

  // ------------------------------------------------------------- views

  private accounts(agent: Agent): TxnSource[] {
    return this.opts.sources().filter((s) => agent.merchants.includes(s.gmid)).sort((x, y) => x.merchantName.localeCompare(y.merchantName) || x.countryName.localeCompare(y.countryName));
  }

  private scope(db: AgentDb, agentId: string, applicationId: string) {
    return db.versions.filter((v) => v.agentId === agentId && v.applicationId === applicationId);
  }

  private methodState(db: AgentDb, agentId: string, s: TxnSource, p: TxnSource['products'][number], today: string): AgentMethodState {
    const vs = this.scope(db, agentId, s.applicationId).filter((v) => v.flow === p.flow && v.methodCode === p.methodCode);
    const latest = (xs: AgentFeeVersion[]) => xs.sort((a, b) => b.startDate.localeCompare(a.startDate) || b.version - a.version)[0] ?? null;
    return {
      methodCode: p.methodCode,
      methodName: p.methodName,
      flow: p.flow,
      current: latest(vs.filter((v) => inEffect(v, today))),
      scheduled: vs.filter((v) => v.status === 'scheduled').sort((a, b) => a.startDate.localeCompare(b.startDate))[0] ?? null,
      pending: vs.find((v) => v.status === 'pending_approval') ?? null,
    };
  }

  private merchantRow(db: AgentDb, agentId: string, s: TxnSource, today: string): AgentMerchantRow {
    const methods = s.products.map((p) => this.methodState(db, agentId, s, p, today));
    return {
      gmid: s.gmid, merchantName: s.merchantName, applicationId: s.applicationId, country: s.country, countryName: s.countryName, currency: s.currency, mid: s.mid,
      subMerchants: s.subMerchants.length, methods,
      missing: methods.filter((x) => !x.current && !x.scheduled && !x.pending).map((x) => `${x.methodName} (${x.flow === 'payin' ? 'Pay-in' : 'Payout'})`),
    };
  }

  private list(who: Who): AgentListResponse {
    const db = this.load();
    const today = todayIso(this.now());
    const agents = db.agents.map((x) => {
      const rows = this.accounts(x).map((s) => this.merchantRow(db, x.id, s, today));
      const methods = rows.reduce((n, r) => n + r.methods.length, 0);
      return {
        id: x.id, name: x.name, country: x.country, contact: x.contact, merchants: new Set(rows.map((r) => r.gmid)).size || x.merchants.length, accounts: rows.length,
        configured: methods - rows.reduce((n, r) => n + r.missing.length, 0), methods, pending: db.requests.filter((r) => r.agentId === x.id && r.status === 'pending').length,
      };
    });
    return { agents, pending: db.requests.filter((r) => r.status === 'pending').length, can: { edit: who.edit, decide: who.decide }, today, sampleData: true };
  }

  private detail(who: Who, agentId: string): AgentDetailResponse {
    const db = this.load();
    const agent = this.agent(db, agentId);
    const today = todayIso(this.now());
    return {
      agent,
      merchants: this.accounts(agent).map((s) => this.merchantRow(db, agent.id, s, today)),
      requests: this.requests(null).filter((r) => r.agentId === agent.id),
      can: { edit: who.edit, decide: who.decide },
      today,
      sampleData: true,
    };
  }

  private requestView(db: AgentDb, r: RequestRecord): AgentFeeRequest {
    const agent = db.agents.find((x) => x.id === r.agentId);
    const src = this.opts.sources().find((s) => s.applicationId === r.applicationId);
    const versions = db.versions.filter((v) => v.requestId === r.id);
    const first = versions[0];
    const currency = first?.currency ?? src?.currency ?? '';
    return {
      id: r.id, agentId: r.agentId, agentName: agent?.name ?? r.agentId, gmid: r.gmid, merchantName: src?.merchantName ?? r.gmid, applicationId: r.applicationId,
      country: first?.country ?? src?.country ?? '', countryName: countryName(first?.country ?? src?.country ?? ''), currency, flow: r.flow,
      startDate: first?.startDate ?? '', endDate: first?.endDate ?? null, status: r.status,
      items: versions.map((v) => ({ version: v, methodName: this.methodName(src, v.methodCode), previous: v.editOf ? this.versionText(db.versions.find((x) => x.id === v.editOf) ?? null) : 'No agent fee' })),
      createdBy: r.createdBy, createdById: r.createdById, createdAt: r.createdAt, decidedBy: r.decidedBy, decidedAt: r.decidedAt, reason: r.reason,
    };
  }

  private requests(status: string | null): AgentFeeRequest[] {
    const db = this.load();
    return db.requests
      .filter((r) => !status || r.status === status)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => this.requestView(db, r));
  }

  private history(): AgentHistoryRow[] {
    const db = this.load();
    const today = todayIso(this.now());
    const sources = this.opts.sources();
    return db.versions
      .filter((v) => (v.status === 'active' || v.status === 'expired') && v.startDate <= today && (!v.endDate || v.endDate >= v.startDate))
      .map((v) => {
        const src = sources.find((s) => s.applicationId === v.applicationId);
        return {
          id: v.id, agentId: v.agentId, agentName: db.agents.find((x) => x.id === v.agentId)?.name ?? v.agentId, gmid: v.gmid, merchantName: src?.merchantName ?? v.gmid,
          country: v.country, countryName: countryName(v.country), flow: v.flow, methodCode: v.methodCode, methodName: this.methodName(src, v.methodCode), version: v.version,
          method: v.method, summary: agentFeeSummary(v, v.currency), currency: v.currency, startDate: v.startDate, endDate: v.endDate, current: inEffect(v, today),
          status: v.status, requestId: v.requestId, approvedBy: v.approvedBy, approvedAt: v.approvedAt,
        };
      })
      .sort((x, y) => x.agentName.localeCompare(y.agentName) || x.merchantName.localeCompare(y.merchantName) || x.methodName.localeCompare(y.methodName) || y.startDate.localeCompare(x.startDate));
  }

  private auditLog(): AgentAuditEvent[] {
    return [...this.load().audit].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, 2000);
  }

  private report(q: URLSearchParams): AgentReport {
    if (!this.opts.report) fail(503, 'SERVICE_UNAVAILABLE', 'The report is not available.');
    const today = todayIso(this.now());
    const date = (s: string | null, d: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : d);
    const from = date(q.get('from'), addDays(today, -6));
    const to = date(q.get('to'), today);
    if (from > to) fail(422, 'VALIDATION_FAILED', 'The start date must be on or before the end date.');
    if (Date.parse(to) - Date.parse(from) > 92 * DAY) fail(422, 'VALIDATION_FAILED', 'Choose up to 3 months at a time.');
    const flow = q.get('flow');
    return this.opts.report!({ agentId: q.get('agent') || null, gmid: q.get('merchant') || null, country: q.get('country') || null, flow: flow === 'payin' || flow === 'payout' ? flow : null, from, to, feeOnly: q.get('feeOnly') === '1' });
  }

  // ------------------------------------------------------------- maker: submit

  /**
   * Customer Support submits agent fees for one merchant account and flow: one or more payment
   * methods, all from the same future date. Every enabled method of that flow must end up with an
   * agent fee (approved, scheduled or in this or another pending request).
   */
  private submit(who: Who, agentId: string, body: any): AgentFeeRequest {
    if (!who.edit) fail(403, 'ROLE_NOT_PERMITTED', 'Only Customer Support can submit agent fees. FinOps approves them.');
    const db = this.load();
    const agent = this.agent(db, agentId);
    const gmid = String(body?.gmid ?? '');
    if (!agent.merchants.includes(gmid)) fail(422, 'VALIDATION_FAILED', `This merchant isn't listed under ${agent.name}.`);
    const src = this.opts.sources().find((s) => s.gmid === gmid && s.applicationId === body?.applicationId) ?? fail(422, 'VALIDATION_FAILED', 'Choose the merchant account (country).');
    const flow: AgentFlow = body?.flow === 'payout' ? 'payout' : body?.flow === 'payin' ? 'payin' : fail(422, 'VALIDATION_FAILED', 'Choose Pay-in or Payout.');
    const today = todayIso(this.now());
    const startDate = String(body?.startDate ?? '').slice(0, 10);
    const endDate = body?.endDate ? String(body.endDate).slice(0, 10) : null;
    const issues: { field: string; message: string }[] = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) issues.push({ field: 'startDate', message: 'Choose the effective date.' });
    else if (startDate <= today) issues.push({ field: 'startDate', message: 'Agent fees take effect from tomorrow at the earliest.' });
    if (endDate && (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate)) issues.push({ field: 'endDate', message: 'The end date must be on or after the effective date.' });
    const raw: any[] = Array.isArray(body?.items) ? body.items : [];
    if (!raw.length) issues.push({ field: 'items', message: 'Choose at least one payment method.' });
    const methods = src.products.filter((p) => p.flow === flow);
    const scope = this.scope(db, agent.id, src.applicationId);
    const items: { draft: AgentFeeDraft; editOf: AgentFeeVersion | null; methodName: string }[] = [];
    for (const it of raw) {
      const draft = readDraft(it?.draft);
      const p = methods.find((x) => x.methodCode === draft.methodCode);
      if (!p) {
        issues.push({ field: `methods.${draft.methodCode}`, message: `${draft.methodCode || 'A payment method'} isn't enabled for ${src.merchantName} (${flow === 'payin' ? 'Pay-in' : 'Payout'}, ${src.countryName}).` });
        continue;
      }
      if (items.some((x) => x.draft.methodCode === draft.methodCode)) {
        issues.push({ field: `methods.${draft.methodCode}`, message: `${p.methodName} is listed twice.` });
        continue;
      }
      issues.push(...validateAgentFee(draft, p.methodName));
      const same = scope.filter((v) => v.flow === flow && v.methodCode === p.methodCode);
      if (same.some((v) => v.status === 'pending_approval')) issues.push({ field: `methods.${p.methodCode}`, message: `${p.methodName} already has an agent fee waiting for FinOps. Wait for that decision or withdraw it first.` });
      const editOf = typeof it?.editOf === 'string' && it.editOf ? (same.find((v) => v.id === it.editOf) ?? null) : null;
      if (it?.editOf && (!editOf || (editOf.status !== 'active' && editOf.status !== 'scheduled'))) issues.push({ field: `methods.${p.methodCode}`, message: `${p.methodName}: only an approved agent fee can be changed.` });
      const conflict = classifyPeriod({ flow, methodCode: p.methodCode, subMerchantId: null, vaBanks: [], startDate, endDate }, same, editOf?.id);
      if (conflict.kind === 'overlap') issues.push({ field: `methods.${p.methodCode}`, message: `${p.methodName}: this period overlaps v${conflict.existing.version} (${fmtDay(conflict.existing.startDate)}${conflict.existing.endDate ? ` to ${fmtDay(conflict.existing.endDate)}` : ' onwards'}). Choose dates that don't overlap.` });
      items.push({ draft, editOf, methodName: p.methodName });
    }
    // US-02: every enabled method of the flow needs an agent fee.
    const missing = methods.filter((p) => !items.some((x) => x.draft.methodCode === p.methodCode) && !scope.some((v) => v.flow === flow && v.methodCode === p.methodCode && ['active', 'scheduled', 'pending_approval'].includes(v.status)));
    if (missing.length) issues.push({ field: 'items', message: `Agent fees are missing for ${missing.map((p) => p.methodName).join(', ')}. Every enabled ${flow === 'payin' ? 'Pay-in' : 'Payout'} method needs one; add ${missing.length === 1 ? 'it' : 'them'} to this submission.` });
    if (issues.length) fail(422, 'VALIDATION_FAILED', [...new Set(issues.map((i) => i.message))].join(' '), issues);

    const now = this.now();
    const req: RequestRecord = { id: this.nextId(db, 'AFR'), agentId: agent.id, gmid, applicationId: src.applicationId, flow, status: 'pending', createdBy: who.label, createdById: who.userId, createdAt: now, decidedBy: null, decidedAt: null, reason: null };
    db.requests.push(req);
    for (const it of items) {
      const v: AgentFeeVersion = {
        ...it.draft,
        id: this.nextId(db, 'AFV'), requestId: req.id, agentId: agent.id, gmid, applicationId: src.applicationId, country: src.country, currency: src.currency, flow,
        subMerchantId: null, vaBanks: [], startDate, endDate,
        version: Math.max(0, ...scope.filter((x) => x.flow === flow && x.methodCode === it.draft.methodCode).map((x) => x.version)) + 1,
        status: 'pending_approval', editOf: it.editOf?.id ?? null, createdBy: who.label, createdById: who.userId, createdAt: now,
        approvedBy: null, approvedAt: null, approvalComment: null, rejectedBy: null, rejectedAt: null, rejectionReason: null, cancelledBy: null, cancelledAt: null,
      };
      db.versions.push(v);
      this.audit(db, who, 'submitted', v, this.currentText(db, v), this.versionText(v), null, it.methodName);
    }
    this.save(db);
    return this.requestView(db, req);
  }

  // ------------------------------------------------------------- checker: decide

  private checkDecision(who: Who, requestId: string, body: any) {
    if (!who.decide) fail(403, 'ROLE_NOT_PERMITTED', 'Only FinOps can approve or reject agent fees.');
    const db = this.load();
    const r = db.requests.find((x) => x.id === requestId) ?? fail(404, 'NOT_FOUND', 'Request not found.');
    if (r.status !== 'pending') fail(409, 'INVALID_TRANSITION', 'This request has already been decided.');
    if (r.createdById === who.userId) fail(403, 'ROLE_NOT_PERMITTED', 'You submitted this request, so someone else must decide it.');
    if (body?.decision !== 'approve' && body?.decision !== 'reject') fail(400, 'VALIDATION_FAILED', 'Choose approve or reject.');
    if (body.decision === 'reject' && String(body?.reason ?? '').trim().length < 5) fail(422, 'VALIDATION_FAILED', 'Give the reason for rejecting (at least 5 characters).', [{ field: 'reason', message: 'Give the reason for rejecting (at least 5 characters).' }]);
    if (body.decision === 'approve') {
      const today = todayIso(this.now());
      const late = db.versions.find((v) => v.requestId === r.id && v.startDate <= today);
      if (late) fail(409, 'INVALID_TRANSITION', `Its effective date (${fmtDay(late.startDate)}) is no longer in the future. Reject it and ask Customer Support for a new one.`);
    }
  }

  private decide(who: Who, requestId: string, body: any): AgentFeeRequest {
    this.checkDecision(who, requestId, body);
    const db = this.load();
    const r = db.requests.find((x) => x.id === requestId)!;
    const now = this.now();
    const today = todayIso(now);
    const comment = String(body?.reason ?? '').trim().slice(0, 1000);
    const versions = db.versions.filter((v) => v.requestId === r.id);
    const src = this.opts.sources().find((s) => s.applicationId === r.applicationId);
    if (body.decision === 'approve') {
      for (const v of versions) {
        const same = this.scope(db, r.agentId, r.applicationId).filter((x) => x.flow === v.flow && x.methodCode === v.methodCode && x.id !== v.id);
        const conflict = classifyPeriod(v, same, v.editOf);
        if (conflict.kind === 'overlap') fail(409, 'PRICING_OVERLAP', `${this.methodName(src, v.methodCode)} now overlaps v${conflict.existing.version}. Reject it and ask for a new one.`);
      }
      for (const v of versions) {
        const previous = this.currentText(db, v);
        activateVersion(v, this.scope(db, r.agentId, r.applicationId).filter((x) => x.flow === v.flow && x.methodCode === v.methodCode), today);
        Object.assign(v, { approvedBy: who.label, approvedAt: now, approvalComment: comment || null });
        this.audit(db, who, 'approved', v, previous, this.versionText(v), comment || null, this.methodName(src, v.methodCode));
      }
      Object.assign(r, { status: 'approved', decidedBy: who.label, decidedAt: now, reason: comment || null });
    } else {
      for (const v of versions) {
        Object.assign(v, { status: 'rejected', rejectedBy: who.label, rejectedAt: now, rejectionReason: comment });
        this.audit(db, who, 'rejected', v, this.versionText(v), 'Rejected', comment, this.methodName(src, v.methodCode));
      }
      Object.assign(r, { status: 'rejected', decidedBy: who.label, decidedAt: now, reason: comment });
    }
    this.save(db);
    return this.requestView(db, r);
  }

  /** Customer Support withdraws a request still waiting for FinOps. */
  private cancel(who: Who, requestId: string): AgentFeeRequest {
    if (!who.edit) fail(403, 'ROLE_NOT_PERMITTED', 'Only Customer Support can withdraw agent fee requests.');
    const db = this.load();
    const r = db.requests.find((x) => x.id === requestId) ?? fail(404, 'NOT_FOUND', 'Request not found.');
    if (r.status !== 'pending') fail(409, 'INVALID_TRANSITION', 'Only requests waiting for FinOps can be withdrawn.');
    const now = this.now();
    const src = this.opts.sources().find((s) => s.applicationId === r.applicationId);
    for (const v of db.versions.filter((x) => x.requestId === r.id)) {
      Object.assign(v, { status: 'cancelled', cancelledBy: who.label, cancelledAt: now });
      this.audit(db, who, 'withdrawn', v, this.versionText(v), 'Withdrawn', null, this.methodName(src, v.methodCode));
    }
    Object.assign(r, { status: 'withdrawn', decidedBy: who.label, decidedAt: now });
    this.save(db);
    return this.requestView(db, r);
  }

  // ------------------------------------------------------------- helpers

  private agent(db: AgentDb, id: string): Agent {
    return db.agents.find((x) => x.id === id) ?? fail(404, 'NOT_FOUND', 'Agent not found.');
  }

  private methodName(src: TxnSource | undefined, code: string) {
    return src?.products.find((p) => p.methodCode === code)?.methodName ?? code;
  }

  private versionText(v: AgentFeeVersion | null): string {
    if (!v) return 'No agent fee';
    const extra = v.method === 'txn_value' && (v.agentToMerchant || v.mobiToAgent) ? ` (record only: Agent-to-Merchant ${rateText(v.agentToMerchant, v.currency)}, Mobi-to-Agent ${rateText(v.mobiToAgent, v.currency)})` : '';
    return `${agentFeeSummary(v, v.currency)}${extra} · ${fmtDay(v.startDate)}${v.endDate ? ` to ${fmtDay(v.endDate)}` : ' onwards'} · v${v.version}`;
  }

  /** The agent fee in effect today for the version's scope (audit "Previous"). */
  private currentText(db: AgentDb, v: AgentFeeVersion): string {
    const today = todayIso(this.now());
    const cur = this.scope(db, v.agentId, v.applicationId).filter((x) => x.id !== v.id && x.flow === v.flow && x.methodCode === v.methodCode && inEffect(x, today));
    return this.versionText(cur.sort((a, b) => b.startDate.localeCompare(a.startDate))[0] ?? null);
  }

  private audit(db: AgentDb, who: Who, action: AgentAuditAction, v: AgentFeeVersion, previous: string, next: string, reason: string | null, methodName: string) {
    const agent = db.agents.find((x) => x.id === v.agentId);
    const src = this.opts.sources().find((s) => s.applicationId === v.applicationId);
    db.audit.push({
      id: this.nextId(db, 'AAU'), at: this.now(), user: who.label, role: who.role, action, agentId: v.agentId, agentName: agent?.name ?? v.agentId, gmid: v.gmid,
      merchantName: src?.merchantName ?? v.gmid, country: v.country, flow: v.flow, methodCode: v.methodCode, methodName, version: v.version, versionId: v.id,
      requestId: v.requestId, previous, next, status: v.status, reason,
    });
  }

  private nextId(db: AgentDb, prefix: string) {
    db.seq += 1;
    return `${prefix}-${String(db.seq).padStart(5, '0')}`;
  }

  private load(): AgentDb {
    const raw = this.opts.storage.getItem(KEY);
    if (raw) {
      try {
        const db = JSON.parse(raw) as AgentDb;
        if (db.version === DB_VERSION) {
          // Approved future agent fees start, and ended ones expire, as days pass.
          if (runStatusJob(db.versions, todayIso(this.now()))) this.save(db);
          return db;
        }
      } catch {
        // fall through to a fresh seed
      }
    }
    const db = seed(this.opts.sources(), this.now());
    this.save(db);
    return db;
  }

  private save(db: AgentDb) {
    this.opts.storage.setItem(KEY, JSON.stringify(db));
  }
}

function rateText(r: RateFee | null, currency: string) {
  if (!r) return '—';
  return [r.ratePct ? `${r.ratePct}%` : null, r.fixedFee ? `${currency} ${r.fixedFee}` : null].filter(Boolean).join(' + ') || '0';
}

const num = (x: unknown) => (x === null || x === undefined || x === '' ? null : Number(x));
function readRate(r: any): RateFee | null {
  if (!r || (num(r.ratePct) === null && num(r.fixedFee) === null)) return null;
  return { ratePct: num(r.ratePct), fixedFee: num(r.fixedFee) };
}

function readDraft(raw: any): AgentFeeDraft {
  const method = raw?.method === 'txn_value' ? 'txn_value' : raw?.method === 'mdr_based' ? 'mdr_based' : (null as never);
  return {
    methodCode: String(raw?.methodCode ?? '').slice(0, 40),
    method,
    commissionPct: method === 'mdr_based' ? num(raw?.commissionPct) : null,
    agentToMobi: method === 'txn_value' ? readRate(raw?.agentToMobi) : null,
    agentToMerchant: method === 'txn_value' ? readRate(raw?.agentToMerchant) : null,
    mobiToAgent: method === 'txn_value' ? readRate(raw?.mobiToAgent) : null,
  };
}

// ------------------------------------------------------------------ seed

const CS = 'Farah Iskandar (Customer Support)';
const FINOPS = 'Nurul Huda (FinOps)';

/**
 * Sample agents. Names identify demo records only. Each takes one live merchant (an agent with none
 * shows the empty state); one account gets approved agent fees and a request waiting for FinOps,
 * another has only some methods set so the missing-fee warning shows.
 */
function seed(sources: TxnSource[], now: number): AgentDb {
  const db: AgentDb = { version: DB_VERSION, seq: 0, agents: [], versions: [], requests: [], audit: [] };
  const id = (p: string) => `${p}-${String(++db.seq).padStart(5, '0')}`;
  const defs = [
    { name: 'Nusantara Growth Partners', country: 'ID', contact: 'deals@nusantara-growth.example' },
    { name: 'Klang Valley Advisory', country: 'MY', contact: 'hello@kv-advisory.example' },
    { name: 'Mekong Bridge Consulting', country: 'VN', contact: 'team@mekongbridge.example' },
  ];
  const taken = new Set<string>();
  for (const d of defs) {
    // One merchant each, preferring one with an account in the agent's country (the demo has few live merchants).
    const free = [...new Set(sources.filter((s) => !taken.has(s.gmid)).map((s) => s.gmid))].sort();
    const gmids = [free.find((g) => sources.some((s) => s.gmid === g && s.country === d.country)) ?? free[0]].filter((g): g is string => !!g);
    gmids.forEach((g) => taken.add(g));
    db.agents.push({ id: `AGT-${d.country}-${String(db.agents.length + 1).padStart(3, '0')}`, name: d.name, country: d.country, contact: d.contact, merchants: gmids, sample: true });
  }
  const today = todayIso(now);
  const started = addDays(today, -45);
  const version = (agent: Agent, s: TxnSource, p: TxnSource['products'][number], draft: Omit<AgentFeeDraft, 'methodCode'>, reqId: string, over: Partial<AgentFeeVersion>): AgentFeeVersion => ({
    ...draft, methodCode: p.methodCode, id: id('AFV'), requestId: reqId, agentId: agent.id, gmid: s.gmid, applicationId: s.applicationId, country: s.country, currency: s.currency,
    flow: p.flow, subMerchantId: null, vaBanks: [], startDate: started, endDate: null, version: 1, status: 'active', editOf: null, createdBy: CS, createdById: 'U-21',
    createdAt: now - 50 * DAY, approvedBy: FINOPS, approvedAt: now - 48 * DAY, approvalComment: null, rejectedBy: null, rejectedAt: null, rejectionReason: null,
    cancelledBy: null, cancelledAt: null, ...over,
  });
  const event = (v: AgentFeeVersion, agent: Agent, s: TxnSource, action: AgentAuditAction, at: number, user: string, role: string, previous: string, next: string) =>
    db.audit.push({ id: id('AAU'), at, user, role, action, agentId: agent.id, agentName: agent.name, gmid: s.gmid, merchantName: s.merchantName, country: s.country, flow: v.flow, methodCode: v.methodCode, methodName: s.products.find((p) => p.methodCode === v.methodCode)?.methodName ?? v.methodCode, version: v.version, versionId: v.id, requestId: v.requestId, previous, next, status: action === 'submitted' ? 'pending_approval' : v.status, reason: null });
  const text = (v: AgentFeeVersion) => `${agentFeeSummary(v, v.currency)} · ${fmtDay(v.startDate)} onwards · v${v.version}`;
  const approved = (agent: Agent, s: TxnSource, flow: AgentFlow, draft: (p: TxnSource['products'][number], i: number) => Omit<AgentFeeDraft, 'methodCode'>, only?: number) => {
    const ps = s.products.filter((p) => p.flow === flow).slice(0, only);
    if (!ps.length) return;
    const req: RequestRecord = { id: id('AFR'), agentId: agent.id, gmid: s.gmid, applicationId: s.applicationId, flow, status: 'approved', createdBy: CS, createdById: 'U-21', createdAt: now - 50 * DAY, decidedBy: FINOPS, decidedAt: now - 48 * DAY, reason: null };
    db.requests.push(req);
    ps.forEach((p, i) => {
      const v = version(agent, s, p, draft(p, i), req.id, {});
      db.versions.push(v);
      event(v, agent, s, 'submitted', v.createdAt, CS, 'Customer Support', 'No agent fee', text(v));
      event(v, agent, s, 'approved', v.approvedAt!, FINOPS, 'FinOps', 'No agent fee', text(v));
    });
  };
  // The agent's merchant accounts, those in the agent's own country first.
  const accountsOf = (agent: Agent) => sources.filter((s) => agent.merchants.includes(s.gmid)).sort((a, b) => Number(b.country === agent.country) - Number(a.country === agent.country) || a.applicationId.localeCompare(b.applicationId));
  const [first, second] = db.agents;
  const a1 = accountsOf(first)[0];
  if (a1) {
    approved(first, a1, 'payin', () => ({ method: 'mdr_based', commissionPct: 15, agentToMobi: null, agentToMerchant: null, mobiToAgent: null }));
    // A payout request waiting for FinOps.
    const ps = a1.products.filter((p) => p.flow === 'payout');
    if (ps.length) {
      const req: RequestRecord = { id: id('AFR'), agentId: first.id, gmid: a1.gmid, applicationId: a1.applicationId, flow: 'payout', status: 'pending', createdBy: CS, createdById: 'U-21', createdAt: now - 4 * 3600_000, decidedBy: null, decidedAt: null, reason: null };
      db.requests.push(req);
      for (const p of ps) {
        const v = version(first, a1, p, { method: 'txn_value', commissionPct: null, agentToMobi: { ratePct: 0.1, fixedFee: a1.currency === 'IDR' ? 500 : 0.5 }, agentToMerchant: { ratePct: 0.8, fixedFee: null }, mobiToAgent: null }, req.id, { status: 'pending_approval', startDate: addDays(today, 3), createdAt: req.createdAt, approvedBy: null, approvedAt: null });
        db.versions.push(v);
        event(v, first, a1, 'submitted', v.createdAt, CS, 'Customer Support', 'No agent fee', text(v));
      }
    }
  }
  const a2 = second ? accountsOf(second)[0] : undefined;
  if (second && a2) {
    // Only the first pay-in method is set: the others show as missing.
    approved(second, a2, 'payin', () => ({ method: 'txn_value', commissionPct: null, agentToMobi: { ratePct: 0.2, fixedFee: 0.3 }, agentToMerchant: null, mobiToAgent: null }), 1);
  }
  return db;
}
