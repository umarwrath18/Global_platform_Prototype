import {
  ERROR_CATEGORIES,
  ErrorAuditEntry,
  ErrorFlow,
  ErrorStatus,
  ErrorTaxonomyResponse,
  HostErrorMapping,
  ImportRowResult,
  MappingView,
  maskHostText,
  MOBI_HOST_ID,
  MOBI_HOST_NAME,
  MobiError,
  MobiErrorView,
  normaliseMessage,
  resolveMapping,
  sameRule,
  scopeLabel,
  TxnErrorView,
  UnmappedStatus,
  UnmappedView,
} from '../errors/error-taxonomy';
import { hostMethods, methodName } from '../hosts/hosts';
import { countryName } from '../merchants/onboarding-config';

/**
 * Mobi Error Taxonomy & Host Error Mapping, simulated backend (`mobi.gp.errordb`).
 *
 * - Every internal team except Security Admin can view. Only Tech Ops (or the prototype admin acting
 *   as Tech Ops) can add, change, activate / deactivate or import; each change needs a reason and is
 *   audited with old and new values. No approval step (product decision).
 * - The unmapped register is built from failed transactions whose host error has no mapping today.
 *   Statuses (Under review, Ignored) are kept; an entry becomes Mapped once a mapping resolves it.
 * - A transaction's result is stored the first time it is resolved (mapping ID + version), so later
 *   mapping changes never rewrite what an older transaction showed (FR-13).
 * - Classification and retriable eligibility are metadata only: nothing here retries or re-routes.
 */

const KEY = 'mobi.gp.errordb';
const DB_VERSION = 1;

interface Reply {
  status: number;
  body: unknown;
}

export interface ErrorCaller {
  userId: string;
  name: string;
  team?: string | null;
  readOnly?: boolean;
  merchantId?: string | null;
}

export interface ErrorHostSnapshot {
  hosts: { id: string; name: string; hostCode: string; status: string }[];
  capabilities: { hostId: string; countryCode: string; paymentMethodCode: string; paymentFlow: ErrorFlow; availabilityStatus: string }[];
}

/** A failed or expired transaction, as the error service sees it. */
export interface ErrorTxn {
  id: string;
  flow: ErrorFlow;
  createdAt: number;
  country: string;
  methodCode: string;
  /** The host (Partners record) the transaction was sent to; null when the provider isn't set up in Partners. */
  hostId: string | null;
  providerName: string;
  raisedByMobi: boolean;
  code: string | null;
  message: string | null;
}

export interface ErrorServerOptions {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  auth: { authenticate(token: string | null, portal?: 'internal' | 'merchant'): Promise<{ ok: true; caller: ErrorCaller } | { ok: false; response: Reply }> };
  hosts: () => ErrorHostSnapshot;
  /** Failed and expired transactions visible now (for the unmapped register). */
  failures: () => ErrorTxn[];
  now?: () => number;
}

interface UnmappedState {
  status: UnmappedStatus;
  note: string | null;
  by: string | null;
  at: number | null;
}

interface Snapshot {
  mobiErrorCode: string | null;
  mappingId: string | null;
  mappingVersion: number | null;
  scopeLabel: string | null;
  matchType: HostErrorMapping['matchType'] | null;
  resolvedAt: number;
}

interface ErrorDb {
  version: number;
  seq: { error: number; mapping: number; audit: number };
  errors: MobiError[];
  mappings: HostErrorMapping[];
  audit: ErrorAuditEntry[];
  unmapped: Record<string, UnmappedState>;
  resolved: Record<string, Snapshot>;
}

class ErrorFail {
  constructor(
    readonly status: number,
    readonly body: { code: string; message?: string; errors?: { field: string; message: string }[] },
  ) {}
}
const fail = (status: number, code: string, message?: string, errors?: { field: string; message: string }[]): never => {
  throw new ErrorFail(status, { code, ...(message ? { message } : {}), ...(errors ? { errors } : {}) });
};

interface Who {
  manage: boolean;
  requestMapping: boolean;
  label: string;
}

const VIEW_TEAMS = ['cs', 'sales', 'risk', 'finops', 'support', 'techops', 'admin'];
const TEAM_LABEL: Record<string, string> = { sales: 'Customer Support', cs: 'Customer Support', risk: 'Risk', finops: 'FinOps', support: 'Mobi Support', techops: 'Tech Ops', admin: 'Prototype admin' };

export class ErrorServer {
  private readonly now: () => number;

  constructor(private readonly opts: ErrorServerOptions) {
    this.now = opts.now ?? Date.now;
  }

  static handles(path: string) {
    return /^\/api\/errors(\/|\?|$)/.test(path);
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
      if (m === 'GET' && !a) return ok(this.overview(who));
      if (m === 'GET' && a === 'audit') return ok(this.auditFor(q.get('entity'), q.get('id')));
      if (m === 'POST' && a === 'mobi' && !b) return ok(this.createError(this.manager(who), body), 201);
      if (m === 'PUT' && a === 'mobi' && b) return ok(this.updateError(this.manager(who), b, body));
      if (m === 'POST' && a === 'mappings' && b === 'import') return ok(this.importMappings(this.manager(who), body));
      if (m === 'POST' && a === 'mappings' && !b) return ok(this.createMapping(this.manager(who), body), 201);
      if (m === 'PUT' && a === 'mappings' && b) return ok(this.updateMapping(this.manager(who), b, body));
      if (m === 'POST' && a === 'unmapped' && b && c === 'request') return ok(this.requestMapping(who, b, body));
      if (m === 'POST' && a === 'unmapped' && b && c === 'ignore') return ok(this.setUnmapped(this.manager(who), b, 'ignored', body, 'Ignored'));
      if (m === 'POST' && a === 'unmapped' && b && c === 'reopen') return ok(this.setUnmapped(this.manager(who), b, 'new', body, 'Reopened'));
      return fail(404, 'NOT_FOUND');
    } catch (e) {
      if (e instanceof ErrorFail) return { status: e.status, body: e.body };
      throw e;
    }
  }

  /** Prototype/QA: restores the sample catalogue and forgets stored transaction results. */
  resetAll() {
    this.opts.storage.removeItem(KEY);
  }

  /**
   * What a failed transaction resolved to. The first answer is stored with the mapping version and
   * reused; if today's mappings would answer differently, that is shown next to it, never instead.
   */
  resolveTransaction(t: ErrorTxn): TxnErrorView {
    const db = this.load();
    const snap = this.opts.hosts();
    const current = this.resolveNow(db, t);
    let stored = db.resolved[t.id];
    if (!stored) {
      stored = current;
      db.resolved[t.id] = stored;
      this.save(db);
    }
    const err = stored.mobiErrorCode ? db.errors.find((e) => e.code === stored.mobiErrorCode) : null;
    const unmapped = !stored.mobiErrorCode ? this.unmappedFor(db, t) : null;
    return {
      hostCode: t.code,
      hostMessage: t.message ? maskHostText(t.message) : null,
      hostName: t.raisedByMobi ? MOBI_HOST_NAME : (snap.hosts.find((h) => h.id === t.hostId)?.name ?? `${t.providerName} (not set up in Partners)`),
      raisedByMobi: t.raisedByMobi,
      mapped: !!stored.mobiErrorCode,
      mobiError: err ? { code: err.code, message: err.message, description: err.description, classification: err.classification, retriable: err.retriable, retryConditions: err.retryConditions, certainty: err.certainty, category: err.category, supportAction: err.supportAction } : null,
      mapping: stored.mappingId ? { id: stored.mappingId, version: stored.mappingVersion ?? 1, scopeLabel: stored.scopeLabel ?? '', matchType: stored.matchType ?? 'code' } : null,
      resolvedAt: stored.resolvedAt,
      currentDiffers: current.mobiErrorCode !== stored.mobiErrorCode || current.mappingId !== stored.mappingId ? { mobiErrorCode: current.mobiErrorCode } : null,
      unmappedId: unmapped?.id ?? null,
      unmappedStatus: unmapped?.status ?? null,
    };
  }

  // ------------------------------------------------------------- access

  private who(caller: ErrorCaller, roleHeader: string | null): Who {
    if (caller.merchantId) fail(403, 'ROLE_NOT_PERMITTED', 'Merchant users have no access to error codes.');
    const own = caller.team ?? 'cs';
    const team = own === 'admin' && roleHeader ? roleHeader : own;
    if (!VIEW_TEAMS.includes(team)) fail(403, 'ROLE_NOT_PERMITTED', 'Your team has no access to error codes.');
    const techOps = team === 'techops';
    return { manage: techOps && !caller.readOnly, requestMapping: !techOps && !caller.readOnly, label: `${caller.name} (${TEAM_LABEL[team] ?? 'Mobi'})` };
  }

  private manager(who: Who): Who {
    if (!who.manage) fail(403, 'ROLE_NOT_PERMITTED', 'Only Tech Ops can change error codes and mappings.');
    return who;
  }

  // ------------------------------------------------------------- reads

  private overview(who: Who): ErrorTaxonomyResponse {
    const db = this.load();
    const snap = this.opts.hosts();
    const unmapped = this.register(db, snap);
    const errors: MobiErrorView[] = db.errors
      .map((e) => ({ ...e, mappings: db.mappings.filter((m) => m.mobiErrorCode === e.code).length, activeMappings: db.mappings.filter((m) => m.mobiErrorCode === e.code && m.status === 'active').length }))
      .sort((x, y) => x.code.localeCompare(y.code));
    const mappings = db.mappings.map((m) => this.mappingView(db, snap, m)).sort((x, y) => x.hostName.localeCompare(y.hostName) || x.scopeLabel.localeCompare(y.scopeLabel) || (x.hostCode || x.hostMessage).localeCompare(y.hostCode || y.hostMessage));
    const hostCountries = (id: string) => [...new Set(snap.capabilities.filter((c) => c.hostId === id).map((c) => c.countryCode))];
    const hosts = [{ id: MOBI_HOST_ID, name: MOBI_HOST_NAME, countries: [] as string[] }, ...snap.hosts.map((h) => ({ id: h.id, name: h.name, countries: hostCountries(h.id) })).sort((x, y) => x.name.localeCompare(y.name))];
    const countries = [...new Set(snap.capabilities.map((c) => c.countryCode))].sort((x, y) => countryName(x).localeCompare(countryName(y)));
    return {
      errors,
      mappings,
      unmapped,
      hosts,
      scopes: countries.map((c) => ({ country: c, countryName: countryName(c), methods: hostMethods(c).map((x) => ({ code: x.code, name: x.name, flow: x.flow as ErrorFlow })) })),
      summary: {
        errors: errors.length,
        activeErrors: errors.filter((e) => e.status === 'active').length,
        mappings: mappings.length,
        activeMappings: mappings.filter((m) => m.status === 'active').length,
        unmappedOpen: unmapped.filter((u) => u.status === 'new' || u.status === 'under_review').length,
      },
      can: { manage: who.manage, requestMapping: who.requestMapping },
      sampleData: true,
    };
  }

  private auditFor(entity: string | null, id: string | null): ErrorAuditEntry[] {
    return this.load()
      .audit.filter((e) => (!entity || e.entity === entity) && (!id || e.entityId === id))
      .sort((x, y) => y.at - x.at || y.id.localeCompare(x.id))
      .slice(0, 300);
  }

  private mappingView(db: ErrorDb, snap: ErrorHostSnapshot, m: HostErrorMapping): MappingView {
    const err = db.errors.find((e) => e.code === m.mobiErrorCode) ?? null;
    const host = m.hostId === MOBI_HOST_ID ? { name: MOBI_HOST_NAME } : snap.hosts.find((h) => h.id === m.hostId);
    const cName = m.country ? countryName(m.country) : null;
    const mName = m.country && m.methodCode ? methodName(m.country, m.methodCode) : null;
    return {
      ...m,
      hostName: host?.name ?? `${m.hostId} (removed from Partners)`,
      hostKnown: !!host,
      countryName: cName,
      methodName: mName,
      scopeLabel: scopeLabel({ country: m.country, countryName: cName, methodName: mName, flow: m.flow }),
      mobiMessage: err?.message ?? 'Unknown Mobi error',
      classification: err?.classification ?? null,
      retriable: err?.retriable ?? null,
      certainty: err?.certainty ?? null,
      mobiStatus: err?.status ?? null,
    };
  }

  // ------------------------------------------------------------- resolution and the unmapped register

  private resolveNow(db: ErrorDb, t: ErrorTxn): Snapshot {
    const snap = this.opts.hosts();
    const hostId = t.raisedByMobi ? MOBI_HOST_ID : t.hostId;
    const m = resolveMapping({ hostId, country: t.country, methodCode: t.methodCode, flow: t.flow, hostCode: t.code, hostMessage: t.message }, db.mappings, db.errors);
    if (!m) return { mobiErrorCode: null, mappingId: null, mappingVersion: null, scopeLabel: null, matchType: null, resolvedAt: this.now() };
    return { mobiErrorCode: m.mobiErrorCode, mappingId: m.id, mappingVersion: m.version, scopeLabel: this.mappingView(db, snap, m).scopeLabel, matchType: m.matchType, resolvedAt: this.now() };
  }

  /** One register entry per host + country + method + flow + host code + message. */
  private signature(t: ErrorTxn) {
    const host = t.raisedByMobi ? MOBI_HOST_ID : (t.hostId ?? `provider:${t.providerName}`);
    return [host, t.country, t.methodCode, t.flow, (t.code ?? '').toUpperCase(), normaliseMessage(maskHostText(t.message ?? ''))].join('|');
  }

  private unmappedFor(db: ErrorDb, t: ErrorTxn): UnmappedView | null {
    const sig = this.signature(t);
    return this.register(db, this.opts.hosts()).find((u) => u.id === idOf(sig)) ?? null;
  }

  private register(db: ErrorDb, snap: ErrorHostSnapshot): UnmappedView[] {
    const groups = new Map<string, { t: ErrorTxn; first: number; last: number; count: number; sample: ErrorTxn; mappingId: string | null }>();
    for (const t of this.opts.failures()) {
      const sig = this.signature(t);
      const g = groups.get(sig);
      if (g) {
        g.count++;
        g.first = Math.min(g.first, t.createdAt);
        if (t.createdAt > g.last) {
          g.last = t.createdAt;
          g.sample = t;
        }
        continue;
      }
      const res = this.resolveNow(db, t);
      groups.set(sig, { t, first: t.createdAt, last: t.createdAt, count: 1, sample: t, mappingId: res.mappingId });
    }
    let changed = false;
    const out: UnmappedView[] = [];
    for (const [sig, g] of groups) {
      let state = db.unmapped[sig];
      if (!g.mappingId && !state) {
        state = db.unmapped[sig] = { status: 'new', note: null, by: null, at: null };
        changed = true;
      }
      if (!state) continue; // mapped from the start: never in the register
      const t = g.t;
      const host = t.raisedByMobi ? { name: MOBI_HOST_NAME } : snap.hosts.find((h) => h.id === t.hostId);
      out.push({
        id: idOf(sig),
        hostId: t.raisedByMobi ? MOBI_HOST_ID : t.hostId,
        hostName: host?.name ?? `${t.providerName} (not set up in Partners)`,
        hostKnown: !!host,
        country: t.country,
        countryName: countryName(t.country),
        methodCode: t.methodCode,
        methodName: methodName(t.country, t.methodCode),
        flow: t.flow,
        hostCode: t.code ?? '',
        hostMessage: maskHostText(t.message ?? ''),
        firstSeen: g.first,
        lastSeen: g.last,
        count: g.count,
        sample: { transactionId: g.sample.id, flow: g.sample.flow },
        status: g.mappingId ? 'mapped' : state.status === 'mapped' ? 'new' : state.status,
        note: state.note,
        statusBy: state.by,
        statusAt: state.at,
        mappingId: g.mappingId,
      });
    }
    if (changed) this.save(db);
    const order: Record<UnmappedStatus, number> = { new: 0, under_review: 1, ignored: 2, mapped: 3 };
    return out.sort((x, y) => order[x.status] - order[y.status] || y.count - x.count || y.lastSeen - x.lastSeen);
  }

  private findUnmapped(db: ErrorDb, id: string): { sig: string; view: UnmappedView } {
    const view = this.register(db, this.opts.hosts()).find((u) => u.id === id) ?? fail(404, 'NOT_FOUND', 'Unmapped error not found.');
    const sig = Object.keys(db.unmapped).find((s) => idOf(s) === id)!;
    return { sig, view };
  }

  private requestMapping(who: Who, id: string, body: any) {
    if (!who.requestMapping) fail(403, 'ROLE_NOT_PERMITTED', 'Tech Ops maps errors directly.');
    const db = this.load();
    const { sig, view } = this.findUnmapped(db, id);
    if (view.status === 'mapped') fail(409, 'ALREADY_MAPPED', 'This error is already mapped.');
    const note = String(body?.note ?? '').trim();
    if (note.length < 5) fail(422, 'VALIDATION_FAILED', 'Check the highlighted fields.', [{ field: 'note', message: 'Say what you saw (at least 5 characters), e.g. the merchant and what they were told.' }]);
    db.unmapped[sig] = { status: 'under_review', note: note.slice(0, 500), by: who.label, at: this.now() };
    this.audit(db, who, 'unmapped', id, 'Mapping requested', [{ field: 'Status', from: label(view.status), to: 'Under review' }], note);
    this.save(db);
    return this.register(db, this.opts.hosts()).find((u) => u.id === id);
  }

  private setUnmapped(who: Who, id: string, status: UnmappedStatus, body: any, action: string) {
    const db = this.load();
    const { sig, view } = this.findUnmapped(db, id);
    if (view.status === 'mapped') fail(409, 'ALREADY_MAPPED', 'This error is already mapped.');
    const reason = this.reason(body);
    db.unmapped[sig] = { status, note: reason, by: who.label, at: this.now() };
    this.audit(db, who, 'unmapped', id, action, [{ field: 'Status', from: label(view.status), to: label(status) }], reason);
    this.save(db);
    return this.register(db, this.opts.hosts()).find((u) => u.id === id);
  }

  // ------------------------------------------------------------- Mobi errors

  private readError(body: any, existing: MobiError | null, db: ErrorDb) {
    const errors: { field: string; message: string }[] = [];
    const s = (k: string, max: number) => String(body?.[k] ?? '').trim().slice(0, max);
    const input = {
      message: s('message', 120),
      description: s('description', 600),
      classification: s('classification', 20),
      retriable: s('retriable', 20),
      retryConditions: s('retryConditions', 400),
      certainty: s('certainty', 20),
      category: s('category', 40),
      supportAction: s('supportAction', 400),
      status: (s('status', 10) || 'active') as ErrorStatus,
    };
    if (input.message.length < 3) errors.push({ field: 'message', message: 'Enter the standard message (at least 3 characters).' });
    else if (db.errors.some((e) => e.code !== existing?.code && e.status === 'active' && normaliseMessage(e.message) === normaliseMessage(input.message))) errors.push({ field: 'message', message: `${db.errors.find((e) => e.code !== existing?.code && normaliseMessage(e.message) === normaliseMessage(input.message))!.code} already uses this message. One scenario, one Mobi error.` });
    if (input.description.length < 10) errors.push({ field: 'description', message: 'Describe the scenario (at least 10 characters).' });
    if (!['technical', 'non_technical'].includes(input.classification)) errors.push({ field: 'classification', message: 'Choose Technical or Non-technical.' });
    if (!['yes', 'no', 'conditional'].includes(input.retriable)) errors.push({ field: 'retriable', message: 'Choose Yes, No or Conditional.' });
    if (input.retriable === 'conditional' && input.retryConditions.length < 10) errors.push({ field: 'retryConditions', message: 'Conditional needs the conditions (at least 10 characters).' });
    if (!['final', 'unknown'].includes(input.certainty)) errors.push({ field: 'certainty', message: 'Choose Final or Unknown.' });
    if (!(ERROR_CATEGORIES as readonly string[]).includes(input.category)) errors.push({ field: 'category', message: 'Choose a category.' });
    if (!['active', 'inactive'].includes(input.status)) errors.push({ field: 'status', message: 'Choose Active or Inactive.' });
    const reason = String(body?.reason ?? '').trim();
    if (reason.length < 5) errors.push({ field: 'reason', message: 'Give a reason (at least 5 characters). It is kept in the audit trail.' });
    if (existing && input.status === 'inactive' && existing.status === 'active') {
      const active = db.mappings.filter((m) => m.mobiErrorCode === existing.code && m.status === 'active');
      if (active.length) errors.push({ field: 'status', message: `${active.length} active mapping${active.length === 1 ? '' : 's'} use${active.length === 1 ? 's' : ''} ${existing.code} (${active.map((m) => m.id).join(', ')}). Deactivate or re-point ${active.length === 1 ? 'it' : 'them'} first.` });
    }
    if (errors.length) fail(422, 'VALIDATION_FAILED', 'Check the highlighted fields.', errors);
    return { ...input, classification: input.classification as MobiError['classification'], retriable: input.retriable as MobiError['retriable'], certainty: input.certainty as MobiError['certainty'], category: input.category as MobiError['category'], retryConditions: input.retriable === 'conditional' ? input.retryConditions : input.retryConditions, reason };
  }

  private createError(who: Who, body: any): MobiErrorView {
    const db = this.load();
    const { reason, ...input } = this.readError(body, null, db);
    db.seq.error++;
    const at = this.now();
    const rec: MobiError = { code: `ME-${db.seq.error}`, ...input, version: 1, createdBy: who.label, createdAt: at, updatedBy: who.label, updatedAt: at };
    db.errors.push(rec);
    this.audit(db, who, 'mobi_error', rec.code, 'Created', [], reason);
    this.save(db);
    return { ...rec, mappings: 0, activeMappings: 0 };
  }

  private updateError(who: Who, code: string, body: any): MobiErrorView {
    const db = this.load();
    const rec = db.errors.find((e) => e.code === code) ?? fail(404, 'NOT_FOUND', 'Mobi error not found.');
    const { reason, ...input } = this.readError(body, rec, db);
    const changes = diff(rec, input, ERROR_FIELDS);
    if (!changes.length) fail(422, 'NO_CHANGES', 'Nothing changed.');
    const action = input.status !== rec.status ? (input.status === 'active' ? 'Activated' : 'Deactivated') : 'Updated';
    Object.assign(rec, input, { version: rec.version + 1, updatedBy: who.label, updatedAt: this.now() });
    this.audit(db, who, 'mobi_error', rec.code, action, changes, reason);
    this.save(db);
    return { ...rec, mappings: db.mappings.filter((m) => m.mobiErrorCode === rec.code).length, activeMappings: db.mappings.filter((m) => m.mobiErrorCode === rec.code && m.status === 'active').length };
  }

  // ------------------------------------------------------------- mappings

  private readMapping(body: any, existing: HostErrorMapping | null, db: ErrorDb, extra: HostErrorMapping[] = []) {
    const snap = this.opts.hosts();
    const errors: { field: string; message: string }[] = [];
    const s = (k: string, max: number) => String(body?.[k] ?? '').trim().slice(0, max);
    const hostId = existing?.hostId ?? s('hostId', 40);
    const country = s('country', 4).toUpperCase() || null;
    const methodCode = s('methodCode', 60) || null;
    let flow = (s('flow', 10) || null) as ErrorFlow | null;
    const matchType = (s('matchType', 10) || 'code') as HostErrorMapping['matchType'];
    const hostCode = s('hostCode', 40);
    const hostMessage = maskHostText(s('hostMessage', 300));
    const mobiErrorCode = s('mobiErrorCode', 20).toUpperCase();
    const status = (s('status', 10) || 'active') as ErrorStatus;

    const host = hostId === MOBI_HOST_ID ? { id: MOBI_HOST_ID } : snap.hosts.find((h) => h.id === hostId);
    if (!host) errors.push({ field: 'hostId', message: 'Choose a host set up in Partners.' });
    if (country && !hostMethods(country).length) errors.push({ field: 'country', message: 'Choose a supported country.' });
    if (methodCode && !country) errors.push({ field: 'methodCode', message: 'Choose the country first.' });
    const method = country && methodCode ? hostMethods(country).find((x) => x.code === methodCode) : null;
    if (country && methodCode && !method) errors.push({ field: 'methodCode', message: `Choose a payment method configured for ${countryName(country)}.` });
    if (method) {
      if (flow && flow !== method.flow) errors.push({ field: 'flow', message: `${method.name} is a ${method.flow === 'payin' ? 'pay-in' : 'payout'} method.` });
      flow = method.flow as ErrorFlow;
    }
    if (flow && !['payin', 'payout'].includes(flow)) errors.push({ field: 'flow', message: 'Choose Pay-in or Payout.' });
    if (!['code', 'message'].includes(matchType)) errors.push({ field: 'matchType', message: 'Choose how the host error is matched.' });
    if (matchType === 'code' && !hostCode) errors.push({ field: 'hostCode', message: 'Enter the host error code.' });
    if (!hostMessage) errors.push({ field: 'hostMessage', message: matchType === 'message' ? 'Enter the exact host message to match.' : 'Enter the host message as documented.' });
    else if (matchType === 'message' && normaliseMessage(hostMessage).replace(/[^a-z0-9]/g, '').length < 8) errors.push({ field: 'hostMessage', message: 'Too short to match reliably. Use the full message the host sends.' });
    const err = db.errors.find((e) => e.code === mobiErrorCode);
    if (!err) errors.push({ field: 'mobiErrorCode', message: mobiErrorCode ? `${mobiErrorCode} doesn't exist in the Mobi Error Master.` : 'Choose the Mobi error.' });
    else if (status === 'active' && err.status !== 'active') errors.push({ field: 'mobiErrorCode', message: `${err.code} is inactive. An active mapping must point at an active Mobi error.` });
    if (!['active', 'inactive'].includes(status)) errors.push({ field: 'status', message: 'Choose Active or Inactive.' });
    const draft = { hostId, country, methodCode, flow, matchType, hostCode, hostMessage };
    if (status === 'active' && !errors.length) {
      const clash = [...db.mappings, ...extra].find((m) => m.id !== existing?.id && m.status === 'active' && sameRule(m, draft));
      if (clash) errors.push({ field: matchType === 'code' ? 'hostCode' : 'hostMessage', message: `Already mapped in the same scope: ${clash.id ? clash.id + ' → ' : ''}${clash.mobiErrorCode}. Edit that mapping instead.` });
    }
    const reason = String(body?.reason ?? '').trim();
    return { input: { ...draft, mobiErrorCode, status }, reason, errors };
  }

  private createMapping(who: Who, body: any): MappingView {
    const db = this.load();
    const { input, reason, errors } = this.readMapping(body, null, db);
    if (reason.length < 5) errors.push({ field: 'reason', message: 'Give a reason (at least 5 characters). It is kept in the audit trail.' });
    if (errors.length) fail(422, 'VALIDATION_FAILED', 'Check the highlighted fields.', errors);
    const rec = this.addMapping(db, who, input, reason);
    this.save(db);
    return this.mappingView(db, this.opts.hosts(), rec);
  }

  private addMapping(db: ErrorDb, who: Who, input: Omit<HostErrorMapping, 'id' | 'version' | 'createdBy' | 'createdAt' | 'updatedBy' | 'updatedAt'>, reason: string, action = 'Created') {
    db.seq.mapping++;
    const at = this.now();
    const rec: HostErrorMapping = { id: `HM-${String(db.seq.mapping).padStart(4, '0')}`, ...input, version: 1, createdBy: who.label, createdAt: at, updatedBy: who.label, updatedAt: at };
    db.mappings.push(rec);
    this.audit(db, who, 'mapping', rec.id, action, [{ field: 'Maps to', from: '', to: rec.mobiErrorCode }], reason);
    return rec;
  }

  private updateMapping(who: Who, id: string, body: any): MappingView {
    const db = this.load();
    const rec = db.mappings.find((m) => m.id === id) ?? fail(404, 'NOT_FOUND', 'Mapping not found.');
    const { input, reason, errors } = this.readMapping(body, rec, db);
    if (reason.length < 5) errors.push({ field: 'reason', message: 'Give a reason (at least 5 characters). It is kept in the audit trail.' });
    if (errors.length) fail(422, 'VALIDATION_FAILED', 'Check the highlighted fields.', errors);
    const changes = diff(rec, input, MAPPING_FIELDS);
    if (!changes.length) fail(422, 'NO_CHANGES', 'Nothing changed.');
    const action = input.status !== rec.status ? (input.status === 'active' ? 'Activated' : 'Deactivated') : 'Updated';
    Object.assign(rec, input, { version: rec.version + 1, updatedBy: who.label, updatedAt: this.now() });
    this.audit(db, who, 'mapping', rec.id, action, changes, reason);
    this.save(db);
    return this.mappingView(db, this.opts.hosts(), rec);
  }

  /**
   * Bulk import (FR-04). `commit: false` returns the preview only; `commit: true` saves the valid rows
   * and reports the rest. Rows use the host's Partner code (or MOBI) instead of the internal host ID.
   */
  private importMappings(who: Who, body: any): { rows: ImportRowResult[]; saved: number; committed: boolean } {
    const db = this.load();
    const snap = this.opts.hosts();
    const rows: Record<string, string>[] = Array.isArray(body?.rows) ? body.rows.slice(0, 500) : [];
    if (!rows.length) fail(422, 'VALIDATION_FAILED', 'Add at least one row.', [{ field: 'rows', message: 'Paste or upload at least one row.' }]);
    const commit = body?.commit === true;
    const reason = String(body?.reason ?? '').trim();
    if (commit && reason.length < 5) fail(422, 'VALIDATION_FAILED', 'Check the highlighted fields.', [{ field: 'reason', message: 'Give a reason (at least 5 characters). It is kept in the audit trail.' }]);
    const accepted: HostErrorMapping[] = [];
    const out: ImportRowResult[] = rows.map((raw, i) => {
      const r = Object.fromEntries(Object.entries(raw ?? {}).map(([k, v]) => [String(k).trim().toLowerCase(), String(v ?? '').trim()]));
      const code = (r['host'] ?? '').toUpperCase();
      const host = code === MOBI_HOST_ID ? { id: MOBI_HOST_ID } : snap.hosts.find((h) => h.hostCode.toUpperCase() === code);
      const flowRaw = (r['flow'] ?? '').toLowerCase().replace(/[^a-z]/g, '');
      const req = {
        hostId: host?.id ?? '',
        country: r['country'] ?? '',
        methodCode: r['method'] ?? '',
        flow: flowRaw === 'payin' ? 'payin' : flowRaw === 'payout' ? 'payout' : '',
        matchType: (r['match'] ?? 'code').toLowerCase() === 'message' ? 'message' : 'code',
        hostCode: r['host_error_code'] ?? '',
        hostMessage: r['host_error_message'] ?? '',
        mobiErrorCode: r['mobi_error_code'] ?? '',
        status: 'active',
      };
      const { input, errors } = this.readMapping(req, null, db, accepted);
      const messages = errors.map((e) => e.message);
      if (!host) messages.unshift(code ? `Host ${code} isn't set up in Partners.` : 'Enter the host (Partner code, or MOBI).');
      const duplicate = messages.some((m) => m.startsWith('Already mapped'));
      const rec = { row: i + 1, input: raw, result: (messages.length ? (duplicate && messages.length === 1 ? 'duplicate' : 'error') : 'ok') as ImportRowResult['result'], messages };
      if (!messages.length) accepted.push({ ...input, id: '', version: 1, createdBy: '', createdAt: 0, updatedBy: '', updatedAt: 0 } as HostErrorMapping);
      return rec;
    });
    let saved = 0;
    if (commit) {
      let k = 0;
      for (const r of out) {
        if (r.result !== 'ok') continue;
        const { id: _i, version: _v, createdBy: _a, createdAt: _b, updatedBy: _c, updatedAt: _d, ...input } = accepted[k++];
        r.mappingId = this.addMapping(db, who, input, reason, 'Imported').id;
        saved++;
      }
      if (saved) this.save(db);
    }
    return { rows: out, saved, committed: commit };
  }

  // ------------------------------------------------------------- store

  private audit(db: ErrorDb, who: Who, entity: ErrorAuditEntry['entity'], entityId: string, action: string, changes: ErrorAuditEntry['changes'], reason: string | null) {
    db.seq.audit++;
    db.audit.push({ id: `EA-${db.seq.audit}`, at: this.now(), actor: who.label, entity, entityId, action, changes, reason });
  }

  private reason(body: any) {
    const reason = String(body?.reason ?? '').trim();
    if (reason.length < 5) fail(422, 'VALIDATION_FAILED', 'Check the highlighted fields.', [{ field: 'reason', message: 'Give a reason (at least 5 characters). It is kept in the audit trail.' }]);
    return reason.slice(0, 500);
  }

  private load(): ErrorDb {
    try {
      const db = JSON.parse(this.opts.storage.getItem(KEY) ?? 'null') as ErrorDb | null;
      if (db?.version === DB_VERSION) return db;
    } catch {
      // Unreadable: start again from the sample catalogue.
    }
    const db = this.seed();
    this.save(db);
    return db;
  }

  private save(db: ErrorDb) {
    this.opts.storage.setItem(KEY, JSON.stringify(db));
  }

  private seed(): ErrorDb {
    const at = this.now() - 21 * 86_400_000;
    const by = 'Tech Ops (initial catalogue)';
    const errors: MobiError[] = SEED_ERRORS.map(([n, message, description, classification, retriable, retryConditions, certainty, category, supportAction, status]) => ({
      code: `ME-${n}`, message, description, classification, retriable, retryConditions, certainty, category, supportAction, status: status ?? 'active', version: 1, createdBy: by, createdAt: at, updatedBy: by, updatedAt: at,
    }));
    const snap = this.opts.hosts();
    const idOfHost = (code: string) => (code === MOBI_HOST_ID ? MOBI_HOST_ID : (snap.hosts.find((h) => h.hostCode === code)?.id ?? null));
    const mappings: HostErrorMapping[] = [];
    for (const [hostCode, country, methodCode, flow, matchType, code, message, mobi] of SEED_MAPPINGS) {
      const hostId = idOfHost(hostCode);
      if (!hostId) continue;
      mappings.push({ id: `HM-${String(mappings.length + 1).padStart(4, '0')}`, hostId, country, methodCode, flow, matchType, hostCode: code, hostMessage: message, mobiErrorCode: `ME-${mobi}`, status: 'active', version: 1, createdBy: by, createdAt: at, updatedBy: by, updatedAt: at });
    }
    const audit: ErrorAuditEntry[] = [
      ...errors.map((e, i) => ({ id: `EA-${i + 1}`, at, actor: by, entity: 'mobi_error' as const, entityId: e.code, action: 'Created', changes: [], reason: 'Initial catalogue agreed by Product and Engineering (sample).' })),
      ...mappings.map((m, i) => ({ id: `EA-${errors.length + i + 1}`, at, actor: by, entity: 'mapping' as const, entityId: m.id, action: 'Created', changes: [{ field: 'Maps to', from: '', to: m.mobiErrorCode }], reason: 'Initial host error inventory (sample).' })),
    ];
    return { version: DB_VERSION, seq: { error: 1000 + SEED_ERRORS.length, mapping: mappings.length, audit: audit.length }, errors, mappings, audit, unmapped: {}, resolved: {} };
  }
}

// ------------------------------------------------------------------ sample catalogue

type SeedError = [number, string, string, MobiError['classification'], MobiError['retriable'], string, MobiError['certainty'], MobiError['category'], string, ErrorStatus?];

/** Sample definitions (Phase 1 inventory). Not an agreed catalogue. */
const SEED_ERRORS: SeedError[] = [
  [1001, 'Insufficient funds', "The customer's card or account didn't have enough funds for the amount.", 'non_technical', 'conditional', 'Only as a new payment after the customer adds funds or uses another method. Never repeat the same request automatically.', 'final', 'Funds', 'Tell the merchant the customer had insufficient funds; the customer can pay again with another method.'],
  [1002, 'Declined by card issuer', 'The issuing bank declined the card without a specific reason (e.g. "do not honour").', 'non_technical', 'no', '', 'final', 'Card / account', 'The customer should contact their bank or use another card. Mobi cannot override an issuer decline.'],
  [1003, 'Expired card', 'The card used has passed its expiry date.', 'non_technical', 'no', '', 'final', 'Card / account', 'The customer needs to use a valid card.'],
  [1004, 'Customer authentication failed', "The customer didn't complete card authentication (3-D Secure) or it failed.", 'non_technical', 'conditional', 'The customer may try again and complete authentication. No automatic retry.', 'final', 'Authentication', 'Ask the merchant to let the customer try again and finish the bank verification step.'],
  [1005, "Declined by customer's bank", "The customer's bank or wallet provider declined the payment.", 'non_technical', 'no', '', 'final', 'Card / account', "The customer should check with their bank or use another method."],
  [1006, 'Insufficient wallet balance', "The customer's e-wallet balance was too low.", 'non_technical', 'conditional', 'Only as a new payment after the customer tops up the wallet.', 'final', 'Funds', 'The customer can top up and pay again.'],
  [1007, 'Customer cancelled', 'The customer cancelled on the host or bank payment page.', 'non_technical', 'yes', '', 'final', 'Customer action', 'Nothing failed on our side; the customer can start a new payment.'],
  [1008, 'Host system error', 'The host reported an internal error. The payment may or may not have been processed.', 'technical', 'conditional', 'Only after the status is confirmed with the host as not processed. The payment may have gone through; retrying could charge twice.', 'unknown', 'System', 'Check the status with Tech Ops before telling the merchant to retry. Do not advise a retry until the status is known.'],
  [1009, 'Host timeout', 'No answer from the host in time. The request may have reached the host and been processed.', 'technical', 'conditional', 'Only after a status check with the host shows it was not processed (idempotency and duplicate-payment checks apply).', 'unknown', 'Timeout', 'Ask Tech Ops to confirm the final status first. Never advise a retry on a timeout without it.'],
  [1010, 'Host unavailable', 'The host refused the request because it is down or under maintenance. Nothing was processed.', 'technical', 'conditional', 'After the host is available again.', 'final', 'Host unavailable', 'Temporary problem with the payment provider; the merchant can try again later.'],
  [1011, 'Invalid beneficiary account', 'The payout beneficiary account number is not valid at the receiving bank.', 'non_technical', 'no', '', 'final', 'Validation', 'The merchant must correct the beneficiary account details before sending again.'],
  [1012, 'Beneficiary bank unavailable', "The beneficiary's bank could not be reached. The payout was not credited.", 'technical', 'conditional', 'After the beneficiary bank is available again.', 'final', 'Host unavailable', 'Temporary bank problem; the merchant can send the payout again later.'],
  [1013, 'Wallet account not found', 'The payout e-wallet account does not exist or is closed.', 'non_technical', 'no', '', 'final', 'Validation', 'The merchant must check the wallet ID or phone number with the recipient.'],
  [1014, 'Invalid request parameters', 'The request had missing or invalid fields (amount, currency, reference).', 'non_technical', 'no', '', 'final', 'Validation', 'The merchant needs to fix the request; share the field named in the error.'],
  [1015, 'Below minimum transaction value', "The amount is below the merchant's minimum transaction value. Mobi did not send it.", 'non_technical', 'no', '', 'final', 'Business rule', 'Explain the minimum transaction value set for the MID.'],
  [1016, 'No pricing in effect', 'No pricing was in effect for this payment method and date, so Mobi stopped the payment.', 'non_technical', 'no', '', 'final', 'Business rule', 'Raise with Customer Support pricing; the method needs active pricing.'],
  [1017, 'Merchant suspended', 'The merchant or sub-merchant was suspended, so Mobi stopped the payment.', 'non_technical', 'no', '', 'final', 'Business rule', 'Do not discuss the suspension reason; refer to the account manager.'],
  [1018, 'Payment expired', "The customer didn't pay within the validity window.", 'non_technical', 'yes', '', 'final', 'Customer action', 'The merchant can create a new payment request.'],
  [1019, 'Payout limit exceeded', "The payout is above the host's or beneficiary bank's limit.", 'non_technical', 'conditional', 'Only with a lower amount or after the limit resets.', 'final', 'Business rule', 'The merchant can split the payout or send it after the limit resets.'],
  [1020, 'Duplicate request (legacy)', 'Old definition kept for history; duplicate references are now rejected by Mobi before sending.', 'non_technical', 'no', '', 'final', 'Validation', 'Not used for new transactions.', 'inactive'],
];

type SeedMapping = [string, string | null, string | null, ErrorFlow | null, HostErrorMapping['matchType'], string, string, number];

/** Sample mappings. A few host errors are deliberately left out so the unmapped register has entries. */
const SEED_MAPPINGS: SeedMapping[] = [
  // Public Bank (Malaysia): cards, FPX and payouts.
  ['PBB', 'MY', 'cards', 'payin', 'code', '51', 'Insufficient funds', 1001],
  ['PBB', 'MY', 'cards', 'payin', 'code', '05', 'Do not honour', 1002],
  ['PBB', 'MY', 'cards', 'payin', 'code', '54', 'Expired card', 1003],
  ['PBB', 'MY', 'cards', 'payin', 'code', '3DS-F', '3-D Secure authentication failed', 1004],
  ['PBB', null, null, null, 'code', 'BNK-05', 'Declined by bank', 1005],
  ['PBB', null, null, null, 'code', 'CANCELLED', 'Customer cancelled', 1007],
  ['PBB', null, null, null, 'code', 'PRV-96', 'Provider system error', 1008],
  ['PBB', null, null, null, 'code', 'TO', 'Request timed out', 1009],
  ['PBB', 'MY', null, 'payout', 'code', 'PO-14', 'Invalid beneficiary account', 1011],
  ['PBB', 'MY', null, 'payout', 'code', 'PO-91', 'Beneficiary bank unavailable', 1012],
  ['PBB', 'MY', null, 'payout', 'code', 'PO-96', 'Provider system error', 1008],
  // CIMB Collect (Malaysia, DuitNow QR). PRV-96 is not mapped yet (shows in the register).
  ['CIMBCOLLECT', null, null, null, 'code', 'BNK-05', 'Declined by bank', 1005],
  ['CIMBCOLLECT', null, null, null, 'code', 'CANCELLED', 'Customer cancelled', 1007],
  // Indonesia.
  ['HARSYA', null, null, null, 'code', 'BNK-05', 'Declined by bank', 1005],
  ['HARSYA', null, null, null, 'code', 'EW-51', 'Insufficient wallet balance', 1006],
  ['HARSYA', null, null, null, 'code', 'CANCELLED', 'Customer cancelled', 1007],
  ['HARSYA', null, null, null, 'code', 'PRV-96', 'Provider system error', 1008],
  ['WINPAY', null, null, null, 'code', 'BNK-05', 'Declined by bank', 1005],
  ['WINPAY', null, null, null, 'code', 'CANCELLED', 'Customer cancelled', 1007],
  ['WINPAY', null, null, 'payin', 'code', 'PRV-96', 'Provider system error', 1008],
  ['WINPAY', 'ID', null, 'payout', 'code', 'PO-14', 'Invalid beneficiary account', 1011],
  ['WINPAY', 'ID', null, 'payout', 'code', 'PO-91', 'Beneficiary bank unavailable', 1012],
  ['WINPAY', 'ID', null, 'payout', 'code', 'PO-96', 'Provider system error', 1008],
  // A host with no stable codes: exact message match.
  ['LINKQU', 'ID', 'bank_transfer_payout', 'payout', 'message', '', 'Nomor rekening tujuan tidak valid', 1011],
  ['LINKQU', 'ID', 'bank_transfer_payout', 'payout', 'message', '', 'Bank tujuan sedang tidak tersedia', 1012],
  // Raised by Mobi itself (never sent to a host).
  ['MOBI', null, null, null, 'code', 'MOBI-MIN', 'Below the minimum transaction value', 1015],
  ['MOBI', null, null, null, 'code', 'MOBI-PRICING', 'No pricing in effect', 1016],
  ['MOBI', null, null, null, 'code', 'MOBI-SUSPENDED', 'Merchant suspended', 1017],
  ['MOBI', null, null, null, 'code', 'EXPIRED', 'No payment within the validity window', 1018],
];

// ------------------------------------------------------------------ helpers

const ERROR_FIELDS: [keyof MobiError, string][] = [
  ['message', 'Message'],
  ['description', 'Description'],
  ['classification', 'Classification'],
  ['retriable', 'Retriable'],
  ['retryConditions', 'Retry conditions'],
  ['certainty', 'Outcome certainty'],
  ['category', 'Category'],
  ['supportAction', 'Suggested Support action'],
  ['status', 'Status'],
];

const MAPPING_FIELDS: [keyof HostErrorMapping, string][] = [
  ['country', 'Country'],
  ['methodCode', 'Payment method'],
  ['flow', 'Flow'],
  ['matchType', 'Match'],
  ['hostCode', 'Host code'],
  ['hostMessage', 'Host message'],
  ['mobiErrorCode', 'Mobi error'],
  ['status', 'Status'],
];

function diff<T>(before: T, after: Partial<T>, fields: [keyof T, string][]) {
  const out: { field: string; from: string; to: string }[] = [];
  for (const [k, labelText] of fields) {
    const a = String(before[k] ?? '');
    const b = String(after[k] ?? '');
    if (a !== b) out.push({ field: labelText, from: a, to: b });
  }
  return out;
}

function label(s: UnmappedStatus) {
  return { new: 'New', under_review: 'Under review', mapped: 'Mapped', ignored: 'Ignored' }[s];
}

/** Stable short ID for a register entry. */
function idOf(sig: string) {
  let h = 2166136261;
  for (let i = 0; i < sig.length; i++) {
    h ^= sig.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `UE-${(h >>> 0).toString(36).toUpperCase().padStart(7, '0')}`;
}

function ok(body: unknown, status = 200): Reply {
  return { status, body };
}

/** The host a transaction's payment method goes to (simulated attribution: first active partner registered for it). */
export function hostForMethod(snap: ErrorHostSnapshot, country: string, methodCode: string): { id: string; name: string } | null {
  const caps = snap.capabilities.filter((c) => c.countryCode === country && c.paymentMethodCode === methodCode);
  const hosts = caps.map((c) => snap.hosts.find((h) => h.id === c.hostId)).filter((h): h is ErrorHostSnapshot['hosts'][number] => !!h);
  const pick = hosts.find((h) => h.status === 'active') ?? hosts[0] ?? null;
  return pick ? { id: pick.id, name: pick.name } : null;
}
