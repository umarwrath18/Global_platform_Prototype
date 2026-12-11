/**
 * Host Pricing and Cashback (Pricing Engine PRD v1.0, Epic 2). What a host charges Mobi per
 * transaction, and the cashback a host gives Mobi. Both are versioned, effective-dated and approved
 * by FinOps (Customer Support submits). Cashback is kept apart from host pricing on purpose: it is
 * a separate commercial benefit, never part of the host's rate.
 */
import { calculateFee, DraftIssue, fmtDay, money, PricingStatus, PricingVersion, pricingSummary, PromoEvaluation, PROMO_EVALUATION_LABEL, RateLookup, roundFee, validateTiers, VolumeTier } from '../merchants/products';

export type HostFlow = 'payin' | 'payout';
type HostStatusName = 'draft' | 'active' | 'disabled' | 'maintenance';
type Availability = 'available' | 'unavailable' | 'disabled';

/** Volume-Based host pricing: every tier is either a percentage or a fixed fee, never both (US-04). */
export type TierBasis = 'percentage' | 'fixed_fee';
export const TIER_BASIS_LABEL: Record<TierBasis, string> = { percentage: 'Percentage rate', fixed_fee: 'Fixed fee' };

/** A host pricing version: the merchant pricing version shape, scoped to host + country. */
export interface CostVersion extends PricingVersion {
  hostId: string;
  country: string;
  /** Volume-Based only. */
  tierBasis?: TierBasis | null;
  /** False = ends host pricing from `startDate` (a deactivation, approved like any change). Absent = true. */
  enabled?: boolean;
  /** FinOps' optional comment on approval. */
  approvalComment?: string | null;
}

// ------------------------------------------------------------------ cashback (Feature 2)

export type CashbackType = 'unconditional' | 'conditional';
export const CASHBACK_TYPE_LABEL: Record<CashbackType, string> = { unconditional: 'Unconditional', conditional: 'Conditional' };
export type CashbackMetric = 'gpv' | 'transaction_count';
export const CASHBACK_METRIC_LABEL: Record<CashbackMetric, string> = { gpv: 'GPV', transaction_count: 'Transaction count' };

/** Conditional cashback: one transaction-volume condition, counted per calendar month or quarter. */
export interface CashbackCondition {
  metric: CashbackMetric;
  op: '>=' | '>';
  value: number;
  evaluationPeriod: PromoEvaluation;
}

/** What the cashback editor sends. The basis is always a fixed amount per transaction. */
export interface CashbackDraft {
  country: string;
  flow: HostFlow;
  methodCode: string;
  /** False = turns cashback off from `startDate` (approved like any change). */
  enabled: boolean;
  type: CashbackType;
  /** Per transaction, in `currency`. */
  amount: number | null;
  /** The corridor's local currency or USD. */
  currency: string;
  condition: CashbackCondition | null;
  startDate: string;
  endDate: string | null;
}

export interface HostCashback extends CashbackDraft {
  id: string;
  hostId: string;
  /** `${hostId}:${country}`: the scope key shared with host pricing. */
  applicationId: string;
  /** Always null / empty: kept so the shared period rules apply unchanged. */
  subMerchantId: null;
  vaBanks: string[];
  version: number;
  status: PricingStatus;
  editOf: string | null;
  createdBy: string;
  createdById: string;
  createdRole: string;
  createdAt: number;
  approvedBy: string | null;
  approvedAt: number | null;
  approvalComment: string | null;
  rejectedBy: string | null;
  rejectedAt: number | null;
  rejectionReason: string | null;
  cancelledBy: string | null;
  cancelledAt: number | null;
}

/** Host pricing and cashback for one of the host's payment methods. A version that ends pricing is never `current`. */
export interface MethodCost {
  country: string;
  methodCode: string;
  current: CostVersion | null;
  scheduled: CostVersion | null;
  pending: CostVersion | null;
  /** Approved end of host pricing (a turn-off version) in effect or scheduled. */
  endsOn: string | null;
  cashback: { current: HostCashback | null; scheduled: HostCashback | null; pending: HostCashback | null };
}

const fmtCount = (n: number) => new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(n);

/** "MYR 0.10 per transaction once monthly GPV ≥ 1,000,000". */
export function cashbackSummary(c: Pick<CashbackDraft, 'enabled' | 'type' | 'amount' | 'currency' | 'condition'>): string {
  if (!c.enabled) return 'Cashback turned off';
  const amount = `${money(c.amount ?? 0, c.currency)} per transaction`;
  if (c.type !== 'conditional' || !c.condition) return `${amount} (unconditional)`;
  const k = c.condition;
  const value = k.metric === 'gpv' ? fmtCount(k.value) : `${fmtCount(k.value)} transactions`;
  return `${amount} once ${PROMO_EVALUATION_LABEL[k.evaluationPeriod].toLowerCase()} ${CASHBACK_METRIC_LABEL[k.metric]} ${k.op === '>=' ? '≥' : '>'} ${value}`;
}

/** Host pricing text, including a version that ends pricing. */
export function costSummary(v: CostVersion): string {
  if (v.enabled === false) return `Host pricing ends (none from ${fmtDay(v.startDate)})`;
  const base = pricingSummary(v);
  return v.technique === 'volume_based' && v.tierBasis ? `${base} · tiers by ${TIER_BASIS_LABEL[v.tierBasis].toLowerCase()}` : base;
}

const isIso = (x: string | null | undefined) => !!x && /^\d{4}-\d{2}-\d{2}$/.test(x);

/** Server and editor checks for a cashback draft. */
export function validateCashback(d: CashbackDraft, localCurrency: string): DraftIssue[] {
  const out: DraftIssue[] = [];
  if (!d.methodCode) out.push({ field: 'methodCode', message: 'Payment method is required' });
  if (!isIso(d.startDate)) out.push({ field: 'startDate', message: 'Start date is required' });
  if (d.endDate && !isIso(d.endDate)) out.push({ field: 'endDate', message: 'End date is not a valid date' });
  if (isIso(d.startDate) && isIso(d.endDate) && !(d.endDate! > d.startDate)) out.push({ field: 'endDate', message: 'End date must be after start date' });
  if (!d.enabled) return out;
  if (d.currency !== localCurrency && d.currency !== 'USD') out.push({ field: 'currency', message: `Choose ${localCurrency} or USD` });
  if (typeof d.amount !== 'number' || !Number.isFinite(d.amount) || d.amount <= 0) out.push({ field: 'amount', message: 'Cashback amount must be greater than 0' });
  if (d.type === 'conditional') {
    const k = d.condition;
    if (!k) out.push({ field: 'condition', message: 'Enter the volume condition' });
    else if (!Number.isFinite(k.value) || k.value <= 0) out.push({ field: 'condition', message: 'The volume condition must be greater than 0' });
  }
  return out;
}

/** Volume-Based host tiers (US-04): continuous from 0, no gaps or overlaps, open-ended last tier, one basis. */
export function validateHostTiers(tiers: VolumeTier[], basis: TierBasis | null | undefined): DraftIssue[] {
  const out = validateTiers(tiers);
  if (!basis) out.push({ field: 'tiers', message: 'Choose whether the tiers use a percentage rate or a fixed fee' });
  const sorted = [...tiers].sort((a, b) => a.minVolume - b.minVolume);
  if (sorted.length && sorted[0].minVolume !== 0) out.push({ field: 'tiers', message: 'The first tier must start at 0' });
  if (sorted.length && sorted[sorted.length - 1].maxVolume !== null) out.push({ field: 'tiers', message: 'The last tier must have no upper limit' });
  for (const t of sorted) {
    if (basis === 'percentage' && (!Number.isFinite(t.mdrPct) || t.mdrPct <= 0 || t.fixedFee !== 0)) out.push({ field: 'tiers', message: 'Percentage tiers need a rate above 0 and no fixed fee' });
    if (basis === 'fixed_fee' && (!Number.isFinite(t.fixedFee) || t.fixedFee <= 0 || t.mdrPct !== 0)) out.push({ field: 'tiers', message: 'Fixed-fee tiers need a fee above 0 and no percentage rate' });
  }
  return [...new Map(out.map((i) => [i.message, i])).values()];
}

/**
 * The host tier for a month's GPV: Volume From is exclusive and Volume To inclusive, except the
 * first tier, which starts at (and includes) 0 (US-04).
 */
export function hostTier(tiers: VolumeTier[], monthVolume: number): VolumeTier | null {
  const sorted = [...tiers].sort((a, b) => a.minVolume - b.minVolume);
  return sorted.find((t, i) => (i === 0 ? monthVolume >= t.minVolume : monthVolume > t.minVolume) && (t.maxVolume === null || monthVolume <= t.maxVolume)) ?? null;
}

/** What the host charges Mobi for one transaction, in local currency. `monthVolume`: calendar-month GPV before it. */
export function hostFee(v: CostVersion, localCurrency: string, amount: number, monthVolume: number, usdRate: RateLookup | null): { fee: number; text: string } {
  if (v.enabled === false) return { fee: 0, text: 'No host pricing' };
  if (v.technique === 'volume_based') {
    const t = hostTier(v.tiers ?? [], monthVolume);
    if (!t) return { fee: 0, text: 'No matching tier' };
    const fee = roundFee(v.tierBasis === 'fixed_fee' ? t.fixedFee : (amount * t.mdrPct) / 100, localCurrency);
    const range = `${fmtCount(t.minVolume)} – ${t.maxVolume === null ? 'no limit' : fmtCount(t.maxVolume)}`;
    return { fee, text: `Tier ${range} (month-to-date GPV ${fmtCount(monthVolume)}): ${v.tierBasis === 'fixed_fee' ? money(t.fixedFee, localCurrency) : `${t.mdrPct}%`}` };
  }
  const r = calculateFee({ ...v, localCurrency }, { amount, usdRate });
  return { fee: r.fee, text: costSummary(v) };
}

/**
 * Cashback for one transaction, in local currency. Conditional cashback is forward only: the volume
 * before this transaction in its month or quarter is compared with the condition.
 */
export function cashbackFor(c: HostCashback, localCurrency: string, volume: { gpv: number; count: number }, usdRate: RateLookup | null): { amount: number; text: string } | null {
  if (!c.enabled || !c.amount) return null;
  if (c.type === 'conditional' && c.condition) {
    const so = c.condition.metric === 'gpv' ? volume.gpv : volume.count;
    const met = c.condition.op === '>=' ? so >= c.condition.value : so > c.condition.value;
    if (!met) return { amount: 0, text: `Condition not met yet (${CASHBACK_METRIC_LABEL[c.condition.metric]} so far ${fmtCount(so)})` };
  }
  if (c.currency === 'USD') {
    if (!usdRate) return { amount: 0, text: 'No USD rate available' };
    return { amount: roundFee(c.amount * usdRate.rate, localCurrency), text: `USD ${fmtCount(c.amount)} at ${usdRate.rate} ${localCurrency}/USD (close of ${fmtDay(usdRate.rateDate)})` };
  }
  return { amount: roundFee(c.amount, localCurrency), text: cashbackSummary(c) };
}

// ------------------------------------------------------------------ audit (Feature 4), history (Feature 5), cross-host view

export type HostAuditAction = 'submitted' | 'approved' | 'rejected' | 'withdrawn' | 'turned_off';
export const HOST_AUDIT_ACTION_LABEL: Record<HostAuditAction, string> = { submitted: 'Submitted for approval', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn', turned_off: 'Turned off' };
export type HostAuditItem = 'pricing' | 'cashback';
export const HOST_AUDIT_ITEM_LABEL: Record<HostAuditItem, string> = { pricing: 'Host pricing', cashback: 'Cashback' };

/** Append-only: never edited or deleted. */
export interface HostAuditEvent {
  id: string;
  at: number;
  user: string;
  role: string;
  action: HostAuditAction;
  item: HostAuditItem;
  hostId: string;
  hostName: string;
  country: string;
  flow: HostFlow;
  methodCode: string;
  methodName: string;
  version: number;
  refId: string;
  previous: string;
  next: string;
  status: PricingStatus;
  reason: string | null;
}

/** One approved configuration that took effect (Host Pricing History). */
export interface HostHistoryRow {
  item: HostAuditItem;
  id: string;
  hostId: string;
  hostName: string;
  country: string;
  countryName: string;
  flow: HostFlow;
  methodCode: string;
  methodName: string;
  version: number;
  /** Pricing method, or cashback type. */
  kind: string;
  summary: string;
  currency: string;
  startDate: string;
  endDate: string | null;
  current: boolean;
  approvedBy: string | null;
  approvedAt: number | null;
}

/** One host × country × payment method on the Host Pricing tab. */
export interface HostPricingRow {
  hostId: string;
  hostName: string;
  hostStatus: HostStatusName;
  country: string;
  countryName: string;
  flow: HostFlow;
  methodCode: string;
  methodName: string;
  availability: Availability;
  cost: MethodCost;
}

export interface HostPricingOverview {
  rows: HostPricingRow[];
  pending: number;
  can: { editPricing: boolean; decidePricing: boolean };
  today: string;
  sampleData: true;
}

/** A host pricing or cashback change waiting for FinOps (the shared Approvals inbox). */
export interface HostApprovalItem {
  item: HostAuditItem;
  id: string;
  hostId: string;
  hostName: string;
  country: string;
  methodCode: string;
  summary: string;
  requestedBy: string;
  requestedRole: string;
  requestedAt: number;
  status: 'pending' | 'approved' | 'rejected';
  decidedAt: number | null;
}
