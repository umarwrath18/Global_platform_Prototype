import { fmtDay, pricingShort, pricingSummary, techniqueLabel, usdRateFor } from '../merchants/products';
import { cashbackFor, CostVersion, HostCashback, hostFee } from '../hosts/host-pricing';
import {
  CurrencyAmount,
  DetailField,
  DetailSection,
  fmtDate,
  fmtDateTime,
  fmtMoney,
  IpnAttempt,
  MerchantTxnDetail,
  MerchantTxnListResponse,
  MerchantTxnRow,
  PathStep,
  PathStepKey,
  PAYMENT_TYPE_LABEL,
  PAYMENT_TYPE_ORDER,
  PaymentType,
  paymentTypeOf,
  SETTLEMENT_STATE_LABEL,
  SettlementState,
  SettlementView,
  TimelineEntry,
  TXN_FLAG_LABEL,
  TXN_FLOWS,
  TXN_PAGE_SIZES,
  TXN_STATUS_LABEL,
  TXN_STATUSES,
  TxnAuditEntry,
  TxnDetail,
  TxnExport,
  TxnFlag,
  TxnFlow,
  TxnListResponse,
  TxnListRow,
  TxnNote,
  TxnRange,
  TxnStatus,
  TxnSummary,
  TYPE_COLUMNS,
} from '../transactions/transactions';
import type { TxnSource } from './merchant-server';
import type { AgentReportFilter, AgentSnapshot } from './agent-server';
import { AgentReport, AgentReportRow, agentFeeEligible, agentFeeSummary, calculateAgentFee } from '../agents/agent-fees';
import type { ErrorHostSnapshot, ErrorTxn } from './error-server';
import { hostForMethod } from './error-server';
import type { TxnErrorView } from '../errors/error-taxonomy';
import { generateTables, hash, statusAt, TxnDetailRecord, TxnRecord, TxnTables, updatedAt } from './transaction-data';

// Simulated Transaction Management API, phase 1 (docs/transaction-management-phase-1.md):
// lists per flow, details, export, notes and investigation flags, for internal staff; and the
// merchant's own view for the Merchant Portal. Like the other simulated services it enforces every
// rule itself: team permissions, country scope, masking and validation are never left to the UI.

const OPS_KEY = 'mobi.gp.txnops';
const OPS_VERSION = 1;
const MAX_EXPORT_ROWS = 50_000;
const MAX_CUSTOM_DAYS = 93;

/** Teams that can use Transactions (Security Admin can't; merchants use the Merchant Portal). */
type TxnTeam = 'sales' | 'risk' | 'cs' | 'finops';
const VIEW_TEAMS: TxnTeam[] = ['sales', 'risk', 'cs', 'finops'];
/** Proposed §4 matrix (decision: as proposed). */
const FEE_TEAMS: TxnTeam[] = ['sales', 'cs', 'finops'];
/** Teams that can download a sales slip or payment advice to resend to a merchant. */
const DOCUMENT_TEAMS: TxnTeam[] = ['sales', 'cs'];
const DEVICE_TEAMS: TxnTeam[] = ['risk'];
const EXPORT_TEAMS: TxnTeam[] = ['sales', 'risk', 'cs', 'finops'];
const TEAM_LABEL: Record<TxnTeam, string> = { sales: 'Customer Support', risk: 'Risk', cs: 'Customer Support', finops: 'FinOps' };

export interface TxnCaller {
  userId: string;
  name: string;
  team?: string | null;
  /** Countries the login's account can access (codes). */
  countries?: string[];
  /** Viewer logins can look but not add notes or flags. */
  readOnly?: boolean;
  merchantId?: string | null;
}

export interface TransactionServerOptions {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  auth: { authenticate(token: string | null, portal?: 'internal' | 'merchant'): Promise<{ ok: true; caller: TxnCaller } | { ok: false; response: Reply }> };
  /** Live MIDs (merchant data). */
  sources: () => TxnSource[];
  /** Hosts: each transaction's provider is attributed to the host registered for its method. */
  hosts?: () => TxnHostSnapshot;
  /** Error taxonomy: what a failed transaction's host error maps to (stored on first resolution). */
  errors?: { resolveTransaction(t: ErrorTxn): TxnErrorView };
  /** Agent Fees: which agent brought each merchant and its approved agent fees. */
  agents?: () => AgentSnapshot;
  /** When true, a login works only as its own team (only `admin` may switch). Default true. */
  fixedTeams?: boolean;
  now?: () => number;
}

interface Reply {
  status: number;
  body: unknown;
}

class TxnError {
  constructor(
    readonly status: number,
    readonly body: { code: string; message?: string },
  ) {}
}
const fail = (status: number, code: string, message?: string): never => {
  throw new TxnError(status, message ? { code, message } : { code });
};

interface FlagRec {
  transactionId: string;
  flag: 'investigation';
  reason: string;
  ticket: string | null;
  raisedBy: string;
  raisedAt: number;
  clearedBy: string | null;
  clearedAt: number | null;
  resolution: string | null;
}

interface OpsDb {
  version: number;
  seq: number;
  notes: (TxnNote & { transactionId: string })[];
  flags: FlagRec[];
  audit: TxnAuditEntry[];
}

interface Who {
  caller: TxnCaller;
  team: TxnTeam;
  countries: Set<string>;
}

interface Filters {
  flow: TxnFlow;
  type: PaymentType | null;
  country: string | null;
  currency: string | null;
  gmid: string | null;
  sub: string | null;
  method: string | null;
  provider: string | null;
  status: TxnStatus | null;
  flag: TxnFlag | null;
  amountMin: number | null;
  amountMax: number | null;
  from: number;
  to: number;
  q: string;
  /** Pay-in settlement state (successful pay-ins only). */
  settlement: SettlementState | null;
  sort: 'created' | 'amount' | 'updated';
  dir: 'asc' | 'desc';
}

export class TransactionServer {
  private readonly now: () => number;
  private cache: { key: string; tables: TxnTables } | null = null;

  constructor(private readonly opts: TransactionServerOptions) {
    this.now = opts.now ?? Date.now;
  }

  static handles(path: string) {
    return /^\/api\/transactions(\/|\?|$)/.test(path);
  }

  async handle(method: string, path: string, body: any, token: string | null, roleHeader: string | null): Promise<Reply> {
    const auth = await this.opts.auth.authenticate(token, 'internal');
    if (!auth.ok) return auth.response;
    try {
      const who = this.who(auth.caller, roleHeader);
      const [rawPath, rawQuery] = path.split('?');
      const q = new URLSearchParams(rawQuery ?? '');
      const [, , flowSeg, id, sub, action] = rawPath.split('/').filter(Boolean);
      const m = method.toUpperCase();
      const flow = TXN_FLOWS.includes(flowSeg as TxnFlow) ? (flowSeg as TxnFlow) : fail(404, 'NOT_FOUND');
      if (m === 'GET' && !id) return ok(this.list(who, flow, q));
      if (m === 'GET' && id === 'export' && !sub) return ok(this.export(who, flow, q));
      if (m === 'GET' && id && !sub) return ok(this.detail(who, flow, id));
      if (m === 'POST' && id && sub === 'notes' && !action) return ok(this.addNote(who, flow, id, body), 201);
      if (m === 'POST' && id && sub === 'flag' && !action) return ok(this.raiseFlag(who, flow, id, body), 201);
      if (m === 'POST' && id && sub === 'flag' && action === 'clear') return ok(this.clearFlag(who, flow, id, body));
      return fail(404, 'NOT_FOUND');
    } catch (e) {
      if (e instanceof TxnError) return { status: e.status, body: e.body };
      throw e;
    }
  }

  /** Prototype/QA: restores the demo state (notes, flags and the audit log). */
  resetAll() {
    this.opts.storage.removeItem(OPS_KEY);
    this.cache = null;
  }

  /** Failed and expired transactions with a final outcome now (the error taxonomy's unmapped register). */
  failures(): ErrorTxn[] {
    const now = this.now();
    const out: ErrorTxn[] = [];
    for (const flow of TXN_FLOWS) for (const t of this.rows(flow)) if (t.outcome !== 'successful' && t.finalAt <= now) out.push(errorTxn(t));
    return out;
  }

  /** Prototype/QA: the transaction audit log, newest first. */
  auditLog(): TxnAuditEntry[] {
    return [...this.ops().audit].reverse();
  }

  /**
   * Merchant-wise Agent Fees Settlement Report (server-side use only; the agent fee service checks
   * access). Eligible transactions of merchants that have an agent: successful pay-ins, and
   * successful, pending or processing payouts, created between `from` and `to` (inclusive, UTC days).
   */
  agentReport(f: AgentReportFilter): AgentReport {
    const now = this.now();
    const out: AgentReportRow[] = [];
    const totals = new Map<string, { currency: string; count: number; withFee: number; fees: number }>();
    const owner = new Map<string, { id: string; name: string }>();
    for (const a of this.opts.agents?.().agents ?? []) for (const g of a.merchants) if (!owner.has(g)) owner.set(g, { id: a.id, name: a.name });
    for (const flow of TXN_FLOWS) {
      if (f.flow && f.flow !== flow) continue;
      for (const t of this.rows(flow)) {
        if (t.agentFee === undefined) continue;
        if (f.gmid && t.gmid !== f.gmid) continue;
        if (f.country && t.country !== f.country) continue;
        if (f.agentId && (t.agentFee?.agentId ?? owner.get(t.gmid)?.id) !== f.agentId) continue;
        const day = new Date(t.createdAt).toISOString().slice(0, 10);
        if (day < f.from || day > f.to) continue;
        const status = statusAt(t, now);
        if (!agentFeeEligible(flow, status)) continue;
        if (f.feeOnly && !t.agentFee) continue;
        const tot = totals.get(t.currency) ?? { currency: t.currency, count: 0, withFee: 0, fees: 0 };
        tot.count++;
        if (t.agentFee) {
          tot.withFee++;
          tot.fees += t.agentFee.fee;
        }
        totals.set(t.currency, tot);
        out.push({
          transactionId: t.id, invoiceId: t.invoiceId, createdAt: t.createdAt, merchantName: t.merchantName, gmid: t.gmid, mid: t.masterMid,
          subMerchantName: t.subMerchantName, country: t.country, flow, methodName: t.methodName, status: TXN_STATUS_LABEL[status], currency: t.currency,
          amount: t.amount, mdrFee: t.fee, agentName: t.agentFee?.agentName ?? owner.get(t.gmid)?.name ?? null, agentFee: t.agentFee,
        });
      }
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    const LIMIT = 2000;
    return {
      rows: out.slice(0, LIMIT),
      totals: [...totals.values()].map((x) => ({ ...x, fees: Math.round(x.fees * 100) / 100 })).sort((a, b) => a.currency.localeCompare(b.currency)),
      truncated: out.length > LIMIT,
    };
  }

  // ------------------------------------------------------------- caller

  private who(caller: TxnCaller, roleHeader: string | null): Who {
    const fixed = this.opts.fixedTeams ?? true;
    const own = caller.team === 'sales' || !caller.team ? 'cs' : caller.team;
    const switchable = !fixed || own === 'admin';
    const raw = switchable ? (roleHeader === 'sales' ? 'cs' : roleHeader) || 'cs' : own;
    if (raw === 'security') fail(403, 'ROLE_NOT_PERMITTED', 'Security Admin has no access to transactions.');
    if (!VIEW_TEAMS.includes(raw as TxnTeam)) fail(403, 'ROLE_NOT_PERMITTED', 'Your team has no access to transactions.');
    return { caller, team: raw as TxnTeam, countries: new Set(caller.countries ?? ['MY', 'ID', 'VN']) };
  }

  // ------------------------------------------------------------- data

  private tables(): TxnTables {
    const sources = this.opts.sources();
    const day = new Date(this.now());
    const hosts = this.opts.hosts?.() ?? null;
    const agents = this.opts.agents?.() ?? null;
    const key = `${day.getFullYear()}-${day.getMonth()}-${day.getDate()}|${hash(JSON.stringify(sources))}|${hosts ? hash(JSON.stringify(hosts)) : ''}|${agents ? hash(JSON.stringify(agents)) : ''}`;
    if (this.cache?.key !== key) {
      const tables = generateTables(sources, this.now());
      if (hosts) {
        attributeHosts(tables, hosts);
        priceHosts(tables, hosts);
      }
      if (agents) priceAgents(tables, agents);
      this.cache = { key, tables };
    }
    return this.cache.tables;
  }

  /** Rows of one flow visible at this moment (created before now). */
  private rows(flow: TxnFlow): TxnRecord[] {
    const now = this.now();
    return this.tables()[flow].filter((t) => t.createdAt <= now);
  }

  private find(flow: TxnFlow, id: string, countries: Set<string> | null, merchantId: string | null = null): TxnRecord {
    const t = this.tables().byId.get(String(id).toUpperCase());
    // Not found, another flow, a country outside the caller's access or another merchant: all look the same.
    if (!t || t.flow !== flow || t.createdAt > this.now() || (countries && !countries.has(t.country)) || (merchantId && t.gmid !== merchantId)) fail(404, 'NOT_FOUND', 'Transaction not found.');
    return t!;
  }

  private detailRec(t: TxnRecord): TxnDetailRecord | undefined {
    // The tables are already built for this request (rows() / find() ran first); reuse them per row.
    return (this.cache?.tables ?? this.tables()).details[t.paymentType].get(t.id);
  }

  private ops(): OpsDb {
    try {
      const db = JSON.parse(this.opts.storage.getItem(OPS_KEY) ?? 'null') as OpsDb | null;
      if (db?.version === OPS_VERSION) return db;
    } catch {
      // Unreadable: start empty (sample data holds nothing else).
    }
    return { version: OPS_VERSION, seq: 0, notes: [], flags: [], audit: [] };
  }

  private saveOps(db: OpsDb) {
    this.opts.storage.setItem(OPS_KEY, JSON.stringify(db));
  }

  private audit(db: OpsDb, who: Who, transactionId: string | null, action: string, detail: string) {
    db.seq++;
    db.audit.push({ id: `TA-${db.seq}`, at: this.now(), actor: who.caller.name, team: TEAM_LABEL[who.team], transactionId, action, detail });
  }

  private openFlag(db: OpsDb, id: string) {
    return db.flags.find((f) => f.transactionId === id && !f.clearedAt) ?? null;
  }

  private flagsOf(t: TxnRecord, db: OpsDb): TxnFlag[] {
    const out: TxnFlag[] = [];
    if (this.openFlag(db, t.id)) out.push('investigation');
    if (t.lateSuccessAt !== null && t.lateSuccessAt <= this.now()) out.push('status_conflict');
    if (t.reasonCode === 'MOBI-SUSPENDED') out.push('merchant_suspended');
    return out;
  }

  // ------------------------------------------------------------- filters

  private filters(q: URLSearchParams, flow: TxnFlow, allowed: Set<string>, internal: boolean): Filters {
    const now = this.now();
    const range = (q.get('range') || '24h') as TxnRange;
    let from: number;
    let to = now;
    const startOfDay = (t: number) => {
      const d = new Date(t);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    };
    switch (range) {
      case '1h':
        from = now - 3_600_000;
        break;
      case '24h':
        from = now - 86_400_000;
        break;
      case 'today':
        from = startOfDay(now);
        break;
      case '7d':
        from = startOfDay(now) - 6 * 86_400_000;
        break;
      case '30d':
        from = startOfDay(now) - 29 * 86_400_000;
        break;
      case 'custom': {
        const f = Date.parse(q.get('from') ?? '');
        const t = Date.parse(q.get('to') ?? '');
        if (!Number.isFinite(f) || !Number.isFinite(t) || f > t) fail(400, 'VALIDATION_FAILED', 'Choose a valid date range.');
        if (t - f > MAX_CUSTOM_DAYS * 86_400_000) fail(400, 'VALIDATION_FAILED', `Choose a range of ${MAX_CUSTOM_DAYS} days or less.`);
        from = f;
        to = t;
        break;
      }
      default:
        return fail(400, 'VALIDATION_FAILED', 'Unknown date range.');
    }
    const type = (q.get('type') || null) as PaymentType | null;
    if (type && !PAYMENT_TYPE_LABEL[flow][type]) fail(400, 'VALIDATION_FAILED', 'Unknown payment type.');
    const country = q.get('country')?.toUpperCase() || null;
    if (country && !allowed.has(country)) fail(400, 'VALIDATION_FAILED', 'Choose a country you can access.');
    const status = (q.get('status') || null) as TxnStatus | null;
    if (status && !TXN_STATUSES.includes(status)) fail(400, 'VALIDATION_FAILED', 'Unknown status.');
    const flag = internal ? ((q.get('flag') || null) as TxnFlag | null) : null;
    if (flag && !TXN_FLAG_LABEL[flag]) fail(400, 'VALIDATION_FAILED', 'Unknown flag.');
    const amt = (k: string) => {
      const v = q.get(k);
      if (v === null || v === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) fail(400, 'VALIDATION_FAILED', 'Enter a valid amount.');
      return n;
    };
    const amountMin = amt('amountMin');
    const amountMax = amt('amountMax');
    const currency = q.get('currency')?.toUpperCase() || null;
    if ((amountMin !== null || amountMax !== null) && !currency && !country) fail(400, 'VALIDATION_FAILED', 'Choose one country or currency to filter by amount.');
    // References are compared without spaces (VA numbers and bank references are often shown grouped).
    const search = (q.get('q') ?? '').replace(/\s+/g, '').toUpperCase();
    if (search.length > 64 || /[^A-Z0-9_.-]/.test(search)) fail(400, 'VALIDATION_FAILED', 'References contain only letters, numbers, dashes, dots and underscores.');
    const settlement = (q.get('settlement') || null) as SettlementState | null;
    if (settlement && !SETTLEMENT_STATE_LABEL[settlement]) fail(400, 'VALIDATION_FAILED', 'Unknown settlement state.');
    const sort = (['created', 'amount', 'updated'].includes(q.get('sort') ?? '') ? q.get('sort') : 'created') as Filters['sort'];
    return {
      flow,
      type,
      country,
      currency,
      gmid: q.get('merchant') || null,
      sub: q.get('subMerchant') || null,
      method: q.get('method') || null,
      provider: internal ? q.get('provider') || null : null,
      status,
      flag,
      amountMin,
      amountMax,
      from,
      to,
      q: search,
      settlement: flow === 'payin' ? settlement : null,
      sort,
      dir: q.get('dir') === 'asc' ? 'asc' : 'desc',
    };
  }

  /**
   * Applies the filters. An ID search (exact Transaction ID or Invoice ID) ignores every other
   * filter and the date range, so an ID always finds its record (SF-1); the caller's country scope
   * still applies.
   */
  private apply(rows: TxnRecord[], f: Filters, db: OpsDb | null, partialId = false): TxnRecord[] {
    const now = this.now();
    // The Merchant Portal keeps its partial Transaction ID match (My Transactions, Batch 4).
    // Any reference finds the record: Mobi Ref ID, Merchant Ref ID or the bank's reference.
    if (f.q) return rows.filter((t) => (partialId ? t.id.includes(f.q) : t.id === f.q) || t.invoiceId.toUpperCase() === f.q || bankReference(t, this.detailRec(t), statusAt(t, now))?.replace(/\s+/g, '').toUpperCase() === f.q).sort((a, b) => b.createdAt - a.createdAt);
    const out = rows.filter(
      (t) =>
        t.createdAt >= f.from &&
        t.createdAt <= f.to &&
        (!f.type || t.paymentType === f.type) &&
        (!f.country || t.country === f.country) &&
        (!f.currency || t.currency === f.currency) &&
        (!f.gmid || t.gmid === f.gmid) &&
        (!f.sub || (f.sub === 'master' ? t.subMerchantId === null : t.subMerchantId === f.sub)) &&
        (!f.method || t.methodCode === f.method) &&
        (!f.provider || t.providerId === f.provider) &&
        (!f.status || statusAt(t, now) === f.status) &&
        (f.amountMin === null || t.amount >= f.amountMin) &&
        (f.amountMax === null || t.amount <= f.amountMax) &&
        (!f.flag || (db !== null && this.flagsOf(t, db).includes(f.flag))) &&
        (!f.settlement || settlementView(t, statusAt(t, now), now)?.state === f.settlement),
    );
    const key = (t: TxnRecord) => (f.sort === 'amount' ? t.amount : f.sort === 'updated' ? updatedAt(t, now) : t.createdAt);
    const dir = f.dir === 'asc' ? 1 : -1;
    return out.sort((a, b) => (key(a) - key(b)) * dir || (b.createdAt - a.createdAt));
  }

  private page<T>(rows: T[], q: URLSearchParams) {
    const pageSize = Number(q.get('pageSize') ?? 25);
    const page = Number(q.get('page') ?? 1);
    if (!TXN_PAGE_SIZES.includes(pageSize) || !Number.isInteger(page) || page < 1) fail(400, 'VALIDATION_FAILED', 'Invalid page.');
    return { items: rows.slice((page - 1) * pageSize, page * pageSize), page, pageSize };
  }

  // ------------------------------------------------------------- internal list

  private list(who: Who, flow: TxnFlow, q: URLSearchParams): TxnListResponse {
    const f = this.filters(q, flow, who.countries, true);
    const db = this.ops();
    const scoped = this.rows(flow).filter((t) => who.countries.has(t.country));
    const rows = this.apply(scoped, f, db);
    let otherFlowMatch: TxnFlow | null = null;
    if (f.q && !rows.length) {
      const other: TxnFlow = flow === 'payin' ? 'payout' : 'payin';
      if (this.apply(this.rows(other).filter((t) => who.countries.has(t.country)), f, null).length) otherFlowMatch = other;
    }
    const { items, page, pageSize } = this.page(rows, q);
    const seeFees = FEE_TEAMS.includes(who.team);
    const columns = f.type ? (TYPE_COLUMNS[flow][f.type] ?? []) : [];
    const now = this.now();
    return {
      items: items.map((t) => this.listRow(t, db, seeFees, columns.length ? f.type : null, now)),
      total: rows.length,
      page,
      pageSize,
      summary: summarise(rows, now),
      typeColumns: columns,
      options: this.options(scoped, f.country, flow),
      otherFlowMatch,
      can: { export: EXPORT_TEAMS.includes(who.team), seeFees },
      sampleData: true,
    };
  }

  private listRow(t: TxnRecord, db: OpsDb, seeFees: boolean, type: PaymentType | null, now: number): TxnListRow {
    const status = statusAt(t, now);
    const row: TxnListRow = {
      transactionId: t.id,
      invoiceId: t.invoiceId,
      flow: t.flow,
      createdAt: t.createdAt,
      updatedAt: updatedAt(t, now),
      completedAt: status === 'successful' || status === 'failed' || status === 'expired' ? t.finalAt : null,
      merchantName: t.merchantName,
      gmid: t.gmid,
      subMerchantName: t.subMerchantName,
      mid: t.subMerchantMid ?? t.masterMid,
      country: t.country,
      countryName: t.countryName,
      methodCode: t.methodCode,
      methodName: t.methodName,
      paymentType: t.paymentType,
      providerName: t.providerName,
      amount: t.amount,
      currency: t.currency,
      status,
      flags: this.flagsOf(t, db),
      ...(status === 'successful' && t.settlementHeld ? { settlementHeld: true } : {}),
    };
    if (seeFees) {
      row.fee = status === 'successful' ? t.fee : null;
      row.net = status === 'successful' && t.fee !== null ? netOf(t) : null;
    }
    if (type) row.typeValues = typeValues(this.detailRec(t));
    if (t.flow === 'payin') row.settlement = settlementView(t, status, now);
    const d = this.detailRec(t);
    row.methodDetail = methodDetail(d);
    if (t.flow === 'payin') row.customerName = t.customer.name ?? null;
    else row.beneficiary = beneficiaryOf(d);
    return row;
  }

  private options(rows: TxnRecord[], country: string | null, flow: TxnFlow) {
    const sources = this.opts.sources();
    const countries = new Map<string, { code: string; name: string; currency: string }>();
    const merchants = new Map<string, string>();
    const subs = new Map<string, { id: string; name: string; gmid: string }>();
    const methods = new Map<string, { code: string; name: string; type: PaymentType; country: string }>();
    const providers = new Map<string, string>();
    const types = new Set<PaymentType>();
    const allowed = new Set(rows.map((r) => r.country));
    for (const s of sources) {
      if (!allowed.has(s.country) && rows.length) continue;
      countries.set(s.country, { code: s.country, name: s.countryName, currency: s.currency });
      if (country && s.country !== country) continue;
      merchants.set(s.gmid, s.merchantName);
      if (flow === 'payin') for (const sm of s.subMerchants) subs.set(sm.id, { id: sm.id, name: sm.name, gmid: s.gmid });
      for (const p of s.products.filter((x) => x.flow === flow)) {
        const type = paymentTypeOf(p.methodCode, flow);
        methods.set(`${s.country}:${p.methodCode}`, { code: p.methodCode, name: p.methodName, type, country: s.country });
        types.add(type);
      }
    }
    for (const r of rows) if (!country || r.country === country) providers.set(r.providerId, r.providerName);
    return {
      countries: [...countries.values()].sort((a, b) => a.name.localeCompare(b.name)),
      merchants: [...merchants].map(([gmid, name]) => ({ gmid, name })).sort((a, b) => a.name.localeCompare(b.name)),
      subMerchants: [...subs.values()].sort((a, b) => a.name.localeCompare(b.name)),
      methods: dedupeMethods([...methods.values()]),
      providers: [...providers].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      paymentTypes: PAYMENT_TYPE_ORDER[flow].filter((t) => types.has(t)),
    };
  }

  // ------------------------------------------------------------- export

  private export(who: Who, flow: TxnFlow, q: URLSearchParams): TxnExport {
    if (!EXPORT_TEAMS.includes(who.team)) fail(403, 'ROLE_NOT_PERMITTED', 'Your team cannot export transactions.');
    const f = this.filters(q, flow, who.countries, true);
    const db = this.ops();
    const rows = this.apply(this.rows(flow).filter((t) => who.countries.has(t.country)), f, db);
    if (rows.length > MAX_EXPORT_ROWS) fail(413, 'EXPORT_TOO_LARGE', `Exports are limited to ${MAX_EXPORT_ROWS.toLocaleString('en-US')} rows. Narrow the filters and try again.`);
    const seeFees = FEE_TEAMS.includes(who.team);
    const now = this.now();
    const header = ['Created', 'Mobi Ref ID', 'Merchant Ref ID', 'Flow', 'Merchant', 'GMID', 'Sub-merchant', 'MID', 'Country', 'Payment type', 'Payment method', 'Provider', 'Amount', 'Currency', 'Status', 'Status reason', 'Completed', 'Last updated', 'Flags', 'Provider reference', 'Mobi request ID'];
    if (seeFees) header.push('Fee (MDR)', flow === 'payin' ? 'Net amount' : 'Total debited', 'Pricing version', 'Technique');
    const iso = (t: number | null) => (t === null ? '' : new Date(t).toISOString());
    const lines = rows.map((t) => {
      const status = statusAt(t, now);
      const final = status === 'successful' || status === 'failed' || status === 'expired';
      const cells = [
        iso(t.createdAt),
        t.id,
        t.invoiceId,
        flow === 'payin' ? 'Pay-in' : 'Payout',
        t.merchantName,
        t.gmid,
        t.subMerchantName ?? '',
        t.subMerchantMid ?? t.masterMid,
        t.countryName,
        PAYMENT_TYPE_LABEL[flow][t.paymentType] ?? '',
        t.methodName,
        t.providerName,
        t.amount.toFixed(dec(t.currency)),
        t.currency,
        TXN_STATUS_LABEL[status],
        final ? (t.reasonText ?? '') : '',
        iso(final ? t.finalAt : null),
        iso(updatedAt(t, now)),
        this.flagsOf(t, db).map((x) => TXN_FLAG_LABEL[x]).join('; '),
        t.sentAt !== null && t.sentAt <= now ? (t.providerReference ?? '') : '',
        t.mobiRequestId,
      ];
      if (seeFees) {
        const fee = status === 'successful' ? t.fee : null;
        cells.push(fee === null ? '' : fee.toFixed(dec(t.currency)), fee === null ? '' : netOf(t).toFixed(dec(t.currency)), t.pricing ? `v${t.pricing.version}` : '', t.pricing ? techniqueLabel(t.pricing.technique) : '');
      }
      return cells;
    });
    const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const d = new Date(now);
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
    const scope = f.country ? f.country.toLowerCase() : 'global';
    this.audit(db, who, null, 'Exported transactions', `${flow === 'payin' ? 'Pay-in' : 'Payout'} · ${rows.length} rows · ${describeFilters(f)}`);
    this.saveOps(db);
    return { filename: `mobi-transactions-${flow}-${scope}-${stamp}.csv`, csv, rows: rows.length };
  }

  // ------------------------------------------------------------- details

  private detail(who: Who, flow: TxnFlow, id: string): TxnDetail {
    const t = this.find(flow, id, who.countries);
    const db = this.ops();
    this.audit(db, who, t.id, 'Viewed details', 'Opened the transaction details, including references.');
    this.saveOps(db);
    const now = this.now();
    const status = statusAt(t, now);
    const d = this.detailRec(t);
    const seeFees = FEE_TEAMS.includes(who.team);
    const seeDevice = DEVICE_TEAMS.includes(who.team);
    const final = status === 'successful' || status === 'failed' || status === 'expired';
    const ref = bankReference(t, d, status);
    const sections: DetailSection[] = [
      {
        key: 'references',
        title: 'References',
        fields: compact([
          { label: 'Mobi Ref ID', value: t.id },
          { label: 'Merchant Ref ID', value: t.invoiceId },
          { label: bankReferenceLabel(d), value: ref ?? (final ? '—' : 'Not yet issued') },
          t.subMerchantMid ? { label: 'Sub MID', value: `${t.subMerchantMid} · ${t.subMerchantName}` } : { label: 'MID', value: t.masterMid },
          { label: 'Paid at', value: status === 'successful' ? fmtDateTime(t.finalAt) : '—' },
        ]),
      },
    ];

    if (flow === 'payin') {
      const c = t.customer;
      const fields: DetailField[] = [];
      if (c.name) fields.push({ label: 'Customer name', value: c.name });
      if (c.reference) fields.push({ label: 'Customer reference', value: c.reference });
      if (c.email) fields.push({ label: 'Customer email', value: maskEmail(c.email) });
      if (c.phone) fields.push({ label: 'Customer phone', value: maskPhone(c.phone) });
      fields.push({ label: 'Payment details', value: paymentDetails(t, d) });
      if (seeDevice && c.ip) fields.push({ label: 'IP address', value: c.ip, restricted: 'Risk' });
      if (seeDevice && c.device) fields.push({ label: 'Device', value: c.device, restricted: 'Risk' });
      sections.push({ key: 'customer', title: 'Customer', fields });
    }

    const ipnStatus = ipnState(t, now);
    sections.push({
      key: 'merchant',
      title: 'Merchant',
      fields: compact([
        { label: 'Merchant', value: t.merchantName, link: { kind: 'merchant', id: t.gmid } },
        { label: 'GMID', value: t.gmid },
        t.subMerchantName ? { label: 'Sub-merchant', value: t.subMerchantName } : null,
        { label: 'MID', value: t.subMerchantMid ?? t.masterMid },
        t.subMerchantMid ? { label: 'Master MID', value: t.masterMid } : null,
        { label: 'Country', value: t.countryName },
        { label: 'Channel', value: t.channel },
        t.description ? { label: 'Description', value: t.description } : null,
        { label: 'IPN status', value: ipnStatus.text, tone: ipnStatus.tone },
        { label: 'IPN callback URL', value: this.ipnUrl(t) || '—' },
      ]),
    });

    // Amount, Fee (MDR) and Net / Total debited are in the summary block at the top of the sheet.
    const mobi: (DetailField | null)[] = [];
    if (seeFees) {
      if (t.pricing) {
        const v = t.pricing.summary;
        const level = t.pricing.level === 'sub_merchant' ? t.subMerchantName : 'Master Merchant';
        if (v) {
          mobi.push({ label: 'Pricing version', value: `v${t.pricing.version} · ${level}`, link: { kind: 'pricing', id: t.applicationId } });
          mobi.push({ label: 'Technique', value: techniqueLabel(t.pricing.technique) });
          mobi.push({ label: 'Rate', value: pricingSummary(v).replace(/^[^:]*:\s*/, '') });
        } else {
          mobi.push({ label: 'Pricing version', value: `No primary pricing · ${level}`, link: { kind: 'pricing', id: t.applicationId } });
        }
        if (t.pricing.promotion) mobi.push({ label: 'Promotion applied', value: `v${t.pricing.promotion.version} · ${t.pricing.promotion.text}` });
        const u = t.pricing.usd;
        if (u) {
          // USD fixed fee traceability (FR-05): USD amount, rate, its date and source, local fee.
          mobi.push({ label: 'USD fee', value: `USD ${u.fixedFeeUsd}` });
          mobi.push({ label: 'FX rate', value: `${u.rate} ${t.currency}/USD` });
          mobi.push({ label: 'Rate date', value: u.rateDate ? `Close of ${fmtDay(u.rateDate)}${u.fallback ? ' (fallback: expected close missing)' : ''}` : '—', tone: u.fallback ? 'warning' : undefined });
          mobi.push({ label: 'Rate source', value: u.source });
          mobi.push({ label: 'Local fee', value: `${t.currency} ${u.localFee.toFixed(dec(t.currency))}` });
        }
      } else {
        mobi.push({ label: 'Pricing version', value: 'No pricing in effect' });
      }
    }
    if (seeFees && t.hostId && status === 'successful') {
      // Host Pricing (PRD Epic 2): simulated from approved host pricing and cashback; not a host invoice.
      const h = t.hostCost;
      const cur = (n: number) => `${t.currency} ${n.toLocaleString('en-GB', { minimumFractionDigits: dec(t.currency), maximumFractionDigits: dec(t.currency) })}`;
      mobi.push({ label: 'Host fee (simulated)', value: h?.pricingVersion ? `${cur(h.fee)} · v${h.pricingVersion} · ${h.feeText}` : (h?.feeText ?? 'No host pricing in effect'), link: { kind: 'host', id: t.hostId } });
      if (h?.cashbackVersion) mobi.push({ label: 'Host cashback (simulated)', value: `${cur(h.cashback)} · v${h.cashbackVersion} · ${h.cashbackText}` });
    }
    if (seeFees && t.agentFee !== undefined && agentFeeEligible(flow, status)) {
      // Agent Fees (PRD Epic 3): simulated from approved agent fees; internal only, never shown to merchants.
      const a = t.agentFee;
      mobi.push({ label: 'Agent fee (simulated)', value: a ? `${t.currency} ${a.fee.toLocaleString('en-GB', { minimumFractionDigits: dec(t.currency), maximumFractionDigits: dec(t.currency) })} · ${a.agentName} · v${a.version} · ${a.agentRate}` : 'Agent fee not configured for this method' , tone: a ? undefined : 'warning' });
    }
    if (final && t.reasonText) mobi.push({ label: 'Status reason', value: t.reasonCode ? `${t.reasonCode} · ${t.reasonText}` : t.reasonText, tone: status === 'expired' ? 'warning' : 'danger' });
    if (t.expiresAt) mobi.push({ label: 'Expires', value: fmtDateTime(t.expiresAt) });
    mobi.push({ label: 'Mobi request ID', value: t.mobiRequestId }, { label: 'Last updated', value: fmtDateTime(updatedAt(t, now)) });
    sections.push({ key: 'mobi', title: 'Mobi', fields: compact(mobi) });
    if (flow === 'payin') {
      const st = settlementView(t, status, now);
      sections.push({
        key: 'settlement',
        title: 'Settlement',
        fields: [
          { label: 'Status', value: st ? SETTLEMENT_STATE_LABEL[st.state] + (st.state === 'on_hold' ? ' (merchant suspended)' : '') : status === 'successful' ? 'Not settled yet' : 'Not applicable', tone: st?.state === 'on_hold' ? 'warning' : undefined },
          { label: st?.state === 'settled' ? 'Settled on' : 'Settlement date', value: st?.date ? fmtDate(st.date) : '—' },
          { label: 'Settlement cycle', value: t.settlementCycle ?? '—' },
          { label: 'Settlement reference', value: '—' },
        ],
      });
    }

    const sent = t.sentAt !== null && t.sentAt <= now;
    sections.push({
      key: 'provider',
      title: 'Provider',
      fields: compact([
        { label: 'Provider', value: t.providerName },
        { label: 'Provider reference', value: sent ? (t.providerReference ?? '—') : 'Not sent' },
        { label: 'Provider response code', value: final && t.providerResponse ? t.providerResponse.code : '—' },
        { label: 'Provider response message', value: final && t.providerResponse ? t.providerResponse.message : '—' },
        { label: 'Sent to provider at', value: sent ? fmtDateTime(t.sentAt!, true) : '—' },
      ]),
    });

    const bank = bankFields(t, d, status, true);
    sections.push({ key: 'bank', title: 'Bank', fields: bank });
    if (flow === 'payout') sections.splice(0, 0, { key: 'beneficiary', title: 'Beneficiary', fields: beneficiaryFields(d) });
    const methodFields = methodDetailFields(d);
    if (methodFields.length) sections.push({ key: 'method', title: `${PAYMENT_TYPE_LABEL[flow][t.paymentType]} details`, fields: methodFields });

    const open = this.openFlag(db, t.id);
    const flags = [];
    if (open) flags.push({ flag: 'investigation' as TxnFlag, label: TXN_FLAG_LABEL.investigation, reason: open.reason, ticket: open.ticket, raisedBy: open.raisedBy, raisedAt: open.raisedAt });
    if (t.lateSuccessAt !== null && t.lateSuccessAt <= now) flags.push({ flag: 'status_conflict' as TxnFlag, label: TXN_FLAG_LABEL.status_conflict, reason: 'The provider reported Successful after the transaction expired. Not applied: check with the provider.', ticket: null, raisedBy: 'System', raisedAt: t.lateSuccessAt });

    const writable = !who.caller.readOnly;
    return {
      transactionId: t.id,
      invoiceId: t.invoiceId,
      flow,
      status,
      statusReason: final ? t.reasonText : null,
      amount: t.amount,
      currency: t.currency,
      methodName: t.methodName,
      paymentTypeLabel: PAYMENT_TYPE_LABEL[flow][t.paymentType] ?? '',
      countryName: t.countryName,
      createdAt: t.createdAt,
      completedAt: final ? t.finalAt : null,
      path: internalPath(t, d, now),
      sections,
      timeline: internalTimeline(t, now),
      ipn: { status: ipnStatus.text, url: this.ipnUrl(t), attempts: ipnAttempts(t, now) },
      notes: db.notes.filter((n) => n.transactionId === t.id).map(({ transactionId, ...n }) => n).reverse(),
      flags,
      audit: db.audit.filter((a) => a.transactionId === t.id).reverse(),
      can: { addNote: writable, flag: writable },
      ...(seeFees ? { fee: status === 'successful' ? t.fee : null, net: status === 'successful' && t.fee !== null ? netOf(t) : null, feeRate: status === 'successful' && t.fee !== null && t.pricing ? feeRateText(t.pricing) : null } : {}),
      paidAt: status === 'successful' ? t.finalAt : null,
      merchantName: t.merchantName,
      methodDetail: methodDetail(d),
      bankReference: ref,
      customerName: flow === 'payin' ? (t.customer.name ?? null) : null,
      beneficiary: flow === 'payout' ? beneficiaryOf(d) : null,
      document: status === 'successful' && DOCUMENT_TEAMS.includes(who.team) ? (flow === 'payin' ? 'sales_slip' : 'payment_advice') : null,
      error: final && status !== 'successful' && this.opts.errors ? this.opts.errors.resolveTransaction(errorTxn(t)) : null,
      sampleData: true,
    };
  }

  private ipnUrl(t: TxnRecord) {
    const s = this.opts.sources().find((x) => x.applicationId === t.applicationId);
    return s ? s.ipnByMethod?.[t.methodCode] || s.ipnCallbackUrl : '';
  }

  // ------------------------------------------------------------- notes and flags

  private writable(who: Who) {
    if (who.caller.readOnly) fail(403, 'ROLE_NOT_PERMITTED', 'Viewers can’t add notes or flags.');
  }

  private addNote(who: Who, flow: TxnFlow, id: string, body: any) {
    this.writable(who);
    const t = this.find(flow, id, who.countries);
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text) fail(422, 'VALIDATION_FAILED', 'Enter a note.');
    if (text.length > 1000) fail(422, 'VALIDATION_FAILED', 'Keep the note to 1,000 characters.');
    const db = this.ops();
    db.seq++;
    const note = { id: `TN-${db.seq}`, transactionId: t.id, at: this.now(), by: who.caller.name, team: TEAM_LABEL[who.team], text };
    db.notes.push(note);
    this.audit(db, who, t.id, 'Added a note', text.length > 120 ? `${text.slice(0, 117)}…` : text);
    this.saveOps(db);
    const { transactionId, ...view } = note;
    return view;
  }

  private raiseFlag(who: Who, flow: TxnFlow, id: string, body: any) {
    this.writable(who);
    const t = this.find(flow, id, who.countries);
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    const ticket = typeof body?.ticket === 'string' ? body.ticket.trim().slice(0, 60) : '';
    if (!reason) fail(422, 'VALIDATION_FAILED', 'Enter a reason for the investigation.');
    if (reason.length > 500) fail(422, 'VALIDATION_FAILED', 'Keep the reason to 500 characters.');
    const db = this.ops();
    if (this.openFlag(db, t.id)) fail(409, 'ALREADY_FLAGGED', 'This transaction is already under investigation.');
    db.flags.push({ transactionId: t.id, flag: 'investigation', reason, ticket: ticket || null, raisedBy: who.caller.name, raisedAt: this.now(), clearedBy: null, clearedAt: null, resolution: null });
    this.audit(db, who, t.id, 'Flagged for investigation', `${reason}${ticket ? ` · Ticket ${ticket}` : ''}`);
    this.saveOps(db);
    return { ok: true };
  }

  private clearFlag(who: Who, flow: TxnFlow, id: string, body: any) {
    this.writable(who);
    const t = this.find(flow, id, who.countries);
    const resolution = typeof body?.resolution === 'string' ? body.resolution.trim() : '';
    if (!resolution) fail(422, 'VALIDATION_FAILED', 'Enter a resolution note.');
    if (resolution.length > 500) fail(422, 'VALIDATION_FAILED', 'Keep the resolution to 500 characters.');
    const db = this.ops();
    const open = this.openFlag(db, t.id);
    if (!open) fail(409, 'NOT_FLAGGED', 'This transaction is not under investigation.');
    open!.clearedAt = this.now();
    open!.clearedBy = who.caller.name;
    open!.resolution = resolution;
    this.audit(db, who, t.id, 'Cleared the investigation flag', resolution);
    this.saveOps(db);
    return { ok: true };
  }

  // ------------------------------------------------------------- merchant portal

  /** The merchant's own transactions (newest first), for the Dashboard. */
  merchantRows(merchantId: string, flow: TxnFlow, account: string | null = null, region: string | null = null): { createdAt: number; status: TxnStatus; amount: number; net: number | null; currency: string }[] {
    const now = this.now();
    return this.rows(flow)
      .filter((t) => t.gmid === merchantId && (!account || t.applicationId === account) && (!region || t.country === region))
      .map((t) => {
        const status = statusAt(t, now);
        return { createdAt: t.createdAt, status, amount: t.amount, net: status === 'successful' && t.fee !== null ? netOf(t) : null, currency: t.currency };
      });
  }

  /**
   * Termination: money of the merchant's successful pay-ins per currency, SAMPLE data. `unsettled`:
   * not yet settled (due or on hold); `held`: on hold. Optionally one country or one sub-merchant.
   */
  balances(merchantId: string, f: { countries: string[] | null; subMerchantId: string | null }): { currency: string; unsettled: number; held: number }[] {
    const now = this.now();
    const out = new Map<string, { currency: string; unsettled: number; held: number }>();
    for (const t of this.rows('payin')) {
      if (t.gmid !== merchantId || (f.countries && !f.countries.includes(t.country)) || (f.subMerchantId && t.subMerchantId !== f.subMerchantId)) continue;
      const status = statusAt(t, now);
      if (status !== 'successful' || t.fee === null) continue;
      const s = settlementView(t, status, now);
      if (!s || s.state === 'settled') continue;
      const row = out.get(t.currency) ?? { currency: t.currency, unsettled: 0, held: 0 };
      const net = netOf(t);
      row.unsettled += net;
      if (s.state === 'on_hold') row.held += net;
      out.set(t.currency, row);
    }
    return [...out.values()].map((r) => ({ currency: r.currency, unsettled: Math.round(r.unsettled * 100) / 100, held: Math.round(r.held * 100) / 100 }));
  }

  merchantList(merchantId: string, flow: TxnFlow, q: URLSearchParams): MerchantTxnListResponse {
    // Merchant Portal account switcher: one merchant account (application) or all of them.
    const account = q.get('account');
    const region = q.get('region');
    const mine = this.rows(flow).filter((t) => t.gmid === merchantId && (!account || t.applicationId === account) && (!region || t.country === region));
    const countries = new Set(mine.map((t) => t.country));
    const f = this.filters(q, flow, countries.size ? countries : new Set(['MY', 'ID', 'VN']), false);
    f.gmid = null;
    const rows = this.apply(mine, f, null, true);
    const { items, page, pageSize } = this.page(rows, q);
    const now = this.now();
    const sources = this.opts.sources().filter((s) => s.gmid === merchantId && (!account || s.applicationId === account) && (!region || s.country === region));
    const methods = new Map<string, { code: string; name: string; type: PaymentType; country: string }>();
    const types = new Set<PaymentType>();
    for (const s of sources) {
      if (f.country && s.country !== f.country) continue;
      for (const p of s.products.filter((x) => x.flow === flow)) {
        const type = paymentTypeOf(p.methodCode, flow);
        methods.set(`${s.country}:${p.methodCode}`, { code: p.methodCode, name: p.methodName, type, country: s.country });
        types.add(type);
      }
    }
    const ok = rows.filter((t) => statusAt(t, now) === 'successful');
    return {
      items: items.map((t) => merchantRow(t, now, this.detailRec(t))),
      total: rows.length,
      page,
      pageSize,
      summary: {
        total: rows.length,
        successful: ok.length,
        gross: sumBy(ok, (t) => t.amount),
        fees: sumBy(ok, (t) => t.fee ?? 0),
        net: sumBy(ok, (t) => (t.fee === null ? t.amount : netOf(t))),
      },
      options: {
        countries: [...new Map(sources.map((s) => [s.country, { code: s.country, name: s.countryName, currency: s.currency }])).values()],
        subMerchants: flow === 'payin' ? sources.filter((s) => !f.country || s.country === f.country).flatMap((s) => s.subMerchants.map((sm) => ({ id: sm.id, name: sm.name }))) : [],
        methods: dedupeMethods([...methods.values()]),
        paymentTypes: PAYMENT_TYPE_ORDER[flow].filter((t) => types.has(t)),
      },
      sampleData: true,
    };
  }

  merchantExport(merchantId: string, merchantName: string, flow: TxnFlow, q: URLSearchParams): TxnExport {
    const account = q.get('account');
    const region = q.get('region');
    const mine = this.rows(flow).filter((t) => t.gmid === merchantId && (!account || t.applicationId === account) && (!region || t.country === region));
    const f = this.filters(q, flow, new Set(mine.map((t) => t.country)), false);
    const rows = this.apply(mine, f, null, true);
    if (rows.length > MAX_EXPORT_ROWS) fail(413, 'EXPORT_TOO_LARGE', `Exports are limited to ${MAX_EXPORT_ROWS.toLocaleString('en-US')} rows. Narrow the filters and try again.`);
    const now = this.now();
    const header =
      flow === 'payin'
        ? ['Date & Time', 'Merchant Ref ID', 'Mobi Ref ID', 'Customer', 'Sub-merchant', 'Sub MID', 'Payment Method', 'Bank / Wallet / Card', 'Bank Reference', 'Amount', 'Fee (MDR)', 'Net Amount', 'Currency', 'Status', 'Reason', 'Paid At', 'Settlement', 'Settlement Date']
        : ['Date & Time', 'Merchant Ref ID', 'Mobi Ref ID', 'Beneficiary', 'Beneficiary Account', 'Bank / Wallet', 'Bank Reference', 'Payment Method', 'Amount', 'Fee (MDR)', 'Total Debited', 'Currency', 'Status', 'Reason', 'Paid At'];
    const lines = rows.map((t) => {
      const money = (n: number | null) => (n === null ? '' : n.toFixed(dec(t.currency)));
      const d = this.detailRec(t);
      const r = merchantRow(t, now, d);
      const ref = bankReference(t, d, r.status) ?? '';
      const paid = r.status === 'successful' ? localDateTime(t.finalAt) : '';
      const reason = reasonText(t, r.status);
      if (flow === 'payin') {
        const st = r.settlement;
        return [localDateTime(t.createdAt), t.invoiceId, t.id, r.customerName ?? '', t.subMerchantName ?? '', t.subMerchantMid ?? '', t.methodName, r.methodDetail ?? '', ref, t.amount.toFixed(dec(t.currency)), money(r.fee), money(r.net), t.currency, TXN_STATUS_LABEL[r.status], reason, paid, st ? MERCHANT_SETTLEMENT_LABEL[st.state] : '', st?.date ? localDateTime(st.date).slice(0, 10) : ''];
      }
      return [localDateTime(t.createdAt), t.invoiceId, t.id, r.beneficiary?.name ?? '', r.beneficiary?.account ?? '', r.beneficiary?.bank ?? '', ref, t.methodName, t.amount.toFixed(dec(t.currency)), money(r.fee), money(r.net), t.currency, TXN_STATUS_LABEL[r.status], reason, paid];
    });
    const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const d = new Date(now);
    return { filename: `${slug(merchantName)}-${flow}-transactions-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}.csv`, csv, rows: rows.length };
  }

  merchantDetail(merchantId: string, flow: TxnFlow, id: string): MerchantTxnDetail {
    const t = this.find(flow, id, null, merchantId);
    const now = this.now();
    const status = statusAt(t, now);
    const d = this.detailRec(t);
    const row = merchantRow(t, now, d);
    const final = status === 'successful' || status === 'failed' || status === 'expired';
    const ref = bankReference(t, d, status);
    const sections: DetailSection[] = [
      {
        key: 'references',
        title: 'References',
        fields: compact([
          { label: 'Mobi Ref ID', value: t.id },
          { label: 'Merchant Ref ID', value: t.invoiceId },
          { label: bankReferenceLabel(d), value: ref ?? (final ? '—' : 'Not yet issued') },
          t.subMerchantMid ? { label: 'Sub MID', value: `${t.subMerchantMid} · ${t.subMerchantName}` } : { label: 'MID', value: t.masterMid },
        ]),
      },
    ];
    if (flow === 'payin') {
      const c = t.customer;
      // The merchant sent these details, so it sees them in full.
      sections.push({
        key: 'payment',
        title: 'Payment',
        fields: compact([
          { label: 'Payment method', value: `${t.methodName} · ${PAYMENT_TYPE_LABEL.payin[t.paymentType]}` },
          row.methodDetail ? { label: methodDetailLabel(d), value: row.methodDetail } : null,
          { label: 'Customer', value: c.name ?? '—' },
          c.email ? { label: 'Customer email', value: c.email } : null,
          c.phone ? { label: 'Customer phone', value: c.phone } : null,
          c.reference ? { label: 'Customer reference', value: c.reference } : null,
          { label: 'Paid at', value: status === 'successful' ? fmtDateTime(t.finalAt) : '—' },
          t.description ? { label: 'Description', value: t.description } : null,
          { label: 'Reason', value: reasonText(t, status), tone: status === 'failed' ? 'danger' : status === 'expired' ? 'warning' : undefined },
        ]),
      });
      const st = row.settlement;
      sections.push({
        key: 'settlement',
        title: 'Settlement',
        fields: [
          { label: 'Status', value: st ? MERCHANT_SETTLEMENT_LABEL[st.state] : status === 'successful' ? 'Not settled yet' : 'Not applicable' },
          { label: st?.state === 'settled' ? 'Settled on' : 'Settlement date', value: st?.date ? `${fmtDate(st.date)}${t.settlementCycle ? ` (${t.settlementCycle})` : ''}` : '—' },
        ],
      });
    } else {
      const b = row.beneficiary;
      sections.push({
        key: 'beneficiary',
        title: 'Beneficiary',
        fields: compact([
          { label: 'Name', value: b?.name ?? '—' },
          { label: d?.type === 'ewallet' ? 'Wallet' : 'Bank', value: b?.bank ?? '—' },
          { label: d?.type === 'ewallet' ? 'Wallet account' : 'Account number', value: b?.account ?? '—' },
          { label: 'Payment method', value: t.methodName },
          { label: 'Paid at', value: status === 'successful' ? fmtDateTime(t.finalAt) : '—' },
          { label: 'Reason', value: reasonText(t, status), tone: status === 'failed' ? 'danger' : status === 'expired' ? 'warning' : undefined },
        ]),
      });
    }
    return {
      transactionId: t.id,
      invoiceId: t.invoiceId,
      flow,
      status,
      statusReason: final && status !== 'successful' ? t.merchantReason : null,
      amount: t.amount,
      currency: t.currency,
      methodName: t.methodName,
      countryName: t.countryName,
      createdAt: t.createdAt,
      completedAt: final ? t.finalAt : null,
      sections,
      timeline: merchantTimeline(t, now),
      ipn: { status: ipnState(t, now).text, attempts: ipnAttempts(t, now) },
      fee: row.fee,
      net: row.net,
      feeRate: row.fee !== null && t.pricing ? feeRateText(t.pricing) : null,
      paidAt: status === 'successful' ? t.finalAt : null,
      merchantName: t.merchantName,
      methodDetail: row.methodDetail,
      bankReference: ref,
      customerName: row.customerName,
      beneficiary: row.beneficiary,
      document: status === 'successful' ? (flow === 'payin' ? 'sales_slip' : 'payment_advice') : null,
      sampleData: true,
    };
  }
}

// ------------------------------------------------------------------ views

function ok(body: unknown, status = 200): Reply {
  return { status, body };
}

function compact(fields: (DetailField | null)[]): DetailField[] {
  return fields.filter((f): f is DetailField => !!f);
}

const dec = (cur: string) => (cur === 'IDR' || cur === 'VND' ? 0 : 2);
const p2 = (n: number) => String(n).padStart(2, '0');
const hm = (t: number) => {
  const d = new Date(t);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
};

/** Pay-in: amount minus fee (net to the merchant). Payout: amount plus fee (total debited). */
function netOf(t: TxnRecord) {
  const fee = t.fee ?? 0;
  const raw = t.flow === 'payin' ? t.amount - fee : t.amount + fee;
  return Math.round(raw * 10 ** dec(t.currency)) / 10 ** dec(t.currency);
}

function dedupeMethods(list: { code: string; name: string; type: PaymentType; country: string }[]) {
  const seen = new Map<string, { code: string; name: string; type: PaymentType; country: string }>();
  for (const m of list) if (!seen.has(m.code)) seen.set(m.code, m);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function sumBy(rows: TxnRecord[], fn: (t: TxnRecord) => number): CurrencyAmount[] {
  const m = new Map<string, number>();
  for (const t of rows) m.set(t.currency, (m.get(t.currency) ?? 0) + fn(t));
  return [...m].map(([currency, amount]) => ({ currency, amount: Math.round(amount * 10 ** dec(currency)) / 10 ** dec(currency) }));
}

function summarise(rows: TxnRecord[], now: number): TxnSummary {
  const byStatus = Object.fromEntries(TXN_STATUSES.map((s) => [s, { count: 0, amounts: [] as CurrencyAmount[] }])) as TxnSummary['byStatus'];
  const groups = new Map<TxnStatus, TxnRecord[]>();
  for (const t of rows) {
    const s = statusAt(t, now);
    groups.set(s, [...(groups.get(s) ?? []), t]);
  }
  for (const [s, list] of groups) byStatus[s] = { count: list.length, amounts: sumBy(list, (t) => t.amount) };
  return { total: rows.length, totalAmounts: sumBy(rows, (t) => t.amount), byStatus };
}

function merchantRow(t: TxnRecord, now: number, d: TxnDetailRecord | undefined): MerchantTxnRow {
  const status = statusAt(t, now);
  const fee = status === 'successful' ? t.fee : null;
  return {
    transactionId: t.id,
    invoiceId: t.invoiceId,
    flow: t.flow,
    createdAt: t.createdAt,
    subMerchantName: t.subMerchantName,
    methodCode: t.methodCode,
    methodName: t.methodName,
    paymentType: t.paymentType,
    amount: t.amount,
    fee,
    net: fee === null ? null : netOf(t),
    currency: t.currency,
    status,
    customerName: t.flow === 'payin' ? (t.customer.name ?? null) : null,
    methodDetail: methodDetail(d),
    beneficiary: t.flow === 'payout' ? beneficiaryOf(d) : null,
    settlement: t.flow === 'payin' ? settlementView(t, status, now) : null,
  };
}

/** Merchant Portal wording: a hold reads "Paused" (no reason given to the merchant). */
const MERCHANT_SETTLEMENT_LABEL: Record<SettlementState, string> = { due: 'Due', settled: 'Settled', on_hold: 'Paused' };

/** The bank, wallet, app or masked card under the payment method. */
function methodDetail(d: TxnDetailRecord | undefined): string | null {
  if (!d) return null;
  switch (d.type) {
    case 'cards':
      return `${d.brand} •••• ${d.last4}`;
    case 'ewallet':
      return d.wallet;
    case 'online_banking':
      return d.bank;
    case 'qr':
      return d.payerApp;
    case 'virtual_account':
      return d.vaBank;
    case 'otc':
      return d.outlet;
    case 'bank_transfer':
      return d.bank;
  }
}

function methodDetailLabel(d: TxnDetailRecord | undefined): string {
  switch (d?.type) {
    case 'cards':
      return 'Card';
    case 'ewallet':
      return 'Wallet';
    case 'qr':
      return 'Payer app / bank';
    case 'otc':
      return 'Outlet';
    default:
      return 'Bank';
  }
}

/** Payout beneficiary: name, masked account and the bank or wallet. */
function beneficiaryOf(d: TxnDetailRecord | undefined): { name: string | null; account: string | null; bank: string | null } | null {
  if (d?.type === 'bank_transfer') return { name: d.beneficiaryName ?? null, account: d.beneficiaryAccount ?? null, bank: d.bank };
  if (d?.type === 'ewallet') return { name: d.beneficiaryName ?? null, account: d.walletAccount, bank: d.wallet };
  return null;
}

/** The bank's (or scheme's) reference once the payment reached it; VA numbers and OTC codes exist from the start. */
function bankReference(t: TxnRecord, d: TxnDetailRecord | undefined, status: TxnStatus): string | null {
  if (!d) return null;
  const ref = { cards: () => (d as { rrn: string }).rrn, online_banking: () => (d as { fpxTransactionId: string }).fpxTransactionId, ewallet: () => (d as { walletTransactionId: string }).walletTransactionId, qr: () => (d as { qrReference: string }).qrReference, virtual_account: () => (d as { vaNumber: string }).vaNumber, otc: () => (d as { paymentCode: string }).paymentCode, bank_transfer: () => (d as { transferReference: string }).transferReference }[d.type]();
  const reached = status === 'successful' || (status === 'failed' && t.failStage === 'bank');
  // A masked value (e.g. a VA number shown as •••• 1234) isn't a reference anyone can search or quote.
  if (!ref || ref.includes('•')) return null;
  return reached || d.type === 'virtual_account' || d.type === 'otc' ? ref : null;
}

function bankReferenceLabel(d: TxnDetailRecord | undefined): string {
  switch (d?.type) {
    case 'online_banking':
      return 'Bank reference (FPX transaction ID)';
    case 'cards':
      return 'Bank reference (RRN)';
    case 'ewallet':
      return 'Wallet transaction ID';
    case 'qr':
      return 'QR reference';
    case 'virtual_account':
      return 'VA number';
    case 'otc':
      return 'Payment code';
    default:
      return 'Bank reference';
  }
}

function reasonText(t: TxnRecord, status: TxnStatus): string {
  if (status === 'successful') return 'Transaction successful';
  if (status === 'failed' || status === 'expired') return t.merchantReason ?? (status === 'expired' ? 'Payment window expired' : 'Transaction failed');
  return status === 'pending' ? 'Waiting for the customer to pay' : t.flow === 'payout' ? 'Waiting for the bank to confirm' : 'Waiting for the bank to confirm';
}

/** Settlement of a successful pay-in: on hold, due on its date, or settled once the date has passed. */
function settlementView(t: TxnRecord, status: TxnStatus, now: number): SettlementView | null {
  if (t.flow !== 'payin' || status !== 'successful') return null;
  if (t.settlementHeld) return { state: 'on_hold', date: null };
  const date = settlementDate(t);
  if (date === null) return null;
  return { state: date <= now ? 'settled' : 'due', date };
}

/** Business days after the payment, per the product's settlement cycle (T+n). */
function settlementDate(t: TxnRecord): number | null {
  if (!t.settlementCycle) return null;
  const days = Number(t.settlementCycle.replace('T+', '')) || 0;
  const d = new Date(t.finalAt);
  let added = 0;
  while (added < days) {
    d.setDate(d.getDate() + 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) added++;
  }
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

function maskEmail(e: string) {
  const [user, domain] = e.split('@');
  return `${user[0]}•••••@${domain}`;
}

function maskPhone(p: string) {
  const parts = p.split(' ');
  const last = parts.pop() ?? '';
  return `${parts[0] ?? ''} ••• ••• ${last}`.trim();
}

function paymentDetails(t: TxnRecord, d: TxnDetailRecord | undefined): string {
  if (!d) return t.methodName;
  switch (d.type) {
    case 'cards':
      return `${d.brand} •••• ${d.last4}`;
    case 'ewallet':
      return `${d.wallet} ${d.walletAccount}`;
    case 'online_banking':
      return `${t.methodName} · ${d.bank}`;
    case 'qr':
      return `${d.qrType} · ${d.payerApp}`;
    case 'virtual_account':
      return `VA ${d.vaBank} ${d.vaNumber}`;
    case 'otc':
      return `${t.methodName} · ${d.outlet}`;
    case 'bank_transfer':
      return `${t.methodName} · ${d.bank}`;
  }
}

function typeValues(d: TxnDetailRecord | undefined): Record<string, string> {
  if (!d) return {};
  switch (d.type) {
    case 'online_banking':
      return { bank: d.bank, fpxTransactionId: d.fpxTransactionId };
    case 'ewallet':
      return { wallet: d.wallet, walletAccount: d.walletAccount };
    case 'qr':
      return { payerApp: d.payerApp };
    case 'cards':
      return { card: `${d.brand} •••• ${d.last4}`, approvalCode: d.approvalCode ?? '—' };
    case 'virtual_account':
      return { vaBank: d.vaBank, vaNumber: d.vaNumber };
    case 'otc':
      return { paymentCode: d.paymentCode };
    case 'bank_transfer':
      return { bank: d.bank, beneficiaryBank: d.bank, beneficiaryAccount: d.beneficiaryAccount ?? '—' };
  }
}

function beneficiaryFields(d: TxnDetailRecord | undefined): DetailField[] {
  if (d?.type === 'bank_transfer') return compact([d.beneficiaryName ? { label: 'Beneficiary name', value: d.beneficiaryName } : null, { label: 'Beneficiary bank', value: d.bank }, { label: 'Beneficiary account', value: d.beneficiaryAccount ?? '—' }]);
  if (d?.type === 'ewallet') return compact([d.beneficiaryName ? { label: 'Beneficiary name', value: d.beneficiaryName } : null, { label: 'Wallet', value: d.wallet }, { label: 'Wallet account', value: d.walletAccount }]);
  return [];
}

/** Bank section: the bank (or wallet issuer) on the customer's or beneficiary's side. */
function bankFields(t: TxnRecord, d: TxnDetailRecord | undefined, status: TxnStatus, internal: boolean): DetailField[] {
  let bank = '—';
  let ref: string | null = null;
  let approval: string | null = null;
  if (d) {
    switch (d.type) {
      case 'cards':
        bank = `${d.issuer} (card issuer)`;
        ref = d.rrn;
        approval = d.approvalCode;
        break;
      case 'online_banking':
        bank = d.bank;
        ref = d.fpxTransactionId;
        break;
      case 'ewallet':
        bank = `${d.wallet} (wallet issuer)`;
        ref = d.walletTransactionId;
        break;
      case 'qr':
        bank = d.payerApp;
        ref = d.qrReference;
        break;
      case 'virtual_account':
        bank = d.vaBank;
        ref = d.vaNumber;
        break;
      case 'otc':
        bank = d.outlet;
        ref = d.paymentCode;
        break;
      case 'bank_transfer':
        bank = d.bank;
        ref = d.transferReference;
        break;
    }
  }
  const reached = status === 'successful' || (status === 'failed' && t.failStage === 'bank');
  return compact([
    { label: 'Bank', value: bank },
    { label: 'Payment reference', value: reached || d?.type === 'virtual_account' || d?.type === 'otc' ? (ref ?? '—') : '—' },
    d?.type === 'cards' ? { label: 'Approval code', value: approval ?? '—' } : null,
    internal ? { label: 'Bank response code', value: reached && t.bankResponse ? `${t.bankResponse.code} · ${t.bankResponse.message}` : '—' } : null,
  ]);
}

function methodDetailFields(d: TxnDetailRecord | undefined): DetailField[] {
  if (!d) return [];
  switch (d.type) {
    case 'cards':
      return [
        { label: 'Card brand', value: d.brand },
        { label: 'Last 4 digits', value: d.last4 },
        { label: 'Card type', value: d.cardType },
        { label: 'Issuer', value: d.issuer },
        { label: 'Issuer country', value: d.issuerCountry },
        { label: '3-D Secure', value: d.threeDs },
        { label: 'Approval code', value: d.approvalCode ?? '—' },
        { label: 'RRN', value: d.rrn },
      ];
    case 'online_banking':
      return [
        { label: 'Buyer bank', value: d.bank },
        { label: 'FPX transaction ID', value: d.fpxTransactionId },
      ];
    case 'ewallet':
      return [
        { label: 'Wallet', value: d.wallet },
        { label: 'Wallet account', value: d.walletAccount },
        { label: 'Wallet transaction ID', value: d.walletTransactionId },
      ];
    case 'qr':
      return [
        { label: 'QR type', value: d.qrType },
        { label: 'Payer app / bank', value: d.payerApp },
        { label: 'QR reference', value: d.qrReference },
      ];
    case 'virtual_account':
      return [
        { label: 'VA bank', value: d.vaBank },
        { label: 'VA number', value: d.vaNumber },
      ];
    case 'otc':
      return [
        { label: 'Outlet', value: d.outlet },
        { label: 'Payment code', value: d.paymentCode },
      ];
    case 'bank_transfer':
      return [
        { label: 'Bank', value: d.bank },
        { label: 'Bank transfer reference', value: d.transferReference },
      ];
  }
}

function ipnAttempts(t: TxnRecord, now: number): IpnAttempt[] {
  if (now < t.finalAt) return [];
  const gaps = [2_000, 60_000, 300_000];
  return t.ipn
    .map((code, i) => ({ attempt: i + 1, at: t.finalAt + gaps[i], httpStatus: code, ok: code !== null && code < 300, result: code === null ? 'Timed out' : code < 300 ? `${code} · Delivered` : `${code} · Failed` }))
    .filter((a) => a.at <= now);
}

function ipnState(t: TxnRecord, now: number): { text: string; tone?: 'success' | 'danger' | 'warning' } {
  const attempts = ipnAttempts(t, now);
  if (!attempts.length) return { text: now < t.finalAt ? 'No notification yet (not final)' : 'Sending' };
  const last = attempts[attempts.length - 1];
  if (last.ok) return { text: `Delivered · attempt ${last.attempt} of ${t.ipn.length}`, tone: 'success' };
  if (attempts.length === t.ipn.length) return { text: `Failed after ${attempts.length} attempts`, tone: 'danger' };
  return { text: `Retrying · attempt ${last.attempt} failed`, tone: 'warning' };
}

function internalPath(t: TxnRecord, d: TxnDetailRecord | undefined, now: number): PathStep[] {
  const status = statusAt(t, now);
  const ipn = ipnState(t, now);
  const s = (key: PathStepKey, state: PathStep['state'], caption: string): PathStep => ({ key, state, caption });
  const reason = `${t.reasonCode && !t.reasonCode.startsWith('MOBI') && t.reasonCode !== 'CANCELLED' ? `${t.reasonCode} · ` : ''}${t.reasonText ?? ''}`;
  if (t.flow === 'payout') {
    const merchant = s('merchant', 'done', 'Request received');
    const done = status === 'successful';
    const mobi = s('mobi', status === 'pending' ? 'current' : 'done', status === 'pending' ? 'Sending' : `Sent ${hm(t.sentAt!)}`);
    const provider = s('provider', status === 'processing' ? 'current' : status === 'failed' && t.failStage === 'provider' ? 'failed' : status === 'pending' ? 'off' : 'done', status === 'processing' ? 'Awaiting result' : status === 'failed' && t.failStage === 'provider' ? reason : status === 'pending' ? '—' : 'Forwarded');
    const bank = s('bank', done ? 'done' : status === 'failed' && t.failStage === 'bank' ? 'failed' : 'off', done ? 'Credited' : status === 'failed' && t.failStage === 'bank' ? reason : '—');
    const ben = s('customer', done ? 'done' : 'off', done ? `Paid ${hm(t.finalAt)}` : '—');
    return [merchant, mobi, provider, bank, ben];
  }
  const merchant = s('merchant', 'done', status === 'successful' || status === 'failed' ? (ipn.tone === 'danger' ? 'IPN failed' : ipn.tone === 'success' ? 'IPN delivered' : 'Request received') : 'Request received');
  switch (status) {
    case 'pending':
      return [s('customer', 'current', t.expiresAt ? `Waiting · expires ${hm(t.expiresAt)}` : 'Waiting for payment'), merchant, s('mobi', 'done', 'Created'), s('provider', 'off', '—'), s('bank', 'off', '—')];
    case 'processing':
      return [s('customer', 'done', 'Paid'), merchant, s('mobi', 'done', `Sent ${hm(t.sentAt!)}`), s('provider', 'current', 'Awaiting result'), s('bank', 'off', '—')];
    case 'successful':
      return [s('customer', 'done', `Paid ${hm(t.sentAt!)}`), merchant, s('mobi', 'done', hm(t.sentAt!)), s('provider', 'done', `Approved ${hm(t.finalAt)}`), s('bank', 'done', 'Confirmed')];
    case 'expired':
      return [s('customer', 'expired', `Not paid by ${hm(t.finalAt)}`), merchant, s('mobi', 'done', `Expired ${hm(t.finalAt)}`), s('provider', 'off', '—'), s('bank', 'off', '—')];
    case 'failed':
      if (t.failStage === 'mobi') return [s('customer', 'done', 'Checkout'), merchant, s('mobi', 'failed', reason), s('provider', 'off', 'Not sent'), s('bank', 'off', '—')];
      if (t.failStage === 'customer') return [s('customer', 'failed', 'Cancelled'), merchant, s('mobi', 'done', 'Created'), s('provider', 'done', 'Forwarded'), s('bank', 'off', '—')];
      if (t.failStage === 'provider') return [s('customer', 'done', 'Paid'), merchant, s('mobi', 'done', `Sent ${hm(t.sentAt!)}`), s('provider', 'failed', reason), s('bank', 'off', '—')];
      return [s('customer', 'done', d?.type === 'cards' ? 'Card entered' : 'Paid'), merchant, s('mobi', 'done', `Sent ${hm(t.sentAt!)}`), s('provider', 'done', 'Forwarded'), s('bank', 'failed', reason)];
  }
}

function internalTimeline(t: TxnRecord, now: number): TimelineEntry[] {
  const out: TimelineEntry[] = [{ at: t.createdAt, title: 'Created', from: null, to: 'pending', source: 'Merchant request', detail: `Received through ${t.channel}.` }];
  if (t.failStage === 'mobi') {
    if (now >= t.finalAt) out.push({ at: t.finalAt, title: 'Stopped by Mobi', from: 'pending', to: 'failed', source: 'Mobi check', detail: t.reasonText ?? '' });
  } else if (t.outcome === 'expired') {
    if (now >= t.finalAt) out.push({ at: t.finalAt, title: 'Expired', from: 'pending', to: 'expired', source: 'Expiry job', detail: 'No payment within the validity window.' });
    if (t.lateSuccessAt !== null && now >= t.lateSuccessAt) out.push({ at: t.lateSuccessAt, title: 'Late success not applied', source: 'Provider callback', detail: 'The provider reported Successful after the transaction expired. Flagged as a status conflict for review.' });
  } else {
    if (t.sentAt !== null && now >= t.sentAt) {
      out.push(t.flow === 'payin' ? { at: t.sentAt, title: t.failStage === 'customer' ? 'Customer redirected to pay' : 'Customer paid', from: 'pending', to: 'processing', source: 'Customer', detail: `Sent to ${t.providerName}.` } : { at: t.sentAt, title: 'Sent to provider', from: 'pending', to: 'processing', source: 'Mobi', detail: t.providerName });
    }
    if (now >= t.finalAt) {
      const from: TxnStatus = 'processing';
      if (t.outcome === 'successful') out.push({ at: t.finalAt, title: 'Confirmed', from, to: 'successful', source: 'Provider callback', detail: t.providerResponse ? `${t.providerResponse.code} · ${t.providerResponse.message}` : '' });
      else out.push({ at: t.finalAt, title: t.failStage === 'customer' ? 'Cancelled by customer' : 'Declined', from, to: 'failed', source: 'Provider callback', detail: `${t.reasonCode ?? ''} · ${t.reasonText ?? ''}` });
    }
  }
  return out.reverse();
}

function merchantTimeline(t: TxnRecord, now: number): TimelineEntry[] {
  const status = statusAt(t, now);
  const out: TimelineEntry[] = [{ at: t.createdAt, title: 'Created', source: '' }];
  if (status === 'successful') {
    out.push({ at: t.finalAt, title: t.flow === 'payin' ? 'Paid' : 'Paid out', source: '' });
    if (t.flow === 'payin') {
      const st = settlementView(t, status, now);
      if (st?.state === 'settled') out.push({ at: st.date!, title: 'Settled', source: '' });
      else out.push({ at: Number.MAX_SAFE_INTEGER, title: 'Settlement', source: '', detail: st?.state === 'on_hold' ? 'Paused' : st?.date ? `Due ${fmtDate(st.date)}` : 'Not settled yet' });
    }
  } else if (status === 'failed') out.push({ at: t.finalAt, title: 'Failed', source: '', detail: t.merchantReason ?? '' });
  else if (status === 'expired') out.push({ at: t.finalAt, title: 'Expired', source: '', detail: t.merchantReason ?? '' });
  else out.push({ at: Number.MAX_SAFE_INTEGER, title: t.flow === 'payin' ? 'Paid' : 'Paid out', source: '', detail: 'Waiting' });
  return out;
}

function describeFilters(f: Filters): string {
  if (f.q) return `search ${f.q}`;
  const parts = [`${fmtDateTime(f.from)} – ${fmtDateTime(f.to)}`];
  if (f.type) parts.push(PAYMENT_TYPE_LABEL[f.flow][f.type] ?? f.type);
  if (f.country) parts.push(f.country);
  if (f.gmid) parts.push(f.gmid);
  if (f.method) parts.push(f.method);
  if (f.provider) parts.push(f.provider);
  if (f.status) parts.push(TXN_STATUS_LABEL[f.status]);
  if (f.flag) parts.push(TXN_FLAG_LABEL[f.flag]);
  return parts.join(' · ');
}

function localDateTime(t: number) {
  const d = new Date(t);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

/** Quotes a CSV cell and neutralises spreadsheet formulas (CSV injection). */
function csvCell(v: string) {
  const safe = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function slug(name: string) {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'merchant'
  );
}


/** Replaces the generated provider with the host registered for the payment method, where one exists. */
function attributeHosts(tables: TxnTables, hosts: ErrorHostSnapshot) {
  const memo = new Map<string, { id: string; name: string } | null>();
  for (const flow of TXN_FLOWS) {
    for (const t of tables[flow]) {
      const k = `${t.country}|${t.methodCode}`;
      if (!memo.has(k)) memo.set(k, hostForMethod(hosts, t.country, t.methodCode));
      const h = memo.get(k);
      t.hostId = h?.id ?? null;
      if (h) {
        t.providerId = h.id;
        t.providerName = h.name;
      }
    }
  }
}

/** Hosts plus their approved pricing and cashback (Host Management snapshot). */
export interface TxnHostSnapshot extends ErrorHostSnapshot {
  costVersions?: CostVersion[];
  cashbacks?: HostCashback[];
}

/** Approved (now or earlier) and covering the day. */
function coversDay(v: { status: string; startDate: string; endDate: string | null }, day: string) {
  return (v.status === 'active' || v.status === 'scheduled' || v.status === 'expired') && v.startDate <= day && (!v.endDate || day <= v.endDate);
}

/**
 * Host fee and cashback per successful transaction (simulated, from approved host pricing).
 * Volume tiers use the host's calendar-month GPV for that method before the transaction;
 * conditional cashback compares the month or quarter so far (forward only, never retroactive).
 */
function priceHosts(tables: TxnTables, snap: TxnHostSnapshot) {
  const costs = snap.costVersions ?? [];
  const cashbacks = snap.cashbacks ?? [];
  if (!costs.length && !cashbacks.length) return;
  const rows = TXN_FLOWS.flatMap((f) => tables[f]).filter((t) => t.hostId && t.outcome === 'successful').sort((a, b) => a.finalAt - b.finalAt);
  const vol = new Map<string, { gpv: number; count: number }>();
  const bump = (k: string, amount: number) => {
    const v = vol.get(k) ?? { gpv: 0, count: 0 };
    vol.set(k, { gpv: v.gpv + amount, count: v.count + 1 });
  };
  const pick = <T extends { hostId: string; country: string; methodCode: string; status: string; startDate: string; endDate: string | null; version: number }>(xs: T[], t: TxnRecord, day: string) =>
    xs.filter((x) => x.hostId === t.hostId && x.country === t.country && x.methodCode === t.methodCode && coversDay(x, day)).sort((a, b) => b.startDate.localeCompare(a.startDate) || b.version - a.version)[0] ?? null;
  for (const t of rows) {
    const day = new Date(t.finalAt).toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const quarter = `${day.slice(0, 4)}-Q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;
    const scope = `${t.hostId}|${t.country}|${t.methodCode}`;
    const monthVol = vol.get(`${scope}|${month}`) ?? { gpv: 0, count: 0 };
    const v = pick(costs, t, day);
    const c = pick(cashbacks, t, day);
    const usd = (v?.currency === 'USD' || c?.currency === 'USD') ? usdRateFor(t.currency, day) : null;
    const fee = v && v.enabled !== false ? hostFee(v, t.currency, t.amount, monthVol.gpv, usd) : null;
    const period = c?.condition?.evaluationPeriod === 'quarterly' ? quarter : month;
    const cb = c ? cashbackFor(c, t.currency, vol.get(`${scope}|${period}`) ?? { gpv: 0, count: 0 }, usd) : null;
    t.hostCost = {
      pricingVersion: fee ? v!.version : null,
      fee: fee?.fee ?? 0,
      feeText: fee?.text ?? 'No host pricing in effect',
      cashbackVersion: cb ? c!.version : null,
      cashback: cb?.amount ?? 0,
      cashbackText: cb?.text ?? null,
    };
    bump(`${scope}|${month}`, t.amount);
    if (quarter !== month) bump(`${scope}|${quarter}`, t.amount);
  }
}

/**
 * Agent fee per transaction (simulated, from approved agent fees). The configuration in effect on the
 * day the transaction was created applies. Calculated once per transaction id: the tables are
 * deterministic, so the same transaction always gets the same fee (never twice).
 * `agentFee` stays undefined when the merchant has no agent, and is null when no agent fee applies.
 */
function priceAgents(tables: TxnTables, snap: AgentSnapshot) {
  const agentOf = new Map<string, { id: string; name: string }>();
  for (const a of snap.agents) for (const g of a.merchants) if (!agentOf.has(g)) agentOf.set(g, { id: a.id, name: a.name });
  if (!agentOf.size) return;
  const byScope = new Map<string, AgentSnapshot['versions']>();
  for (const v of snap.versions) {
    const k = `${v.agentId}|${v.applicationId}|${v.flow}|${v.methodCode}`;
    byScope.set(k, [...(byScope.get(k) ?? []), v]);
  }
  for (const flow of TXN_FLOWS) {
    for (const t of tables[flow]) {
      const agent = agentOf.get(t.gmid);
      if (!agent) continue;
      const day = new Date(t.createdAt).toISOString().slice(0, 10);
      const v = (byScope.get(`${agent.id}|${t.applicationId}|${flow}|${t.methodCode}`) ?? [])
        .filter((x) => coversDay(x, day))
        .sort((a, b) => b.startDate.localeCompare(a.startDate) || b.version - a.version)[0];
      const fee = v ? calculateAgentFee(v, t.currency, t.amount, t.fee) : null;
      const mdr = t.pricing?.summary ?? null;
      t.agentFee = v && fee !== null
        ? {
            agentId: agent.id, agentName: agent.name, versionId: v.id, version: v.version, requestId: v.requestId, method: v.method,
            mdrPct: mdr?.mdrPct ?? null, mdrFixedFee: mdr?.fixedFee ?? null, mdrAmount: t.fee, agentRate: agentFeeSummary(v, t.currency), fee,
          }
        : null;
    }
  }
}

/** A failed transaction as the error taxonomy sees it. Expired and Mobi-stopped ones are raised by Mobi. */
function errorTxn(t: TxnRecord): ErrorTxn {
  return {
    id: t.id,
    flow: t.flow,
    createdAt: t.createdAt,
    country: t.country,
    methodCode: t.methodCode,
    hostId: t.hostId ?? null,
    providerName: t.providerName,
    raisedByMobi: t.outcome === 'expired' || t.failStage === 'mobi',
    code: t.reasonCode,
    message: t.reasonText,
  };
}

/** The rate shown next to a fee: the promotion when it applied, else the primary pricing. */
function feeRateText(p: NonNullable<TxnRecord['pricing']>): string | null {
  if (p.promotion) return p.promotion.text;
  return p.summary ? pricingShort(p.summary) : null;
}
