import type { ApprovalItem } from '../merchants/change-requests';
import type { StaffRole } from '../merchants/merchant-models';
import { ONBOARDING_COUNTRIES } from '../merchants/onboarding-config';
import type { Suspension } from '../merchants/suspensions';
import {
  CASE_MAX,
  CurrencyBalance,
  DAY_MS,
  finalLines,
  HOLD_DAYS,
  HOLD_MS,
  MERCHANT_CLOSED_MESSAGE,
  MERCHANT_CLOSED_TITLE,
  NOTE_MAX,
  NOTE_MIN,
  Termination,
  TerminationEffect,
  TerminationImpact,
  TerminationScope,
  TerminationType,
  TerminationView,
  TERMINATION_TYPE_LABEL,
  TERMINATION_TYPES,
  terminationNeedsCase,
} from '../merchants/terminations';
import { revoke } from './api-keys';
import { blockPreview, createBlockEntries } from './block-list';
import type { Caller, MerchantDb, MerchantRecord } from './merchant-server';
import { fail } from './server-errors';

// Merchant termination (PRD: Merchant Management, section 4.4). Risk or Customer Support submits;
// a different Risk or Customer Support person approves. Approval applies everything together:
// the server works on one loaded copy of the data and saves once at the end, so if any step fails
// nothing is saved ("Termination could not be completed. Nothing has changed."). FinOps makes the
// final payment on day 90 (or earlier with a reason); the status then becomes Closed.

export type TerminationEvent = 'termination_requested' | 'termination_decided' | 'merchant_terminated' | 'final_payment_due' | 'merchant_closed';

/** Money of the merchant's sample pay-ins, from Transactions (SAMPLE data). */
export interface BalanceFilter {
  countries: string[] | null;
  subMerchantId: string | null;
}
export type BalanceSource = (gmid: string, f: BalanceFilter) => { currency: string; unsettled: number; held: number }[];

export interface TerminationContext {
  db: MerchantDb;
  caller: Caller;
  role: StaffRole;
  now: number;
  balances: BalanceSource | null;
  notify: (event: TerminationEvent, merchant: MerchantRecord, audience: StaffRole[], title: string, body: string, to?: string[]) => void;
}

const str = (v: unknown, max = NOTE_MAX) => (typeof v === 'string' ? v.slice(0, max).trim() : '');
const countryName = (c: string | null | undefined) => (c ? (ONBOARDING_COUNTRIES[c]?.name ?? c) : '');
const subsOf = (db: MerchantDb, gmid: string) => (db.entities ?? []).filter((e) => e.gmid === gmid && e.kind === 'sub');
const subName = (db: MerchantDb, id: string | null) => (id ? ((db.entities ?? []).find((e) => e.id === id)?.displayName ?? id) : null);
const isFinal = (t: Termination) => t.status === 'terminated' || t.status === 'closed';
const staffOnly = (role: StaffRole) => role === 'risk' || role === 'cs';

function merchantOf(db: MerchantDb, gmid: string): MerchantRecord {
  return db.merchants.find((m) => m.id === gmid) ?? fail(404, 'NOT_FOUND', { message: 'Merchant not found.' });
}

function findTermination(db: MerchantDb, id: string): Termination {
  return (db.terminations ?? []).find((t) => t.id === id) ?? fail(404, 'NOT_FOUND', { message: 'Termination not found.' });
}

type Target = Pick<Termination, 'gmid' | 'scope' | 'country' | 'subMerchantId'>;

/** Does termination `t` cover a MID in `country` (subId null) or sub-merchant `subId`? */
function covers(t: Target, country: string | null, subId: string | null) {
  return t.scope === 'merchant' || (t.scope === 'country' && t.country === country) || (t.scope === 'sub_merchant' && subId !== null && t.subMerchantId === subId);
}

/** The terminated (or closed) termination a MID or sub-merchant is under, if any. Merchant beats country beats own. */
export function terminationEffect(db: MerchantDb, gmid: string, country: string | null, subId: string | null): TerminationEffect {
  const order: TerminationScope[] = ['merchant', 'country', 'sub_merchant'];
  const t = (db.terminations ?? []).filter((x) => x.gmid === gmid && isFinal(x) && covers(x, country, subId)).sort((a, b) => order.indexOf(a.scope) - order.indexOf(b.scope))[0];
  return { terminated: !!t, terminationId: t?.id ?? null, via: t?.scope ?? null, status: t?.status ?? null };
}

/** True when a suspension's item has been terminated (it can no longer be reactivated). */
export function terminatedCovers(db: MerchantDb, s: Pick<Suspension, 'gmid' | 'scope' | 'country' | 'subMerchantId'>): boolean {
  return (db.terminations ?? []).some(
    (t) => t.gmid === s.gmid && isFinal(t) && (t.scope === 'merchant' || (t.scope === 'country' && t.country === s.country) || (t.scope === 'sub_merchant' && s.scope === 'sub_merchant' && t.subMerchantId === s.subMerchantId)),
  );
}

/** Payment blocks for the sample transactions of one country (see transaction-data.ts). */
export function terminationBlocks(db: MerchantDb, gmid: string, country: string) {
  return (db.terminations ?? [])
    .filter((t) => t.gmid === gmid && isFinal(t) && t.terminatedAt !== null && (t.scope === 'merchant' || t.country === country))
    .map((t) => ({
      from: t.terminatedAt!,
      to: null,
      payins: true,
      payouts: true,
      subMerchantId: t.scope === 'sub_merchant' ? t.subMerchantId! : '*',
      // Held for the 90 days; paid out (no longer held) once Closed.
      settlementHeld: t.status === 'terminated',
      kind: 'terminated' as const,
    }));
}

// ------------------------------------------------------------------ scope

function appsInScope(db: MerchantDb, t: Target) {
  if (t.scope === 'sub_merchant') return [];
  return db.applications.filter((a) => a.merchantId === t.gmid && (t.scope === 'merchant' || a.country === t.country));
}

function subsInScope(db: MerchantDb, t: Target) {
  return subsOf(db, t.gmid).filter((e) => (t.scope === 'merchant' ? true : t.scope === 'country' ? e.country === t.country : e.id === t.subMerchantId));
}

function keysInScope(db: MerchantDb, t: Target) {
  if (t.scope === 'sub_merchant') return [];
  return (db.apiKeys ?? []).filter((k) => k.merchantId === t.gmid && k.status !== 'revoked' && (t.scope === 'merchant' || (k.environment === 'production' && k.country === t.country)));
}

function filterOf(t: Target): BalanceFilter {
  return { countries: t.scope === 'merchant' ? null : t.country ? [t.country] : null, subMerchantId: t.scope === 'sub_merchant' ? t.subMerchantId : null };
}

function scopeText(db: MerchantDb, t: Target) {
  if (t.scope === 'merchant') return 'Whole merchant';
  if (t.scope === 'country') return `${countryName(t.country)} (with its sub-merchants)`;
  return `Sub-merchant ${subName(db, t.subMerchantId)}`;
}

/** Waiting requests the termination withdraws: [label, withdraw]. */
function waitingInScope(ctx: Pick<TerminationContext, 'db'>, t: Target): { label: string; withdraw: (by: string, now: number) => void }[] {
  const { db } = ctx;
  const out: { label: string; withdraw: (by: string, now: number) => void }[] = [];
  const apps = new Set(appsInScope(db, t).map((a) => a.id));
  const note = 'Withdrawn: merchant terminated';
  if (t.scope !== 'sub_merchant') {
    for (const r of db.changeRequests ?? []) {
      if (r.merchantId !== t.gmid || r.status !== 'pending') continue;
      if (t.scope === 'country' && !(r.applicationId && apps.has(r.applicationId))) continue;
      out.push({ label: `${r.id} (change request)`, withdraw: (by, now) => Object.assign(r, { status: 'withdrawn', decidedBy: by, decidedRole: 'system', decidedAt: now, decisionComment: note }) });
    }
    if (t.scope === 'merchant') {
      for (const r of db.mccRequests ?? []) {
        if (r.merchantId !== t.gmid || r.status !== 'pending') continue;
        out.push({ label: `${r.id} (MCC change)`, withdraw: (by, now) => Object.assign(r, { status: 'rejected', decidedBy: by, decidedRole: 'system', decidedAt: now, decisionComment: note }) });
      }
    }
    for (const v of db.pricingVersions ?? []) {
      if (v.status !== 'pending_approval' || !apps.has(v.applicationId)) continue;
      out.push({ label: `${v.id} (pricing change)`, withdraw: (by, now) => Object.assign(v, { status: 'cancelled', cancelledBy: by, cancelledAt: now }) });
    }
  }
  for (const e of subsInScope(db, t)) {
    if (e.status !== 'pending_risk_review') continue;
    out.push({ label: `${e.displayName ?? e.id} (new sub-merchant)`, withdraw: (by, now) => Object.assign(e, { status: 'rejected', decidedBy: by, decidedRole: null, decidedAt: now, decisionComment: note }) });
  }
  for (const s of db.suspensions ?? []) {
    if (s.gmid !== t.gmid || s.status !== 'active' || s.reactivation?.status !== 'pending') continue;
    if (!(t.scope === 'merchant' || (t.scope === 'country' && s.country === t.country && s.scope !== 'merchant') || (t.scope === 'sub_merchant' && s.scope === 'sub_merchant' && s.subMerchantId === t.subMerchantId))) continue;
    out.push({ label: `${s.id} (reactivation)`, withdraw: (by, now) => (s.reactivation = { ...s.reactivation!, status: 'rejected', decidedBy: by, decidedAt: now, note }) });
  }
  return out;
}

export function impactOf(ctx: Pick<TerminationContext, 'db' | 'balances'>, t: Target): TerminationImpact {
  const { db } = ctx;
  const businesses = appsInScope(db, t).filter((a) => a.status === 'operational').length;
  const subMerchants = subsInScope(db, t).filter((e) => e.status !== 'rejected').length;
  const unsettled = (ctx.balances?.(t.gmid, filterOf(t)) ?? []).filter((b) => b.unsettled > 0).map((b) => ({ currency: b.currency, amount: round2(b.unsettled) }));
  return { businesses, subMerchants, activeKeys: keysInScope(db, t).length, waitingRequests: waitingInScope(ctx, t).length, unsettled, blockEntries: blockPreview(db, t) };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function heldNow(ctx: Pick<TerminationContext, 'balances'>, t: Target): CurrencyBalance[] {
  return (ctx.balances?.(t.gmid, filterOf(t)) ?? []).filter((b) => b.held > 0).map((b) => ({ currency: b.currency, amount: round2(b.held) }));
}

// ------------------------------------------------------------------ views

export function toTerminationView(ctx: Pick<TerminationContext, 'db' | 'balances' | 'now'>, t: Termination): TerminationView {
  const { db, now } = ctx;
  const effectiveNow = now + t.simulatedDays * DAY_MS;
  const day = t.terminatedAt === null ? null : Math.min(HOLD_DAYS, Math.max(1, Math.floor((effectiveNow - t.terminatedAt) / DAY_MS) + 1));
  const due = t.status === 'terminated' && t.holdEndsAt !== null && effectiveNow >= t.holdEndsAt;
  const held = t.status === 'terminated' ? heldNow(ctx, t) : [];
  return {
    ...t,
    merchantName: db.merchants.find((m) => m.id === t.gmid)?.legalName ?? t.gmid,
    countryName: t.country ? countryName(t.country) : null,
    subMerchantName: subName(db, t.subMerchantId),
    scopeText: scopeText(db, t),
    day,
    due,
    held,
    breakdown: t.finalPayment?.status === 'paid' || t.finalPayment?.status === 'no_payment' ? t.finalPayment.lines : finalLines(held),
    liveImpact: t.status === 'pending' ? impactOf(ctx, t) : null,
  };
}

export function terminationsOf(ctx: Pick<TerminationContext, 'db' | 'balances' | 'now'>, gmid: string): TerminationView[] {
  return (ctx.db.terminations ?? []).filter((t) => t.gmid === gmid).sort((a, b) => b.createdAt - a.createdAt).map((t) => toTerminationView(ctx, t));
}

// ------------------------------------------------------------------ request

export interface TerminateInput {
  gmid: string;
  type: TerminationType;
  scope: TerminationScope;
  country: string | null;
  subMerchantId: string | null;
  caseRef: string;
  note: string;
}

/** Reads and checks the level (also used for the impact preview). */
export function readTarget(db: MerchantDb, gmid: string, body: any): Target {
  const merchant = merchantOf(db, gmid);
  if (merchant.lifecycleStatus === 'terminated' || merchant.lifecycleStatus === 'closed') fail(409, 'MERCHANT_TERMINATED', { message: `${merchant.legalName} is already terminated.` });
  const scope = body?.scope as TerminationScope;
  if (!['merchant', 'country', 'sub_merchant'].includes(scope)) fail(400, 'VALIDATION_FAILED', { message: 'Choose what to terminate.' });
  let country: string | null = null;
  let subMerchantId: string | null = null;
  if (scope === 'country') {
    country = str(body?.country, 2).toUpperCase();
    const live = db.applications.some((a) => a.merchantId === gmid && a.country === country && a.status === 'operational');
    if (!live) fail(400, 'VALIDATION_FAILED', { message: 'Choose a country where the merchant is live.' });
    if (terminationEffect(db, gmid, country, null).terminated) fail(409, 'MERCHANT_TERMINATED', { message: `${merchant.legalName} in ${countryName(country)} is already terminated.` });
  } else if (scope === 'sub_merchant') {
    subMerchantId = str(body?.subMerchantId, 40);
    const sub = subsOf(db, gmid).find((e) => e.id === subMerchantId) ?? fail(400, 'VALIDATION_FAILED', { message: 'Choose a sub-merchant of this merchant.' });
    if (sub.status === 'rejected') fail(409, 'INVALID_TRANSITION', { message: 'A rejected sub-merchant cannot be terminated.' });
    country = sub.country ?? null;
    if (terminationEffect(db, gmid, country, sub.id).terminated) fail(409, 'MERCHANT_TERMINATED', { message: `${sub.displayName} is already terminated.` });
  }
  return { gmid, scope, country, subMerchantId };
}

export function checkTerminate(ctx: TerminationContext, gmid: string, body: any): TerminateInput {
  const { db, role } = ctx;
  if (!staffOnly(role)) fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Risk or Customer Support can terminate.' });
  const target = readTarget(db, gmid, body);
  const type = body?.type as TerminationType;
  if (!TERMINATION_TYPES.includes(type)) fail(400, 'VALIDATION_FAILED', { message: 'Choose a reason type.' });
  const caseRef = str(body?.caseRef, 200);
  if (caseRef.length > CASE_MAX) fail(400, 'VALIDATION_FAILED', { message: `Keep the case reference to ${CASE_MAX} characters.` });
  if (terminationNeedsCase(type) && !caseRef) fail(400, 'VALIDATION_FAILED', { message: 'Enter a case reference.' });
  const note = str(body?.note, NOTE_MAX + 1);
  if (note.length < NOTE_MIN || note.length > NOTE_MAX) fail(400, 'VALIDATION_FAILED', { message: `Enter an internal note of ${NOTE_MIN} to ${NOTE_MAX} characters.` });
  const same = (db.terminations ?? []).find((t) => t.gmid === gmid && t.status === 'pending' && t.scope === target.scope && t.country === target.country && t.subMerchantId === target.subMerchantId);
  if (same) fail(409, 'INVALID_TRANSITION', { message: 'A termination is already waiting for approval.' });
  return { ...target, type, caseRef, note };
}

export function requestTermination(ctx: TerminationContext, gmid: string, input: TerminateInput): TerminationView {
  const { db, caller, role, now } = ctx;
  const merchant = merchantOf(db, gmid);
  db.seq.termination = (db.seq.termination ?? 0) + 1;
  const t: Termination = {
    id: `TRM-${String(db.seq.termination).padStart(4, '0')}`,
    ...input,
    status: 'pending',
    createdBy: caller.name,
    createdById: caller.userId,
    createdRole: role,
    createdAt: now,
    impact: impactOf(ctx, input),
    decidedBy: null,
    decidedById: null,
    decidedAt: null,
    decisionNote: null,
    terminatedAt: null,
    holdEndsAt: null,
    simulatedDays: 0,
    finalPayment: null,
    blockEntryIds: [],
    withdrawn: [],
    keysRevoked: [],
  };
  (db.terminations ??= []).push(t);
  lifecycleEvent(ctx, merchant, t, 'Termination submitted');
  ctx.notify('termination_requested', merchant, ['risk', 'cs'], `Termination waiting for approval: ${merchant.legalName}`, `${caller.name} asked to terminate (${TERMINATION_TYPE_LABEL[t.type]} · ${scopeText(db, t)}${t.caseRef ? ` · Case ${t.caseRef}` : ''}). A different Risk or Customer Support person must approve it.`);
  return toTerminationView(ctx, t);
}

// ------------------------------------------------------------------ decide

export function checkTerminationDecision(ctx: TerminationContext, id: string, body: any) {
  const t = findTermination(ctx.db, id);
  if (!staffOnly(ctx.role)) fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Risk or Customer Support can approve a termination.' });
  if (t.status !== 'pending') fail(409, 'INVALID_TRANSITION', { message: 'This termination is not waiting for approval.' });
  if (t.createdById === ctx.caller.userId) fail(403, 'SAME_PERSON', { message: 'You submitted this. A different person must approve it.' });
  const decision = body?.decision;
  if (decision !== 'approve' && decision !== 'reject') fail(400, 'VALIDATION_FAILED', { message: 'Choose Approve or Reject.' });
  const note = str(body?.note, 501);
  if (decision === 'reject' && (note.length < 10 || note.length > 500)) fail(400, 'VALIDATION_FAILED', { message: 'Enter a reason of 10 to 500 characters.' });
  // The level may have been terminated another way while this waited.
  if (decision === 'approve') readTarget(ctx.db, t.gmid, t);
  return { t, decision: decision as 'approve' | 'reject', note };
}

export function decideTermination(ctx: TerminationContext, id: string, body: any): TerminationView {
  const { t, decision, note } = checkTerminationDecision(ctx, id, body);
  const { db, caller, now } = ctx;
  const merchant = merchantOf(db, t.gmid);
  Object.assign(t, { decidedBy: caller.name, decidedById: caller.userId, decidedAt: now, decisionNote: note || null });
  if (decision === 'reject') {
    t.status = 'rejected';
    lifecycleEvent(ctx, merchant, t, `Termination rejected · ${note}`);
    ctx.notify('termination_decided', merchant, ['risk', 'cs'], `Termination rejected: ${merchant.legalName}`, `${caller.name} rejected the termination: ${note}`);
    return toTerminationView(ctx, t);
  }
  applyTermination(ctx, t, merchant);
  return toTerminationView(ctx, t);
}

/** Everything that happens on approval. Runs on one copy of the data: nothing is saved if any step fails. */
function applyTermination(ctx: TerminationContext, t: Termination, merchant: MerchantRecord) {
  const { db, caller, now } = ctx;
  const system = `System (terminated by ${caller.name})`;
  t.status = 'terminated';
  t.terminatedAt = now;
  t.holdEndsAt = now + HOLD_MS;
  t.finalPayment = { status: 'not_due', early: false, reason: null, lines: [], by: null, byId: null, at: null, bankLast4: null };
  // Status.
  if (t.scope === 'merchant') {
    merchant.lifecycleStatus = 'terminated';
    merchant.lifecycleReason = TERMINATION_TYPE_LABEL[t.type];
    merchant.lifecycleUpdatedAt = now;
    merchant.lifecycleUpdatedBy = caller.name;
  }
  for (const sub of subsInScope(db, t)) {
    if (sub.status === 'rejected') continue;
    sub.lifecycleStatus = 'terminated';
    sub.lifecycleReason = TERMINATION_TYPE_LABEL[t.type];
    (sub.history ??= []).push({ at: now, action: 'Sub-merchant terminated', by: caller.name, role: ctx.role, comment: `${TERMINATION_TYPE_LABEL[t.type]} · ${t.id}` });
  }
  // API keys switched off (webhooks stop with them: no new payments, no notifications).
  for (const k of keysInScope(db, t)) {
    revoke(k, system, now);
    k.events.push({ at: now, action: `Switched off: termination ${t.id}`, by: 'System' });
    t.keysRevoked.push(k.id);
  }
  // Waiting requests withdrawn.
  for (const w of waitingInScope(ctx, t)) {
    w.withdraw(system, now);
    t.withdrawn.push(w.label);
  }
  // Block list entries (whole merchant, or a sub-merchant that is a separate company).
  t.blockEntryIds = createBlockEntries(ctx, t, merchant);
  lifecycleEvent(ctx, merchant, t, `${scopeLabel(db, t)} terminated · ${TERMINATION_TYPE_LABEL[t.type]}${t.caseRef ? ` · Case ${t.caseRef}` : ''} · Holding period ends ${fmtDay(t.holdEndsAt)}`, 'terminated');
  ctx.notify('merchant_terminated', merchant, ['risk', 'cs', 'finops'], `Terminated: ${scopeLabel(db, t)} · ${merchant.legalName}`, `Approved by ${caller.name} (submitted by ${t.createdBy}). Payments refused, API keys switched off, settlement held until ${fmtDay(t.holdEndsAt!)}.`);
  const [title, message] = merchantMessage(db, t);
  ctx.notify('merchant_terminated', merchant, [], title, message, merchant.primaryContact?.email ? [merchant.primaryContact.email] : []);
}

/** What the merchant is told (never the reason). */
function merchantMessage(db: MerchantDb, t: Target): [string, string] {
  if (t.scope === 'merchant') return [MERCHANT_CLOSED_TITLE, MERCHANT_CLOSED_MESSAGE];
  const what = t.scope === 'country' ? `Your ${countryName(t.country)} business` : `Your sub-merchant ${subName(db, t.subMerchantId)}`;
  return [`${what} has been closed`, `Payments for it are no longer accepted. Any remaining balance will be paid after a 90-day holding period. Contact support@mobi.xyz if you have questions.`];
}

export function withdrawTermination(ctx: TerminationContext, id: string): TerminationView {
  const t = findTermination(ctx.db, id);
  if (t.status !== 'pending') fail(409, 'INVALID_TRANSITION', { message: 'Only a termination waiting for approval can be withdrawn.' });
  if (t.createdById !== ctx.caller.userId) fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only the person who submitted it can withdraw it.' });
  Object.assign(t, { status: 'withdrawn', decidedBy: ctx.caller.name, decidedById: ctx.caller.userId, decidedAt: ctx.now });
  lifecycleEvent(ctx, merchantOf(ctx.db, t.gmid), t, 'Termination withdrawn');
  return toTerminationView(ctx, t);
}

// ------------------------------------------------------------------ holding period and final payment

/** SIMULATED (prototype only): moves this termination's holding period to day 90. */
export function simulateDay90(ctx: TerminationContext, id: string): TerminationView {
  const t = findTermination(ctx.db, id);
  if (!['risk', 'cs', 'finops'].includes(ctx.role)) fail(403, 'ROLE_NOT_PERMITTED');
  if (t.status !== 'terminated' || t.holdEndsAt === null) fail(409, 'INVALID_TRANSITION', { message: 'Only a terminated merchant in its holding period can be moved to day 90.' });
  const left = Math.ceil((t.holdEndsAt! - (ctx.now + t.simulatedDays * DAY_MS)) / DAY_MS);
  if (left > 0) t.simulatedDays += left;
  const merchant = merchantOf(ctx.db, t.gmid);
  lifecycleEvent(ctx, merchant, t, `SIMULATED: holding period moved to day ${HOLD_DAYS} by ${ctx.caller.name}`);
  ctx.notify('final_payment_due', merchant, ['finops'], `Final payment due: ${merchant.legalName}`, `The 90-day holding period has ended (simulated). Make the final payment in Approvals.`);
  return toTerminationView(ctx, t);
}

export function checkFinalPayment(ctx: TerminationContext, id: string, body: any) {
  const t = findTermination(ctx.db, id);
  if (ctx.role !== 'finops') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only FinOps can make the final payment.' });
  if (t.status !== 'terminated') fail(409, 'INVALID_TRANSITION', { message: t.status === 'closed' ? 'The final payment has already been made.' : 'Only a terminated merchant has a final payment.' });
  const view = toTerminationView(ctx, t);
  const reason = str(body?.reason, 501);
  const early = !view.due;
  const total = view.breakdown.reduce((s, l) => s + Math.max(0, l.amount), 0);
  if (early && (reason.length < 10 || reason.length > 500)) fail(400, 'VALIDATION_FAILED', { message: 'Paying before day 90 needs a reason of 10 to 500 characters.' });
  if (total <= 0 && (reason.length < 10 || reason.length > 500)) fail(400, 'VALIDATION_FAILED', { message: 'No payment is due. Enter a reason of 10 to 500 characters to record it.' });
  return { t, view, reason, early, noPayment: total <= 0 };
}

export function makeFinalPayment(ctx: TerminationContext, id: string, body: any): TerminationView {
  const { t, view, reason, early, noPayment } = checkFinalPayment(ctx, id, body);
  const { db, caller, now } = ctx;
  const merchant = merchantOf(db, t.gmid);
  const last4 = bankLast4(db, t);
  t.finalPayment = { status: noPayment ? 'no_payment' : 'paid', early, reason: reason || null, lines: view.breakdown, by: caller.name, byId: caller.userId, at: now, bankLast4: last4 };
  t.status = 'closed';
  if (t.scope === 'merchant') {
    merchant.lifecycleStatus = 'closed';
    merchant.lifecycleUpdatedAt = now;
    merchant.lifecycleUpdatedBy = caller.name;
  }
  for (const sub of subsInScope(db, t)) if (sub.lifecycleStatus === 'terminated') sub.lifecycleStatus = 'closed';
  const amounts = view.breakdown.filter((l) => l.amount > 0).map((l) => `${l.currency} ${l.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`).join(' and ');
  lifecycleEvent(ctx, merchant, t, `${noPayment ? 'No payment due' : `Final payment ${amounts}`}${early ? ' (before day 90)' : ''} · FinOps: ${caller.name}${reason ? ` · ${reason}` : ''} · Closed`, 'closed');
  ctx.notify('merchant_closed', merchant, ['risk', 'cs', 'finops'], `Closed: ${scopeLabel(db, t)} · ${merchant.legalName}`, `${caller.name} recorded ${noPayment ? 'no payment due' : `the final payment of ${amounts}`}.`);
  const to = merchant.primaryContact?.email ? [merchant.primaryContact.email] : [];
  if (noPayment) ctx.notify('merchant_closed', merchant, [], 'Your Mobi account is closed', 'No final payment is due. Contact support@mobi.xyz if you have questions.', to);
  else ctx.notify('merchant_closed', merchant, [], 'Your final payment has been sent', `Your final payment of ${amounts} has been sent to your bank account ending ${last4 ?? '----'}.`, to);
  return toTerminationView(ctx, t);
}

/** Last 4 digits of the bank account the final payment goes to (the business's settlement account). */
function bankLast4(db: MerchantDb, t: Target): string | null {
  const apps = db.applications.filter((a) => a.merchantId === t.gmid && a.status === 'operational' && (t.scope === 'merchant' || a.country === t.country));
  const acc = apps.map((a) => a.data.bank?.['accountNumber']).find((x) => !!x);
  return acc ? String(acc).replace(/\D/g, '').slice(-4) : null;
}

// ------------------------------------------------------------------ approvals

export function terminationApprovals(db: MerchantDb, now: number): ApprovalItem[] {
  const out: ApprovalItem[] = [];
  for (const t of db.terminations ?? []) {
    const name = db.merchants.find((m) => m.id === t.gmid)?.legalName ?? t.gmid;
    const base = { merchantId: t.gmid, merchantName: name, applicationId: null, country: t.country, link: ['/merchants', t.gmid] };
    out.push({
      ...base, kind: 'termination', id: `${t.id}-approval`, title: 'Termination', summary: `${TERMINATION_TYPE_LABEL[t.type]} · ${scopeText(db, t)}${t.caseRef ? ` · Case ${t.caseRef}` : ''}`,
      requestedBy: t.createdBy, requestedRole: t.createdRole, requestedAt: t.createdAt,
      status: t.status === 'pending' ? 'pending' : t.status === 'rejected' ? 'rejected' : t.status === 'withdrawn' ? 'withdrawn' : 'approved',
      approverTeam: 'risk', approverTeams: ['risk', 'cs'], decidedAt: t.decidedAt, query: { termination: t.id, action: 'approve' },
    });
    const due = t.status === 'terminated' && t.holdEndsAt !== null && now + t.simulatedDays * DAY_MS >= t.holdEndsAt;
    if (due || t.finalPayment?.at) {
      out.push({
        ...base, kind: 'final_payment', id: `${t.id}-final`, title: 'Final payment', summary: `Holding period ended · ${scopeText(db, t)}${t.simulatedDays ? ' · simulated' : ''}`,
        requestedBy: 'System', requestedRole: 'system', requestedAt: t.holdEndsAt ?? now,
        status: t.finalPayment?.at ? 'approved' : 'pending', approverTeam: 'finops', decidedAt: t.finalPayment?.at ?? null, query: { termination: t.id, action: 'final-payment' },
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ helpers

function scopeLabel(db: MerchantDb, t: Target) {
  return t.scope === 'merchant' ? 'Merchant' : t.scope === 'country' ? `${countryName(t.country)} business` : `Sub-merchant ${subName(db, t.subMerchantId)}`;
}

function lifecycleEvent(ctx: Pick<TerminationContext, 'db' | 'caller' | 'role' | 'now'>, merchant: MerchantRecord, t: Termination, detail: string, action?: 'terminated' | 'closed') {
  const status = merchant.lifecycleStatus ?? 'active';
  (ctx.db.lifecycleEvents ??= []).unshift({ at: ctx.now, action: action ?? 'terminated', by: ctx.caller.name, role: ctx.role, reason: t.note, fromStatus: status, toStatus: status, merchantId: merchant.id, detail: `${t.id} · ${detail}` });
  ctx.db.lifecycleEvents = ctx.db.lifecycleEvents.slice(0, 500);
}

function fmtDay(t: number) {
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
