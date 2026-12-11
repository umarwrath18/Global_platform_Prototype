import { ONBOARDING_COUNTRIES } from '../merchants/onboarding-config';
import { addDays, chargeSummary, periodText, PricingStatus, PricingVersion, Promotion, SecondaryCharge, statusOnActivation, todayIso, pricingSummary } from '../merchants/products';
import type { MerchantDb } from './merchant-server';

// Pricing Engine PRD v1.0 data upgrade. Idempotent: once applied, nothing matches again.
//
// 1. Subscription fees and promotions stored inside primary pricing versions become their own
//    secondary-charge records (same scope, dates, status and approval details). Weekly promotion
//    evaluation becomes Monthly (only Monthly and Quarterly are offered).
// 2. Historical Volume pricing and "no primary method" versions are retired: pending or scheduled
//    ones are cancelled; an active one ends yesterday (cancelled if it started today). History keeps them.

export const PRICING_UPGRADE_ACTOR = 'System (data upgrade)';

export function migratePricing(db: MerchantDb, now: number): boolean {
  const today = todayIso(now);
  let changed = false;
  for (const raw of db.pricingVersions ?? []) {
    const v = raw as PricingVersion & { subscription?: { monthlyFee: number; currency: string } | null; promotion?: (Promotion & { startDate?: string; endDate?: string | null; evaluationPeriod?: string }) | null };
    if (v.subscription !== undefined || v.promotion !== undefined) {
      if (v.subscription && v.subscription.monthlyFee > 0) addCharge(db, v, 'subscription', { subscription: { ...v.subscription }, promotion: null, startDate: v.startDate, endDate: v.endDate }, today);
      if (v.promotion) {
        const { startDate, endDate, ...rest } = v.promotion;
        const terms: Promotion = { ...rest, ...(rest.type === 'conditional' ? { evaluationPeriod: rest.evaluationPeriod === 'quarterly' ? 'quarterly' : 'monthly' } : {}) } as Promotion;
        addCharge(db, v, 'promotion', { subscription: null, promotion: terms, startDate: startDate ?? v.startDate, endDate: endDate ?? null }, today);
      }
      delete v.subscription;
      delete v.promotion;
      changed = true;
    }
    if ((v.technique === 'historical_volume' || v.technique === null) && ['active', 'scheduled', 'pending_approval'].includes(v.status)) {
      retire(db, v, today, now);
      changed = true;
    }
  }
  return changed;
}

function addCharge(db: MerchantDb, v: PricingVersion, kind: 'subscription' | 'promotion', terms: Pick<SecondaryCharge, 'subscription' | 'promotion' | 'startDate' | 'endDate'>, today: string) {
  db.secondaryCharges ??= [];
  if (db.secondaryCharges.some((c) => c.migratedFrom === v.id && c.kind === kind)) return;
  db.seq.charge ??= 1;
  // A live version's charge is live within its own dates; otherwise it keeps the version's outcome.
  let status: PricingStatus = v.status;
  if (v.status === 'active' || v.status === 'scheduled') {
    status = terms.endDate && terms.endDate < today ? 'expired' : statusOnActivation(terms.startDate, today);
  }
  const sameScope = db.secondaryCharges.filter((c) => c.applicationId === v.applicationId && c.kind === kind && c.flow === v.flow && c.methodCode === v.methodCode && (c.subMerchantId ?? null) === (v.subMerchantId ?? null));
  db.secondaryCharges.push({
    kind,
    flow: v.flow,
    methodCode: v.methodCode,
    subMerchantId: v.subMerchantId ?? null,
    enabled: true,
    ...terms,
    id: `SC-${String(db.seq.charge++).padStart(6, '0')}`,
    applicationId: v.applicationId,
    version: Math.max(0, ...sameScope.map((c) => c.version)) + 1,
    status,
    vaBanks: [],
    source: v.source,
    editOf: null,
    createdBy: v.createdBy,
    createdById: v.createdById,
    createdRole: v.createdRole,
    createdAt: v.createdAt,
    approvedBy: v.approvedBy,
    approvedAt: v.approvedAt,
    rejectedBy: v.rejectedBy,
    rejectedAt: v.rejectedAt,
    rejectionReason: v.rejectionReason,
    cancelledBy: v.cancelledBy,
    cancelledAt: v.cancelledAt,
    migratedFrom: v.id,
  });
}

function retire(db: MerchantDb, v: PricingVersion, today: string, now: number) {
  const before = `${pricingSummary(v)} · ${periodText(v)}`;
  const yesterday = addDays(today, -1);
  if (v.status === 'active' && v.startDate <= yesterday) {
    v.endDate = yesterday;
    v.status = 'expired';
  } else {
    v.status = 'cancelled';
    v.cancelledBy = PRICING_UPGRADE_ACTOR;
    v.cancelledAt = now;
  }
  const app = db.applications.find((a) => a.id === v.applicationId);
  if (!app) return;
  db.pricingAudit ??= [];
  db.seq.pricingAudit ??= 1;
  const reason = v.technique === null ? 'Pricing without a primary method is retired; its subscription fee is now a separate secondary charge.' : 'Historical Volume pricing is retired (Pricing Engine PRD v1.0).';
  db.pricingAudit.push({
    id: `PA-${String(db.seq.pricingAudit++).padStart(6, '0')}`,
    at: now,
    user: PRICING_UPGRADE_ACTOR,
    role: 'System',
    applicationId: app.id,
    merchantId: app.merchantId,
    merchantName: db.merchants.find((m) => m.id === app.merchantId)?.legalName ?? app.merchantId,
    country: app.country,
    methodCode: v.methodCode,
    methodName: ONBOARDING_COUNTRIES[app.country]?.paymentMethods.find((m) => m.code === v.methodCode)?.name ?? v.methodCode,
    subMerchantName: v.subMerchantId ? ((db.entities ?? []).find((e) => e.id === v.subMerchantId)?.displayName ?? v.subMerchantId) : null,
    flow: v.flow,
    versionId: v.id,
    version: v.version,
    previous: before,
    next: v.status === 'expired' ? `Ended ${periodText(v)}` : 'Cancelled',
    effective: periodText(v),
    status: v.status,
    reason,
    action: 'retired',
    item: 'primary',
  });
}

/** For tests: a summary of the charges moved out of a version. */
export const migratedSummary = (db: MerchantDb, versionId: string) => (db.secondaryCharges ?? []).filter((c) => c.migratedFrom === versionId).map(chargeSummary);
