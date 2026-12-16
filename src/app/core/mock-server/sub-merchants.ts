import { checkBlockList } from './block-list';
import { isEmail, isUrl } from '../merchants/application-rules';
import { accountName, CountryApplication, StaffRole } from '../merchants/merchant-models';
import { countryName, ONBOARDING_COUNTRIES, subMerchantRoutes } from '../merchants/onboarding-config';
import { deactivationFor, pricingInEffect, pricingSummary, todayIso } from '../merchants/products';
import { regionForCountry } from '../merchants/regions';
import { PortalSubMerchantOptions, SUB_MERCHANT_CHECKS, SubMerchantDocument, SubMerchantPortalStatus, SubMerchantView } from '../merchants/sub-merchants';
import { entityOfApplication, entityProblems, formatEntityId, goLiveBlocker, isRuleError, issueMid, MerchantEntity, parentEntityOf, RegionalMid, toMidView } from './merchant-identity';
import type { Caller, MerchantDb, MerchantRecord } from './merchant-server';
import { productState } from './product-pricing';
import { fail } from './server-errors';

// Sub-merchants (simulated backend). Created by Sales / Operations where the country allows it,
// reviewed by Risk, taken live by CS. Go-live issues the sub-merchant's own live MID in one save,
// only when the parent is live in that country and neither is suspended. Every step is recorded
// on the sub-merchant. A sub-merchant's suspension affects only itself.

export interface SubMerchantContext {
  db: MerchantDb;
  caller: Caller;
  /** 'merchant': the parent merchant in the Merchant Portal. */
  role: StaffRole | 'merchant';
  now: number;
  /** Guided mode completes open go-live checks instead of refusing. */
  strict: boolean;
  notify: (event: 'sub_merchant_submitted' | 'sub_merchant_decided' | 'sub_merchant_live', merchant: MerchantRecord, audience: StaffRole[], title: string, body: string) => void;
}

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');

function requireRole(ctx: SubMerchantContext, roles: (StaffRole | 'merchant')[], message: string) {
  if (!roles.includes(ctx.role)) fail(403, 'ROLE_NOT_PERMITTED', { message });
}

function findSub(db: MerchantDb, id: string): MerchantEntity {
  const e = (db.entities ?? []).find((x) => x.id === id && x.kind === 'sub');
  return e ?? fail(404, 'NOT_FOUND', { message: 'No such sub-merchant.' });
}

function parentMerchant(db: MerchantDb, sub: MerchantEntity): MerchantRecord {
  return db.merchants.find((m) => m.id === sub.gmid) ?? fail(404, 'NOT_FOUND', { message: `No Global Merchant ${sub.gmid}.` });
}

function record(ctx: SubMerchantContext, sub: MerchantEntity, action: string, comment: string | null = null, system = false) {
  sub.history ??= [];
  sub.history.push({ at: ctx.now, action, by: system ? 'System' : ctx.caller.name, role: system ? 'system' : ctx.role, comment });
}

/**
 * The parent's merchant account a sub-merchant trades under, whose products and pricing apply:
 * the one it was registered for, else the parent's main (earliest) account in the country.
 */
function parentApplication(db: MerchantDb, parent: MerchantEntity, country: string, applicationId?: string | null): CountryApplication | undefined {
  const mine = db.applications.filter((a) => a.country === country && a.status !== 'rejected' && entityOfApplication(db.entities ?? [], a)?.id === parent.id);
  return (applicationId ? mine.find((a) => a.id === applicationId) : undefined) ?? [...mine].sort((a, b) => a.createdAt - b.createdAt)[0];
}

/** The merchant account (application) a sub-merchant belongs to. */
export function accountOfSub(db: MerchantDb, sub: MerchantEntity): CountryApplication | undefined {
  const parent = (db.entities ?? []).find((e) => e.id === sub.parentEntityId);
  return parent && sub.country ? parentApplication(db, parent, sub.country, sub.applicationId) : undefined;
}

/** Sub-merchants that trade under this account (any that isn't rejected). */
export function liveSubMerchantsOf(db: MerchantDb, app: CountryApplication): MerchantEntity[] {
  return (db.entities ?? []).filter((e) => e.kind === 'sub' && e.gmid === app.merchantId && e.status !== 'rejected' && accountOfSub(db, e)?.id === app.id);
}

/** A Direct Merchant connection does not use sub-merchants. */
export const isDirect = (app: CountryApplication) => app.data.transaction.connectionType === 'direct';

/** An account that has sub-merchants can't be switched to Direct: their routing and settlement hang off it. */
export function assertConnectionChangeAllowed(db: MerchantDb, app: CountryApplication, to: string) {
  const from = app.data.transaction.connectionType;
  if (to !== 'direct' || !from || from === 'direct') return;
  const subs = liveSubMerchantsOf(db, app);
  if (subs.length) {
    fail(409, 'CONNECTION_TYPE_LOCKED', { message: `This account has ${subs.length} sub-merchant${subs.length === 1 ? '' : 's'} (${subs.slice(0, 3).map((x) => x.displayName ?? x.id).join(', ')}${subs.length > 3 ? ', …' : ''}), so it can't be switched to Direct Merchant. Close or move them first.` });
  }
}

export function createSubMerchant(ctx: SubMerchantContext, gmid: string, body: any): SubMerchantView {
  const merchant = ctx.db.merchants.find((m) => m.id === gmid) ?? fail(404, 'NOT_FOUND', { message: `No Global Merchant ${gmid}.` });
  const parent = parentEntityOf(ctx.db.entities ?? [], gmid) ?? fail(409, 'INVALID_TRANSITION', { message: 'This merchant has no parent entity yet. Reload and try again.' });
  const country = str(body?.country, 2).toUpperCase();
  const cfg = ONBOARDING_COUNTRIES[country] ?? fail(422, 'COUNTRY_NOT_SUPPORTED', { message: 'Choose a country the parent has applied for.' });
  const routes = subMerchantRoutes(cfg);
  const route = body?.route === 'parent' ? 'parent' : 'ops';
  if (route === 'parent') {
    if (!routes.parentInitiated) fail(409, 'SUB_MERCHANT_ROUTE_NOT_ALLOWED', { message: `Parent-created sub-merchants are not permitted in ${cfg.name}.` });
    fail(403, 'ROLE_NOT_PERMITTED', { message: 'Parent merchants register sub-merchants themselves in the Merchant Portal.' });
  }
  requireRole(ctx, ['cs'], 'Only Customer Support can create sub-merchants.');
  if (!routes.opsInitiated) fail(409, 'SUB_MERCHANT_ROUTE_NOT_ALLOWED', { message: `The country rules for ${cfg.name} don't allow Customer Support to create sub-merchants.` });
  if (merchant.lifecycleStatus === 'terminated' || merchant.lifecycleStatus === 'closed') fail(409, 'MERCHANT_TERMINATED', { message: `${merchant.legalName} is terminated, so it can't add sub-merchants.` });
  if (merchant.lifecycleStatus === 'suspended') fail(409, 'MERCHANT_SUSPENDED', { message: `${merchant.legalName} is suspended, so it can't add sub-merchants. Risk must reactivate the merchant first.` });
  if (!parentApplication(ctx.db, parent, country)) fail(422, 'VALIDATION_FAILED', { message: `${merchant.legalName} has no application in ${cfg.name}, so it can't have sub-merchants there.` });
  const applicationId = str(body?.applicationId, 30) || null;
  if (applicationId && parentApplication(ctx.db, parent, country, applicationId)?.id !== applicationId) fail(422, 'VALIDATION_FAILED', { message: `Choose one of ${merchant.legalName}'s accounts in ${cfg.name}.` });
  const underAccount = parentApplication(ctx.db, parent, country, applicationId);
  if (underAccount && isDirect(underAccount)) fail(409, 'SUB_MERCHANT_ROUTE_NOT_ALLOWED', { message: 'This account is a Direct Merchant, so it does not use sub-merchants. Change its connection type first.' });

  const errors: { section: 'business'; field: string; message: string }[] = [];
  const displayName = str(body?.displayName, 200).trim();
  if (displayName.length < 2) errors.push({ section: 'business', field: 'displayName', message: 'Enter the business name.' });
  else if (displayName.length > 120) errors.push({ section: 'business', field: 'displayName', message: 'Use 120 characters or fewer.' });
  const email = str(body?.email, 200).trim();
  if (!email) errors.push({ section: 'business', field: 'email', message: 'Enter the email address.' });
  else if (!isEmail(email)) errors.push({ section: 'business', field: 'email', message: 'Enter a valid email address, e.g. name@company.com' });
  const website = str(body?.website, 300).trim();
  if (!website) errors.push({ section: 'business', field: 'website', message: 'Enter the website.' });
  else if (!isUrl(website)) errors.push({ section: 'business', field: 'website', message: 'Enter a full website address starting with https://' });
  const tradingLicenseUrl = str(body?.tradingLicenseUrl, 300).trim() || null;
  if (tradingLicenseUrl && !isUrl(tradingLicenseUrl)) errors.push({ section: 'business', field: 'tradingLicenseUrl', message: 'Enter a full link starting with https://' });
  if (errors.length) fail(422, 'VALIDATION_FAILED', { errors });
  const clash = (ctx.db.entities ?? []).find((e) => e.parentEntityId === parent.id && e.country === country && e.displayName?.toLowerCase() === displayName.toLowerCase() && e.status !== 'rejected');
  if (clash) fail(409, 'DUPLICATE_MERCHANT', { message: `${merchant.legalName} already has a sub-merchant called ${clash.displayName} in ${cfg.name}.` });

  ctx.db.seq.entity ??= 1;
  const sub: MerchantEntity = {
    id: formatEntityId(ctx.db.seq.entity++),
    gmid,
    kind: 'sub',
    parentEntityId: parent.id,
    legalEntity: null,
    displayName,
    email,
    website,
    tradingLicenseUrl,
    lifecycleStatus: 'active',
    lifecycleReason: null,
    createdAt: ctx.now,
    createdBy: ctx.caller.name,
    country,
    applicationId,
    status: 'draft',
    createdVia: 'ops',
    goLiveChecks: SUB_MERCHANT_CHECKS.map((c) => ({ ...c, done: false, doneAt: null, doneBy: null })),
    history: [],
    submittedBy: null,
    submittedAt: null,
    decidedBy: null,
    decidedRole: null,
    decidedAt: null,
    decisionComment: null,
  };
  const problems = entityProblems(sub, [...(ctx.db.entities ?? []), sub]);
  if (problems.length) fail(422, 'VALIDATION_FAILED', { message: problems.join(' ') });
  ctx.db.entities!.push(sub);
  record(ctx, sub, 'Sub-merchant created');
  if (body?.submit === true) submit(ctx, sub, merchant);
  return subMerchantView(ctx.db, sub, ctx.now);
}

export function submitSubMerchant(ctx: SubMerchantContext, id: string): SubMerchantView {
  requireRole(ctx, ['cs'], 'Only Customer Support can submit sub-merchants to Risk.');
  const sub = findSub(ctx.db, id);
  if (sub.status !== 'draft') fail(409, 'INVALID_TRANSITION', { message: 'Only a draft sub-merchant can be submitted.' });
  submit(ctx, sub, parentMerchant(ctx.db, sub));
  return subMerchantView(ctx.db, sub, ctx.now);
}

function submit(ctx: SubMerchantContext, sub: MerchantEntity, merchant: MerchantRecord) {
  Object.assign(sub, { status: 'pending_risk_review', submittedBy: ctx.caller.name, submittedRole: ctx.role === 'merchant' ? 'merchant' : 'cs', submittedAt: ctx.now, reviewStartedAt: null });
  record(ctx, sub, (sub.resubmissions ?? 0) > 0 ? 'Resubmitted for Risk review' : 'Submitted for Risk review');
  ctx.notify('sub_merchant_submitted', merchant, ['risk'], `Sub-merchant to review: ${sub.displayName} · ${merchant.legalName}`, `${ctx.caller.name} submitted ${sub.displayName} (${countryName(sub.country!)}) under ${merchant.legalName} for Risk review.`);
}

/** Lightweight Risk review: approve, or reject with a reason (the merchant can fix and resubmit a portal registration). */
export function reviewSubMerchant(ctx: SubMerchantContext, id: string, body: any): SubMerchantView {
  requireRole(ctx, ['risk'], 'Only Risk can approve or reject sub-merchants.');
  const sub = findSub(ctx.db, id);
  if (sub.status !== 'pending_risk_review') fail(409, 'INVALID_TRANSITION', { message: 'This sub-merchant is not waiting for Risk review.' });
  const decision = body?.decision;
  if (decision !== 'approve' && decision !== 'reject') fail(400, 'VALIDATION_FAILED', { message: 'Choose approve or reject.' });
  const comment = str(body?.comment, 1000).trim();
  if (decision === 'reject' && comment.length < 10) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'business', field: 'comment', message: 'Give the reason for rejecting (at least 10 characters).' }] });
  Object.assign(sub, { reviewStartedAt: sub.reviewStartedAt ?? ctx.now, status: decision === 'approve' ? 'approved' : 'rejected', decidedBy: ctx.caller.name, decidedRole: ctx.role, decidedAt: ctx.now, decisionComment: comment || null });
  record(ctx, sub, decision === 'approve' ? 'Approved by Risk' : 'Rejected by Risk', comment || null);
  const merchant = parentMerchant(ctx.db, sub);
  ctx.notify('sub_merchant_decided', merchant, ['cs'], `Sub-merchant ${decision === 'approve' ? 'approved' : 'rejected'}: ${sub.displayName}`, `Risk ${decision === 'approve' ? 'approved' : 'rejected'} ${sub.displayName} under ${merchant.legalName}.${comment ? ` ${comment}` : ''}`);
  return subMerchantView(ctx.db, sub, ctx.now);
}

export function setSubMerchantCheck(ctx: SubMerchantContext, id: string, body: any): SubMerchantView {
  requireRole(ctx, ['cs'], 'Only Customer Success completes go-live checks.');
  const sub = findSub(ctx.db, id);
  if (sub.status !== 'approved') fail(409, 'INVALID_TRANSITION', { message: 'Go-live checks open once Risk has approved the sub-merchant.' });
  const item = sub.goLiveChecks?.find((c) => c.key === body?.key) ?? fail(404, 'NOT_FOUND', { message: 'No such check.' });
  const done = body?.done === true;
  Object.assign(item, { done, doneAt: done ? ctx.now : null, doneBy: done ? ctx.caller.name : null });
  record(ctx, sub, `${done ? 'Completed' : 'Reopened'}: ${item.label}`);
  return subMerchantView(ctx.db, sub, ctx.now);
}

/**
 * CS takes an approved sub-merchant live: the parent must be live in that country and neither may be
 * suspended. Issues the sub-merchant's own live MID in the same save. Repeating a completed go-live
 * returns the existing result. No Global Account changes (the parent's account already has the country).
 */
export function goLiveSubMerchant(ctx: SubMerchantContext, id: string): SubMerchantView {
  requireRole(ctx, ['cs'], 'Only Customer Success can take a sub-merchant live.');
  const sub = findSub(ctx.db, id);
  if (sub.status === 'live') return subMerchantView(ctx.db, sub, ctx.now);
  if (sub.status !== 'approved') fail(409, 'INVALID_TRANSITION', { message: 'A sub-merchant goes live after Risk approves it.' });
  const blocked = goLiveBlocker({ merchants: ctx.db.merchants, entities: ctx.db.entities ?? [], applications: ctx.db.applications }, sub.id, sub.country!);
  if (blocked) fail(409, blocked.code, { message: blocked.message });
  const regionCode = regionForCountry(sub.country!) ?? fail(422, 'COUNTRY_NOT_SUPPORTED', { message: 'No region is configured for this country, so no live MID can be issued.' });
  const open = (sub.goLiveChecks ?? []).filter((c) => !c.done);
  if (open.length && ctx.strict) fail(409, 'CHECKLIST_INCOMPLETE', { message: `Complete: ${open.map((c) => c.label).join('; ')}.` });
  for (const c of open) {
    Object.assign(c, { done: true, doneAt: ctx.now, doneBy: ctx.caller.name });
    record(ctx, sub, `Completed: ${c.label}`);
  }
  const issued = issueMid(ctx.db, { entityId: sub.id, gmid: sub.gmid, regionCode, country: sub.country!, source: 'go_live', issuedAt: ctx.now, issuedBy: ctx.caller.name, applicationId: null, demo: false });
  if (isRuleError(issued)) fail(409, issued.code, { message: issued.message });
  const mid = issued as RegionalMid;
  sub.status = 'live';
  record(ctx, sub, `Live in ${countryName(sub.country!)} – live MID ${mid.mid} issued`);
  const merchant = parentMerchant(ctx.db, sub);
  ctx.notify('sub_merchant_live', merchant, ['cs', 'risk'], `Live: ${sub.displayName} · ${countryName(sub.country!)}`, `${sub.displayName} under ${merchant.legalName} is live with MID ${mid.mid}.`);
  return subMerchantView(ctx.db, sub, ctx.now);
}

/** Suspends or reactivates one sub-merchant only (Sales / Operations or Risk suspend; only Risk reactivates). */
export function subMerchantLifecycle(ctx: SubMerchantContext, id: string, body: any): SubMerchantView {
  const action = body?.action;
  const reason = str(body?.reason, 500).trim();
  if (action !== 'suspend' && action !== 'reactivate') fail(400, 'VALIDATION_FAILED', { message: 'Choose a valid lifecycle action.' });
  if (reason.length < 5) fail(400, 'VALIDATION_FAILED', { message: 'Enter a reason with at least 5 characters.' });
  if (action === 'suspend') requireRole(ctx, ['cs', 'risk'], 'Only Customer Support or Risk can suspend a sub-merchant.');
  else requireRole(ctx, ['risk'], 'Only Risk can reactivate a suspended sub-merchant.');
  const sub = findSub(ctx.db, id);
  if (sub.status === 'rejected') fail(409, 'INVALID_TRANSITION', { message: 'A rejected sub-merchant cannot be suspended or reactivated.' });
  const current = sub.lifecycleStatus ?? 'active';
  if (action === 'suspend' && current === 'suspended') fail(409, 'INVALID_TRANSITION', { message: 'This sub-merchant is already suspended.' });
  if (action === 'reactivate' && current !== 'suspended') fail(409, 'INVALID_TRANSITION', { message: 'Only a suspended sub-merchant can be reactivated.' });
  sub.lifecycleStatus = action === 'suspend' ? 'suspended' : 'active';
  sub.lifecycleReason = action === 'suspend' ? reason : null;
  record(ctx, sub, action === 'suspend' ? 'Sub-merchant suspended' : 'Sub-merchant reactivated', reason);
  return subMerchantView(ctx.db, sub, ctx.now);
}

export function subMerchantView(db: MerchantDb, sub: MerchantEntity, now: number): SubMerchantView {
  const parent = (db.entities ?? []).find((e) => e.id === sub.parentEntityId);
  const app = parent ? parentApplication(db, parent, sub.country!, sub.applicationId) : undefined;
  const mid = (db.mids ?? []).find((m) => m.entityId === sub.id);
  const blocker = sub.status === 'approved' ? goLiveBlocker({ merchants: db.merchants, entities: db.entities ?? [], applications: db.applications }, sub.id, sub.country!) : null;
  let products: SubMerchantView['inherited']['products'] = [];
  if (app) {
    const s = productState(db, app);
    // A method deactivated for this sub-merchant isn't offered to it.
    products = s.config.products.filter((p) => p.enabled && (!sub.methods || (p.flow === 'payin' && sub.methods.includes(p.methodCode))) && !deactivationFor(s.config, p.methodCode, p.flow, sub.id, todayIso(now))).map((p) => ({
      name: s.methods.find((m) => m.code === p.methodCode)?.name ?? p.methodCode,
      pricing: ((v) => (v ? pricingSummary(v) : null))(pricingInEffect(s.versions, p.methodCode, todayIso(now), p.flow)),
      settlement: s.config.settlement[p.methodCode] ?? null,
    }));
  }
  return {
    id: sub.id,
    displayName: sub.displayName ?? '',
    legalEntity: sub.legalEntity,
    email: sub.email ?? null,
    website: sub.website ?? null,
    tradingLicenseUrl: sub.tradingLicenseUrl ?? null,
    country: sub.country!,
    status: sub.status ?? 'draft',
    createdVia: sub.createdVia ?? 'ops',
    createdBy: sub.createdBy,
    createdAt: sub.createdAt,
    lifecycleStatus: sub.lifecycleStatus ?? 'active',
    lifecycleReason: sub.lifecycleReason ?? null,
    goLiveChecks: sub.goLiveChecks ?? [],
    history: [...(sub.history ?? [])].reverse(),
    mid: mid ? toMidView(mid) : null,
    goLiveBlocker: blocker?.message ?? null,
    parentApplicationId: app?.id ?? null,
    accountName: app ? accountName(app) : null,
    inherited: { products },
    description: sub.description ?? null,
    jurisdiction: sub.jurisdiction ?? null,
    methods: sub.methods ?? null,
    documents: sub.documents ?? [],
    submittedRole: sub.submittedRole ?? null,
    reviewStartedAt: sub.reviewStartedAt ?? null,
    decisionComment: sub.decisionComment ?? null,
    resubmissions: sub.resubmissions ?? 0,
    portalStatus: portalStatusOf(sub),
  };
}

export function portalStatusOf(sub: MerchantEntity): SubMerchantPortalStatus | null {
  switch (sub.status) {
    case 'pending_risk_review':
      return sub.reviewStartedAt ? 'under_review' : 'submitted';
    case 'approved':
      return 'approved';
    case 'rejected':
      return 'rejected';
    case 'live':
      return 'live';
    default:
      return null;
  }
}

export function subMerchantsOf(db: MerchantDb, gmid: string, now: number): SubMerchantView[] {
  return (db.entities ?? []).filter((e) => e.gmid === gmid && e.kind === 'sub').sort((a, b) => a.createdAt - b.createdAt).map((e) => subMerchantView(db, e, now));
}

// ------------------------------------------------------------ Merchant Portal (parent-created)

const ISO2 = /^[A-Z]{2}$/;

/** Operating countries for portal registrations: where the parent is live, with its pay-in methods. */
export function portalSubMerchantOptions(db: MerchantDb, gmid: string): PortalSubMerchantOptions {
  const merchant = db.merchants.find((m) => m.id === gmid);
  const parent = parentEntityOf(db.entities ?? [], gmid);
  const countries = db.applications
    .filter((a) => a.merchantId === gmid && a.status === 'operational' && subMerchantRoutes(ONBOARDING_COUNTRIES[a.country]).parentInitiated)
    .filter((a) => !isDirect(a))
    .filter((a) => !parent || entityOfApplication(db.entities ?? [], a)?.id === parent.id)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((a) => {
      const s = productState(db, a);
      const on = new Set(s.config.products.filter((p) => p.enabled && p.flow === 'payin').map((p) => p.methodCode));
      const cfg = ONBOARDING_COUNTRIES[a.country];
      return { code: a.country, name: cfg.name, currency: cfg.currency, applicationId: a.id, accountName: accountName(a), methods: s.methods.filter((m) => on.has(m.code)).map((m) => ({ code: m.code, name: m.name })) };
    })
    .filter((c) => c.methods.length);
  const blocked = merchant?.lifecycleStatus === 'terminated' || merchant?.lifecycleStatus === 'closed'
    ? 'Your Mobi account has been closed. The portal is view-only.'
    : merchant?.lifecycleStatus === 'suspended'
    ? 'Your account is under review, so you can’t register sub-merchants right now.'
    : !countries.length
      ? 'You can register sub-merchants once you’re live in a country. Until then you’re in sandbox.'
      : null;
  return { countries, blocked };
}

function portalFields(ctx: SubMerchantContext, gmid: string, body: any, selfId: string | null) {
  const opts = portalSubMerchantOptions(ctx.db, gmid);
  if (opts.blocked) fail(409, 'INVALID_TRANSITION', { message: opts.blocked });
  const errors: { section: 'business' | 'documents'; field: string; message: string }[] = [];
  const add = (field: string, message: string, section: 'business' | 'documents' = 'business') => errors.push({ section, field, message });
  const structure = body?.structure === 'separate_entity' ? 'separate_entity' : body?.structure === 'trades_under_parent' ? 'trades_under_parent' : null;
  if (!structure) add('structure', 'Choose how this sub-merchant is set up.');
  const displayName = str(body?.displayName, 200).trim();
  if (displayName.length < 2) add('displayName', 'Enter the business name.');
  else if (displayName.length > 120) add('displayName', 'Use 120 characters or fewer.');
  const email = str(body?.email, 200).trim();
  if (!email) add('email', 'Enter the email address.');
  else if (!isEmail(email)) add('email', 'Enter a valid email address, e.g. name@company.com');
  const website = str(body?.website, 300).trim();
  if (!website) add('website', 'Enter the website.');
  else if (!isUrl(website)) add('website', 'Enter a full website address starting with https://');
  const description = str(body?.description, 1000).trim();
  if (description.length < 20) add('description', 'Describe what the business sells and to whom (at least 20 characters).');
  else if (description.length > 500) add('description', 'Use 500 characters or fewer.');
  const jurisdiction = str(body?.jurisdiction, 2).toUpperCase();
  if (!ISO2.test(jurisdiction)) add('jurisdiction', 'Choose the country of jurisdiction.');
  const country = str(body?.country, 2).toUpperCase();
  const accountId = str(body?.accountId, 30);
  const op = accountId ? opts.countries.find((c) => c.applicationId === accountId) : opts.countries.find((c) => c.code === country);
  if (!op) add('country', 'Choose a country where you’re live.');
  const methods = Array.isArray(body?.methods) ? [...new Set((body.methods as unknown[]).filter((m): m is string => typeof m === 'string'))] : [];
  if (op) {
    if (!methods.length) add('methods', 'Choose at least one payment method.');
    else if (methods.some((m) => !op.methods.some((x) => x.code === m))) add('methods', 'Choose from your own payment methods in this country.');
  }
  let legalEntity: { legalName: string; registrationNumber: string } | null = null;
  let documents: SubMerchantDocument[] = [];
  if (structure === 'separate_entity') {
    const legalName = str(body?.legalName, 200).trim();
    const registrationNumber = str(body?.registrationNumber, 60).trim();
    if (legalName.length < 2) add('legalName', 'Enter the registered legal name.');
    if (registrationNumber.length < 3) add('registrationNumber', 'Enter the company registration number.');
    legalEntity = { legalName, registrationNumber };
    // Block list: a terminated company can't come back as a sub-merchant (neutral message).
    if (registrationNumber.length >= 3) checkBlockList(ctx.db, { registrations: [registrationNumber], bankAccounts: [], personIds: [] }, gmid);
    documents = (Array.isArray(body?.documents) ? body.documents : [])
      .slice(0, 10)
      .map((d: any) => ({ kind: d?.kind === 'incorporation' ? 'incorporation' : 'other', name: str(d?.name, 200).trim(), size: Number(d?.size) || 0 }))
      .filter((d: SubMerchantDocument) => d.name);
    if (!documents.some((d) => d.kind === 'incorporation')) add('documents', 'Attach the certificate of incorporation.', 'documents');
    if (documents.some((d) => d.size > 10 * 1024 * 1024)) add('documents', 'Each file must be 10 MB or smaller.', 'documents');
  }
  if (errors.length) fail(422, 'VALIDATION_FAILED', { errors });
  const parent = parentEntityOf(ctx.db.entities ?? [], gmid) ?? fail(409, 'INVALID_TRANSITION', { message: 'Your account isn’t ready for sub-merchants yet. Contact Mobi Customer Support.' });
  const clash = (ctx.db.entities ?? []).find((e) => e.id !== selfId && e.parentEntityId === parent.id && e.country === country && e.displayName?.toLowerCase() === displayName.toLowerCase() && e.status !== 'rejected');
  if (clash) fail(409, 'DUPLICATE_MERCHANT', { message: `You already have a sub-merchant called ${clash.displayName} in ${countryName(country)}.` });
  return { parent, fields: { displayName, email, website, description, jurisdiction, country: op?.code ?? country, applicationId: op?.applicationId ?? null, methods, legalEntity, documents } };
}

/** The parent merchant registers a sub-merchant in the Merchant Portal; it goes straight to Risk. */
export function createPortalSubMerchant(ctx: SubMerchantContext, gmid: string, body: any): SubMerchantView {
  requireRole(ctx, ['merchant'], 'Only the merchant registers sub-merchants in the Merchant Portal.');
  const merchant = ctx.db.merchants.find((m) => m.id === gmid) ?? fail(404, 'NOT_FOUND', { message: 'No such merchant.' });
  const { parent, fields } = portalFields(ctx, gmid, body, null);
  ctx.db.seq.entity ??= 1;
  const sub: MerchantEntity = {
    id: formatEntityId(ctx.db.seq.entity++),
    gmid,
    kind: 'sub',
    parentEntityId: parent.id,
    ...fields,
    tradingLicenseUrl: null,
    lifecycleStatus: 'active',
    lifecycleReason: null,
    createdAt: ctx.now,
    createdBy: ctx.caller.name,
    status: 'draft',
    createdVia: 'parent',
    goLiveChecks: SUB_MERCHANT_CHECKS.map((c) => ({ ...c, done: false, doneAt: null, doneBy: null })),
    history: [],
    submittedBy: null,
    submittedAt: null,
    decidedBy: null,
    decidedRole: null,
    decidedAt: null,
    decisionComment: null,
    resubmissions: 0,
  };
  const problems = entityProblems(sub, [...(ctx.db.entities ?? []), sub]);
  if (problems.length) fail(422, 'VALIDATION_FAILED', { message: problems.join(' ') });
  ctx.db.entities!.push(sub);
  record(ctx, sub, 'Registered in the Merchant Portal');
  submit(ctx, sub, merchant);
  return subMerchantView(ctx.db, sub, ctx.now);
}

/** After a rejection the merchant fixes the details and sends it back to Risk. */
export function resubmitPortalSubMerchant(ctx: SubMerchantContext, gmid: string, id: string, body: any): SubMerchantView {
  requireRole(ctx, ['merchant'], 'Only the merchant resubmits in the Merchant Portal.');
  const sub = findSub(ctx.db, id);
  if (sub.gmid !== gmid) fail(404, 'NOT_FOUND', { message: 'No such sub-merchant.' });
  if (sub.status !== 'rejected') fail(409, 'INVALID_TRANSITION', { message: 'Only a rejected sub-merchant can be resubmitted.' });
  const { fields } = portalFields(ctx, gmid, body, sub.id);
  Object.assign(sub, fields, { resubmissions: (sub.resubmissions ?? 0) + 1, decidedBy: null, decidedRole: null, decidedAt: null });
  submit(ctx, sub, parentMerchant(ctx.db, sub));
  return subMerchantView(ctx.db, sub, ctx.now);
}

/** Risk opened a waiting sub-merchant: the merchant now sees "Under review". */
export function startSubMerchantReview(ctx: SubMerchantContext, id: string): SubMerchantView {
  requireRole(ctx, ['risk'], 'Only Risk reviews sub-merchants.');
  const sub = findSub(ctx.db, id);
  if (sub.status === 'pending_risk_review' && !sub.reviewStartedAt) {
    sub.reviewStartedAt = ctx.now;
    record(ctx, sub, 'Risk review started');
  }
  return subMerchantView(ctx.db, sub, ctx.now);
}

export function portalSubMerchants(db: MerchantDb, gmid: string, now: number): SubMerchantView[] {
  return subMerchantsOf(db, gmid, now).filter((s) => s.status !== 'draft');
}
