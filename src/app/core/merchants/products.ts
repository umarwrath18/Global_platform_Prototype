import { ApplicationStatus } from './merchant-models';
import { CountryOnboardingConfig } from './onboarding-config';

// Product & Payment Config (Pricing Engine build document §8): products, settlement and pricing for
// one country application (the MID it becomes). Shared by the portal and the simulated backend, so
// the screens and the server apply the same rules. The server always re-checks everything.
//
// - Products come from the country's catalog (§3.3), Pay-in and Payout.
// - Settlement is a Pay-in product setting; saving it never creates a pricing version.
// - Pricing is versioned per scope (MID + flow + payment method, + VA banks for Indonesia VA), with
//   one of six primary methods (or subscription only), optional secondary charges, and effective
//   periods with overlap and supersession rules (§4.2).

// ------------------------------------------------------------------ catalog

export const SETTLEMENT_CYCLES = ['T+0', 'T+1', 'T+2', 'T+3', 'T+4', 'T+5'] as const;
export type SettlementCycle = (typeof SETTLEMENT_CYCLES)[number];

export type ProductFlow = 'payin' | 'payout';
export const FLOW_LABEL: Record<ProductFlow, string> = { payin: 'Pay-in', payout: 'Payout' };
export const FLOW_ROW_LABEL: Record<ProductFlow, string> = { payin: 'Pay-in – Collections', payout: 'Payout – Disbursements' };

export interface ProductMethod {
  code: string;
  name: string;
  flow: ProductFlow;
  /** Usual maximum MDR %: above it the editor warns (the hard limit is MDR_HARD_LIMIT). */
  typicalMaxMdr: number;
  /** Option group in pickers (§3.1), e.g. "E-Wallets". */
  group?: string;
}

/** Hard upper limit for every MDR % (decision: 10%). */
export const MDR_HARD_LIMIT = 10;

/** Indonesia VA banks (§3.2), for the `va` pricing scope. */
export const VA_BANKS: { code: string; name: string }[] = [
  { code: 'va_bri', name: 'VA BRI' },
  { code: 'va_bca', name: 'VA BCA' },
  { code: 'va_bsi', name: 'VA BSI' },
  { code: 'va_bni', name: 'VA BNI' },
  { code: 'va_cimb', name: 'VA CIMB' },
  { code: 'va_maybank', name: 'VA Maybank' },
  { code: 'va_muamalat', name: 'VA Muamalat' },
  { code: 'va_permata', name: 'VA Permata' },
  { code: 'va_mandiri', name: 'VA Mandiri' },
  { code: 'va_sinarmas', name: 'VA Sinarmas' },
  { code: 'va_bnc', name: 'VA BNC' },
  { code: 'va_ocbc', name: 'VA OCBC' },
  { code: 'va_danamon', name: 'VA Danamon' },
  { code: 'va_btn', name: 'VA BTN' },
];

/** True when the scope uses VA banks (Indonesia Virtual Account). */
export const usesVaBanks = (country: string, methodCode: string) => country === 'ID' && methodCode === 'va';

export function countryProducts(cfg: CountryOnboardingConfig): ProductMethod[] {
  return cfg.paymentMethods.map((m) => ({ code: m.code, name: m.name, flow: m.flow, typicalMaxMdr: m.typicalMaxMdr, ...(m.group ? { group: m.group } : {}) }));
}

/** Methods grouped for pickers (§3.1 order): e.g. [FPX, DuitNow QR], E-Wallets [...], [Cards, EzyCash - COTC]. */
export function groupMethods<T extends { group?: string }>(methods: T[]): { label: string | null; items: T[] }[] {
  const out: { label: string | null; items: T[] }[] = [];
  for (const m of methods) {
    const label = m.group ?? null;
    // A group collects all its methods; ungrouped methods next to each other share one row.
    const last = out[out.length - 1];
    const existing = label ? out.find((g) => g.label === label) : last && last.label === null ? last : null;
    if (existing) existing.items.push(m);
    else out.push({ label, items: [m] });
  }
  return out;
}

// ------------------------------------------------------------------ currency

/** Base USD/local rates the simulated daily closing rates move around (prototype only). */
export const USD_RATES: Record<string, number> = { MYR: 4.2, IDR: 16000, INR: 83, VND: 25000, PHP: 56, AED: 3.67 };

/** Where USD closing rates come from. XE is not connected in this prototype: every rate is simulated. */
export const RATE_SOURCE = 'Simulated (XE not connected)';

/** Corridor local time offset from UTC, in hours (MY UTC+8, ID and VN UTC+7). */
const UTC_OFFSET: Record<string, number> = { MY: 8, ID: 7, VN: 7 };

/** The calendar date of a moment in the corridor's local time (USD rule 2). */
export function localDay(at: number, country: string): string {
  return new Date(at + (UTC_OFFSET[country] ?? 0) * 3_600_000).toISOString().slice(0, 10);
}

/**
 * The closing rate a calendar day uses (USD rules 1.2, 1.3): the previous calendar day's close;
 * Saturday, Sunday and Monday use Friday's close.
 */
export function closingDateFor(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 Sunday … 6 Saturday
  const back = dow === 0 ? 2 : dow === 1 ? 3 : dow === 6 ? 1 : 1;
  return addDays(day, -back);
}

const dayIndex = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);

/**
 * Simulated closing rate for USD → `currency` on a weekday, or null when no rate was published
 * (simulated: about one weekday in 40, so the fallback can be seen). Deterministic per date.
 */
export function simulatedClosingRate(currency: string, date: string): number | null {
  const base = USD_RATES[currency];
  if (!base) return null;
  const i = dayIndex(date);
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return null; // no close at the weekend
  if (((i * 2654435761) >>> 0) % 40 === 7) return null; // simulated gap
  const drift = 0.006 * Math.sin(i / 5) + 0.003 * Math.sin(i / 1.7);
  const decimals = base >= 1000 ? 2 : 4;
  return Number((base * (1 + drift)).toFixed(decimals));
}

export interface RateLookup {
  /** USD → local rate applied. */
  rate: number;
  /** Date of the closing rate used. */
  rateDate: string;
  /** The closing date that should have been used. */
  expectedDate: string;
  /** True when the expected close was missing and an earlier one was used (USD rule 1.4: FinOps is alerted). */
  fallback: boolean;
  source: string;
}

/** The USD closing rate a calendar day uses, with the missing-rate fallback (USD rules 1.2–1.4). */
export function usdRateFor(currency: string, day: string): RateLookup | null {
  const expected = closingDateFor(day);
  for (let d = expected, n = 0; n < 15; n++, d = addDays(d, -1)) {
    const rate = simulatedClosingRate(currency, d);
    if (rate !== null) return { rate, rateDate: d, expectedDate: expected, fallback: d !== expected, source: RATE_SOURCE };
  }
  return null;
}

/** Decimal places of the currency's smallest unit. */
export const minorUnits = (currency: string) => (currency === 'IDR' || currency === 'VND' ? 0 : 2);

/** Rounds half up to the currency's smallest unit (no tax on fees). */
export function roundFee(value: number, currency: string): number {
  const f = 10 ** minorUnits(currency);
  return Math.round((value + Number.EPSILON * Math.sign(value)) * f) / f;
}

/** "MYR 1,500.00", "IDR 1.500", "VND 25,000". */
export function money(value: number, currency: string): string {
  const d = minorUnits(currency);
  const n = new Intl.NumberFormat(currency === 'IDR' ? 'id-ID' : 'en-GB', { minimumFractionDigits: d, maximumFractionDigits: d }).format(value);
  return `${currency} ${n}`;
}

const num = (n: number) => new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(n);
const pct = (n: number | null | undefined) => `${Number((n ?? 0).toFixed(4))}%`;

// ------------------------------------------------------------------ dates

const DAY_MS = 24 * 60 * 60_000;

/** Today's calendar date (YYYY-MM-DD, UTC) for a server time. */
export function todayIso(now: number) {
  return new Date(now).toISOString().slice(0, 10);
}

export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** DD MMM YYYY, for tables (e.g. 04 Nov 2026). */
export function fmtDay(date: string | null | undefined): string {
  if (!date) return '';
  const d = new Date(`${date}T00:00:00Z`);
  return `${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** DD/MM/YYYY, for effective-period sentences. */
export function fmtSlash(date: string): string {
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y}`;
}

export const isIsoDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

// ------------------------------------------------------------------ pricing model

/** `historical_volume` is no longer offered (PRD v1.0); it remains only so old versions can be shown. */
export type PricingTechnique = 'variable_rate' | 'fixed_fee' | 'variable_plus_fixed' | 'higher_of' | 'volume_based' | 'historical_volume';

export const TECHNIQUES: { id: PricingTechnique; label: string; description: string }[] = [
  { id: 'variable_rate', label: 'Percentage', description: 'Charge a percentage of the transaction amount' },
  { id: 'fixed_fee', label: 'Fixed Fee', description: 'Charge a fixed amount per transaction' },
  { id: 'variable_plus_fixed', label: 'Percentage + Fixed Fee', description: 'Charge a MDR % plus a fixed fee per transaction' },
  { id: 'higher_of', label: 'Higher of Percentage or Fixed Fee', description: 'Charge the higher of the calculated percentage fee or the configured fixed fee' },
  { id: 'volume_based', label: 'Volume-Based (Waterfall)', description: 'Apply different MDRs based on transaction volume during a defined period' },
];

/** Techniques that can no longer be chosen, kept for showing old versions. */
const RETIRED_TECHNIQUE_LABEL: Record<string, string> = { historical_volume: 'Historical Volume (retired)' };

/** Label for a stored technique; null = an old version with no primary method (subscription only). */
export const techniqueLabel = (t: PricingTechnique | null) => (t ? (TECHNIQUES.find((x) => x.id === t)?.label ?? RETIRED_TECHNIQUE_LABEL[t] ?? t) : 'No primary pricing (retired)');

export type VolumePeriod = 'monthly' | 'quarterly' | 'annual';
export const VOLUME_PERIOD_LABEL: Record<VolumePeriod, string> = { monthly: 'Monthly', quarterly: 'Quarterly', annual: 'Annual' };

export interface VolumeTier {
  minVolume: number;
  /** Null = no limit. */
  maxVolume: number | null;
  mdrPct: number;
  fixedFee: number;
}

export type ReferencePeriod = 'previous_month' | 'previous_quarter' | 'previous_3_months';
export const REFERENCE_PERIOD_LABEL: Record<ReferencePeriod, string> = { previous_month: 'Previous Month', previous_quarter: 'Previous Quarter', previous_3_months: 'Previous 3 Months' };
export const REFERENCE_PERIOD_SHORT: Record<ReferencePeriod, string> = { previous_month: 'Prev Month', previous_quarter: 'Prev Quarter', previous_3_months: 'Prev 3 Months' };
export type VolumeMetric = 'gmv' | 'gpv' | 'transaction_count';
export const METRIC_LABEL: Record<VolumeMetric, string> = { gmv: 'GMV (Gross Merchandise Value)', gpv: 'GPV (Gross Payment Volume)', transaction_count: 'Transaction Count' };
export const METRIC_SHORT: Record<VolumeMetric, string> = { gmv: 'GMV', gpv: 'GPV', transaction_count: 'Transaction Count' };

export interface HistoricalConfig {
  referencePeriod: ReferencePeriod;
  evaluationMetric: VolumeMetric;
  volumeThreshold: number;
  thresholdDirection: '>=' | '<';
  resultingMdr: number;
  resultingFixedFee: 0;
  defaultMdr: number;
  defaultFixedFee: 0;
  targetPeriod: 'current_month';
}

export interface UsdFee {
  /** USD per transaction. */
  fixedFeeUsd: number;
  /** Indicative rate shown when the pricing was set (each transaction uses its own day's rate). */
  usdExchangeRate: number;
  localEquivalent: number;
  localEquivalentCurrency: string;
  /** Closing date of the indicative rate. */
  rateDate?: string;
  rateSource?: string;
}

export interface Subscription {
  monthlyFee: number;
  currency: string;
}

export interface PromoCondition {
  op: '>=' | '>';
  value: number;
  mdrPct: number;
}

export type PromoEvaluation = 'monthly' | 'quarterly';
export const PROMO_EVALUATION_LABEL: Record<PromoEvaluation, string> = { monthly: 'Monthly', quarterly: 'Quarterly' };

/** Promotion terms. Its dates are the charge's effective period. */
export interface Promotion {
  type: 'unconditional' | 'conditional';
  /** Unconditional: the promotional MDR. Conditional: unused (each condition has its MDR). */
  mdrPct: number;
  /** Conditional only: volume is counted per calendar month or quarter. */
  evaluationPeriod?: PromoEvaluation;
  metric?: VolumeMetric;
  conditions?: PromoCondition[];
}

export const PROMO_TYPE_LABEL: Record<Promotion['type'], string> = { unconditional: 'Unconditional', conditional: 'Conditional' };

// ------------------------------------------------------------------ secondary charges (PRD Features 3, 4)

/** Secondary charges are set separately from primary pricing, per merchant/sub-merchant × flow × payment method. */
export type ChargeKind = 'subscription' | 'promotion';
export const CHARGE_KIND_LABEL: Record<ChargeKind, string> = { subscription: 'Subscription fee', promotion: 'Promotional pricing' };

/** What the secondary-charge editor sends. */
export interface ChargeDraft {
  kind: ChargeKind;
  flow: ProductFlow;
  methodCode: string;
  /** Null = merchant level. */
  subMerchantId: string | null;
  /** False = turns the charge off from `startDate` (a change that needs approval like any other). */
  enabled: boolean;
  subscription: Subscription | null;
  promotion: Promotion | null;
  startDate: string;
  /** Required for an enabled promotion. */
  endDate: string | null;
}

/** One version of a subscription fee or promotion. Same statuses and approval rules as primary pricing. */
export interface SecondaryCharge extends ChargeDraft {
  id: string;
  applicationId: string;
  /** Per scope and kind. */
  version: number;
  status: PricingStatus;
  /** Always empty: kept so the shared period rules apply unchanged. */
  vaBanks: string[];
  source: 'onboarding' | 'change';
  editOf: string | null;
  createdBy: string;
  createdById: string;
  createdRole: string;
  createdAt: number;
  approvedBy: string | null;
  approvedAt: number | null;
  rejectedBy: string | null;
  rejectedAt: number | null;
  rejectionReason: string | null;
  cancelledBy: string | null;
  cancelledAt: number | null;
  /** Set when it was moved out of a primary pricing version by the data upgrade. */
  migratedFrom?: string | null;
}

const fmtNum = (n: number) => new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(n);

/** "MYR 100.00 per month", "1% (unconditional)", "Conditional · Monthly GPV: ≥ 10,000,000 → 1%". */
export function chargeSummary(c: Pick<ChargeDraft, 'kind' | 'enabled' | 'subscription' | 'promotion'>): string {
  if (!c.enabled) return `${CHARGE_KIND_LABEL[c.kind]} turned off`;
  if (c.kind === 'subscription') return c.subscription ? `${money(c.subscription.monthlyFee, c.subscription.currency)} per month` : 'Subscription fee';
  const p = c.promotion;
  if (!p) return 'Promotion';
  if (p.type === 'unconditional') return `Promo MDR ${Number(p.mdrPct.toFixed(4))}% (unconditional)`;
  const conds = (p.conditions ?? []).map((x) => `${x.op === '>=' ? '≥' : '>'} ${fmtNum(x.value)} → ${Number(x.mdrPct.toFixed(4))}%`).join(', ');
  return `Promo (conditional) · ${PROMO_EVALUATION_LABEL[p.evaluationPeriod ?? 'monthly']} ${METRIC_SHORT[p.metric ?? 'gpv']}: ${conds}`;
}

/** Same kind and scope (merchant/sub-merchant × flow × payment method). */
export const sameChargeScope = (a: Pick<ChargeDraft, 'kind' | 'flow' | 'methodCode' | 'subMerchantId'>, b: Pick<ChargeDraft, 'kind' | 'flow' | 'methodCode' | 'subMerchantId'>) =>
  a.kind === b.kind && a.flow === b.flow && a.methodCode === b.methodCode && (a.subMerchantId ?? null) === (b.subMerchantId ?? null);

/**
 * The charge of a kind in effect on `day` for a payment method (sub-merchant's own first, then the
 * merchant's). A charge turned off in effect means none applies. Only approved charges are in effect.
 */
export function chargeInEffect(charges: SecondaryCharge[], kind: ChargeKind, methodCode: string, flow: ProductFlow, day: string, subMerchantId: string | null): SecondaryCharge | null {
  const at = (sub: string | null) =>
    charges
      .filter((c) => c.kind === kind && c.methodCode === methodCode && c.flow === flow && (c.subMerchantId ?? null) === sub && inEffect(c, day))
      .sort((a, b) => b.startDate.localeCompare(a.startDate) || b.version - a.version)[0];
  const found = (subMerchantId ? at(subMerchantId) : undefined) ?? at(null);
  return found && found.enabled ? found : null;
}

/** Checks for a secondary charge draft, in the PRD's wording. */
export function validateCharge(d: ChargeDraft): DraftIssue[] {
  const out: DraftIssue[] = [];
  if (!d.methodCode) out.push({ field: 'methodCode', message: 'Payment method is required' });
  if (!isIsoDate(d.startDate)) out.push({ field: 'startDate', message: 'Start date is required' });
  if (d.endDate && !isIsoDate(d.endDate)) out.push({ field: 'endDate', message: 'End date is not a valid date' });
  if (d.startDate && d.endDate && !(d.endDate > d.startDate)) out.push({ field: 'endDate', message: 'End date must be after start date' });
  if (!d.enabled) return out;
  if (d.kind === 'subscription') {
    const fee = d.subscription?.monthlyFee;
    if (bad(fee) || fee! < 0) out.push({ field: 'subscription', message: 'Subscription fee cannot be negative' });
    else if (!(fee! > 0)) out.push({ field: 'subscription', message: 'Enter the monthly subscription fee' });
    return out;
  }
  const p = d.promotion;
  if (!p) return [...out, { field: 'promotion', message: 'Enter the promotion' }];
  if (!d.endDate) out.push({ field: 'endDate', message: 'A promotion needs an end date' });
  if (p.type === 'unconditional') {
    if (bad(p.mdrPct) || p.mdrPct < 0) out.push({ field: 'promotion', message: 'Promotional MDR cannot be negative' });
    mdrLimit(p.mdrPct, 'promotion', out);
  } else {
    if (!p.conditions?.length) out.push({ field: 'promotion', message: 'Add at least one condition' });
    for (const c of p.conditions ?? []) {
      if (bad(c.value) || c.value < 0) out.push({ field: 'promotion', message: 'Condition values cannot be negative' });
      if (bad(c.mdrPct) || c.mdrPct < 0) out.push({ field: 'promotion', message: 'Promotional MDR cannot be negative' });
      mdrLimit(c.mdrPct, 'promotion', out);
    }
    const values = (p.conditions ?? []).map((c) => c.value);
    if (new Set(values).size !== values.length) out.push({ field: 'promotion', message: 'Each condition needs a different threshold' });
  }
  return out;
}

/** What the editor sends: everything that defines a pricing version except its scope state. */
export interface PricingDraft {
  flow: ProductFlow;
  methodCode: string;
  /** Sub-merchant (entity ID) the rule is for; null or absent = merchant level (§7.4 Scope, §7.9). */
  subMerchantId?: string | null;
  /** Indonesia VA only; empty = all banks. */
  vaBanks: string[];
  /** Null = no primary method; a subscription fee is then required. */
  technique: PricingTechnique | null;
  /** Local currency, or USD for Fixed Fee. */
  currency: string;
  mdrPct: number | null;
  fixedFee: number | null;
  minimumFee: number | null;
  volumePeriod: VolumePeriod | null;
  tiers: VolumeTier[] | null;
  /** Retired technique; always null for new pricing. */
  historical: HistoricalConfig | null;
  startDate: string;
  endDate: string | null;
}

export type PricingStatus = 'pending_approval' | 'active' | 'scheduled' | 'expired' | 'rejected' | 'cancelled';

/** §4.1. Pending approval reads "Pending FinOps approval" on MID pricing. */
export const PRICING_STATUS_LABEL: Record<PricingStatus, string> = {
  pending_approval: 'Pending FinOps approval',
  active: 'Active',
  scheduled: 'Scheduled',
  expired: 'Expired',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

export const PRICING_STATUS_TONE: Record<PricingStatus, string> = { pending_approval: 'warning', active: 'success', scheduled: 'info', expired: '', rejected: 'danger', cancelled: '' };

export interface PricingVersion extends PricingDraft {
  id: string;
  applicationId: string;
  /** Highest version in the same scope + 1 (MP-4). */
  version: number;
  status: PricingStatus;
  /** USD Fixed Fee only (USD-4). */
  usd: UsdFee | null;
  /** Mode the version was created in. */
  source: 'onboarding' | 'change';
  /** Settlement cycle in effect when created (history only). */
  settlementSnapshot: SettlementCycle | null;
  /** The version this one was edited from, if any. */
  editOf: string | null;
  createdBy: string;
  createdById: string;
  createdRole: string;
  createdAt: number;
  approvedBy: string | null;
  approvedAt: number | null;
  rejectedBy: string | null;
  rejectedAt: number | null;
  rejectionReason: string | null;
  cancelledBy: string | null;
  cancelledAt: number | null;
}

// ------------------------------------------------------------------ summaries (§4.4, §7.11)

/** Configuration summary used in the pricing table, history and audit "Previous / New". */
export function pricingSummary(v: Pick<PricingDraft, 'technique' | 'currency' | 'mdrPct' | 'fixedFee' | 'minimumFee' | 'tiers' | 'historical'> & { usd?: UsdFee | null }): string {
  const cur = v.currency;
  switch (v.technique) {
    case null:
      return 'No primary pricing (subscription only)';
    case 'fixed_fee':
      return v.usd ? `Fixed Fee: USD ${num(v.usd.fixedFeeUsd)} (Rate ${num(v.usd.usdExchangeRate)} → ${v.usd.localEquivalentCurrency} ${num(v.usd.localEquivalent)})` : `Fixed Fee: ${cur} ${num(v.fixedFee ?? 0)}`;
    case 'volume_based':
      return `${techniqueLabel(v.technique)}: ${(v.tiers ?? []).map((t) => `${num(t.minVolume)}-${t.maxVolume === null ? '∞' : num(t.maxVolume)}: ${pct(t.mdrPct)}`).join(' | ')}`;
    case 'historical_volume': {
      const h = v.historical!;
      return `${techniqueLabel(v.technique)}: Resulting: ${pct(h.resultingMdr)} | Default: ${pct(h.defaultMdr)} | ${REFERENCE_PERIOD_SHORT[h.referencePeriod]} ${METRIC_SHORT[h.evaluationMetric]} ${h.thresholdDirection} ${num(h.volumeThreshold)}`;
    }
    case 'higher_of':
      return `${techniqueLabel(v.technique)}: ${pct(v.mdrPct)} + Min: ${cur} ${num(v.minimumFee ?? 0)}`;
    default: {
      const fixed = v.fixedFee && v.fixedFee > 0 ? ` + ${cur} ${num(v.fixedFee)}` : '';
      const min = v.technique === 'variable_rate' && v.minimumFee && v.minimumFee > 0 ? ` (min ${cur} ${num(v.minimumFee)})` : '';
      return `${techniqueLabel(v.technique)}: ${pct(v.mdrPct)}${fixed}${min}`;
    }
  }
}

/**
 * The headline of a pricing rule for a summary block: the rate itself, then one line of context.
 * "1% – 1.5% MDR" / "3 tiers by monthly volume", "1.8% + MYR 0.50" / "Per transaction".
 */
export function pricingHeadline(v: Pick<PricingDraft, 'technique' | 'currency' | 'mdrPct' | 'fixedFee' | 'minimumFee' | 'tiers' | 'historical' | 'volumePeriod'> & { usd?: UsdFee | null }): { value: string; sub: string } {
  const cur = v.currency;
  const fee = (n: number | null | undefined) => `${cur} ${num(n ?? 0)}`;
  switch (v.technique) {
    case null:
      return { value: 'No primary pricing', sub: 'Retired setup · no per-transaction fee' };
    case 'fixed_fee':
      return v.usd
        ? { value: `USD ${num(v.usd.fixedFeeUsd)} per transaction`, sub: `≈ ${v.usd.localEquivalentCurrency} ${num(v.usd.localEquivalent)} at ${num(v.usd.usdExchangeRate)} ${v.usd.localEquivalentCurrency}/USD` }
        : { value: `${fee(v.fixedFee)} per transaction`, sub: 'Fixed fee' };
    case 'variable_rate':
      return { value: `${pct(v.mdrPct)} MDR`, sub: v.minimumFee && v.minimumFee > 0 ? `Minimum fee ${fee(v.minimumFee)}` : 'Per transaction' };
    case 'variable_plus_fixed':
      return { value: `${pct(v.mdrPct)} + ${fee(v.fixedFee)}`, sub: 'Per transaction' };
    case 'higher_of':
      return { value: `${pct(v.mdrPct)} or ${fee(v.minimumFee)}`, sub: 'Whichever is higher, per transaction' };
    case 'volume_based': {
      const tiers = v.tiers ?? [];
      const rates = tiers.map((t) => t.mdrPct).filter((r) => Number.isFinite(r));
      const lo = rates.length ? Math.min(...rates) : 0;
      const hi = rates.length ? Math.max(...rates) : 0;
      const fixed = tiers.some((t) => t.fixedFee > 0);
      const period = (v.volumePeriod ? VOLUME_PERIOD_LABEL[v.volumePeriod] : 'Monthly').toLowerCase();
      return { value: lo === hi ? `${pct(lo)} MDR` : `${pct(lo)} – ${pct(hi)} MDR`, sub: `${tiers.length} tier${tiers.length === 1 ? '' : 's'} by ${period} volume${fixed ? ' · with fixed fees' : ' · no fixed fee'}` };
    }
    case 'historical_volume': {
      const h = v.historical!;
      return { value: `${pct(h.resultingMdr)} or ${pct(h.defaultMdr)} MDR`, sub: `${pct(h.resultingMdr)} when ${REFERENCE_PERIOD_SHORT[h.referencePeriod]} ${METRIC_SHORT[h.evaluationMetric]} ${h.thresholdDirection} ${num(h.volumeThreshold)}, otherwise ${pct(h.defaultMdr)}` };
    }
  }
}

/** Short pricing text for the table's Pricing column. */
export function pricingShort(v: PricingVersion): string {
  switch (v.technique) {
    case null:
      return 'No primary pricing (retired)';
    case 'fixed_fee':
      return v.usd ? `USD ${num(v.usd.fixedFeeUsd)} (≈ ${v.usd.localEquivalentCurrency} ${num(v.usd.localEquivalent)})` : `${v.currency} ${num(v.fixedFee ?? 0)} per transaction`;
    case 'volume_based':
      return (v.tiers ?? []).map((t) => `${num(t.minVolume)}-${t.maxVolume === null ? '∞' : num(t.maxVolume)}: ${pct(t.mdrPct)}`).join(' | ');
    case 'historical_volume':
      return `Resulting: ${pct(v.historical!.resultingMdr)} | Default: ${pct(v.historical!.defaultMdr)}`;
    case 'higher_of':
      return `Percentage: ${pct(v.mdrPct)} + Min: ${v.currency} ${num(v.minimumFee ?? 0)}`;
    case 'variable_plus_fixed':
      return `MDR: ${pct(v.mdrPct)} + Fixed: ${v.currency} ${num(v.fixedFee ?? 0)}`;
    default:
      return `MDR: ${pct(v.mdrPct)}${v.minimumFee ? ` · Min: ${v.currency} ${num(v.minimumFee)}` : ''}`;
  }
}

/**
 * Secondary charges in effect alongside a pricing version: the scope's approved subscription and
 * promotion overlapping its period. "Sub: MYR 100/mo | Promo (Conditional): …".
 */
export function secondarySummary(v: Pick<PricingVersion, 'flow' | 'methodCode' | 'subMerchantId' | 'startDate' | 'endDate'>, charges: SecondaryCharge[]): string {
  const parts: string[] = [];
  for (const c of charges) {
    if (!c.enabled || c.flow !== v.flow || c.methodCode !== v.methodCode || (c.subMerchantId ?? null) !== (v.subMerchantId ?? null)) continue;
    if (c.status !== 'active' && c.status !== 'expired' && c.status !== 'scheduled') continue;
    if (!periodsOverlap(c, v)) continue;
    if (c.kind === 'subscription' && c.subscription) parts.push(`Sub: ${c.subscription.currency} ${num(c.subscription.monthlyFee)}/mo`);
    if (c.kind === 'promotion' && c.promotion) {
      const p = c.promotion;
      const terms = p.type === 'unconditional' ? pct(p.mdrPct) : (p.conditions ?? []).map((x) => `${pct(x.mdrPct)} once ${METRIC_SHORT[p.metric ?? 'gpv']} ${x.op === '>=' ? '≥' : '>'} ${fmtNum(x.value)}/${p.evaluationPeriod === 'quarterly' ? 'qtr' : 'mo'}`).join(', ');
      parts.push(`Promo (${PROMO_TYPE_LABEL[p.type]}): ${terms} ${fmtDay(c.startDate)}–${c.endDate ? fmtDay(c.endDate) : 'Ongoing'}`);
    }
  }
  return [...new Set(parts)].join(' | ');
}

/** "{start} – {end|Ongoing}" in DD MMM YYYY. */
export const periodText = (v: Pick<PricingDraft, 'startDate' | 'endDate'>) => `${fmtDay(v.startDate)} – ${v.endDate ? fmtDay(v.endDate) : 'Ongoing'}`;

/**
 * Subscription billing (decision): charged on the 1st for the previous month. Returns the next
 * charge after `today` while the version is live.
 */
export function nextSubscriptionCharge(v: Pick<ChargeDraft, 'subscription' | 'startDate' | 'endDate'>, today: string): { date: string; forMonth: string; amount: number; currency: string } | null {
  if (!v.subscription || v.subscription.monthlyFee <= 0) return null;
  const [y, m] = today.split('-').map(Number);
  const first = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10); // 1st of next month
  const prev = new Date(Date.UTC(y, m - 1, 1));
  if (v.startDate > addDays(first, -1)) return null; // starts after the month being charged
  if (v.endDate && v.endDate < prev.toISOString().slice(0, 10)) return null;
  return { date: first, forMonth: `${MONTHS[prev.getUTCMonth()]} ${prev.getUTCFullYear()}`, amount: v.subscription.monthlyFee, currency: v.subscription.currency };
}

// ------------------------------------------------------------------ effective periods (§4.2)

/** Sub-merchant of a rule; null = merchant level. */
export const subOf = (v: Pick<PricingDraft, 'subMerchantId'>) => v.subMerchantId ?? null;

/**
 * Same scope: flow + payment method + sub-merchant (the MID is the application). VA banks are
 * checked separately (§7.6).
 */
/** The fields the shared period rules need: primary pricing versions and secondary charges both have them. */
export type Scoped = Pick<PricingVersion, 'id' | 'flow' | 'methodCode' | 'subMerchantId' | 'vaBanks' | 'status' | 'startDate' | 'endDate' | 'version'>;

export const sameScope = (a: Pick<PricingVersion, 'flow' | 'methodCode' | 'subMerchantId'>, b: Pick<PricingVersion, 'flow' | 'methodCode' | 'subMerchantId'>) =>
  a.flow === b.flow && a.methodCode === b.methodCode && subOf(a) === subOf(b);

/** §7.6: VA rules are compared only when their bank sets intersect (empty = all banks). */
export function vaBanksIntersect(a: string[], b: string[]) {
  return !a.length || !b.length || a.some((x) => b.includes(x));
}

export function periodsOverlap(a: { startDate: string; endDate: string | null }, b: { startDate: string; endDate: string | null }) {
  return a.startDate <= (b.endDate ?? '9999-12-31') && b.startDate <= (a.endDate ?? '9999-12-31');
}

/** In effect on `day`: active or scheduled, and start ≤ day ≤ end. */
export function inEffect(v: Pick<PricingVersion, 'status' | 'startDate' | 'endDate'>, day: string) {
  return (v.status === 'active' || v.status === 'scheduled') && v.startDate <= day && (!v.endDate || day <= v.endDate);
}

export type PeriodConflict<T extends Scoped = PricingVersion> = { kind: 'none' } | { kind: 'supersession'; existing: T; message: string } | { kind: 'overlap'; existing: T };

/**
 * Classifies a new period against the same-scope versions (§4.2). `excludeId`: the version being
 * edited, which the check ignores (§7.7). A hard overlap wins over a supersession.
 */
export function classifyPeriod<T extends Scoped>(draft: Pick<PricingDraft, 'flow' | 'methodCode' | 'subMerchantId' | 'vaBanks' | 'startDate' | 'endDate'>, versions: T[], excludeId?: string | null): PeriodConflict<T> {
  let supersession: PeriodConflict<T> | null = null;
  for (const e of versions) {
    if (e.id === excludeId || !sameScope(e, draft)) continue;
    if (e.status === 'rejected' || e.status === 'cancelled' || e.status === 'expired') continue;
    if (!vaBanksIntersect(e.vaBanks ?? [], draft.vaBanks ?? [])) continue;
    if (!periodsOverlap(e, draft)) continue;
    if (e.endDate === null && draft.startDate > e.startDate) {
      supersession ??= {
        kind: 'supersession',
        existing: e,
        message: `This new pricing configuration will supersede the existing pricing from ${fmtSlash(draft.startDate)}. The existing pricing will remain effective until ${fmtSlash(addDays(draft.startDate, -1))}.`,
      };
      continue;
    }
    return { kind: 'overlap', existing: e };
  }
  return supersession ?? { kind: 'none' };
}

/** "Pricing period overlaps…" detail line (§7.4 step 3). */
export function overlapMessage(existing: PricingVersion, merchantName: string, methodName: string, subMerchantName?: string | null): string {
  return `${techniqueLabel(existing.technique)} pricing is already configured for ${merchantName}${subMerchantName ? ` → ${subMerchantName}` : ''} → ${methodName} from ${fmtDay(existing.startDate)} to ${existing.endDate ? fmtDay(existing.endDate) : 'Ongoing'}. Please select a non-overlapping effective period.`;
}

export const statusOnActivation = (startDate: string, today: string): PricingStatus => (startDate > today ? 'scheduled' : 'active');

/**
 * Activates a version (onboarding save or FinOps approval) and supersedes other same-scope live
 * versions exactly as §4.2 describes. Mutates the versions. Returns the versions it changed.
 */
export function activateVersion<T extends Scoped>(target: T, all: T[], today: string): T[] {
  target.status = statusOnActivation(target.startDate, today);
  const changed: T[] = [];
  const dayBefore = addDays(target.startDate, -1);
  for (const e of all) {
    if (e === target || e.id === target.id || !sameScope(e, target) || !vaBanksIntersect(e.vaBanks ?? [], target.vaBanks ?? [])) continue;
    if (e.status !== 'active' && e.status !== 'scheduled') continue;
    if (target.startDate > e.startDate) {
      if (e.endDate === null || e.endDate >= target.startDate) {
        e.endDate = dayBefore;
        if (target.status === 'active') e.status = 'expired';
        changed.push(e);
      }
    } else if (target.status === 'active' && periodsOverlap(e, target)) {
      e.endDate = dayBefore;
      e.status = 'expired';
      changed.push(e);
    }
  }
  return changed;
}

/** The daily status job (§4.2 [BUILD]): scheduled → active on the start date, active → expired after the end date. */
export function runStatusJob(versions: Pick<PricingVersion, 'status' | 'startDate' | 'endDate'>[], today: string): number {
  let n = 0;
  for (const v of versions) {
    if (v.status === 'scheduled' && v.startDate <= today) {
      v.status = v.endDate && v.endDate < today ? 'expired' : 'active';
      n++;
    } else if (v.status === 'active' && v.endDate && v.endDate < today) {
      v.status = 'expired';
      n++;
    }
  }
  return n;
}

/**
 * The rule in effect for `methodCode` on `day` at one level (merchant level by default): latest
 * start date first, then the highest version (§7.9).
 */
export function pricingInEffect(versions: PricingVersion[], methodCode: string, day: string, flow?: ProductFlow, subMerchantId: string | null = null): PricingVersion | undefined {
  return versions
    .filter((v) => v.methodCode === methodCode && (!flow || v.flow === flow) && subOf(v) === subMerchantId && inEffect(v, day))
    .sort((a, b) => b.startDate.localeCompare(a.startDate) || b.version - a.version)[0];
}

/**
 * Price resolution (§7.9): a sub-merchant's own rule in effect, else the merchant-level rule, else
 * no pricing (no fee; the caller raises an alert).
 */
export function resolvePricing(versions: PricingVersion[], methodCode: string, day: string, flow: ProductFlow, subMerchantId: string | null): { version: PricingVersion; level: 'sub_merchant' | 'merchant' } | null {
  const own = subMerchantId ? pricingInEffect(versions, methodCode, day, flow, subMerchantId) : undefined;
  if (own) return { version: own, level: 'sub_merchant' };
  const merchant = pricingInEffect(versions, methodCode, day, flow, null);
  return merchant ? { version: merchant, level: 'merchant' } : null;
}

// ------------------------------------------------------------------ validation (§4.2, §5, §7.4, §7.5)

export interface DraftIssue {
  field: string;
  message: string;
}

const neg = (n: number | null | undefined) => n !== null && n !== undefined && n < 0;
const bad = (n: unknown) => typeof n !== 'number' || !Number.isFinite(n);

export function validateDates(d: Pick<PricingDraft, 'startDate' | 'endDate'>, endChecked: boolean): DraftIssue[] {
  const out: DraftIssue[] = [];
  if (!d.startDate) out.push({ field: 'startDate', message: 'Start date is required' });
  if (endChecked && !d.endDate) out.push({ field: 'endDate', message: 'End date is required when Set End Date is checked' });
  if (d.startDate && d.endDate && !(d.endDate > d.startDate)) out.push({ field: 'endDate', message: 'End date must be after start date' });
  return out;
}

const mdrLimit = (value: number | null | undefined, field: string, out: DraftIssue[]) => {
  if (value !== null && value !== undefined && value > MDR_HARD_LIMIT) out.push({ field, message: `MDR % cannot be more than ${MDR_HARD_LIMIT}%` });
};

export function validateTiers(tiers: VolumeTier[]): DraftIssue[] {
  const out: DraftIssue[] = [];
  if (!tiers.length) return [{ field: 'tiers', message: 'At least one volume tier is required' }];
  const sorted = [...tiers].sort((a, b) => a.minVolume - b.minVolume);
  for (const t of sorted) {
    if (t.minVolume < 0) out.push({ field: 'tiers', message: 'Tier min volume cannot be negative' });
    if (t.maxVolume !== null && !(t.maxVolume > t.minVolume)) out.push({ field: 'tiers', message: `Tier starting at ${num(t.minVolume)} must end above its start volume` });
    if (t.mdrPct < 0) out.push({ field: 'tiers', message: 'Tier MDR % cannot be negative' });
    mdrLimit(t.mdrPct, 'tiers', out);
    if (t.fixedFee < 0) out.push({ field: 'tiers', message: 'Tier fixed fee cannot be negative' });
  }
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const t = sorted[i];
    if (prev.maxVolume === null) out.push({ field: 'tiers', message: `Tier starting at ${num(t.minVolume)} overlaps with the open-ended tier starting at ${num(prev.minVolume)}` });
    else if (t.minVolume < prev.maxVolume) out.push({ field: 'tiers', message: `Volume tiers overlap: tier starting at ${num(t.minVolume)} begins before the previous tier ends (${num(prev.maxVolume)})` });
    else if (t.minVolume > prev.maxVolume) out.push({ field: 'tiers', message: `Gap between volume tiers: previous ends at ${num(prev.maxVolume)}, next starts at ${num(t.minVolume)}` });
  }
  return out;
}

/** Primary rule checks (§7.4 step 3), in the document's wording. */
export function validatePrimary(d: PricingDraft, endChecked: boolean): DraftIssue[] {
  const out: DraftIssue[] = [];
  if (!d.methodCode) out.push({ field: 'methodCode', message: 'Payment method is required' });
  out.push(...validateDates(d, endChecked));
  switch (d.technique) {
    case null:
      out.push({ field: 'technique', message: 'Choose a pricing method. Subscription fees and promotions are set separately under Secondary charges.' });
      break;
    case 'variable_rate':
    case 'variable_plus_fixed':
    case 'higher_of':
      if (bad(d.mdrPct) || neg(d.mdrPct)) out.push({ field: 'mdrPct', message: 'MDR % cannot be negative' });
      mdrLimit(d.mdrPct, 'mdrPct', out);
      if (d.technique === 'variable_plus_fixed' && (bad(d.fixedFee) || neg(d.fixedFee))) out.push({ field: 'fixedFee', message: 'Fixed fee cannot be negative' });
      if (d.technique !== 'variable_plus_fixed' && neg(d.minimumFee)) out.push({ field: 'minimumFee', message: 'Minimum fee cannot be negative' });
      break;
    case 'fixed_fee':
      if (bad(d.fixedFee) || neg(d.fixedFee)) out.push({ field: 'fixedFee', message: 'Fixed fee cannot be negative' });
      else if (!(d.fixedFee! > 0)) out.push({ field: 'fixedFee', message: d.currency === 'USD' ? 'Fixed fee in USD must be greater than 0' : 'Fixed fee must be greater than 0' });
      break;
    case 'volume_based':
      out.push(...validateTiers(d.tiers ?? []));
      break;
    case 'historical_volume':
      out.push({ field: 'technique', message: 'Historical Volume pricing is no longer offered. Choose another pricing method.' });
      break;
  }
  return out;
}

/** Non-blocking: an MDR above the method's usual maximum. */
export function mdrWarnings(d: PricingDraft, method: ProductMethod | undefined): string[] {
  if (!method) return [];
  const rates: (number | null | undefined)[] =
    d.technique === 'volume_based' ? (d.tiers ?? []).map((t) => t.mdrPct)
    : d.technique === 'historical_volume' ? [d.historical?.resultingMdr, d.historical?.defaultMdr]
    : d.technique === 'fixed_fee' || d.technique === null ? []
    : [d.mdrPct];
  const high = rates.some((r) => typeof r === 'number' && r > method.typicalMaxMdr && r <= MDR_HARD_LIMIT);
  return high ? [`${method.name} is usually priced at up to ${method.typicalMaxMdr}%. Check the MDR before saving.`] : [];
}

// ------------------------------------------------------------------ fee engine (§5.2, §5.3)

export interface FeeInput {
  amount: number;
  /** Volume in the current period (Volume-Based: month-to-date at transaction time). */
  periodVolume?: number;
  /** Promotion metric so far in its evaluation period (month or quarter to date), before this transaction. */
  promoVolume?: number;
  /** USD fixed fee: the rate for the transaction's day (defaults to the version's indicative rate). */
  usdRate?: RateLookup | null;
  /** Previous-period volume (Historical Volume). Null = no history: the default MDR applies. */
  previousPeriodVolume?: number | null;
  /** Calendar date of the transaction. */
  date?: string;
}

export interface FeeResult {
  fee: number;
  currency: string;
  explanation: string;
  breakdown: [string, string][];
  /** Set when no tier matches (Volume-Based), or no pricing applies at all. */
  warning?: string;
  /** The promotional MDR replaced the primary pricing. */
  promotionApplied?: boolean;
  /** USD fixed fee: what was converted, for traceability (FR-05). */
  usd?: { fixedFeeUsd: number; rate: number; rateDate: string | null; source: string; fallback: boolean; localFee: number } | null;
}

/**
 * Promotional MDR applying to a transaction, if any. Conditional promotions apply forward only:
 * from the transaction after the volume so far in the month/quarter meets a threshold; the highest
 * threshold met wins. The promotion's dates are checked by whoever finds it in effect.
 */
export function promoMdr(p: Promotion | null, volumeSoFar: number): number | null {
  if (!p) return null;
  if (p.type === 'unconditional') return p.mdrPct;
  const met = (p.conditions ?? []).filter((c) => (c.op === '>=' ? volumeSoFar >= c.value : volumeSoFar > c.value)).sort((a, b) => b.value - a.value)[0];
  return met ? met.mdrPct : null;
}

/** Start of the promotion's evaluation period (calendar month or quarter) for a date. */
export function evaluationPeriodStart(date: string, period: PromoEvaluation): string {
  const [y, m] = date.split('-').map(Number);
  const month = period === 'quarterly' ? Math.floor((m - 1) / 3) * 3 + 1 : m;
  return `${y}-${String(month).padStart(2, '0')}-01`;
}

type FeePricing = Pick<PricingVersion, 'technique' | 'currency' | 'mdrPct' | 'fixedFee' | 'minimumFee' | 'tiers' | 'historical' | 'usd'>;

/**
 * Fee for one transaction in local currency. `promotion`: the approved promotion in effect for the
 * scope, if any; it overrides the primary pricing while it applies (PRD Feature 4). `v` may be null
 * when only a promotion is configured.
 */
export function calculateFee(v: (FeePricing & { localCurrency: string }) | (Partial<FeePricing> & { localCurrency: string; technique?: null }), input: FeeInput, promotion: Promotion | null = null): FeeResult {
  const cur = v.localCurrency;
  const a = input.amount;
  const r = (n: number) => roundFee(n, cur);
  const m = (n: number) => money(n, cur);
  const promo = promoMdr(promotion, input.promoVolume ?? 0);
  if (promo !== null) {
    const fee = r((a * promo) / 100);
    const rows: [string, string][] = [['Transaction Amount', m(a)]];
    if (promotion?.type === 'conditional') rows.push([`${METRIC_SHORT[promotion.metric ?? 'gpv']} so far this ${promotion.evaluationPeriod === 'quarterly' ? 'quarter' : 'month'}`, promotion.metric === 'transaction_count' ? num(input.promoVolume ?? 0) : m(input.promoVolume ?? 0)]);
    rows.push(['Promotional MDR', pct(promo)], ['Fee', m(fee)]);
    return { fee, currency: cur, explanation: `Promotional MDR ${pct(promo)} replaces the primary pricing.`, breakdown: rows, promotionApplied: true };
  }
  if (!v.technique) {
    const warning = promotion ? 'The promotion condition is not met and no primary pricing is set, so no fee applies.' : 'No pricing applies.';
    return { fee: 0, currency: cur, explanation: warning, breakdown: [['Transaction Amount', m(a)], ['Fee', m(0)]], warning };
  }
  switch (v.technique) {
    case 'variable_rate': {
      const raw = (a * (v.mdrPct ?? 0)) / 100;
      const floor = v.minimumFee ?? 0;
      const fee = r(Math.max(raw, floor));
      const rows: [string, string][] = [['Transaction Amount', m(a)], ['MDR Rate', pct(v.mdrPct)]];
      if (floor > 0) rows.push(['Minimum Fee', m(floor)]);
      rows.push(['Fee', m(fee)]);
      return { fee, currency: cur, explanation: floor > 0 && floor > raw ? `${pct(v.mdrPct)} of the amount is below the minimum fee, so the minimum applies.` : `${pct(v.mdrPct)} of the transaction amount.`, breakdown: rows };
    }
    case 'variable_plus_fixed': {
      const p = r((a * (v.mdrPct ?? 0)) / 100);
      const fee = r(p + (v.fixedFee ?? 0));
      return { fee, currency: cur, explanation: `${pct(v.mdrPct)} of the amount plus a fixed fee.`, breakdown: [['Transaction Amount', m(a)], ['MDR Rate', pct(v.mdrPct)], ['Percentage Fee', m(p)], ['Fixed Fee', m(v.fixedFee ?? 0)], ['Total Fee', m(fee)]] };
    }
    case 'fixed_fee': {
      if (v.usd) {
        // USD rules: the day's closing rate (previous close; Fri for Sat–Mon), rounded half up to the minor unit.
        const lookup = input.usdRate ?? null;
        const rate = lookup?.rate ?? v.usd.usdExchangeRate;
        const fee = r(v.usd.fixedFeeUsd * rate);
        const rateDate = lookup?.rateDate ?? v.usd.rateDate ?? null;
        const rateText = `${num(rate)} ${cur}/USD${rateDate ? ` (close of ${fmtDay(rateDate)})` : ''}`;
        const rows: [string, string][] = [['Fixed Fee (USD)', `USD ${num(v.usd.fixedFeeUsd)}`], ['Exchange Rate', rateText], ['Rate Source', lookup?.source ?? v.usd.rateSource ?? RATE_SOURCE]];
        if (lookup?.fallback) rows.push(['Fallback', `No close for ${fmtDay(lookup.expectedDate)}; latest available used. FinOps alerted.`]);
        rows.push(['Transaction Amount', m(a)], ['Fee', m(fee)]);
        return {
          fee,
          currency: cur,
          explanation: `USD ${num(v.usd.fixedFeeUsd)} at ${rateText}.`,
          breakdown: rows,
          usd: { fixedFeeUsd: v.usd.fixedFeeUsd, rate, rateDate, source: lookup?.source ?? v.usd.rateSource ?? RATE_SOURCE, fallback: !!lookup?.fallback, localFee: fee },
        };
      }
      const fee = r(v.fixedFee ?? 0);
      return { fee, currency: cur, explanation: 'A fixed fee per transaction.', breakdown: [['Fixed Fee', m(v.fixedFee ?? 0)], ['Transaction Amount', m(a)], ['Fee', m(fee)]] };
    }
    case 'higher_of': {
      const p = r((a * (v.mdrPct ?? 0)) / 100);
      const min = v.minimumFee ?? 0;
      const winner = p >= min ? 'percentage' : 'minimum';
      const fee = r(Math.max(p, min));
      return { fee, currency: cur, explanation: `The higher of ${pct(v.mdrPct)} or the minimum fee.`, breakdown: [['Transaction Amount', m(a)], ['MDR Rate', pct(v.mdrPct)], ['Percentage Fee', m(p)], ['Minimum Fee', m(min)], ['Winner', winner]] };
    }
    case 'volume_based': {
      const vol = input.periodVolume ?? 0;
      const tier = (v.tiers ?? []).find((t) => t.minVolume <= vol && (t.maxVolume === null || vol < t.maxVolume));
      if (!tier) return { fee: 0, currency: cur, explanation: 'No matching tier found for the given volume.', breakdown: [['Monthly Volume', m(vol)], ['Fee', m(0)]], warning: 'No matching tier found for the given volume.' };
      const p = r((a * tier.mdrPct) / 100);
      const fee = r(p + tier.fixedFee);
      const rows: [string, string][] = [['Monthly Volume', m(vol)], ['Applicable Tier', `${num(tier.minVolume)} – ${tier.maxVolume === null ? 'No limit' : num(tier.maxVolume)}`], ['Tier MDR', pct(tier.mdrPct)], ['Transaction Amount', m(a)], ['Percentage Fee', m(p)]];
      if (tier.fixedFee > 0) rows.push(['Fixed Fee', m(tier.fixedFee)]);
      rows.push(['Total Fee', m(fee)]);
      return { fee, currency: cur, explanation: `Month-to-date volume falls in the ${num(tier.minVolume)} – ${tier.maxVolume === null ? 'No limit' : num(tier.maxVolume)} tier.`, breakdown: rows };
    }
    case 'historical_volume': {
      // Retired technique: only reachable for old versions shown in history.
      const h = v.historical!;
      const prev = input.previousPeriodVolume;
      const met = prev === null || prev === undefined ? false : h.thresholdDirection === '>=' ? prev >= h.volumeThreshold : prev < h.volumeThreshold;
      const applied = met ? h.resultingMdr : h.defaultMdr;
      const fee = r((a * applied) / 100);
      return {
        fee,
        currency: cur,
        explanation: prev === null || prev === undefined ? 'No previous-period data, so the default MDR applies.' : met ? 'The threshold was met, so the resulting MDR applies.' : 'The threshold was not met, so the default MDR applies.',
        breakdown: [
          ['Previous Period Volume', prev === null || prev === undefined ? 'No data' : m(prev)],
          ['Threshold', `${h.thresholdDirection} ${m(h.volumeThreshold)}`],
          ['Threshold Met', met ? 'Yes' : 'No'],
          ['Applied MDR', pct(applied)],
          ['Transaction Amount', m(a)],
          ['Fee', m(fee)],
        ],
      };
    }
  }
}

// ------------------------------------------------------------------ products and modes

export interface ProductSetting {
  methodCode: string;
  flow: ProductFlow;
  enabled: boolean;
}

export interface ProductConfig {
  applicationId: string;
  products: ProductSetting[];
  /** Settlement cycle per Pay-in product. */
  settlement: Record<string, SettlementCycle>;
  /** Increases on every save; saves must quote the revision they were based on. */
  revision: number;
  savedAt: number | null;
  savedBy: string | null;
  /** Payment-method deactivations after onboarding (whole MID or one sub-merchant), newest last. */
  deactivations?: Deactivation[];
}

/**
 * Stopping a live payment method after onboarding. Scope: the whole MID (the Master Merchant and
 * every sub-merchant) or one sub-merchant. Immediate stops it now; scheduled stops it from the
 * start of `effectiveDate`. Ops does it with an MFA code; FinOps is alerted (no approval).
 */
export interface Deactivation {
  id: string;
  methodCode: string;
  flow: ProductFlow;
  /** Null = whole MID. */
  subMerchantId: string | null;
  /** First day the method no longer works. Today for an immediate deactivation. */
  effectiveDate: string;
  immediate: boolean;
  reason: string;
  /** scheduled → done on the effective date; scheduled → cancelled; done → reactivated (sub-merchant only). */
  status: 'scheduled' | 'done' | 'cancelled' | 'reactivated';
  createdBy: string;
  createdById: string;
  createdAt: number;
  doneAt: number | null;
  cancelledBy: string | null;
  cancelledAt: number | null;
  reactivatedBy: string | null;
  reactivatedAt: number | null;
  /** End dates this deactivation shortened, so cancelling it can put them back. */
  shortened: { versionId: string; previousEndDate: string | null }[];
  /** Versions this deactivation cancelled (scheduled or pending ones). */
  cancelledVersions: string[];
}

export const DEACTIVATION_STATUS_LABEL: Record<Deactivation['status'], string> = { scheduled: 'Scheduled', done: 'Deactivated', cancelled: 'Cancelled', reactivated: 'Reactivated' };

/** The deactivation that applies to a method for a sub-merchant (or the MID when null) on `day`, if any. */
export function deactivationFor(config: Pick<ProductConfig, 'deactivations'>, methodCode: string, flow: ProductFlow, subMerchantId: string | null, day: string): Deactivation | null {
  return (config.deactivations ?? []).find((d) => d.methodCode === methodCode && d.flow === flow && d.status === 'done' && d.effectiveDate <= day && (d.subMerchantId === null || d.subMerchantId === subMerchantId)) ?? null;
}

/** A scheduled (not yet effective) deactivation for the exact scope. */
export function scheduledDeactivation(config: Pick<ProductConfig, 'deactivations'>, methodCode: string, flow: ProductFlow, subMerchantId: string | null): Deactivation | null {
  return (config.deactivations ?? []).find((d) => d.methodCode === methodCode && d.flow === flow && d.status === 'scheduled' && d.subMerchantId === subMerchantId) ?? null;
}

/**
 * §2.2, derived on every request: onboarding = Product & Payment Config stage and not suspended;
 * change = onboarding confirmed and not suspended; read only otherwise.
 */
export type PricingMode = 'onboarding' | 'change' | 'read_only';

/** Stage of the application for Product & Payment Config screens: before setup, during onboarding, or after it's confirmed. */
export type ProductPhase = 'proposal' | 'onboarding' | 'post_handoff';

export function productPhase(status: ApplicationStatus): ProductPhase {
  if (status === 'cs_configuration') return 'onboarding';
  if (CONFIRMED_STATUSES.includes(status)) return 'post_handoff';
  return 'proposal';
}

export const CONFIRMED_STATUSES: ApplicationStatus[] = ['keys_generated', 'integration', 'go_live_verification', 'operational'];

export function pricingMode(status: ApplicationStatus, suspended: boolean): PricingMode {
  if (suspended) return 'read_only';
  if (status === 'cs_configuration') return 'onboarding';
  if (CONFIRMED_STATUSES.includes(status)) return 'change';
  return 'read_only';
}

export interface ProductGap {
  issue: 'no_products' | 'pricing' | 'settlement';
  /** Products concerned (empty for no_products). */
  methodCodes: string[];
  message: string;
}

/** §8.8: what still stops "Confirm onboarding", with the document's messages. */
export function productGaps(config: ProductConfig, versions: PricingVersion[], methods: ProductMethod[], today: string, charges: SecondaryCharge[] = []): ProductGap[] {
  const enabled = config.products.filter((p) => p.enabled);
  if (!enabled.length) return [{ issue: 'no_products', methodCodes: [], message: 'Switch on at least one product before confirming.' }];
  const name = (c: string) => methods.find((m) => m.code === c)?.name ?? c;
  // Priced: primary pricing, or an approved promotion or subscription fee, in effect at merchant level.
  const priced = (p: ProductSetting) => !!pricingInEffect(versions, p.methodCode, today, p.flow) || !!chargeInEffect(charges, 'promotion', p.methodCode, p.flow, today, null) || !!chargeInEffect(charges, 'subscription', p.methodCode, p.flow, today, null);
  const unpriced = enabled.filter((p) => !priced(p)).map((p) => p.methodCode);
  const noCycle = enabled.filter((p) => p.flow === 'payin' && !config.settlement[p.methodCode]).map((p) => p.methodCode);
  const gaps: ProductGap[] = [];
  if (unpriced.length) gaps.push({ issue: 'pricing', methodCodes: unpriced, message: `Set pricing for every product before confirming: ${unpriced.map(name).join(', ')}.` });
  if (noCycle.length) gaps.push({ issue: 'settlement', methodCodes: noCycle, message: `Set a settlement cycle for every Pay-in product before confirming: ${noCycle.map(name).join(', ')}.` });
  return gaps;
}

/** Stage 4 badge: products not priced + Pay-in products without a cycle, or 1 if no products are on. */
export const gapCount = (gaps: ProductGap[]) => gaps.reduce((n, g) => n + (g.issue === 'no_products' ? 1 : g.methodCodes.length), 0);

// ------------------------------------------------------------------ API shapes

export interface PricingAuditEvent {
  id: string;
  at: number;
  user: string;
  /** "Ops", "CS", "Finance". */
  role: string;
  applicationId: string;
  merchantId: string;
  merchantName: string;
  country: string;
  methodCode: string;
  methodName: string;
  /** Sub-merchant name; null = merchant level. */
  subMerchantName?: string | null;
  flow: ProductFlow;
  versionId: string;
  version: number;
  previous: string;
  next: string;
  effective: string;
  status: PricingStatus;
  reason: string | null;
  /** What happened (older entries get it worked out when the log is read). */
  action?: AuditAction;
  /** Primary pricing or a secondary charge. Older entries are primary. */
  item?: 'primary' | ChargeKind;
}

export type AuditAction = 'set' | 'submitted' | 'approved' | 'rejected' | 'cancelled' | 'period_changed' | 'turned_off' | 'retired';
export const AUDIT_ACTION_LABEL: Record<AuditAction, string> = {
  set: 'Set during onboarding',
  submitted: 'Submitted for approval',
  approved: 'Approved',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
  period_changed: 'Effective period changed',
  turned_off: 'Turned off',
  retired: 'Ended by data upgrade',
};
export const AUDIT_ITEM_LABEL: Record<'primary' | ChargeKind, string> = { primary: 'Primary pricing', subscription: 'Subscription fee', promotion: 'Promotional pricing' };

/** The action of an entry written before actions were recorded. */
export function auditActionOf(e: Pick<PricingAuditEvent, 'action' | 'previous' | 'next' | 'status' | 'role'>): AuditAction {
  if (e.action) return e.action;
  if (e.next === 'Cancelled') return 'cancelled';
  if (e.next === 'Rejected') return 'rejected';
  if (e.previous === 'Pending Approval') return 'approved';
  if (e.status === 'pending_approval') return 'submitted';
  if (/deactivat/i.test(e.next)) return 'period_changed';
  return 'set';
}

export interface ProductPricingView {
  applicationId: string;
  merchantId: string;
  merchantName: string;
  /** Live MID, once issued at go-live. */
  mid: string | null;
  country: string;
  countryName: string;
  currency: string;
  status: ApplicationStatus;
  mode: PricingMode;
  suspended: boolean;
  /** §8.1 stage notice for the mode and acting team. */
  notice: string;
  /** True until products are saved for the first time. */
  inferred: boolean;
  methods: ProductMethod[];
  config: ProductConfig;
  versions: PricingVersion[];
  /** Subscription fees and promotions (all versions). */
  charges: SecondaryCharge[];
  /** Sub-merchants of the merchant in this corridor (not rejected), for sub-merchant pricing. */
  subMerchants: { id: string; name: string }[];
  gaps: ProductGap[];
  gapCount: number;
  /** deactivate: Ops after onboarding (not while suspended). */
  can: { editProducts: boolean; editPricing: boolean; decidePricing: boolean; deactivate: boolean };
  /** Why the acting team can't change products / pricing, if it can't. */
  productsMessage: string | null;
  pricingMessage: string | null;
  /** USD/local rate today's transactions use (simulated daily close) – shown as the indicative rate. */
  usdRate: number;
  /** Where that rate came from: its closing date, and whether it fell back to an earlier close. */
  usdRateInfo: RateLookup | null;
  /** Calendar date the statuses were worked out for. */
  today: string;
  now: number;
}

export interface SaveProductsRequest {
  products: { methodCode: string; enabled: boolean }[];
  settlement: Record<string, string>;
  revision: number;
  /** The user confirmed that switching products off cancels their pricing. */
  confirmCancelPricing?: boolean;
  /** Authenticator code, when settlement changes (unless one was entered in the last 5 minutes). */
  code?: string;
}

export interface DeactivateRequest {
  methodCode: string;
  flow: ProductFlow;
  /** Null = whole MID (Master Merchant and every sub-merchant). */
  subMerchantId: string | null;
  when: 'immediate' | 'scheduled';
  /** Scheduled only: first day the method stops (tomorrow at the earliest). */
  effectiveDate?: string;
  reason: string;
  /** Authenticator code, unless a code was entered in the last 5 minutes. */
  code?: string;
}

export interface SetPricingRequest {
  draft: PricingDraft;
  /** Authenticator code, for a USD fixed fee (unless one was entered in the last 5 minutes). */
  code?: string;
  /** Editing: the active or scheduled version this replaces (technique and scope stay the same). */
  editOf?: string | null;
}

export interface SetChargeRequest {
  draft: ChargeDraft;
  /** Editing or turning off: the active or scheduled charge this replaces. */
  editOf?: string | null;
}

export interface PricingDecisionRequest {
  decision: 'approve' | 'reject';
  reason?: string;
  /** Current code from the approver's authenticator (re-authentication). */
  code: string;
}

/** An item in the FinOps Pricing Approvals queue (§8.7). */
export interface PricingApprovalItem {
  version: PricingVersion;
  applicationId: string;
  merchantId: string;
  merchantName: string;
  mid: string | null;
  country: string;
  countryName: string;
  methodName: string;
  subMerchantName: string | null;
  /** Summary of the pricing in effect now (null: none). */
  current: string | null;
  proposed: string;
  /** True when the signed-in user submitted it (they can't approve it). */
  ownSubmission: boolean;
}

/** A subscription fee or promotion change in the FinOps queue. */
export interface ChargeApprovalItem {
  charge: SecondaryCharge;
  applicationId: string;
  merchantId: string;
  merchantName: string;
  mid: string | null;
  country: string;
  countryName: string;
  methodName: string;
  subMerchantName: string | null;
  /** The charge of the same kind in effect now (null: none). */
  current: string | null;
  proposed: string;
  ownSubmission: boolean;
}

/** §7.8: every pricing change submitted by Ops (all statuses, for the filter chips). */
export interface PricingApprovalsView {
  items: PricingApprovalItem[];
  /** Subscription fee and promotion changes. */
  charges: ChargeApprovalItem[];
  canDecide: boolean;
}

/** Sort order of the approvals list (§7.8). */
export const APPROVAL_STATUS_ORDER: PricingStatus[] = ['pending_approval', 'active', 'scheduled', 'cancelled', 'rejected', 'expired'];

// ------------------------------------------------------------------ Merchant Pricing (§7)

export const CORRIDORS = ['MY', 'ID', 'VN'] as const;

/** One row of the Merchant Pricing list (§7.1): a merchant's MID in the corridor. */
export interface MerchantPricingRow {
  applicationId: string;
  merchantId: string;
  merchantName: string;
  /** A further merchant account in the country (null: the main account). */
  accountName?: string | null;
  /** Master MID; null until issued at go-live. */
  mid: string | null;
  country: string;
  subMerchantCount: number;
  /** The merchant's status in the app: onboarding, active, no_active_applications, or suspended. */
  status: 'onboarding' | 'active' | 'no_active_applications' | 'suspended';
  updatedAt: number;
  activeRules: number;
  totalRules: number;
  /** MDR range of active rules, e.g. "0.7%–2.2%"; null when none uses an MDR. */
  mdr: string | null;
  flows: ProductFlow[];
  pendingCount: number;
}

export interface MerchantPricingList {
  rows: MerchantPricingRow[];
  activeRules: number;
  pendingApprovals: number;
  canConfigure: boolean;
}

/** One row of the Sub-Merchant View (§7.3): resolved pricing for a sub-merchant and payment method. */
export interface SubMerchantPricingRow {
  applicationId: string;
  merchantId: string;
  merchantName: string;
  mid: string | null;
  subMerchantId: string;
  subMerchantName: string;
  methodCode: string | null;
  methodName: string | null;
  flow?: ProductFlow | null;
  /** Where the pricing comes from; null = no pricing. */
  level: 'sub_merchant' | 'merchant' | null;
  /** The method is deactivated for this sub-merchant (or the whole MID): no pricing applies. */
  deactivated?: { effectiveDate: string; scope: 'mid' | 'sub_merchant' } | null;
  /** A deactivation scheduled for this sub-merchant (or the whole MID). */
  stopsOn?: string | null;
  technique: string | null;
  pricing: string | null;
  currency: string | null;
  startDate: string | null;
  endDate: string | null;
  status: PricingStatus | null;
}

/** One row of MDR History (§7.11). */
export interface MdrHistoryRow {
  version: PricingVersion;
  /** The configuration in effect today. */
  current: boolean;
  /** Secondary charges in effect during this version's period. */
  secondary: string | null;
  applicationId: string;
  merchantId: string;
  merchantName: string;
  subMerchantName: string | null;
  methodName: string;
}

/** "MDR: 1.5% + Fixed: 0.5", "Resulting: 1% | Default: 2% | Prev Month GMV >= 10,000,000"… (§7.11 Pricing Details). */
export function pricingDetails(v: PricingVersion): string {
  switch (v.technique) {
    case null:
      return 'No primary pricing';
    case 'fixed_fee':
      return v.usd ? `Fixed: USD ${num(v.usd.fixedFeeUsd)} (Rate ${num(v.usd.usdExchangeRate)} → ${v.usd.localEquivalentCurrency} ${num(v.usd.localEquivalent)})` : `Fixed: ${v.currency} ${num(v.fixedFee ?? 0)}`;
    case 'historical_volume': {
      const h = v.historical!;
      return `Resulting: ${pct(h.resultingMdr)} | Default: ${pct(h.defaultMdr)} | ${REFERENCE_PERIOD_SHORT[h.referencePeriod]} ${METRIC_SHORT[h.evaluationMetric]} ${h.thresholdDirection} ${num(h.volumeThreshold)}`;
    }
    case 'volume_based':
      return (v.tiers ?? []).map((t) => `${num(t.minVolume)}-${t.maxVolume === null ? '∞' : num(t.maxVolume)}: ${pct(t.mdrPct)}`).join(' | ');
    case 'higher_of':
      return `Percentage: ${pct(v.mdrPct)} + Min: ${v.currency} ${num(v.minimumFee ?? 0)}`;
    case 'variable_plus_fixed':
      return `MDR: ${pct(v.mdrPct)} + Fixed: ${v.currency} ${num(v.fixedFee ?? 0)}`;
    default:
      return `MDR: ${pct(v.mdrPct)}${v.minimumFee ? ` · Min: ${v.currency} ${num(v.minimumFee)}` : ''}`;
  }
}
