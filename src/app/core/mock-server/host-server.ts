import {
  AuthMethod,
  AVAILABILITY_LABEL,
  AvailabilityStatus,
  checklistOf,
  CostVersion,
  enableBlockers,
  methodCategory,
  MethodCost,
  PAYMENT_CATEGORIES,
  SECRET_LABEL,
  SecretKind,
  Host,
  HOST_ADAPTERS,
  HOST_CODE_RE,
  HOST_TYPES,
  HostActivity,
  HostAuthConfig,
  HostCapability,
  HostCapabilityView,
  HostDetailResponse,
  HostEnvironment,
  HostFieldError,
  HostStatus,
  HostIntegration,
  HostIntegrationView,
  HostListResponse,
  HostType,
  HostView,
  hostCountries,
  hostMethods,
  integrationMissing,
  methodName,
  PAYMENT_FLOW_LABEL,
  registrationCountries,
  statusOf,
} from '../hosts/hosts';
import {
  cashbackSummary,
  CASHBACK_TYPE_LABEL,
  CashbackDraft,
  costSummary,
  HostApprovalItem,
  HostAuditAction,
  HostAuditEvent,
  HostAuditItem,
  HostCashback,
  HostHistoryRow,
  HostPricingOverview,
  TierBasis,
  validateCashback,
  validateHostTiers,
} from '../hosts/host-pricing';
import { countryName, ONBOARDING_COUNTRIES } from '../merchants/onboarding-config';
import { activateVersion, addDays, classifyPeriod, fmtDay, inEffect, PricingStatus, runStatusJob, techniqueLabel, todayIso, validatePrimary } from '../merchants/products';
import { readDraft, usdFeeOf } from './product-pricing';
import type { ErrorHostSnapshot } from './error-server';

/**
 * Host Management, simulated backend. Hosts, capabilities, integrations and activity are stored
 * apart (own localStorage key), linked by host ID. Every internal team can view; only Tech Ops (or
 * the prototype admin acting as Tech Ops) can change anything. Enable, disable and maintenance
 * need a current authenticator code.
 *
 * No credentials or secrets are received or stored, and no connection or health data exists.
 */

const KEY = 'mobi.gp.hostdb';
/**
 * 4: Pricing Engine PRD v1.0: cashback, host pricing audit log, turn-off versions, tier basis.
 * 3: Partner Management: contacts, write-only secrets (last 4 only), host pricing versions.
 * 2: one status, setup checklist; partners, credential references, validation and health removed.
 */
const DB_VERSION = 4;

interface HostDb {
  version: number;
  seq: { host: Record<string, number>; any: number };
  hosts: Host[];
  capabilities: HostCapability[];
  integrations: HostIntegration[];
  activity: HostActivity[];
  /** Host pricing (what hosts charge Mobi), versioned like merchant pricing. */
  costVersions: CostVersion[];
  /** Cashback hosts give Mobi, versioned and approved separately from host pricing. */
  cashbacks: HostCashback[];
  /** Host pricing and cashback audit trail (append-only). */
  audit: HostAuditEvent[];
}

export interface HostCaller {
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

export interface HostServerOptions {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  auth: {
    authenticate(token: string | null, portal?: 'internal' | 'merchant'): Promise<{ ok: true; caller: HostCaller } | { ok: false; response: Reply }>;
    stepUp?(token: string | null, code: unknown): Promise<void>;
    /** The approver's own current authenticator code (FinOps decisions). */
    verifyCode?(token: string | null, code: unknown): Promise<void>;
  };
  now?: () => number;
}

class HostError {
  constructor(
    readonly status: number,
    readonly body: { code: string; message?: string; errors?: HostFieldError[] },
  ) {}
}
const fail = (status: number, code: string, message?: string, errors?: HostFieldError[]): never => {
  throw new HostError(status, { code, ...(message ? { message } : {}), ...(errors ? { errors } : {}) });
};

interface Who {
  name: string;
  userId: string;
  /** Tech Ops or Customer Support: host setup, credentials, availability, status. */
  manage: boolean;
  /** Customer Support submits host pricing and cashback (the maker). */
  pricing: boolean;
  /** FinOps decides host pricing and cashback (never the person who submitted it). */
  finops: boolean;
  /** Audit role name. */
  role: string;
  label: string;
}

/** Read-only host data for transactions, routing and the error taxonomy (approved pricing only). */
export interface HostSnapshot extends ErrorHostSnapshot {
  hosts: { id: string; name: string; hostCode: string; status: HostStatus }[];
  capabilities: Pick<HostCapability, 'hostId' | 'countryCode' | 'paymentMethodCode' | 'paymentFlow' | 'availabilityStatus'>[];
  costVersions: CostVersion[];
  cashbacks: HostCashback[];
}

const AUTH_KEYS: (keyof HostAuthConfig)[] = ['keyHeader', 'signature', 'tokenUrl', 'clientId', 'scope', 'description'];

export class HostServer {
  private readonly now: () => number;

  constructor(private readonly opts: HostServerOptions) {
    this.now = opts.now ?? Date.now;
  }

  static handles(path: string) {
    return /^\/api\/hosts(\/|\?|$)/.test(path);
  }

  async handle(method: string, path: string, body: any, token: string | null, roleHeader: string | null): Promise<Reply> {
    const auth = await this.opts.auth.authenticate(token, 'internal');
    if (!auth.ok) return auth.response;
    try {
      const who = this.who(auth.caller, roleHeader);
      const [rawPath, rawQuery] = path.split('?');
      const q = new URLSearchParams(rawQuery ?? '');
      const [, , id, sub, subId] = rawPath.split('/').filter(Boolean);
      const m = method.toUpperCase();
      if (m === 'GET' && !id) return ok(this.list(who));
      if (m === 'GET' && id === 'pricing' && !sub) return ok(this.pricingOverview(who));
      if (m === 'GET' && id === 'pricing' && sub === 'history') return ok(this.history());
      if (m === 'GET' && id === 'pricing' && sub === 'audit') return ok(this.auditLog());
      if (m === 'GET' && id === 'activity' && !sub) return ok(this.allActivity(q));
      if (m === 'POST' && !id) return ok(this.save(who, null, body), 201);
      if (m === 'GET' && id && !sub) return ok(this.detail(who, id));
      if (m === 'PUT' && id && !sub) return ok(this.save(who, id, body));
      if (m === 'POST' && id && sub === 'capabilities' && !subId) return ok(this.addCapability(who, id, body), 201);
      if (m === 'PUT' && id && sub === 'capabilities' && subId) return ok(this.updateCapability(who, id, subId, body));
      if (m === 'POST' && id && sub === 'secrets') {
        this.requireManage(who);
        const kind = this.checkSecret(id, body);
        const denied = await this.stepUp(token, body?.code);
        if (denied) return denied;
        return ok(this.setSecret(who, id, kind, String(body.value)));
      }
      if (m === 'POST' && id && sub === 'cost-pricing' && !subId) return ok(this.setCost(who, id, body), 201);
      if (m === 'POST' && id && (sub === 'cost-pricing' || sub === 'cashbacks') && subId && rawPath.endsWith('/decision')) {
        // Same order as merchant pricing: checks, then the approver's own current code, then the decision.
        const item: HostAuditItem = sub === 'cashbacks' ? 'cashback' : 'pricing';
        this.checkDecision(who, id, item, subId, body);
        const denied = await this.verifyCode(token, body?.code);
        if (denied) return denied;
        return ok(item === 'cashback' ? this.decideCashback(who, id, subId, body) : this.decideCost(who, id, subId, body));
      }
      if (m === 'POST' && id && sub === 'cost-pricing' && subId && rawPath.endsWith('/cancel')) return ok(this.cancelCost(who, id, subId));
      if (m === 'POST' && id && sub === 'cashbacks' && !subId) return ok(this.setCashback(who, id, body), 201);
      if (m === 'POST' && id && sub === 'cashbacks' && subId && rawPath.endsWith('/cancel')) return ok(this.cancelCashback(who, id, subId));
      if (m === 'POST' && id && sub === 'status') {
        this.requireManage(who);
        this.checkStatusChange(id, body);
        const denied = await this.stepUp(token, body?.code);
        if (denied) return denied;
        return ok(this.changeStatus(who, id, body));
      }
      return fail(404, 'NOT_FOUND');
    } catch (e) {
      if (e instanceof HostError) return { status: e.status, body: e.body };
      throw e;
    }
  }

  /** Host pricing and cashback changes for the shared Approvals inbox (server-side use only). */
  costApprovals(): HostApprovalItem[] {
    const db = this.load();
    const name = (id: string) => db.hosts.find((h) => h.id === id)?.name ?? id;
    const state = (st: PricingStatus): HostApprovalItem['status'] => (st === 'pending_approval' ? 'pending' : st === 'rejected' ? 'rejected' : 'approved');
    const decided = ['pending_approval', 'active', 'scheduled', 'expired', 'rejected'];
    const costs = db.costVersions
      .filter((v) => v.source === 'change' && decided.includes(v.status))
      .map((v) => ({
        item: 'pricing' as const, id: v.id, hostId: v.hostId, hostName: name(v.hostId), country: v.country, methodCode: v.methodCode,
        summary: `${methodName(v.country, v.methodCode)}: ${costSummary(v)} from ${fmtDay(v.startDate)}`, requestedBy: v.createdBy, requestedRole: v.createdRole, requestedAt: v.createdAt,
        status: state(v.status), decidedAt: v.approvedAt ?? v.rejectedAt ?? null,
      }));
    const cashbacks = db.cashbacks
      .filter((c) => decided.includes(c.status))
      .map((c) => ({
        item: 'cashback' as const, id: c.id, hostId: c.hostId, hostName: name(c.hostId), country: c.country, methodCode: c.methodCode,
        summary: `${methodName(c.country, c.methodCode)} cashback: ${cashbackSummary(c)} from ${fmtDay(c.startDate)}`, requestedBy: c.createdBy, requestedRole: c.createdRole, requestedAt: c.createdAt,
        status: state(c.status), decidedAt: c.approvedAt ?? c.rejectedAt ?? null,
      }));
    return [...costs, ...cashbacks];
  }

  /** Read-only data for transactions and the error taxonomy. Only approved pricing and cashback. */
  snapshot(): HostSnapshot {
    const db = this.load();
    const live = (st: PricingStatus) => st === 'active' || st === 'scheduled' || st === 'expired';
    return {
      hosts: db.hosts.map((h) => ({ id: h.id, name: h.name, hostCode: h.hostCode, status: statusOf(h) })),
      capabilities: db.capabilities.map(({ hostId, countryCode, paymentMethodCode, paymentFlow, availabilityStatus }) => ({ hostId, countryCode, paymentMethodCode, paymentFlow, availabilityStatus })),
      costVersions: db.costVersions.filter((v) => live(v.status)),
      cashbacks: db.cashbacks.filter((c) => live(c.status)),
    };
  }

  /** Prototype/QA: restores the sample hosts. */
  resetAll() {
    this.opts.storage.removeItem(KEY);
  }

  // ------------------------------------------------------------- access

  private who(caller: HostCaller, roleHeader: string | null): Who {
    if (caller.merchantId) fail(403, 'ROLE_NOT_PERMITTED', 'Merchant users have no access to Hosts.');
    const team = caller.team ?? null;
    const techOps = team === 'techops' || (team === 'admin' && roleHeader === 'techops');
    const cs = team === 'cs' || team === 'sales' || (team === 'admin' && (roleHeader === 'cs' || roleHeader === 'sales'));
    const finops = team === 'finops' || (team === 'admin' && roleHeader === 'finops');
    const role = techOps ? 'Tech Ops' : cs ? 'Customer Support' : finops ? 'FinOps' : (TEAM_LABEL[team ?? ''] ?? 'Mobi');
    const writable = !caller.readOnly;
    return { name: caller.name, userId: caller.userId, manage: (techOps || cs) && writable, pricing: cs && writable, finops: finops && writable, role, label: `${caller.name} (${role})` };
  }

  private requireManage(who: Who) {
    if (!who.manage) fail(403, 'ROLE_NOT_PERMITTED', 'Only Tech Ops or Customer Support can change hosts.');
  }

  private requirePricing(who: Who) {
    if (!who.pricing) fail(403, 'ROLE_NOT_PERMITTED', 'Only Customer Support can submit host pricing and cashback. FinOps approves them.');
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

  private async stepUp(token: string | null, code: unknown): Promise<Reply | null> {
    if (!this.opts.auth.stepUp) return fail(503, 'SERVICE_UNAVAILABLE', 'Re-authentication is not available.');
    try {
      await this.opts.auth.stepUp(token, code);
      return null;
    } catch (e: any) {
      if (e && typeof e.status === 'number' && e.body) return { status: e.status, body: e.body };
      throw e;
    }
  }

  // ------------------------------------------------------------- reads

  private list(who: Who): HostListResponse {
    const db = this.load();
    const hosts = db.hosts.map((h) => this.view(db, h)).sort((a, b) => a.name.localeCompare(b.name));
    const count = (st: HostView['status']) => hosts.filter((h) => h.status === st).length;
    return {
      hosts,
      summary: {
        total: hosts.length, active: count('active'), disabled: count('disabled'), maintenance: count('maintenance'), draft: count('draft'),
        costMissing: hosts.filter((h) => h.cost.priced < h.cost.total).length, costPending: hosts.filter((h) => h.cost.pending > 0).length,
      },
      can: { manage: who.manage },
      sampleData: true,
    };
  }

  private detail(who: Who, id: string): HostDetailResponse {
    const db = this.load();
    const host = this.find(db, id);
    const view = this.view(db, host);
    const integration = db.integrations.find((i) => i.hostId === host.id) ?? null;
    const caps = db.capabilities.filter((c) => c.hostId === host.id);
    return {
      host: view,
      capabilities: caps.map(capView),
      integration: integration ? { ...integration, missing: integrationMissing(integration) } : null,
      activity: db.activity.filter((a) => a.hostId === host.id).sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id)),
      enableBlockers: enableBlockers(view.checklist),
      costVersions: db.costVersions.filter((v) => v.hostId === host.id).sort((a, b) => b.createdAt - a.createdAt),
      cashbacks: db.cashbacks.filter((c) => c.hostId === host.id).sort((a, b) => b.createdAt - a.createdAt),
      methodCosts: caps.map((c) => this.methodCost(db, host.id, c.countryCode, c.paymentMethodCode)),
      can: { manage: who.manage, editPricing: who.pricing, decidePricing: who.finops },
      today: todayIso(this.now()),
      sampleData: true,
    };
  }

  private allActivity(q: URLSearchParams): HostActivity[] {
    const host = q.get('host');
    return this.load()
      .activity.filter((a) => !host || a.hostId === host)
      .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
      .slice(0, 500);
  }

  private view(db: HostDb, h: Host): HostView {
    const caps = db.capabilities.filter((c) => c.hostId === h.id);
    const integration = db.integrations.find((i) => i.hostId === h.id) ?? null;
    const active = caps.filter((c) => c.availabilityStatus !== 'disabled');
    const costs = active.map((c) => this.methodCost(db, h.id, c.countryCode, c.paymentMethodCode));
    return {
      ...h,
      status: statusOf(h),
      markets: [...new Set(caps.map((c) => countryName(c.countryCode)))],
      paymentMethods: [...new Set(active.map((c) => methodName(c.countryCode, c.paymentMethodCode) + (c.paymentFlow === 'payout' ? ' (Payout)' : '')))],
      categories: PAYMENT_CATEGORIES.map((category) => ({ category, count: caps.filter((c) => methodCategory(c.countryCode, c.paymentMethodCode) === category).length })).filter((x) => x.count),
      checklist: checklistOf(h, caps, integration, (country, method) => this.priced(db, h.id, country, method)),
      cost: { priced: costs.filter((c) => c.current || c.scheduled).length, total: costs.length, pending: costs.filter((c) => c.pending).length },
    };
  }

  // ------------------------------------------------------------- create / edit (the four steps)

  private save(who: Who, id: string | null, body: any): HostDetailResponse {
    this.requireManage(who);
    const db = this.load();
    const existing = id ? this.find(db, id) : null;
    const draft = body?.draft === true;
    const errors: HostFieldError[] = [];
    const basic = this.readBasic(db, body?.basic ?? {}, existing, draft, errors);
    const caps = this.readCapabilities(body?.capabilities, draft, errors);
    const integ = this.readIntegration(body?.integration, errors);
    if (errors.length) fail(422, 'VALIDATION_FAILED', `${errors.length} item${errors.length === 1 ? '' : 's'} must be fixed.`, errors);
    if (existing && existing.operationalState !== 'disabled' && !existing.draft) {
      // An active (or maintenance) host must stay ready to enable; disable it first to take it apart.
      const prospective = checklistOf({ ...existing, ...basic, draft }, caps, integ ? ({ ...integ } as HostIntegration) : (db.integrations.find((i) => i.hostId === existing.id) ?? null));
      const open = enableBlockers(prospective.filter((x) => x.id !== 'pricing'));
      if (draft || open.length) fail(409, 'INVALID_TRANSITION', `${existing.name} is ${existing.operationalState === 'active' ? 'Active' : 'under maintenance'}, so it must stay ready: ${draft ? 'it cannot go back to draft.' : open.join(' ')} Disable it first to make this change.`);
    }
    const now = this.now();

    let host: Host;
    if (!existing) {
      const country = basic.registrationCountry || 'XX';
      db.seq.host[country] = (db.seq.host[country] ?? 0) + 1;
      host = {
        id: `PTR-${country}-${String(db.seq.host[country]).padStart(3, '0')}`,
        ...basic,
        secrets: {},
        draft,
        // A new host is never operational: Tech Ops enables it once it is verified.
        operationalState: 'disabled',
        maintenance: null,
        disabledReason: null,
        createdAt: now,
        updatedAt: now,
        createdBy: who.label,
        updatedBy: who.label,
        sample: false,
      };
      db.hosts.push(host);
      this.log(db, host, who, draft ? 'Host saved as draft' : 'Host created', `${host.name} (${host.hostCode}) · ${hostTypeName(host.hostType)}`);
    } else {
      host = existing;
      const changed = (Object.keys(basic) as (keyof typeof basic)[]).filter((k) => (host[k] ?? '') !== (basic[k] ?? ''));
      Object.assign(host, basic, { updatedAt: now, updatedBy: who.label });
      if (host.draft && !draft) {
        host.draft = false;
        this.log(db, host, who, 'Host set up', 'Draft completed and saved.');
      } else if (changed.length) {
        this.log(db, host, who, 'Host details updated', changed.map((k) => FIELD_LABEL[k] ?? k).join(', '));
      }
    }

    // Capabilities: same country + method keeps its record; new ones are added; removed ones go.
    const current = db.capabilities.filter((c) => c.hostId === host.id);
    for (const c of caps) {
      const same = current.find((x) => x.countryCode === c.countryCode && x.paymentMethodCode === c.paymentMethodCode);
      if (same) {
        if (same.availabilityStatus !== c.availabilityStatus) {
          same.availabilityStatus = c.availabilityStatus;
          same.updatedAt = now;
          this.log(db, host, who, c.availabilityStatus === 'disabled' ? 'Payment method disabled' : 'Payment method updated', `${capLabel(same)} · ${AVAILABILITY_LABEL[c.availabilityStatus]}`);
        }
      } else {
        const rec = this.newCapability(db, host.id, c, now);
        db.capabilities.push(rec);
        if (existing) this.log(db, host, who, 'Payment method added', `${capLabel(rec)} · ${AVAILABILITY_LABEL[rec.availabilityStatus]}`);
      }
    }
    for (const old of current) {
      if (!caps.some((c) => c.countryCode === old.countryCode && c.paymentMethodCode === old.paymentMethodCode)) {
        db.capabilities = db.capabilities.filter((x) => x.id !== old.id);
        this.log(db, host, who, 'Payment method removed', capLabel(old));
      }
    }
    if (!existing && caps.length) this.log(db, host, who, 'Payment methods added', caps.map((c) => `${methodName(c.countryCode, c.paymentMethodCode)} (${countryName(c.countryCode)})`).join(', '));

    // Integration details (nothing secret). An active host can't be left without a complete,
    // production integration: the save is refused above (checkActiveStaysReady).
    if (integ) {
      let rec = db.integrations.find((i) => i.hostId === host.id);
      const before = rec ? JSON.stringify(integrationFields(rec)) : null;
      if (!rec) {
        rec = { id: this.nextId(db, 'INT'), hostId: host.id, ...integ, updatedAt: now };
        db.integrations.push(rec);
      } else {
        Object.assign(rec, integ, { updatedAt: now });
      }
      if (rec && before !== JSON.stringify(integrationFields(rec))) this.log(db, host, who, 'Integration details updated', `${rec.integrationName || 'Integration'} · ${rec.environment === 'production' ? 'Production' : 'Sandbox'} · ${integrationMissing(rec).length ? 'incomplete' : 'complete'}`);
    }

    this.saveDb(db);
    return this.detail(who, host.id);
  }

  private readBasic(db: HostDb, b: any, existing: Host | null, draft: boolean, errors: HostFieldError[]) {
    const s = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
    const name = s(b.name, 80);
    const hostCode = s(b.hostCode, 20).toUpperCase();
    const hostType = (HOST_TYPES.some((t) => t.id === b.hostType) ? b.hostType : '') as HostType;
    const registrationCountry = registrationCountries().some((c) => c.code === b.registrationCountry) ? String(b.registrationCountry) : '';
    const ownerTeam = s(b.ownerTeam, 80);
    const contactEmail = s(b.contactEmail, 120);
    const contactPhone = s(b.contactPhone, 30);
    if (!name) errors.push({ field: 'basic.name', message: 'Enter the host name.' });
    if (!hostCode) errors.push({ field: 'basic.hostCode', message: 'Enter a host code.' });
    if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) errors.push({ field: 'basic.contactEmail', message: 'Enter a valid email address.' });
    if (contactPhone && !/^\+?[0-9 ()-]{7,20}$/.test(contactPhone)) errors.push({ field: 'basic.contactPhone', message: 'Enter a phone number with country code, e.g. +84 24 3974 8888.' });
    else if (!HOST_CODE_RE.test(hostCode)) errors.push({ field: 'basic.hostCode', message: 'Use 2–20 letters, numbers, dashes or underscores, starting with a letter or number.' });
    else if (db.hosts.some((h) => h.hostCode === hostCode && h.id !== existing?.id)) errors.push({ field: 'basic.hostCode', message: `${hostCode} is already used by another host. Choose a unique code.` });
    if (!draft) {
      if (!hostType) errors.push({ field: 'basic.hostType', message: 'Choose the host type.' });
      if (!contactEmail) errors.push({ field: 'basic.contactEmail', message: 'Enter the operations contact email.' });
      if (!contactPhone) errors.push({ field: 'basic.contactPhone', message: 'Enter the operations phone number.' });
      if (!registrationCountry) errors.push({ field: 'basic.registrationCountry', message: 'Choose the country of registration.' });
      if (!ownerTeam) errors.push({ field: 'basic.ownerTeam', message: 'Enter the responsible team.' });
    }
    return { name, hostCode, description: s(b.description, 300), hostType: hostType || 'other', registrationCountry, ownerTeam, notes: s(b.notes, 1000), contactEmail, contactPhone, escalationContact: s(b.escalationContact, 120) };
  }

  private readCapabilities(raw: unknown, draft: boolean, errors: HostFieldError[]) {
    const list = Array.isArray(raw) ? raw.slice(0, 100) : [];
    const out: Pick<HostCapability, 'countryCode' | 'paymentMethodCode' | 'availabilityStatus'>[] = [];
    list.forEach((c: any, i: number) => {
      const country = String(c?.countryCode ?? '');
      const method = String(c?.paymentMethodCode ?? '');
      if (!hostCountries().some((x) => x.code === country)) return void errors.push({ field: `capabilities.${i}`, message: 'Choose a supported country.' });
      if (!hostMethods(country).some((m) => m.code === method)) return void errors.push({ field: `capabilities.${i}`, message: `Choose a payment method configured for ${countryName(country)}.` });
      if (out.some((x) => x.countryCode === country && x.paymentMethodCode === method)) return void errors.push({ field: `capabilities.${i}`, message: `${methodName(country, method)} in ${countryName(country)} is listed twice.` });
      const availability = (['available', 'unavailable', 'disabled'].includes(c?.availabilityStatus) ? c.availabilityStatus : 'available') as AvailabilityStatus;
      out.push({ countryCode: country, paymentMethodCode: method, availabilityStatus: availability });
    });
    if (!draft && !out.length) errors.push({ field: 'capabilities', message: 'Add at least one country and payment method.' });
    return out;
  }

  private readIntegration(raw: any, errors: HostFieldError[]) {
    if (!raw || typeof raw !== 'object') return null;
    const s = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
    const adapter = HOST_ADAPTERS.some((a) => a.id === raw.adapterType) ? String(raw.adapterType) : '';
    const environment: HostEnvironment = raw.environment === 'production' ? 'production' : 'sandbox';
    const auth = (['api_key', 'api_key_secret', 'oauth2', 'mtls', 'other'].includes(raw.authenticationType) ? raw.authenticationType : null) as AuthMethod | null;
    const authConfig: HostAuthConfig = {};
    for (const k of AUTH_KEYS) {
      const v = s(raw.authConfig?.[k], 200);
      if (v) authConfig[k] = v;
    }
    let timeout: number | null = null;
    if (raw.timeoutSeconds !== null && raw.timeoutSeconds !== undefined && raw.timeoutSeconds !== '') {
      timeout = Number(raw.timeoutSeconds);
      if (!Number.isInteger(timeout) || timeout < 5 || timeout > 120) {
        errors.push({ field: 'integration.timeoutSeconds', message: 'Enter a whole number of seconds (5–120).' });
        timeout = null;
      }
    }
    // Secrets are never accepted: anything that looks like one is refused, not stored.
    if (raw.secret || raw.apiKey || raw.password || raw.privateKey || raw.credentialReference) errors.push({ field: 'integration', message: 'Secrets are set one at a time with Set / Replace, never with the integration details.' });
    const url = s(raw.apiBaseUrl, 300);
    if (url && !URL_RE.test(url)) errors.push({ field: 'integration.apiBaseUrl', message: 'Enter a valid URL, starting with https://.' });
    else if (url && environment === 'production' && !url.toLowerCase().startsWith('https://')) errors.push({ field: 'integration.apiBaseUrl', message: 'Production endpoints must use https.' });
    else if (url && environment === 'production' && /sandbox|staging|test|uat/i.test(url)) errors.push({ field: 'integration.apiBaseUrl', message: 'This looks like a test URL (sandbox, staging, test or UAT). Use the production endpoint, or choose Sandbox.' });
    const tokenUrl = authConfig.tokenUrl;
    if (auth === 'oauth2' && tokenUrl && !URL_RE.test(tokenUrl)) errors.push({ field: 'integration.authConfig.tokenUrl', message: 'Enter a valid token URL.' });
    return {
      integrationName: s(raw.integrationName, 80),
      adapterType: adapter,
      apiBaseUrl: s(raw.apiBaseUrl, 300),
      apiVersion: s(raw.apiVersion, 20),
      environment,
      authenticationType: auth,
      authConfig,
      timeoutSeconds: timeout,
      connectionConfig: s(raw.connectionConfig, 500),
      notes: s(raw.notes, 1000),
      portalUsername: s(raw.portalUsername, 80),
    };
  }

  // ------------------------------------------------------------- capabilities

  private addCapability(who: Who, id: string, body: any): HostDetailResponse {
    this.requireManage(who);
    const db = this.load();
    const host = this.find(db, id);
    const errors: HostFieldError[] = [];
    const [c] = this.readCapabilities([body], true, errors);
    if (errors.length) fail(422, 'VALIDATION_FAILED', errors[0].message, errors);
    if (db.capabilities.some((x) => x.hostId === host.id && x.countryCode === c.countryCode && x.paymentMethodCode === c.paymentMethodCode)) {
      fail(409, 'VALIDATION_FAILED', `${methodName(c.countryCode, c.paymentMethodCode)} in ${countryName(c.countryCode)} is already listed.`);
    }
    const rec = this.newCapability(db, host.id, c, this.now());
    db.capabilities.push(rec);
    this.touch(host, who);
    this.log(db, host, who, 'Payment method added', `${capLabel(rec)} · ${AVAILABILITY_LABEL[rec.availabilityStatus]}`);
    this.saveDb(db);
    return this.detail(who, id);
  }

  /** Change one capability's availability. Disabling a method never disables the host. */
  private updateCapability(who: Who, id: string, capId: string, body: any): HostDetailResponse {
    this.requireManage(who);
    const db = this.load();
    const host = this.find(db, id);
    const cap = db.capabilities.find((c) => c.id === capId && c.hostId === host.id) ?? fail(404, 'NOT_FOUND', 'Capability not found.');
    const next = body?.availabilityStatus as AvailabilityStatus;
    if (!['available', 'unavailable', 'disabled'].includes(next)) fail(400, 'VALIDATION_FAILED', 'Choose Available, Unavailable or Disabled.');
    if (cap.availabilityStatus !== next) {
      cap.availabilityStatus = next;
      cap.updatedAt = this.now();
      this.touch(host, who);
      this.log(db, host, who, next === 'disabled' ? 'Payment method disabled' : 'Payment method updated', `${capLabel(cap)} · ${AVAILABILITY_LABEL[next]}`);
      this.saveDb(db);
    }
    return this.detail(who, id);
  }

  // ------------------------------------------------------------- operational controls

  /** All checks before the authenticator code is asked for. */
  private checkStatusChange(id: string, body: any) {
    const db = this.load();
    const host = this.find(db, id);
    const action = body?.action;
    const reason = String(body?.reason ?? '').trim();
    const view = this.view(db, host);
    if (action === 'enable') {
      if (host.operationalState === 'active' && !host.draft) fail(409, 'INVALID_TRANSITION', 'The host is already enabled.');
      const blockers = enableBlockers(view.checklist);
      if (blockers.length) fail(409, 'INVALID_TRANSITION', blockers.join(' '));
    } else if (action === 'disable') {
      if (host.draft) fail(409, 'INVALID_TRANSITION', 'A draft host is not in use; there is nothing to disable.');
      if (host.operationalState === 'disabled') fail(409, 'INVALID_TRANSITION', 'The host is already disabled.');
      if (reason.length < 5) fail(422, 'VALIDATION_FAILED', 'Enter a reason (at least 5 characters).');
      if (body?.confirm !== true) fail(422, 'VALIDATION_FAILED', 'Confirm that the host stops being eligible for routing.');
    } else if (action === 'maintenance') {
      if (host.draft || host.operationalState !== 'active') fail(409, 'INVALID_TRANSITION', 'Only an active host can be put under maintenance.');
      if (reason.length < 5) fail(422, 'VALIDATION_FAILED', 'Enter a reason (at least 5 characters).');
      if (body?.until !== null && body?.until !== undefined && body?.until !== '') {
        const until = Number(body.until);
        if (!Number.isFinite(until) || until <= this.now()) fail(422, 'VALIDATION_FAILED', 'The expected end must be in the future.');
      }
    } else {
      fail(400, 'VALIDATION_FAILED', 'Choose enable, disable or maintenance.');
    }
  }

  private changeStatus(who: Who, id: string, body: any): HostDetailResponse {
    const db = this.load();
    const host = this.find(db, id);
    const reason = String(body?.reason ?? '').trim().slice(0, 500);
    const now = this.now();
    if (body.action === 'enable') {
      const from = host.operationalState;
      host.operationalState = 'active';
      host.maintenance = null;
      host.disabledReason = null;
      this.log(db, host, who, from === 'maintenance' ? 'Host re-enabled' : 'Host enabled', `${from === 'maintenance' ? 'Maintenance ended. ' : ''}Eligible for routing once Routing Management exists; no routing rules were created.`);
    } else if (body.action === 'disable') {
      host.operationalState = 'disabled';
      host.maintenance = null;
      host.disabledReason = reason;
      this.log(db, host, who, 'Host disabled', `Reason: ${reason}. No traffic is rerouted automatically.`);
    } else {
      const until = body.until ? Number(body.until) : null;
      host.operationalState = 'maintenance';
      host.maintenance = { reason, until, since: now, by: who.label };
      this.log(db, host, who, 'Maintenance started', `Reason: ${reason}${until ? ` · expected end ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`);
    }
    this.touch(host, who);
    this.saveDb(db);
    return this.detail(who, id);
  }

  // ------------------------------------------------------------- write-only secrets

  /** Checks before the authenticator code is asked for. The value itself is never stored. */
  private checkSecret(id: string, body: any): SecretKind {
    const db = this.load();
    this.find(db, id);
    const kind = body?.kind as SecretKind;
    if (!(kind in SECRET_LABEL)) fail(400, 'VALIDATION_FAILED', 'Choose API key, secret key or host portal password.');
    const value = typeof body?.value === 'string' ? body.value.trim() : '';
    if (value.length < 8 || value.length > 500) fail(422, 'VALIDATION_FAILED', `Enter the ${SECRET_LABEL[kind].toLowerCase()} (at least 8 characters).`, [{ field: 'value', message: `Enter the ${SECRET_LABEL[kind].toLowerCase()} (at least 8 characters).` }]);
    if (/\s/.test(value)) fail(422, 'VALIDATION_FAILED', 'Remove spaces from the value.', [{ field: 'value', message: 'Remove spaces from the value.' }]);
    return kind;
  }

  /**
   * Prototype: only the last 4 characters and who set it are kept; the value is discarded here.
   * A real system hands the value to the credential vault and stores the vault reference.
   */
  private setSecret(who: Who, id: string, kind: SecretKind, value: string): HostDetailResponse {
    const db = this.load();
    const host = this.find(db, id);
    const replaced = !!host.secrets?.[kind];
    host.secrets = { ...(host.secrets ?? {}), [kind]: { last4: value.trim().slice(-4), setAt: this.now(), setBy: who.label } };
    this.touch(host, who);
    this.log(db, host, who, `${SECRET_LABEL[kind]} ${replaced ? 'replaced' : 'set'}`, `Ends in ${value.trim().slice(-4)}. The value is never shown again.`);
    this.saveDb(db);
    return this.detail(who, id);
  }

  // ------------------------------------------------------------- host pricing and cashback (PRD v1.0 Epic 2)

  private costScope(db: HostDb, hostId: string, country: string, methodCode: string) {
    return db.costVersions.filter((v) => v.hostId === hostId && v.country === country && v.methodCode === methodCode);
  }

  private cashbackScope(db: HostDb, hostId: string, country: string, methodCode: string) {
    return db.cashbacks.filter((c) => c.hostId === hostId && c.country === country && c.methodCode === methodCode);
  }

  private methodCost(db: HostDb, hostId: string, country: string, methodCode: string): MethodCost {
    const today = todayIso(this.now());
    const latest = <T extends { startDate: string; version: number }>(xs: T[]) => xs.sort((a, b) => b.startDate.localeCompare(a.startDate) || b.version - a.version)[0] ?? null;
    const first = <T extends { startDate: string }>(xs: T[]) => xs.sort((a, b) => a.startDate.localeCompare(b.startDate))[0] ?? null;
    const scope = this.costScope(db, hostId, country, methodCode);
    const now = latest(scope.filter((v) => inEffect(v, today)));
    const end = first(scope.filter((v) => v.enabled === false && (v.status === 'scheduled' || (v.status === 'active' && inEffect(v, today)))));
    const cb = this.cashbackScope(db, hostId, country, methodCode);
    const cbNow = latest(cb.filter((c) => inEffect(c, today)));
    return {
      country,
      methodCode,
      current: now && now.enabled !== false ? now : null,
      scheduled: first(scope.filter((v) => v.status === 'scheduled' && v.enabled !== false)),
      pending: scope.find((v) => v.status === 'pending_approval') ?? null,
      endsOn: end?.startDate ?? null,
      cashback: {
        current: cbNow && cbNow.enabled ? cbNow : null,
        scheduled: first(cb.filter((c) => c.status === 'scheduled' && c.enabled)),
        pending: cb.find((c) => c.status === 'pending_approval') ?? null,
      },
    };
  }

  /** Approved host pricing in effect now or scheduled. */
  private priced(db: HostDb, hostId: string, country: string, methodCode: string): boolean {
    const c = this.methodCost(db, hostId, country, methodCode);
    return !!(c.current || c.scheduled);
  }

  private audit(db: HostDb, host: Host, who: Who | { label: string; role: string }, e: { action: HostAuditAction; item: HostAuditItem; ref: { id: string; country: string; flow: CostVersion['flow']; methodCode: string; version: number; status: PricingStatus }; previous: string; next: string; reason?: string | null }) {
    db.audit.push({
      id: this.nextId(db, 'HAU'), at: this.now(), user: who.label, role: who.role, action: e.action, item: e.item, hostId: host.id, hostName: host.name,
      country: e.ref.country, flow: e.ref.flow, methodCode: e.ref.methodCode, methodName: methodName(e.ref.country, e.ref.methodCode), version: e.ref.version, refId: e.ref.id,
      previous: e.previous, next: e.next, status: e.ref.status, reason: e.reason ?? null,
    });
  }

  /** Text of the configuration in effect now for the scope (audit "Previous"). */
  private currentText(db: HostDb, item: HostAuditItem, hostId: string, country: string, methodCode: string): string {
    const c = this.methodCost(db, hostId, country, methodCode);
    if (item === 'pricing') return c.current ? `${costSummary(c.current)} (v${c.current.version})` : 'No host pricing';
    return c.cashback.current ? `${cashbackSummary(c.cashback.current)} (v${c.cashback.current.version})` : 'No cashback';
  }

  /**
   * Customer Support submits host pricing for one payment method (new, change, or ending it);
   * FinOps approves. Same period rules as merchant pricing.
   */
  private setCost(who: Who, id: string, body: any): CostVersion {
    this.requirePricing(who);
    const db = this.load();
    const host = this.find(db, id);
    const country = String(body?.country ?? '');
    const cfg = ONBOARDING_COUNTRIES[country] ?? fail(422, 'VALIDATION_FAILED', 'Choose the country.');
    const today = todayIso(this.now());
    const turnOff = body?.enabled === false;
    const draft = readDraft(body?.draft, cfg.currency);
    // Host pricing has no sub-merchants or VA bank splits. Volume tiers count calendar-month GPV.
    Object.assign(draft, { subMerchantId: null, vaBanks: [] });
    const cap = db.capabilities.find((c) => c.hostId === host.id && c.countryCode === country && c.paymentMethodCode === draft.methodCode) ?? fail(422, 'VALIDATION_FAILED', `${host.name} isn't registered for that payment method in ${cfg.name}.`);
    draft.flow = cap.paymentFlow;
    const scope = this.costScope(db, host.id, country, draft.methodCode);
    const editOf = typeof body?.editOf === 'string' && body.editOf ? (scope.find((v) => v.id === body.editOf) ?? fail(404, 'NOT_FOUND', 'Pricing version not found.')) : null;
    if (editOf) {
      if (editOf.status !== 'active' && editOf.status !== 'scheduled') fail(409, 'INVALID_TRANSITION', 'Only active or scheduled host pricing can be changed.');
      if (editOf.enabled === false) fail(409, 'INVALID_TRANSITION', 'This version ends host pricing. Set new host pricing instead.');
      if (!turnOff && draft.technique !== editOf.technique) fail(422, 'VALIDATION_FAILED', `The pricing method (${techniqueLabel(editOf.technique)}) cannot be changed. Set a new version without editing to change it.`);
    }
    if (turnOff && !editOf) fail(422, 'VALIDATION_FAILED', 'Choose the host pricing to end.');
    if (scope.some((v) => v.status === 'pending_approval')) fail(409, 'PRICING_PENDING', `${methodName(country, draft.methodCode)} already has host pricing waiting for FinOps. Wait for that decision or withdraw it first.`);

    let tierBasis: TierBasis | null = null;
    if (turnOff) {
      // Ending pricing: an open-ended version from the chosen date that charges nothing (needs approval).
      Object.assign(draft, { technique: editOf!.technique, currency: editOf!.currency, mdrPct: editOf!.mdrPct, fixedFee: editOf!.fixedFee, minimumFee: editOf!.minimumFee, volumePeriod: editOf!.volumePeriod, tiers: editOf!.tiers, endDate: null });
      tierBasis = editOf!.tierBasis ?? null;
      const issues: string[] = [];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.startDate)) issues.push('Choose the date host pricing ends from.');
      else if (draft.startDate <= today) issues.push('Host pricing can end from tomorrow at the earliest.');
      if (issues.length) fail(422, 'VALIDATION_FAILED', issues.join(' '), [{ field: 'startDate', message: issues[0] }]);
    } else {
      if (draft.technique === null) fail(422, 'VALIDATION_FAILED', 'Choose a pricing method.');
      if (draft.currency === 'USD' && draft.technique !== 'fixed_fee') draft.currency = cfg.currency;
      if (draft.technique === 'volume_based') {
        draft.volumePeriod = 'monthly';
        tierBasis = body?.tierBasis === 'fixed_fee' ? 'fixed_fee' : body?.tierBasis === 'percentage' ? 'percentage' : null;
        for (const t of draft.tiers ?? []) {
          if (tierBasis === 'fixed_fee' && (t.mdrPct === null || Number.isNaN(t.mdrPct))) t.mdrPct = 0;
          if (tierBasis === 'percentage' && (t.fixedFee === null || Number.isNaN(t.fixedFee))) t.fixedFee = 0;
        }
      }
      const issues = validatePrimary(draft, draft.endDate !== null).filter((i) => !(draft.technique === 'volume_based' && i.field === 'tiers'));
      if (draft.technique === 'volume_based') issues.push(...validateHostTiers(draft.tiers ?? [], tierBasis));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.startDate)) issues.unshift({ field: 'startDate', message: 'Start date is required' });
      if (draft.startDate && draft.startDate < today) issues.push({ field: 'startDate', message: "Start date can't be in the past" });
      if (issues.length) fail(422, 'VALIDATION_FAILED', issues.map((i) => i.message).join(' '), issues.map((i) => ({ field: i.field, message: i.message })));
    }
    const conflict = classifyPeriod(draft, scope, editOf?.id);
    if (conflict.kind === 'overlap') fail(409, 'PRICING_OVERLAP', `This period overlaps host pricing v${conflict.existing.version} (${fmtDay(conflict.existing.startDate)}${conflict.existing.endDate ? ` to ${fmtDay(conflict.existing.endDate)}` : ' onwards'}). Choose dates that don't overlap.`);
    const usd = !turnOff && draft.technique === 'fixed_fee' && draft.currency === 'USD' ? usdFeeOf(draft.fixedFee ?? 0, cfg.currency, today) : turnOff ? (editOf!.usd ?? null) : null;
    const now = this.now();
    const v: CostVersion = {
      ...draft,
      id: this.nextId(db, 'CST'),
      hostId: host.id,
      country,
      applicationId: `${host.id}:${country}`,
      version: Math.max(0, ...scope.map((x) => x.version)) + 1,
      status: 'pending_approval',
      usd,
      tierBasis,
      enabled: !turnOff,
      source: 'change',
      settlementSnapshot: null,
      editOf: editOf?.id ?? null,
      createdBy: who.label,
      createdById: who.userId,
      createdRole: 'cs',
      createdAt: now,
      approvedBy: null, approvedAt: null, approvalComment: null, rejectedBy: null, rejectedAt: null, rejectionReason: null, cancelledBy: null, cancelledAt: null,
    };
    const previous = this.currentText(db, 'pricing', host.id, country, v.methodCode);
    db.costVersions.push(v);
    this.touch(host, who);
    this.audit(db, host, who, { action: 'submitted', item: 'pricing', ref: v, previous, next: costSummary(v) });
    this.log(db, host, who, turnOff ? 'End of host pricing submitted' : 'Host pricing submitted', `${methodName(country, v.methodCode)} (${cfg.name}) v${v.version}: ${costSummary(v)} from ${fmtDay(v.startDate)}. Waiting for FinOps.`);
    this.saveDb(db);
    return v;
  }

  /** Checks before the approver's code is asked for: role, maker ≠ checker, state, reason. */
  private checkDecision(who: Who, id: string, item: HostAuditItem, refId: string, body: any) {
    if (!who.finops) fail(403, 'ROLE_NOT_PERMITTED', 'Only FinOps can approve or reject host pricing and cashback.');
    const db = this.load();
    const host = this.find(db, id);
    const x = item === 'cashback' ? db.cashbacks.find((c) => c.id === refId && c.hostId === host.id) : db.costVersions.find((v) => v.id === refId && v.hostId === host.id);
    if (!x) fail(404, 'NOT_FOUND', item === 'cashback' ? 'Cashback not found.' : 'Pricing version not found.');
    if (x!.status !== 'pending_approval') fail(409, 'INVALID_TRANSITION', `v${x!.version} has already been decided.`);
    if (x!.createdById === who.userId) fail(403, 'ROLE_NOT_PERMITTED', 'You submitted this change, so someone else must decide it.');
    if (body?.decision !== 'approve' && body?.decision !== 'reject') fail(400, 'VALIDATION_FAILED', 'Choose approve or reject.');
    if (body.decision === 'reject' && String(body?.reason ?? '').trim().length < 5) fail(422, 'VALIDATION_FAILED', 'Give the reason for rejecting (at least 5 characters).', [{ field: 'reason', message: 'Give the reason for rejecting (at least 5 characters).' }]);
  }

  private decideCost(who: Who, id: string, versionId: string, body: any): CostVersion {
    this.checkDecision(who, id, 'pricing', versionId, body);
    const db = this.load();
    const host = this.find(db, id);
    const v = db.costVersions.find((x) => x.id === versionId && x.hostId === host.id)!;
    const now = this.now();
    const today = todayIso(now);
    const comment = String(body?.reason ?? '').trim().slice(0, 1000);
    if (body.decision === 'approve') {
      const previous = this.currentText(db, 'pricing', host.id, v.country, v.methodCode);
      if (v.startDate < today) v.startDate = today;
      if (v.endDate && v.endDate < v.startDate) fail(409, 'INVALID_TRANSITION', 'Its effective period has already passed. Reject it and ask for a new one.');
      activateVersion(v, this.costScope(db, host.id, v.country, v.methodCode), today);
      Object.assign(v, { approvedBy: who.label, approvedAt: now, approvalComment: comment || null });
      this.audit(db, host, who, { action: v.enabled === false ? 'turned_off' : 'approved', item: 'pricing', ref: v, previous, next: costSummary(v), reason: comment || null });
      this.log(db, host, who, v.enabled === false ? 'End of host pricing approved' : 'Host pricing approved', `${methodName(v.country, v.methodCode)} v${v.version}: ${costSummary(v)} from ${fmtDay(v.startDate)}.${comment ? ` Comment: ${comment}` : ''}`);
    } else {
      Object.assign(v, { status: 'rejected', rejectedBy: who.label, rejectedAt: now, rejectionReason: comment });
      this.audit(db, host, who, { action: 'rejected', item: 'pricing', ref: v, previous: costSummary(v), next: 'Rejected', reason: comment });
      this.log(db, host, who, 'Host pricing rejected', `${methodName(v.country, v.methodCode)} v${v.version}. Reason: ${comment}`);
    }
    this.saveDb(db);
    return v;
  }

  /** Customer Support withdraws host pricing still waiting for FinOps. */
  private cancelCost(who: Who, id: string, versionId: string): CostVersion {
    this.requirePricing(who);
    const db = this.load();
    const host = this.find(db, id);
    const v = db.costVersions.find((x) => x.id === versionId && x.hostId === host.id) ?? fail(404, 'NOT_FOUND', 'Pricing version not found.');
    if (v.status !== 'pending_approval') fail(409, 'INVALID_TRANSITION', 'Only host pricing waiting for FinOps can be withdrawn.');
    Object.assign(v, { status: 'cancelled', cancelledBy: who.label, cancelledAt: this.now() });
    this.audit(db, host, who, { action: 'withdrawn', item: 'pricing', ref: v, previous: costSummary(v), next: 'Withdrawn' });
    this.log(db, host, who, 'Host pricing withdrawn', `${methodName(v.country, v.methodCode)} v${v.version}.`);
    this.saveDb(db);
    return v;
  }

  private readCashback(raw: any, localCurrency: string): CashbackDraft {
    const n = (x: unknown) => (x === null || x === undefined || x === '' ? null : Number(x));
    const type = raw?.type === 'conditional' ? 'conditional' : 'unconditional';
    const k = raw?.condition;
    return {
      country: String(raw?.country ?? ''),
      flow: raw?.flow === 'payout' ? 'payout' : 'payin',
      methodCode: String(raw?.methodCode ?? '').slice(0, 40),
      enabled: raw?.enabled !== false,
      type,
      amount: n(raw?.amount),
      currency: raw?.currency === 'USD' ? 'USD' : raw?.currency === localCurrency || !raw?.currency ? localCurrency : String(raw.currency).slice(0, 3),
      condition:
        type === 'conditional' && k
          ? { metric: k.metric === 'transaction_count' ? 'transaction_count' : 'gpv', op: k.op === '>' ? '>' : '>=', value: n(k.value) ?? NaN, evaluationPeriod: k.evaluationPeriod === 'quarterly' ? 'quarterly' : 'monthly' }
          : null,
      startDate: String(raw?.startDate ?? '').slice(0, 10),
      endDate: raw?.endDate ? String(raw.endDate).slice(0, 10) : null,
    };
  }

  /** Customer Support submits cashback for one payment method (new, change, or turning it off); FinOps approves. */
  private setCashback(who: Who, id: string, body: any): HostCashback {
    this.requirePricing(who);
    const db = this.load();
    const host = this.find(db, id);
    const country = String(body?.draft?.country ?? '');
    const cfg = ONBOARDING_COUNTRIES[country] ?? fail(422, 'VALIDATION_FAILED', 'Choose the country.');
    const draft = this.readCashback(body?.draft, cfg.currency);
    const cap = db.capabilities.find((c) => c.hostId === host.id && c.countryCode === country && c.paymentMethodCode === draft.methodCode) ?? fail(422, 'VALIDATION_FAILED', `${host.name} isn't registered for that payment method in ${cfg.name}.`);
    draft.flow = cap.paymentFlow;
    const today = todayIso(this.now());
    const scope = this.cashbackScope(db, host.id, country, draft.methodCode);
    const editOf = typeof body?.editOf === 'string' && body.editOf ? (scope.find((c) => c.id === body.editOf) ?? fail(404, 'NOT_FOUND', 'Cashback not found.')) : null;
    if (editOf) {
      if (editOf.status !== 'active' && editOf.status !== 'scheduled') fail(409, 'INVALID_TRANSITION', 'Only active or scheduled cashback can be changed.');
      if (!editOf.enabled) fail(409, 'INVALID_TRANSITION', 'This cashback is already turned off. Set a new one instead.');
    }
    if (!draft.enabled) {
      if (!editOf) fail(422, 'VALIDATION_FAILED', 'Choose the cashback to turn off.');
      Object.assign(draft, { type: editOf!.type, amount: editOf!.amount, currency: editOf!.currency, condition: editOf!.condition, endDate: null });
      if (!(draft.startDate > today)) fail(422, 'VALIDATION_FAILED', 'Cashback can be turned off from tomorrow at the earliest.', [{ field: 'startDate', message: 'Cashback can be turned off from tomorrow at the earliest.' }]);
    }
    if (scope.some((c) => c.status === 'pending_approval')) fail(409, 'PRICING_PENDING', `${methodName(country, draft.methodCode)} already has a cashback change waiting for FinOps. Wait for that decision or withdraw it first.`);
    const issues = validateCashback(draft, cfg.currency);
    if (draft.startDate && draft.startDate < today) issues.push({ field: 'startDate', message: "Start date can't be in the past" });
    if (issues.length) fail(422, 'VALIDATION_FAILED', issues.map((i) => i.message).join(' '), issues);
    const conflict = classifyPeriod({ ...draft, subMerchantId: null, vaBanks: [] }, scope, editOf?.id);
    if (conflict.kind === 'overlap') fail(409, 'PRICING_OVERLAP', `This period overlaps cashback v${conflict.existing.version} (${fmtDay(conflict.existing.startDate)}${conflict.existing.endDate ? ` to ${fmtDay(conflict.existing.endDate)}` : ' onwards'}). Only one cashback can apply to a payment method at a time.`);
    const c: HostCashback = {
      ...draft,
      id: this.nextId(db, 'CBK'),
      hostId: host.id,
      applicationId: `${host.id}:${country}`,
      subMerchantId: null,
      vaBanks: [],
      version: Math.max(0, ...scope.map((x) => x.version)) + 1,
      status: 'pending_approval',
      editOf: editOf?.id ?? null,
      createdBy: who.label,
      createdById: who.userId,
      createdRole: 'cs',
      createdAt: this.now(),
      approvedBy: null, approvedAt: null, approvalComment: null, rejectedBy: null, rejectedAt: null, rejectionReason: null, cancelledBy: null, cancelledAt: null,
    };
    const previous = this.currentText(db, 'cashback', host.id, country, c.methodCode);
    db.cashbacks.push(c);
    this.touch(host, who);
    this.audit(db, host, who, { action: 'submitted', item: 'cashback', ref: c, previous, next: cashbackSummary(c) });
    this.log(db, host, who, c.enabled ? 'Cashback submitted' : 'Cashback turn-off submitted', `${methodName(country, c.methodCode)} (${cfg.name}) v${c.version}: ${cashbackSummary(c)} from ${fmtDay(c.startDate)}. Waiting for FinOps.`);
    this.saveDb(db);
    return c;
  }

  private decideCashback(who: Who, id: string, cashbackId: string, body: any): HostCashback {
    this.checkDecision(who, id, 'cashback', cashbackId, body);
    const db = this.load();
    const host = this.find(db, id);
    const c = db.cashbacks.find((x) => x.id === cashbackId && x.hostId === host.id)!;
    const now = this.now();
    const today = todayIso(now);
    const comment = String(body?.reason ?? '').trim().slice(0, 1000);
    if (body.decision === 'approve') {
      const previous = this.currentText(db, 'cashback', host.id, c.country, c.methodCode);
      if (c.startDate < today) c.startDate = today;
      if (c.endDate && c.endDate < c.startDate) fail(409, 'INVALID_TRANSITION', 'Its effective period has already passed. Reject it and ask for a new one.');
      const scope = this.cashbackScope(db, host.id, c.country, c.methodCode);
      const conflict = classifyPeriod(c, scope.filter((x) => x.id !== c.id), c.editOf);
      if (conflict.kind === 'overlap') fail(409, 'PRICING_OVERLAP', `This cashback now overlaps v${conflict.existing.version}. Reject it and ask for a new one.`);
      activateVersion(c, scope, today);
      Object.assign(c, { approvedBy: who.label, approvedAt: now, approvalComment: comment || null });
      this.audit(db, host, who, { action: c.enabled ? 'approved' : 'turned_off', item: 'cashback', ref: c, previous, next: cashbackSummary(c), reason: comment || null });
      this.log(db, host, who, c.enabled ? 'Cashback approved' : 'Cashback turn-off approved', `${methodName(c.country, c.methodCode)} v${c.version}: ${cashbackSummary(c)} from ${fmtDay(c.startDate)}.${comment ? ` Comment: ${comment}` : ''}`);
    } else {
      Object.assign(c, { status: 'rejected', rejectedBy: who.label, rejectedAt: now, rejectionReason: comment });
      this.audit(db, host, who, { action: 'rejected', item: 'cashback', ref: c, previous: cashbackSummary(c), next: 'Rejected', reason: comment });
      this.log(db, host, who, 'Cashback rejected', `${methodName(c.country, c.methodCode)} v${c.version}. Reason: ${comment}`);
    }
    this.saveDb(db);
    return c;
  }

  private cancelCashback(who: Who, id: string, cashbackId: string): HostCashback {
    this.requirePricing(who);
    const db = this.load();
    const host = this.find(db, id);
    const c = db.cashbacks.find((x) => x.id === cashbackId && x.hostId === host.id) ?? fail(404, 'NOT_FOUND', 'Cashback not found.');
    if (c.status !== 'pending_approval') fail(409, 'INVALID_TRANSITION', 'Only cashback waiting for FinOps can be withdrawn.');
    Object.assign(c, { status: 'cancelled', cancelledBy: who.label, cancelledAt: this.now() });
    this.audit(db, host, who, { action: 'withdrawn', item: 'cashback', ref: c, previous: cashbackSummary(c), next: 'Withdrawn' });
    this.log(db, host, who, 'Cashback withdrawn', `${methodName(c.country, c.methodCode)} v${c.version}.`);
    this.saveDb(db);
    return c;
  }

  /** Host Pricing tab: every host × country × payment method with its pricing and cashback. */
  private pricingOverview(who: Who): HostPricingOverview {
    const db = this.load();
    const rows = db.capabilities
      .map((cap) => {
        const h = db.hosts.find((x) => x.id === cap.hostId)!;
        return {
          hostId: h.id, hostName: h.name, hostStatus: statusOf(h), country: cap.countryCode, countryName: countryName(cap.countryCode), flow: cap.paymentFlow,
          methodCode: cap.paymentMethodCode, methodName: methodName(cap.countryCode, cap.paymentMethodCode), availability: cap.availabilityStatus,
          cost: this.methodCost(db, h.id, cap.countryCode, cap.paymentMethodCode),
        };
      })
      .sort((a, b) => a.countryName.localeCompare(b.countryName) || a.hostName.localeCompare(b.hostName) || a.flow.localeCompare(b.flow) || a.methodName.localeCompare(b.methodName));
    const pending = db.costVersions.filter((v) => v.status === 'pending_approval').length + db.cashbacks.filter((c) => c.status === 'pending_approval').length;
    return { rows, pending, can: { editPricing: who.pricing, decidePricing: who.finops }, today: todayIso(this.now()), sampleData: true };
  }

  /**
   * Host Pricing History (Feature 5): only approved configurations that took effect, newest first
   * per scope, with the one in effect today marked. Ending versions are shown as the end of pricing.
   */
  private history(): HostHistoryRow[] {
    const db = this.load();
    const today = todayIso(this.now());
    const tookEffect = (x: { status: PricingStatus; startDate: string; endDate: string | null }) => (x.status === 'active' || x.status === 'expired') && x.startDate <= today && (!x.endDate || x.endDate >= x.startDate);
    const name = (id: string) => db.hosts.find((h) => h.id === id)?.name ?? id;
    const rows: HostHistoryRow[] = [];
    for (const v of db.costVersions.filter(tookEffect)) {
      const cur = this.methodCost(db, v.hostId, v.country, v.methodCode);
      rows.push({
        item: 'pricing', id: v.id, hostId: v.hostId, hostName: name(v.hostId), country: v.country, countryName: countryName(v.country), flow: v.flow, methodCode: v.methodCode,
        methodName: methodName(v.country, v.methodCode), version: v.version, kind: v.enabled === false ? 'Pricing ended' : techniqueLabel(v.technique), summary: costSummary(v),
        currency: v.currency, startDate: v.startDate, endDate: v.endDate, current: cur.current?.id === v.id || (v.enabled === false && inEffect(v, today)), approvedBy: v.approvedBy, approvedAt: v.approvedAt,
      });
    }
    for (const c of db.cashbacks.filter(tookEffect)) {
      const cur = this.methodCost(db, c.hostId, c.country, c.methodCode);
      rows.push({
        item: 'cashback', id: c.id, hostId: c.hostId, hostName: name(c.hostId), country: c.country, countryName: countryName(c.country), flow: c.flow, methodCode: c.methodCode,
        methodName: methodName(c.country, c.methodCode), version: c.version, kind: c.enabled ? `${CASHBACK_TYPE_LABEL[c.type]} cashback` : 'Cashback turned off', summary: cashbackSummary(c),
        currency: c.currency, startDate: c.startDate, endDate: c.endDate, current: cur.cashback.current?.id === c.id || (!c.enabled && inEffect(c, today)), approvedBy: c.approvedBy, approvedAt: c.approvedAt,
      });
    }
    return rows.sort((a, b) => a.hostName.localeCompare(b.hostName) || a.methodName.localeCompare(b.methodName) || a.item.localeCompare(b.item) || b.startDate.localeCompare(a.startDate) || b.version - a.version);
  }

  /** Host Pricing and Cashback audit trail (Feature 4), newest first. */
  private auditLog(): HostAuditEvent[] {
    return [...this.load().audit].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, 2000);
  }

  // ------------------------------------------------------------- helpers

  private find(db: HostDb, id: string): Host {
    return db.hosts.find((h) => h.id === id) ?? fail(404, 'NOT_FOUND', 'Host not found.');
  }

  private touch(host: Host, who: Who) {
    host.updatedAt = this.now();
    host.updatedBy = who.label;
  }

  private newCapability(db: HostDb, hostId: string, c: Pick<HostCapability, 'countryCode' | 'paymentMethodCode' | 'availabilityStatus'>, now: number): HostCapability {
    const method = hostMethods(c.countryCode).find((m) => m.code === c.paymentMethodCode)!;
    const currency = hostCountries().find((x) => x.code === c.countryCode)!.currency;
    return { id: this.nextId(db, 'CAP'), hostId, countryCode: c.countryCode, paymentMethodCode: c.paymentMethodCode, paymentFlow: method.flow, supportedCurrencies: [currency], availabilityStatus: c.availabilityStatus, createdAt: now, updatedAt: now };
  }

  private nextId(db: HostDb, prefix: string) {
    db.seq.any += 1;
    return `${prefix}-${String(db.seq.any).padStart(5, '0')}`;
  }

  private log(db: HostDb, host: Host, who: Who | string, action: string, details: string) {
    db.activity.push({ id: this.nextId(db, 'ACT'), hostId: host.id, hostName: host.name, action, performedBy: typeof who === 'string' ? who : who.label, timestamp: this.now(), details });
  }

  private load(): HostDb {
    const raw = this.opts.storage.getItem(KEY);
    if (raw) {
      try {
        const db = JSON.parse(raw) as HostDb;
        if (db.version === 3) {
          // v3 → v4 keeps every host, secret mask and pricing version; adds cashback and the audit trail.
          Object.assign(db, { version: DB_VERSION, cashbacks: db.cashbacks ?? [], audit: db.audit ?? [] });
          for (const h of db.hosts) for (const a of db.activity) if (a.hostId === h.id) a.action = a.action.replace(/^Partner /, 'Host ').replace(/^Host pricing /, 'Host pricing ');
          this.saveDb(db);
        }
        if (db.version === DB_VERSION) {
          // Scheduled host pricing and cashback start, and ended ones expire, as days pass.
          const today = todayIso(this.now());
          const a = runStatusJob(db.costVersions, today);
          const b = runStatusJob(db.cashbacks, today);
          if (a || b) this.saveDb(db);
          return db;
        }
      } catch {
        // fall through to a fresh seed
      }
    }
    const db = seed(this.now());
    this.saveDb(db);
    return db;
  }

  private saveDb(db: HostDb) {
    this.opts.storage.setItem(KEY, JSON.stringify(db));
  }
}

// ------------------------------------------------------------------ views

function capView(c: HostCapability): HostCapabilityView {
  return { ...c, countryName: countryName(c.countryCode), paymentMethodName: methodName(c.countryCode, c.paymentMethodCode) };
}

/** The integration details that matter for the activity log (not the timestamps). */
function integrationFields(i: HostIntegration) {
  const { id: _i, hostId: _h, updatedAt: _u, ...rest } = i;
  return rest;
}

const URL_RE = /^https?:\/\/[a-z0-9.-]+(:\d+)?(\/\S*)?$/i;

function capLabel(c: HostCapability) {
  return `${methodName(c.countryCode, c.paymentMethodCode)} · ${PAYMENT_FLOW_LABEL[c.paymentFlow]} · ${countryName(c.countryCode)}`;
}

const hostTypeName = (t: HostType) => HOST_TYPES.find((x) => x.id === t)?.label ?? t;

const FIELD_LABEL: Record<string, string> = {
  name: 'Host name',
  hostCode: 'Host code',
  description: 'Description',
  hostType: 'Host type',
  contactEmail: 'Operations email',
  contactPhone: 'Operations phone',
  escalationContact: 'Escalation contact',
  registrationCountry: 'Country of Registration',
  ownerTeam: 'Internal Owner',
  notes: 'Notes',
};

const TEAM_LABEL: Record<string, string> = { techops: 'Tech Ops', sales: 'Customer Support', risk: 'Risk', cs: 'Customer Support', finops: 'FinOps', security: 'Security Admin', admin: 'Prototype admin' };

function ok(body: unknown, status = 200): Reply {
  return { status, body };
}

// ------------------------------------------------------------------ sample data (clearly labelled)

const DAY = 86_400_000;
const TECH = 'Wei Ling Tan (Tech Ops)';
const CS = 'Farah Iskandar (Customer Support)';
const FINOPS = 'Nurul Huda (FinOps)';

/** Sample hosts. Names identify demo records only; none is a live integration. */

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function seed(now: number): HostDb {
  const db: HostDb = { version: DB_VERSION, seq: { host: {}, any: 0 }, hosts: [], capabilities: [], integrations: [], activity: [], costVersions: [], cashbacks: [], audit: [] };
  const id = (p: string) => `${p}-${String(++db.seq.any).padStart(5, '0')}`;
  type SeedHost = {
    code: string;
    name: string;
    type: HostType;
    country: string;
    state: Host['operationalState'];
    desc: string;
    caps: [string, string, AvailabilityStatus][];
    integ: Partial<HostIntegration> | null;
    maintenance?: string;
    disabledReason?: string;
    email: string;
    phone: string;
    /** Approved host pricing: [country, method, % rate or null, fixed fee or null]. */
    cost: [string, string, number | null, number | null][];
    /** A change waiting for FinOps: [country, method, fixed fee]. */
    pendingCost?: [string, string, number];
    /** Cashback: [country, method, fields]. */
    cashback?: [string, string, Partial<HostCashback>][];
    secrets?: SecretKind[];
  };
  const rest = (url: string, env: HostEnvironment, auth: AuthMethod, cfg: HostAuthConfig, name: string): Partial<HostIntegration> => ({ integrationName: name, adapterType: 'mobi_rest_v1', apiBaseUrl: url, apiVersion: 'v1', environment: env, authenticationType: auth, authConfig: cfg, timeoutSeconds: 30, connectionConfig: 'Callback URL: https://pay.mobi.example/hooks · IP allowlist: 2 addresses', notes: '' });
  const hosts: SeedHost[] = [
    {
      code: 'HARSYA', email: 'ops@harsya.example', phone: '+62 21 5000 1100', cost: [['ID', 'va', null, 2000], ['ID', 'qris', 0.45, null], ['ID', 'ovo', 1.2, null]], secrets: ['secretKey'], cashback: [['ID', 'qris', { type: 'conditional', amount: 150, currency: 'IDR', condition: { metric: 'gpv', op: '>=', value: 5_000_000_000, evaluationPeriod: 'monthly' } }]], name: 'HARSYA', type: 'payment_aggregator', country: 'ID', state: 'active', desc: 'Indonesian aggregator for virtual accounts, QRIS and e-wallets.',
      caps: [['ID', 'va', 'available'], ['ID', 'qris', 'available'], ['ID', 'ovo', 'available']],
      integ: rest('https://api.harsya.example/v1', 'production', 'oauth2', { tokenUrl: 'https://api.harsya.example/oauth/token', clientId: 'mobi-collections', scope: 'payments' }, 'HARSYA Collections API'),
    },
    {
      code: 'WINPAY', email: 'ops@winpay.example', phone: '+62 21 5555 0101', cost: [['ID', 'va', null, 2500], ['ID', 'bank_transfer_payout', null, 3000]], pendingCost: ['ID', 'bank_transfer_payout', 2750], secrets: ['apiKey', 'secretKey', 'portalPassword'], cashback: [['ID', 'va', { type: 'unconditional', amount: 250, status: 'pending_approval', startDate: todayIso(now + 3 * DAY), createdAt: now - 5 * 3600_000, approvedBy: null, approvedAt: null }]], name: 'WINPAY', type: 'payment_aggregator', country: 'ID', state: 'active', desc: 'Virtual accounts and bank payouts in Indonesia.',
      caps: [['ID', 'va', 'available'], ['ID', 'bank_transfer_payout', 'available']],
      integ: rest('https://api.winpay.example/v2', 'production', 'api_key_secret', { keyHeader: 'X-Api-Key', signature: 'HMAC-SHA256' }, 'WINPAY Gateway API'),
    },
    {
      code: 'LINKQU', email: 'support@linkqu.example', phone: '+62 21 2900 7788', cost: [['ID', 'bank_transfer_payout', null, 2800]], secrets: ['apiKey'], name: 'LINKQU', type: 'payment_aggregator', country: 'ID', state: 'disabled', desc: 'Payout and e-wallet aggregator; sandbox testing in progress.',
      caps: [['ID', 'bank_transfer_payout', 'available'], ['ID', 'dana', 'available'], ['ID', 'va', 'unavailable']],
      integ: rest('https://sandbox.linkqu.example/api', 'sandbox', 'api_key_secret', { keyHeader: 'X-Linkqu-Key', signature: 'HMAC-SHA256' }, 'LINKQU Payout API'), disabledReason: 'Sandbox testing; not ready for production.',
    },
    {
      code: 'PBB', email: 'merchantservices@publicbank.example', phone: '+60 3 2176 6000', cost: [['MY', 'fpx', 0.6, null], ['MY', 'cards', 1.5, null], ['MY', 'bank_transfer_payout', null, 1.5]], name: 'Public Bank', type: 'bank', country: 'MY', state: 'active', desc: 'FPX, card acquiring and bank payouts in Malaysia.',
      caps: [['MY', 'fpx', 'available'], ['MY', 'cards', 'available'], ['MY', 'bank_transfer_payout', 'available']],
      integ: { ...rest('https://h2h.publicbank.example/gateway', 'production', 'mtls', {}, 'Public Bank Host-to-Host'), adapterType: 'mobi_iso8583' },
    },
    {
      code: 'SAIGONPAY', email: 'partners@saigonpaylink.example', phone: '+84 28 3822 4400', cost: [], name: 'Saigon PayLink', type: 'payment_gateway', country: 'VN', state: 'disabled', desc: 'Vietnam provider for VietQR and MoMo (sample).',
      caps: [['VN', 'vietqr', 'available'], ['VN', 'momo', 'available']],
      integ: { ...rest('https://api.saigonpaylink.example', 'sandbox', 'oauth2', { clientId: 'mobi-vn' }, 'Saigon PayLink API') }, disabledReason: 'Integration not finished.',
    },
    {
      code: 'CIMBCOLLECT', email: 'collect.ops@cimb.example', phone: '+60 3 2261 8888', cost: [['MY', 'duitnow_qr', 0.4, null]], secrets: ['apiKey'], name: 'CIMB Collect', type: 'bank', country: 'MY', state: 'maintenance', desc: 'DuitNow QR collections in Malaysia.',
      caps: [['MY', 'duitnow_qr', 'available']],
      integ: rest('https://collect.cimb.example/api', 'production', 'api_key', { keyHeader: 'X-Api-Key' }, 'CIMB Collect API'), maintenance: 'Provider certificate rotation announced for tonight.',
    },
  ];
  let i = 0;
  for (const s of hosts) {
    i += 1;
    db.seq.host[s.country] = (db.seq.host[s.country] ?? 0) + 1;
    const hostId = `PTR-${s.country}-${String(db.seq.host[s.country]).padStart(3, '0')}`;
    const created = now - (40 - i * 3) * DAY;
    const host: Host = {
      id: hostId, hostCode: s.code, name: s.name, description: s.desc, hostType: s.type, registrationCountry: s.country,
      ownerTeam: `Tech Ops – ${countryName(s.country)}`, notes: 'Sample record for the prototype; not a live integration.', draft: false,
      contactEmail: s.email, contactPhone: s.phone, escalationContact: '',
      secrets: Object.fromEntries((s.secrets ?? []).map((k) => [k, { last4: hash(`${s.code}:${k}`).toString(36).toUpperCase().padStart(4, '0').slice(-4), setAt: created + 2 * DAY, setBy: TECH }])),
      operationalState: s.state, maintenance: s.maintenance ? { reason: s.maintenance, until: now + 0.5 * DAY, since: now - 2 * 3600_000, by: TECH } : null,
      disabledReason: s.disabledReason ?? null, createdAt: created, updatedAt: now - i * 3600_000, createdBy: TECH, updatedBy: TECH, sample: true,
    };
    db.hosts.push(host);
    const act = (at: number, action: string, details: string) => db.activity.push({ id: id('ACT'), hostId, hostName: s.name, action, performedBy: TECH, timestamp: at, details });
    const audit = (ref: CostVersion | HostCashback, item: HostAuditItem, action: HostAuditAction, at: number, user: string, role: string, previous: string, next: string) =>
      db.audit.push({ id: id('HAU'), at, user, role, action, item, hostId, hostName: s.name, country: ref.country, flow: ref.flow, methodCode: ref.methodCode, methodName: methodName(ref.country, ref.methodCode), version: ref.version, refId: ref.id, previous, next, status: action === 'submitted' && ref.status !== 'pending_approval' ? 'pending_approval' : ref.status, reason: null });
    act(created, 'Host created', `${s.name} (${s.code}) · ${hostTypeName(s.type)}`);
    for (const [country, method, availability] of s.caps) {
      const m = hostMethods(country).find((x) => x.code === method)!;
      db.capabilities.push({ id: id('CAP'), hostId, countryCode: country, paymentMethodCode: method, paymentFlow: m.flow, supportedCurrencies: [hostCountries().find((x) => x.code === country)!.currency], availabilityStatus: availability, createdAt: created, updatedAt: created });
    }
    act(created + 60_000, 'Payment methods added', s.caps.map(([c, m]) => `${methodName(c, m)} (${countryName(c)})`).join(', '));
    if (s.integ) {
      const integ: HostIntegration = {
        id: id('INT'), hostId, integrationName: '', adapterType: 'mobi_rest_v1', apiBaseUrl: '', apiVersion: '', environment: 'sandbox', authenticationType: null, authConfig: {},
        timeoutSeconds: 30, connectionConfig: '', notes: '', portalUsername: s.secrets?.includes('portalPassword') ? 'mobi_ops' : '', updatedAt: created + 2 * DAY, ...s.integ,
      };
      db.integrations.push(integ);
      act(created + 2 * DAY, 'Integration details updated', `${integ.integrationName} · ${integ.environment === 'production' ? 'Production' : 'Sandbox'}`);
    }
    const costStart = todayIso(created + 3 * DAY);
    const costVersion = (country: string, method: string, pct: number | null, fee: number | null, extra: Partial<CostVersion>): CostVersion => ({
      flow: hostMethods(country).find((x) => x.code === method)!.flow, methodCode: method, subMerchantId: null, vaBanks: [],
      technique: pct !== null ? 'variable_rate' : 'fixed_fee', currency: ONBOARDING_COUNTRIES[country].currency, mdrPct: pct, fixedFee: fee, minimumFee: null,
      volumePeriod: null, tiers: null, historical: null, startDate: costStart, endDate: null,
      id: id('CST'), hostId, country, applicationId: `${hostId}:${country}`, version: 1, status: 'active', usd: null, source: 'change', settlementSnapshot: null, editOf: null,
      createdBy: CS, createdById: 'U-21', createdRole: 'cs', createdAt: created + 2 * DAY, approvedBy: FINOPS, approvedAt: created + 3 * DAY, approvalComment: null, tierBasis: null, enabled: true,
      rejectedBy: null, rejectedAt: null, rejectionReason: null, cancelledBy: null, cancelledAt: null, ...extra,
    });
    for (const [country, method, pct, fee] of s.cost) {
      const v = costVersion(country, method, pct, fee, {});
      db.costVersions.push(v);
      act(created + 3 * DAY, 'Host pricing approved', `${methodName(country, method)} v1: ${costSummary(v)} · approved by FinOps`);
      audit(v, 'pricing', 'submitted', created + 2 * DAY, CS, 'Customer Support', 'No host pricing', costSummary(v));
      audit(v, 'pricing', 'approved', created + 3 * DAY, FINOPS, 'FinOps', 'No host pricing', costSummary(v));
    }
    if (s.pendingCost) {
      const [country, method, fee] = s.pendingCost;
      const prev = db.costVersions.find((x) => x.hostId === hostId && x.country === country && x.methodCode === method)!;
      const v = costVersion(country, method, null, fee, { version: 2, status: 'pending_approval', startDate: todayIso(now + 6 * DAY), createdAt: now - 3 * 3600_000, approvedBy: null, approvedAt: null, editOf: prev.id });
      db.costVersions.push(v);
      act(now - 3 * 3600_000, 'Host pricing submitted', `${methodName(country, method)} v2: ${costSummary(v)} from ${fmtDay(v.startDate)}. Waiting for FinOps.`);
      audit(v, 'pricing', 'submitted', v.createdAt, CS, 'Customer Support', `${costSummary(prev)} (v1)`, costSummary(v));
    }
    for (const [country, method, extra] of s.cashback ?? []) {
      const c: HostCashback = {
        country, flow: hostMethods(country).find((x) => x.code === method)!.flow, methodCode: method, enabled: true, type: 'unconditional', amount: 0, currency: ONBOARDING_COUNTRIES[country].currency,
        condition: null, startDate: costStart, endDate: null, id: id('CBK'), hostId, applicationId: `${hostId}:${country}`, subMerchantId: null, vaBanks: [], version: 1, status: 'active', editOf: null,
        createdBy: CS, createdById: 'U-21', createdRole: 'cs', createdAt: created + 2 * DAY, approvedBy: FINOPS, approvedAt: created + 3 * DAY, approvalComment: null,
        rejectedBy: null, rejectedAt: null, rejectionReason: null, cancelledBy: null, cancelledAt: null, ...extra,
      };
      db.cashbacks.push(c);
      const pending = c.status === 'pending_approval';
      act(c.createdAt, 'Cashback submitted', `${methodName(country, method)} v${c.version}: ${cashbackSummary(c)} from ${fmtDay(c.startDate)}.${pending ? ' Waiting for FinOps.' : ''}`);
      audit(c, 'cashback', 'submitted', c.createdAt, CS, 'Customer Support', 'No cashback', cashbackSummary(c));
      if (!pending) {
        act(c.approvedAt!, 'Cashback approved', `${methodName(country, method)} v${c.version} · approved by FinOps`);
        audit(c, 'cashback', 'approved', c.approvedAt!, FINOPS, 'FinOps', 'No cashback', cashbackSummary(c));
      }
    }
    if (s.state === 'active' || s.state === 'maintenance') act(created + 4 * DAY, 'Host enabled', 'Eligible for routing once Routing Management exists; no routing rules were created.');
    if (s.state === 'maintenance') act(now - 2 * 3600_000, 'Maintenance started', `Reason: ${s.maintenance}`);
    if (s.state === 'disabled' && s.disabledReason) act(created + 4 * DAY, 'Host disabled', `Reason: ${s.disabledReason}`);
  }
  return db;
}
