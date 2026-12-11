import { describe, expect, it } from 'vitest';
import { agentFeeEligible, agentFeeSummary, calculateAgentFee, validateAgentFee, AgentFeeDraft } from './agent-fees';

// Agent Fees (Pricing Engine PRD Epic 3): calculation, mandatory inputs and eligible statuses.

const draft = (over: Partial<AgentFeeDraft> = {}): AgentFeeDraft => ({ methodCode: 'fpx', method: 'mdr_based', commissionPct: 15, agentToMobi: null, agentToMerchant: null, mobiToAgent: null, ...over });

describe('Agent fee rules', () => {
  it('Merchant MDR Based: MYR 1,000 at 2% MDR with 15% commission earns MYR 3.00', () => {
    const mdr = (1000 * 2) / 100;
    expect(calculateAgentFee(draft(), 'MYR', 1000, mdr)).toBe(3);
    expect(agentFeeSummary(draft(), 'MYR')).toBe('15% of merchant MDR');
  });

  it('Merchant MDR Based has no fee when the merchant MDR is unknown', () => {
    expect(calculateAgentFee(draft(), 'MYR', 1000, null)).toBeNull();
  });

  it('Transaction Value Based: 1% + MYR 2 on MYR 1,000 earns MYR 12.00; record-only values are ignored', () => {
    const d = draft({ method: 'txn_value', commissionPct: null, agentToMobi: { ratePct: 1, fixedFee: 2 }, agentToMerchant: { ratePct: 5, fixedFee: 9 }, mobiToAgent: { ratePct: 3, fixedFee: null } });
    expect(calculateAgentFee(d, 'MYR', 1000, 20)).toBe(12);
    expect(agentFeeSummary(d, 'MYR')).toBe('1% + MYR 2.00 of transaction value');
  });

  it('rounds to the currency (IDR has no minor units)', () => {
    expect(calculateAgentFee(draft({ method: 'txn_value', commissionPct: null, agentToMobi: { ratePct: 0.15, fixedFee: null } }), 'IDR', 100_333, null)).toBe(150);
  });

  it('requires the commission for MDR based and Agent Pricing to Mobi for Transaction Value Based', () => {
    expect(validateAgentFee(draft({ commissionPct: null }), 'FPX').map((i) => i.message)).toEqual(['FPX: enter the agent commission (%)']);
    expect(validateAgentFee(draft({ commissionPct: 120 }), 'FPX')[0].message).toContain('at most 100%');
    expect(validateAgentFee(draft({ method: 'txn_value', commissionPct: null }), 'FPX')[0].message).toContain('Agent Pricing to Mobi');
    expect(validateAgentFee(draft({ method: 'txn_value', agentToMobi: { ratePct: 0, fixedFee: 0 } }), 'FPX')[0].message).toContain('must be above 0');
    expect(validateAgentFee(draft({ method: 'txn_value', agentToMobi: { ratePct: 1, fixedFee: null }, agentToMerchant: { ratePct: 150, fixedFee: null } }), 'FPX')[0].message).toContain('Agent-to-Merchant');
    expect(validateAgentFee(draft({ method: 'txn_value', agentToMobi: { ratePct: 1, fixedFee: null } }), 'FPX')).toEqual([]);
  });

  it('counts successful pay-ins, and successful or pending payouts', () => {
    expect(agentFeeEligible('payin', 'successful')).toBe(true);
    expect(agentFeeEligible('payin', 'pending')).toBe(false);
    expect(agentFeeEligible('payin', 'failed')).toBe(false);
    expect(agentFeeEligible('payout', 'pending')).toBe(true);
    expect(agentFeeEligible('payout', 'processing')).toBe(true);
    expect(agentFeeEligible('payout', 'failed')).toBe(false);
  });
});
