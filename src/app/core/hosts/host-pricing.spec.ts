import { describe, expect, it } from 'vitest';
import { cashbackFor, cashbackSummary, CostVersion, HostCashback, hostFee, hostTier, validateCashback, validateHostTiers } from './host-pricing';

// Host pricing rules (PRD v1.0 Epic 2): tier boundaries, one tier basis, forward-only cashback.

const tiers = [
  { minVolume: 0, maxVolume: 1_000, mdrPct: 1, fixedFee: 0 },
  { minVolume: 1_000, maxVolume: null, mdrPct: 0.5, fixedFee: 0 },
];
const version = (over: Partial<CostVersion> = {}): CostVersion =>
  ({
    id: 'CST-1', hostId: 'H', country: 'MY', applicationId: 'H:MY', flow: 'payin', methodCode: 'fpx', subMerchantId: null, vaBanks: [], technique: 'volume_based', currency: 'MYR',
    mdrPct: null, fixedFee: null, minimumFee: null, volumePeriod: 'monthly', tiers, historical: null, startDate: '2026-01-01', endDate: null, version: 1, status: 'active', usd: null,
    tierBasis: 'percentage', enabled: true, ...over,
  }) as CostVersion;
const cashback = (over: Partial<HostCashback> = {}): HostCashback =>
  ({
    id: 'CBK-1', hostId: 'H', country: 'MY', flow: 'payin', methodCode: 'fpx', enabled: true, type: 'conditional', amount: 0.2, currency: 'MYR',
    condition: { metric: 'transaction_count', op: '>=', value: 3, evaluationPeriod: 'monthly' }, startDate: '2026-01-01', endDate: null, version: 1, status: 'active', ...over,
  }) as HostCashback;

describe('host pricing rules', () => {
  it('Volume From is exclusive and Volume To inclusive; the first tier includes 0', () => {
    expect(hostTier(tiers, 0)).toBe(tiers[0]);
    expect(hostTier(tiers, 1_000)).toBe(tiers[0]);
    expect(hostTier(tiers, 1_000.01)).toBe(tiers[1]);
  });

  it('tiers use one basis, start at 0 and end open-ended', () => {
    expect(validateHostTiers(tiers, 'percentage')).toEqual([]);
    expect(validateHostTiers(tiers, null).map((i) => i.message)).toContain('Choose whether the tiers use a percentage rate or a fixed fee');
    expect(validateHostTiers(tiers, 'fixed_fee').map((i) => i.message)).toContain('Fixed-fee tiers need a fee above 0 and no percentage rate');
    expect(validateHostTiers([{ ...tiers[0], minVolume: 5 }, tiers[1]], 'percentage').map((i) => i.message)).toContain('The first tier must start at 0');
    expect(validateHostTiers([tiers[0]], 'percentage').map((i) => i.message)).toContain('The last tier must have no upper limit');
  });

  it('charges by month-to-date volume; an ending version charges nothing', () => {
    expect(hostFee(version(), 'MYR', 100, 500, null).fee).toBe(1);
    expect(hostFee(version(), 'MYR', 100, 5_000, null).fee).toBe(0.5);
    const fixed = version({ tierBasis: 'fixed_fee', tiers: [{ minVolume: 0, maxVolume: null, mdrPct: 0, fixedFee: 0.3 }] });
    expect(hostFee(fixed, 'MYR', 100, 0, null).fee).toBe(0.3);
    expect(hostFee(version({ enabled: false }), 'MYR', 100, 0, null)).toEqual({ fee: 0, text: 'No host pricing' });
  });

  it('conditional cashback applies only after the condition is met (never retroactive)', () => {
    expect(cashbackFor(cashback(), 'MYR', { gpv: 0, count: 2 }, null)!.amount).toBe(0);
    expect(cashbackFor(cashback(), 'MYR', { gpv: 0, count: 3 }, null)!.amount).toBe(0.2);
    expect(cashbackFor(cashback({ type: 'unconditional', condition: null }), 'MYR', { gpv: 0, count: 0 }, null)!.amount).toBe(0.2);
    expect(cashbackFor(cashback({ currency: 'USD', type: 'unconditional', condition: null }), 'MYR', { gpv: 0, count: 0 }, { rate: 4.5, rateDate: '2026-01-01', expectedDate: '2026-01-01', fallback: false, source: 'x' })!.amount).toBe(0.9);
    expect(cashbackFor(cashback({ enabled: false }), 'MYR', { gpv: 0, count: 9 }, null)).toBeNull();
    expect(cashbackSummary(cashback())).toContain('once monthly');
  });

  it('validates the cashback draft', () => {
    const d = { country: 'MY', flow: 'payin' as const, methodCode: 'fpx', enabled: true, type: 'conditional' as const, amount: 0.2, currency: 'MYR', condition: null, startDate: '2026-12-12', endDate: null };
    expect(validateCashback(d, 'MYR').length).toBeGreaterThan(0);
    expect(validateCashback({ ...d, type: 'unconditional' }, 'MYR')).toEqual([]);
    expect(validateCashback({ ...d, type: 'unconditional', currency: 'EUR' }, 'MYR').length).toBeGreaterThan(0);
  });
});
