/**
 * Agent Fees (Pricing Engine PRD v1.0, Epic 3). The commission an agent earns on transactions of the
 * merchants it brought to Mobi. Configured per agent × merchant × corridor × flow × payment method,
 * submitted by Customer Support and approved by FinOps. Applies to every sub-merchant of the merchant.
 *
 * Agents and their merchants are sample data: agent onboarding and merchant assignment are out of scope.
 */
import { DraftIssue, money, PricingStatus, roundFee } from '../merchants/products';

export type AgentFlow = 'payin' | 'payout';
export type AgentPricingMethod = 'mdr_based' | 'txn_value';
export const AGENT_METHOD_LABEL: Record<AgentPricingMethod, string> = { mdr_based: 'Merchant MDR Based', txn_value: 'Transaction Value Based' };

/** A percentage rate plus a fixed fee, both in the corridor's currency. */
export interface RateFee {
  ratePct: number | null;
  fixedFee: number | null;
}

/** What Customer Support enters for one payment method. */
export interface AgentFeeDraft {
  methodCode: string;
  method: AgentPricingMethod;
  /** Merchant MDR Based: the agent's share of the merchant MDR amount, in %. */
  commissionPct: number | null;
  /** Transaction Value Based: Agent Pricing to Mobi (required; the only input used to calculate). */
  agentToMobi: RateFee | null;
  /** Transaction Value Based, record-keeping only: never used to calculate. */
  agentToMerchant: RateFee | null;
  mobiToAgent: RateFee | null;
}

/** One approved-or-not version for one agent × merchant × corridor × flow × method. */
export interface AgentFeeVersion extends AgentFeeDraft {
  id: string;
  /** Submissions group one or more methods; FinOps decides the whole request. */
  requestId: string;
  agentId: string;
  gmid: string;
  /** The merchant's account in the corridor (business corridor = country). */
  applicationId: string;
  country: string;
  currency: string;
  flow: AgentFlow;
  /** Always null / empty: kept so the shared period rules apply unchanged. */
  subMerchantId: null;
  vaBanks: string[];
  startDate: string;
  endDate: string | null;
  version: number;
  status: PricingStatus;
  editOf: string | null;
  createdBy: string;
  createdById: string;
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

export type AgentRequestStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

/** A submission: one merchant, corridor and flow, one or more payment methods. */
export interface AgentFeeRequest {
  id: string;
  agentId: string;
  agentName: string;
  gmid: string;
  merchantName: string;
  applicationId: string;
  country: string;
  countryName: string;
  currency: string;
  flow: AgentFlow;
  startDate: string;
  endDate: string | null;
  status: AgentRequestStatus;
  items: { version: AgentFeeVersion; methodName: string; previous: string }[];
  createdBy: string;
  createdById: string;
  createdAt: number;
  decidedBy: string | null;
  decidedAt: number | null;
  reason: string | null;
}

export interface Agent {
  id: string;
  name: string;
  /** Registered country of the agent (display only). */
  country: string;
  contact: string;
  /** GMIDs the agent brought to Mobi (sample assignment). */
  merchants: string[];
  sample: true;
}

/** One payment method of a merchant account, with its agent fee state. */
export interface AgentMethodState {
  methodCode: string;
  methodName: string;
  flow: AgentFlow;
  current: AgentFeeVersion | null;
  scheduled: AgentFeeVersion | null;
  pending: AgentFeeVersion | null;
}

/** A merchant account (merchant × corridor) under an agent. */
export interface AgentMerchantRow {
  gmid: string;
  merchantName: string;
  applicationId: string;
  country: string;
  countryName: string;
  currency: string;
  mid: string;
  subMerchants: number;
  methods: AgentMethodState[];
  /** Enabled methods with no approved, scheduled or pending agent fee. */
  missing: string[];
}

export interface AgentListRow {
  id: string;
  name: string;
  country: string;
  contact: string;
  merchants: number;
  accounts: number;
  configured: number;
  methods: number;
  pending: number;
}

export interface AgentListResponse {
  agents: AgentListRow[];
  pending: number;
  can: { edit: boolean; decide: boolean };
  today: string;
  sampleData: true;
}

export interface AgentDetailResponse {
  agent: Agent;
  merchants: AgentMerchantRow[];
  requests: AgentFeeRequest[];
  can: { edit: boolean; decide: boolean };
  today: string;
  sampleData: true;
}

export type AgentAuditAction = 'submitted' | 'approved' | 'rejected' | 'withdrawn';
export const AGENT_AUDIT_ACTION_LABEL: Record<AgentAuditAction, string> = { submitted: 'Submitted for approval', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' };

/** Append-only: never edited or deleted. */
export interface AgentAuditEvent {
  id: string;
  at: number;
  user: string;
  role: string;
  action: AgentAuditAction;
  agentId: string;
  agentName: string;
  gmid: string;
  merchantName: string;
  country: string;
  flow: AgentFlow;
  methodCode: string;
  methodName: string;
  version: number;
  versionId: string;
  requestId: string;
  previous: string;
  next: string;
  status: PricingStatus;
  reason: string | null;
}

/** One approved configuration that took effect (Agent Fees History). */
export interface AgentHistoryRow {
  id: string;
  agentId: string;
  agentName: string;
  gmid: string;
  merchantName: string;
  country: string;
  countryName: string;
  flow: AgentFlow;
  methodCode: string;
  methodName: string;
  version: number;
  method: AgentPricingMethod;
  summary: string;
  currency: string;
  startDate: string;
  endDate: string | null;
  current: boolean;
  status: PricingStatus;
  requestId: string;
  approvedBy: string | null;
  approvedAt: number | null;
}

/** What one transaction earned its agent (internal only). */
export interface TxnAgentFee {
  agentId: string;
  agentName: string;
  versionId: string;
  version: number;
  requestId: string;
  method: AgentPricingMethod;
  /** Merchant MDR: rate (%) and fixed fee of the pricing used, and the MDR amount. */
  mdrPct: number | null;
  mdrFixedFee: number | null;
  mdrAmount: number | null;
  /** The agent's own rate: commission % (MDR based) or Agent Pricing to Mobi (Transaction Value Based). */
  agentRate: string;
  fee: number;
}

/** One row of the Merchant-wise Agent Fees Settlement Report. */
export interface AgentReportRow {
  transactionId: string;
  invoiceId: string;
  createdAt: number;
  merchantName: string;
  gmid: string;
  mid: string;
  subMerchantName: string | null;
  country: string;
  flow: AgentFlow;
  methodName: string;
  status: string;
  currency: string;
  amount: number;
  mdrFee: number | null;
  agentName: string | null;
  agentFee: TxnAgentFee | null;
}

export interface AgentReport {
  rows: AgentReportRow[];
  totals: { currency: string; count: number; withFee: number; fees: number }[];
  truncated: boolean;
}

// ------------------------------------------------------------------ rules

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const fmt = (n: number) => new Intl.NumberFormat('en-GB', { maximumFractionDigits: 4 }).format(n);

export function rateFeeText(r: RateFee | null, currency: string): string {
  if (!r) return '—';
  const parts = [isNum(r.ratePct) && r.ratePct > 0 ? `${fmt(r.ratePct)}%` : null, isNum(r.fixedFee) && r.fixedFee > 0 ? money(r.fixedFee, currency) : null].filter(Boolean);
  return parts.length ? parts.join(' + ') : '0';
}

/** "15% of merchant MDR" or "1% + MYR 2.00 of transaction value". */
export function agentFeeSummary(v: Pick<AgentFeeDraft, 'method' | 'commissionPct' | 'agentToMobi'>, currency: string): string {
  if (v.method === 'mdr_based') return `${isNum(v.commissionPct) ? fmt(v.commissionPct) : '—'}% of merchant MDR`;
  return `${rateFeeText(v.agentToMobi, currency)} of transaction value`;
}

function checkRateFee(r: RateFee | null, label: string, required: boolean, out: DraftIssue[], field: string) {
  if (!r || (!isNum(r.ratePct) && !isNum(r.fixedFee))) {
    if (required) out.push({ field, message: `${label}: enter a percentage rate, a fixed fee or both` });
    return;
  }
  if ((r.ratePct !== null && !isNum(r.ratePct)) || (r.fixedFee !== null && !isNum(r.fixedFee))) out.push({ field, message: `${label}: enter numbers only` });
  if (isNum(r.ratePct) && (r.ratePct < 0 || r.ratePct > 100)) out.push({ field, message: `${label}: the percentage rate must be between 0 and 100` });
  if (isNum(r.fixedFee) && r.fixedFee < 0) out.push({ field, message: `${label}: the fixed fee can't be negative` });
  if (required && (r.ratePct ?? 0) <= 0 && (r.fixedFee ?? 0) <= 0) out.push({ field, message: `${label}: the rate or the fixed fee must be above 0` });
}

/** Mandatory inputs per pricing method (US-03, US-04). Optional record-keeping values are only checked for sense. */
export function validateAgentFee(d: AgentFeeDraft, methodName = d.methodCode): DraftIssue[] {
  const out: DraftIssue[] = [];
  const field = `methods.${d.methodCode}`;
  if (d.method !== 'mdr_based' && d.method !== 'txn_value') out.push({ field, message: `${methodName}: choose a pricing method` });
  else if (d.method === 'mdr_based') {
    if (!isNum(d.commissionPct)) out.push({ field, message: `${methodName}: enter the agent commission (%)` });
    else if (d.commissionPct <= 0 || d.commissionPct > 100) out.push({ field, message: `${methodName}: the agent commission must be above 0% and at most 100%` });
  } else {
    checkRateFee(d.agentToMobi, `${methodName} · Agent Pricing to Mobi`, true, out, field);
    checkRateFee(d.agentToMerchant, `${methodName} · Agent-to-Merchant Pricing`, false, out, field);
    checkRateFee(d.mobiToAgent, `${methodName} · Mobi-to-Agent Pricing`, false, out, field);
  }
  return out;
}

/**
 * The agent fee for one transaction (FR-02, FR-03). MDR based: merchant MDR amount × commission %.
 * Transaction Value Based: amount × Agent Pricing to Mobi % + its fixed fee. Optional values are ignored.
 * Returns null when MDR based and the merchant MDR isn't known.
 */
export function calculateAgentFee(v: Pick<AgentFeeDraft, 'method' | 'commissionPct' | 'agentToMobi'>, currency: string, amount: number, mdrAmount: number | null): number | null {
  if (v.method === 'mdr_based') {
    if (mdrAmount === null || !isNum(v.commissionPct)) return null;
    return roundFee((mdrAmount * v.commissionPct) / 100, currency);
  }
  const r = v.agentToMobi;
  if (!r) return null;
  return roundFee((amount * (r.ratePct ?? 0)) / 100 + (r.fixedFee ?? 0), currency);
}

/** Pay-in: Successful only. Payout: Successful, or still Pending / Processing (FR-04). */
export function agentFeeEligible(flow: AgentFlow, status: string): boolean {
  if (flow === 'payin') return status === 'successful';
  return status === 'successful' || status === 'pending' || status === 'processing';
}
