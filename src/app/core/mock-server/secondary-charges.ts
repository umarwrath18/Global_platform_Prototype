import { CountryApplication } from '../merchants/merchant-models';
import { ONBOARDING_COUNTRIES } from '../merchants/onboarding-config';
import {
  activateVersion,
  addDays,
  CHARGE_KIND_LABEL,
  ChargeApprovalItem,
  ChargeDraft,
  chargeInEffect,
  ChargeKind,
  chargeSummary,
  classifyPeriod,
  CONFIRMED_STATUSES,
  Deactivation,
  deactivationFor,
  FLOW_LABEL,
  fmtDay,
  isIsoDate,
  periodText,
  pricingInEffect,
  PromoCondition,
  runStatusJob,
  sameChargeScope,
  scheduledDeactivation,
  SecondaryCharge,
  todayIso,
  usdRateFor,
  validateCharge,
} from '../merchants/products';
import type { Caller, MerchantDb } from './merchant-server';
import {
  audit,
  AUDIT_ROLE,
  FINOPS_MAILBOX,
  materialise,
  merchantOf,
  midOf,
  modeOf,
  numOrNull,
  oneOf,
  pricingMessage,
  ProductContext,
  productState,
  ROLE_ERROR,
  str,
  subMerchantsOf,
  subName,
  SUSPENDED,
  suspendedOf,
  syncDerivedChecklist,
} from './product-pricing';
import { fail } from './server-errors';

// Subscription fees and promotional pricing (PRD Epic 1, Features 3 and 4) for the simulated
// backend. They are set separately from primary pricing, per merchant or sub-merchant × flow ×
// payment method, each with its own effective period and version history. Same rules as primary
// pricing: CS sets them (during onboarding they apply when saved; after onboarding they wait for
// FinOps, maker ≠ checker); turning one off is a change like any other. Only one promotion can be
// active or scheduled per scope (no overlaps). A promotion can apply with no primary pricing.

/** Mailboxes alerted when neither a promotion nor primary pricing applies (simulated email). */
export const PRICING_ALERT_MAILBOXES = ['cs@mobi.xyz', 'product@mobi.xyz', FINOPS_MAILBOX];

export const chargesOf = (db: MerchantDb, applicationId: string) => (db.secondaryCharges ?? []).filter((c) => c.applicationId === applicationId);

function nextChargeId(db: MerchantDb) {
  db.seq.charge ??= 1;
  return `SC-${String(db.seq.charge++).padStart(6, '0')}`;
}

const methodNameOf = (app: CountryApplication, code: string) => ONBOARDING_COUNTRIES[app.country]?.paymentMethods.find((m) => m.code === code)?.name ?? code;

/** Accepts only the known draft shape. */
export function readChargeDraft(raw: any, localCurrency: string): ChargeDraft {
  const kind: ChargeKind = raw?.kind === 'promotion' ? 'promotion' : 'subscription';
  const enabled = raw?.enabled !== false;
  const p = raw?.promotion;
  const type = p?.type === 'conditional' ? 'conditional' : 'unconditional';
  return {
    kind,
    flow: raw?.flow === 'payout' ? 'payout' : 'payin',
    methodCode: str(raw?.methodCode),
    subMerchantId: str(raw?.subMerchantId) || null,
    enabled,
    subscription: kind === 'subscription' && enabled ? { monthlyFee: numOrNull(raw?.subscription?.monthlyFee) ?? NaN, currency: localCurrency } : null,
    promotion:
      kind === 'promotion' && enabled && p
        ? type === 'conditional'
          ? {
              type,
              mdrPct: 0,
              evaluationPeriod: p.evaluationPeriod === 'quarterly' ? 'quarterly' : 'monthly',
              metric: oneOf(p.metric, ['gpv', 'gmv', 'transaction_count'] as const, 'gpv'),
              conditions: (Array.isArray(p.conditions) ? p.conditions : []).slice(0, 10).map((c: any): PromoCondition => ({ op: c?.op === '>' ? '>' : '>=', value: numOrNull(c?.value) ?? NaN, mdrPct: numOrNull(c?.mdrPct) ?? NaN })),
            }
          : { type, mdrPct: numOrNull(p.mdrPct) ?? NaN }
        : null,
    startDate: str(raw?.startDate, 10),
    endDate: str(raw?.endDate, 10) || null,
  };
}

const label = (c: Pick<SecondaryCharge, 'kind' | 'flow' | 'enabled' | 'subscription' | 'promotion'>, methodName: string, sub: string | null) =>
  `${CHARGE_KIND_LABEL[c.kind]} · ${methodName} (${FLOW_LABEL[c.flow]})${sub ? ` · ${sub}` : ''} – ${chargeSummary(c)}`;

/** The charge of the same kind and scope in effect now, as text for audit "Previous". */
function currentText(charges: SecondaryCharge[], c: Pick<SecondaryCharge, 'id' | 'kind' | 'flow' | 'methodCode' | 'subMerchantId'>, today: string) {
  const prev = charges
    .filter((x) => x.id !== c.id && sameChargeScope(x, c) && (x.status === 'active' || x.status === 'scheduled'))
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .find((x) => x.startDate <= today) ?? null;
  return prev ? `${chargeSummary(prev)} (v${prev.version})` : `No ${CHARGE_KIND_LABEL[c.kind].toLowerCase()}`;
}

/** Creates a subscription fee or promotion version (or turns one off). Onboarding: applies at once. Change: pending FinOps. */
export function setCharge(ctx: ProductContext, body: any): SecondaryCharge {
  const mode = modeOf(ctx.db, ctx.app);
  const suspended = suspendedOf(ctx.db, ctx.app);
  if (mode === 'read_only') fail(409, 'INVALID_TRANSITION', { message: suspended ? SUSPENDED : 'Secondary charges can be set once the MID is under CS review.' });
  const msg = pricingMessage(mode, ctx.role, suspended);
  if (msg) ROLE_ERROR(msg);
  const cfg = ONBOARDING_COUNTRIES[ctx.app.country];
  const state = productState(ctx.db, ctx.app);
  const today = todayIso(ctx.now);
  const draft = readChargeDraft(body?.draft, cfg.currency);
  const all = chargesOf(ctx.db, ctx.app.id);
  const what = CHARGE_KIND_LABEL[draft.kind];

  const editOf = typeof body?.editOf === 'string' && body.editOf ? (all.find((c) => c.id === body.editOf) ?? fail(404, 'NOT_FOUND', { message: 'Secondary charge not found.' })) : null;
  if (editOf) {
    if (editOf.status !== 'active' && editOf.status !== 'scheduled') fail(409, 'INVALID_TRANSITION', { message: `Only an active or scheduled ${what.toLowerCase()} can be changed.` });
    if (!sameChargeScope(editOf, draft)) fail(422, 'VALIDATION_FAILED', { message: 'The scope of a changed charge cannot change.' });
    if (!editOf.enabled) fail(409, 'INVALID_TRANSITION', { message: `This ${what.toLowerCase()} is already turned off. Set a new one instead.` });
  }
  if (!draft.enabled && !editOf) fail(422, 'VALIDATION_FAILED', { message: `Choose the ${what.toLowerCase()} to turn off.` });

  const method = state.methods.find((m) => m.code === draft.methodCode && m.flow === draft.flow);
  if (!draft.methodCode) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'pricing', field: 'methodCode', message: 'Payment method is required' }], message: 'Payment method is required' });
  if (!method) fail(422, 'VALIDATION_FAILED', { message: `${draft.methodCode} is not a product offered in ${cfg.name}.` });
  if (!state.config.products.find((p) => p.methodCode === draft.methodCode)?.enabled) fail(422, 'VALIDATION_FAILED', { message: `Switch on ${method!.name} and save products first.` });
  if (draft.subMerchantId) {
    if (!subMerchantsOf(ctx.db, ctx.app).some((x) => x.id === draft.subMerchantId)) fail(422, 'VALIDATION_FAILED', { message: `That sub-merchant isn't part of ${merchantOf(ctx.db, ctx.app).legalName} in ${cfg.name}.` });
    if (mode !== 'change') fail(409, 'INVALID_TRANSITION', { message: 'Sub-merchant charges can be set once onboarding is confirmed.' });
  }
  if (deactivationFor(state.config, draft.methodCode, draft.flow, draft.subMerchantId, today)) fail(409, 'INVALID_TRANSITION', { message: `${method!.name} is deactivated${draft.subMerchantId ? ` for ${subName(ctx.db, draft.subMerchantId)}` : ''}.` });
  const stop = scheduledDeactivation(state.config, draft.methodCode, draft.flow, draft.subMerchantId) ?? (draft.subMerchantId ? scheduledDeactivation(state.config, draft.methodCode, draft.flow, null) : null);
  if (stop && draft.enabled && (draft.startDate >= stop.effectiveDate || draft.endDate === null || draft.endDate >= stop.effectiveDate)) {
    fail(409, 'DEACTIVATION_SCHEDULED', { message: `${method!.name} stops from ${fmtDay(stop.effectiveDate)}. Set an end date up to ${fmtDay(addDays(stop.effectiveDate, -1))}, or cancel the deactivation first.` });
  }

  const issues = validateCharge(draft);
  if (isIsoDate(draft.startDate) && draft.startDate < today) issues.push({ field: 'startDate', message: "Start date can't be in the past" });
  if (!draft.enabled && editOf && isIsoDate(draft.startDate) && draft.startDate <= editOf.startDate && editOf.status === 'active') issues.push({ field: 'startDate', message: `Turn it off from ${fmtDay(addDays(editOf.startDate, 1))} or later.` });
  if (issues.length) fail(422, 'VALIDATION_FAILED', { errors: issues.map((i) => ({ section: 'pricing', field: i.field, message: i.message })), message: [...new Set(issues.map((i) => i.message))].join(' ') });

  // Turning off: open-ended from the chosen date. Overlap and supersession as for primary pricing, per kind.
  if (!draft.enabled) draft.endDate = null;
  const sameKind = all.filter((c) => c.kind === draft.kind);
  const conflict = classifyPeriod({ ...draft, vaBanks: [] }, sameKind, editOf?.id);
  if (conflict.kind === 'overlap') {
    const e = conflict.existing;
    fail(409, 'PRICING_OVERLAP', {
      message: `${what} overlaps with an existing one: ${chargeSummary(e)} from ${fmtDay(e.startDate)} to ${e.endDate ? fmtDay(e.endDate) : 'Ongoing'}. ${draft.kind === 'promotion' ? 'Only one promotion can be active or scheduled for a payment method at a time.' : 'Choose a non-overlapping period.'}`,
    });
  }
  if (mode === 'change' && sameKind.some((c) => sameChargeScope(c, draft) && c.status === 'pending_approval')) {
    fail(409, 'PRICING_PENDING', { message: `${method!.name} already has a ${what.toLowerCase()} change waiting for FinOps approval.` });
  }

  materialise(ctx, state);
  ctx.db.secondaryCharges ??= [];
  const charge: SecondaryCharge = {
    ...draft,
    id: nextChargeId(ctx.db),
    applicationId: ctx.app.id,
    version: Math.max(0, ...all.filter((c) => sameChargeScope(c, draft)).map((c) => c.version)) + 1,
    status: 'pending_approval',
    vaBanks: [],
    source: mode === 'onboarding' ? 'onboarding' : 'change',
    editOf: editOf?.id ?? null,
    createdBy: ctx.caller.name,
    createdById: ctx.caller.userId,
    createdRole: ctx.role,
    createdAt: ctx.now,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
    cancelledBy: null,
    cancelledAt: null,
  };
  const previous = currentText(all, charge, today);
  ctx.db.secondaryCharges.push(charge);
  const sub = subName(ctx.db, charge.subMerchantId);
  const text = label(charge, method!.name, sub);
  const action = charge.enabled ? undefined : ('turned_off' as const);
  if (mode === 'onboarding') {
    activateVersion(charge, chargesOf(ctx.db, ctx.app.id).filter((c) => c.kind === charge.kind), today);
    ctx.record(`Set ${what.toLowerCase()} v${charge.version} – ${text}`);
    audit(ctx, charge, { role: AUDIT_ROLE[ctx.role], previous, next: chargeSummary(charge), status: charge.status, action: action ?? 'set', item: charge.kind });
    syncDerivedChecklist(ctx);
  } else {
    ctx.record(`Submitted ${what.toLowerCase()} change v${charge.version} for FinOps approval`, { comment: text });
    audit(ctx, charge, { role: AUDIT_ROLE[ctx.role], previous, next: chargeSummary(charge), status: 'pending_approval', action: 'submitted', item: charge.kind });
    ctx.notify('pricing_approval_requested', ['finops'], `${what} to approve: ${merchantOf(ctx.db, ctx.app).legalName} · ${method!.name}`, `${ctx.caller.name} submitted ${text} (v${charge.version}, ${ctx.app.id}).`);
  }
  return charge;
}

function cancelOne(ctx: ProductContext, c: SecondaryCharge, why: string | null) {
  const previous = chargeSummary(c);
  c.status = 'cancelled';
  c.cancelledBy = ctx.caller.name;
  c.cancelledAt = ctx.now;
  ctx.record(`Cancelled ${CHARGE_KIND_LABEL[c.kind].toLowerCase()} v${c.version}`, { comment: why ?? undefined });
  audit(ctx, c, { role: AUDIT_ROLE[ctx.role] ?? ctx.role, previous, next: 'Cancelled', status: 'cancelled', reason: why, action: 'cancelled', item: c.kind });
}

/** Onboarding: active, scheduled or pending. Change: scheduled or pending only (turning off an active one needs approval). */
export function cancelCharge(ctx: ProductContext, id: string, body: any): SecondaryCharge {
  const mode = modeOf(ctx.db, ctx.app);
  const c = chargesOf(ctx.db, ctx.app.id).find((x) => x.id === id) ?? fail(404, 'NOT_FOUND', { message: 'Secondary charge not found.' });
  if (mode === 'read_only') fail(409, 'INVALID_TRANSITION', { message: 'You cannot cancel this charge at this stage.' });
  const msg = pricingMessage(mode, ctx.role, suspendedOf(ctx.db, ctx.app));
  if (msg) ROLE_ERROR(msg);
  if (!['active', 'scheduled', 'pending_approval'].includes(c.status)) fail(409, 'INVALID_TRANSITION', { message: 'Only active, scheduled or pending charges can be cancelled.' });
  if (mode === 'change' && c.status === 'active') fail(409, 'INVALID_TRANSITION', { message: 'An active charge is turned off with FinOps approval, not cancelled.' });
  cancelOne(ctx, c, str(body?.reason, 500) || null);
  syncDerivedChecklist(ctx);
  return c;
}

/** Products switched off cancel their charges too (same statuses as their primary pricing). */
export function cancelChargesForProduct(ctx: ProductContext, methodCode: string, statuses: string[]) {
  for (const c of chargesOf(ctx.db, ctx.app.id).filter((x) => x.methodCode === methodCode && statuses.includes(x.status))) cancelOne(ctx, c, 'Product switched off');
}

/** A payment method deactivation: charges in scope end the day before, or are cancelled if they hadn't started. */
export function endChargesForDeactivation(ctx: ProductContext, d: Deactivation, methodName: string, lastDay: string) {
  for (const c of chargesOf(ctx.db, ctx.app.id).filter((x) => x.methodCode === d.methodCode && x.flow === d.flow && (d.subMerchantId === null || (x.subMerchantId ?? null) === d.subMerchantId))) {
    if (c.status === 'pending_approval' || (c.status === 'scheduled' && (c.startDate >= d.effectiveDate || d.immediate))) {
      cancelOne(ctx, c, `${methodName} deactivated`);
      d.cancelledVersions.push(c.id);
    } else if ((c.status === 'active' || c.status === 'scheduled') && (c.endDate === null || c.endDate > lastDay)) {
      const before = periodText(c);
      d.shortened.push({ versionId: c.id, previousEndDate: c.endDate });
      c.endDate = lastDay;
      if (d.immediate) c.status = 'expired';
      audit(ctx, c, { role: AUDIT_ROLE[ctx.role], previous: before, next: `${periodText(c)} (${methodName} deactivated)`, status: c.status, reason: d.reason, action: 'period_changed', item: c.kind });
    }
  }
}

/** Checks a FinOps decision before the re-authentication code is asked for. Writes nothing. */
export function checkChargeDecision(ctx: ProductContext, id: string, body: any): SecondaryCharge {
  if (ctx.role !== 'finops') ROLE_ERROR('Only FinOps can approve pricing changes.');
  const c = chargesOf(ctx.db, ctx.app.id).find((x) => x.id === id) ?? fail(404, 'NOT_FOUND', { message: 'Secondary charge not found.' });
  if (c.status !== 'pending_approval') fail(409, 'INVALID_TRANSITION', { message: 'This change is not awaiting approval.' });
  if (modeOf(ctx.db, ctx.app) !== 'change') fail(409, 'INVALID_TRANSITION', { message: suspendedOf(ctx.db, ctx.app) ? SUSPENDED : 'This MID is not in the stage for that kind of change.' });
  if (body?.decision !== 'approve' && body?.decision !== 'reject') fail(400, 'VALIDATION_FAILED', { message: 'Choose approve or reject.' });
  if (c.createdById === ctx.caller.userId) ROLE_ERROR('You submitted this change, so someone else must approve or reject it.');
  if (body.decision === 'reject' && !str(body?.reason, 1000)) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'pricing', field: 'reason', message: 'A rejection reason is required.' }], message: 'A rejection reason is required.' });
  return c;
}

/** Call after checkChargeDecision and the re-authentication. */
export function decideCharge(ctx: ProductContext, id: string, body: any): SecondaryCharge {
  const c = checkChargeDecision(ctx, id, body);
  const today = todayIso(ctx.now);
  const what = CHARGE_KIND_LABEL[c.kind];
  const methodName = methodNameOf(ctx.app, c.methodCode);
  if (body.decision === 'approve') {
    // Overlaps may have appeared since it was submitted (another approval): checked again.
    const sameKind = chargesOf(ctx.db, ctx.app.id).filter((x) => x.kind === c.kind);
    if (c.startDate < today) c.startDate = today;
    if (c.endDate && c.endDate < c.startDate) fail(409, 'INVALID_TRANSITION', { message: 'Its effective period has already passed. Reject it and submit a new one.' });
    const conflict = classifyPeriod(c, sameKind.filter((x) => x.id !== c.id), c.editOf);
    if (conflict.kind === 'overlap') fail(409, 'PRICING_OVERLAP', { message: `${what} now overlaps with ${chargeSummary(conflict.existing)} (v${conflict.existing.version}). Reject it and ask for a new one.` });
    activateVersion(c, sameKind, today);
    c.approvedBy = ctx.caller.name;
    c.approvedAt = ctx.now;
    ctx.record(`FinOps approved ${what.toLowerCase()} v${c.version}`, { comment: label(c, methodName, subName(ctx.db, c.subMerchantId)) });
    // Approving a turn-off is when the charge is turned off, so the audit filter "Turned off" finds it.
    audit(ctx, c, { role: 'Finance', previous: 'Pending Approval', next: chargeSummary(c), status: c.status, action: c.enabled ? 'approved' : 'turned_off', item: c.kind });
  } else {
    const reason = str(body.reason, 1000);
    c.status = 'rejected';
    c.rejectedBy = ctx.caller.name;
    c.rejectedAt = ctx.now;
    c.rejectionReason = reason;
    ctx.record(`FinOps rejected ${what.toLowerCase()} v${c.version}`, { comment: reason });
    audit(ctx, c, { role: 'Finance', previous: chargeSummary(c), next: 'Rejected', status: 'rejected', reason, action: 'rejected', item: c.kind });
  }
  const verb = body.decision === 'approve' ? 'approved' : 'rejected';
  ctx.notify('pricing_decided', ['cs'], `${what} ${verb}: ${merchantOf(ctx.db, ctx.app).legalName} · ${methodName}`, `${ctx.caller.name} ${verb} ${what.toLowerCase()} v${c.version} for ${ctx.app.id}.${c.rejectionReason ? ` Reason: ${c.rejectionReason}` : ''}`);
  return c;
}

/** Subscription fee and promotion changes after onboarding, for the FinOps queue. */
export function chargeApprovalItems(db: MerchantDb, caller: Caller, now: number, country?: string | null): ChargeApprovalItem[] {
  const today = todayIso(now);
  const out: ChargeApprovalItem[] = [];
  for (const c of db.secondaryCharges ?? []) {
    if (c.source !== 'change') continue;
    const app = db.applications.find((a) => a.id === c.applicationId);
    if (!app || (country && app.country !== country)) continue;
    const others = chargesOf(db, app.id).filter((x) => x.id !== c.id);
    const cur = c.status === 'pending_approval' ? chargeInEffect(others, c.kind, c.methodCode, c.flow, today, c.subMerchantId) : null;
    out.push({
      charge: c,
      applicationId: app.id,
      merchantId: app.merchantId,
      merchantName: merchantOf(db, app).legalName,
      mid: midOf(db, app),
      country: app.country,
      countryName: ONBOARDING_COUNTRIES[app.country]?.name ?? app.country,
      methodName: methodNameOf(app, c.methodCode),
      subMerchantName: subName(db, c.subMerchantId),
      current: cur ? `${chargeSummary(cur)} (v${cur.version})` : null,
      proposed: chargeSummary(c),
      ownSubmission: c.createdById === caller.userId,
    });
  }
  return out.sort((a, b) => (a.charge.status === 'pending_approval' ? 0 : 1) - (b.charge.status === 'pending_approval' ? 0 : 1) || b.charge.createdAt - a.charge.createdAt);
}

// ------------------------------------------------------------------ daily job and alerts

/**
 * Simulated daily job: charge statuses (scheduled → active → expired), then two alerts, each sent
 * once a day:
 * - no promotion and no primary pricing applies to a switched-on product of a live MID (CS, Product
 *   and FinOps, PRD Feature 4 FR-11);
 * - the expected USD closing rate is missing, so an earlier one is used (FinOps, USD rule 1.4).
 */
export function runChargeJob(db: MerchantDb, now: number): boolean {
  const today = todayIso(now);
  let changed = runStatusJob(db.secondaryCharges ?? [], today) > 0;
  const sent = new Set(db.pricingAlerts ?? []);
  const alert = (key: string, app: CountryApplication, audience: ('cs' | 'finops')[], title: string, body: string, to: string[]) => {
    if (sent.has(key)) return;
    sent.add(key);
    db.seq.notification ??= 1;
    db.notifications.unshift({ id: `NT-${db.seq.notification++}`, at: now, event: 'pricing_alert', title, body, applicationId: app.id, merchantId: app.merchantId, country: app.country, audience, email: { to, subject: `[Mobi pricing] ${title}`, status: 'simulated' }, readBy: [] });
    db.notifications = db.notifications.slice(0, 300);
    changed = true;
  };
  const usdCurrencies = new Map<string, CountryApplication>();
  for (const app of db.applications.filter((a) => CONFIRMED_STATUSES.includes(a.status))) {
    const merchant = db.merchants.find((m) => m.id === app.merchantId);
    if (!merchant || ['suspended', 'terminated', 'closed'].includes(merchant.lifecycleStatus ?? 'active')) continue;
    const state = productState(db, app);
    const charges = chargesOf(db, app.id);
    for (const p of state.config.products.filter((x) => x.enabled)) {
      if (deactivationFor(state.config, p.methodCode, p.flow, null, today)) continue;
      const primary = pricingInEffect(state.versions, p.methodCode, today, p.flow);
      if (primary?.usd) usdCurrencies.set(primary.usd.localEquivalentCurrency, app);
      if (primary || chargeInEffect(charges, 'promotion', p.methodCode, p.flow, today, null)) continue;
      const name = methodNameOf(app, p.methodCode);
      alert(
        `nopricing|${app.id}|${p.flow}|${p.methodCode}|${today}`,
        app,
        ['cs', 'finops'],
        `No pricing applies: ${merchant.legalName} · ${name}`,
        `Neither a promotion nor primary pricing applies to ${name} (${FLOW_LABEL[p.flow]}) on ${app.id} today. Set primary pricing for this payment method. Product is alerted by email.`,
        PRICING_ALERT_MAILBOXES,
      );
    }
  }
  for (const [currency, app] of usdCurrencies) {
    const rate = usdRateFor(currency, today);
    if (!rate?.fallback) continue;
    alert(
      `usdrate|${currency}|${today}`,
      app,
      ['finops'],
      `USD/${currency} closing rate missing for ${fmtDay(rate.expectedDate)}`,
      `No USD/${currency} close was available for ${fmtDay(rate.expectedDate)}, so today's USD fixed fees use the ${fmtDay(rate.rateDate)} close (${rate.rate}). Rates are simulated – XE is not connected.`,
      [FINOPS_MAILBOX],
    );
  }
  if (changed) db.pricingAlerts = [...sent].slice(-500);
  return changed;
}
