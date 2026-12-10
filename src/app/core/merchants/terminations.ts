// Merchant termination (PRD: Merchant Management, section 4.4). Shared by the Global Platform, the
// Merchant Portal and the simulated backend; the server re-checks every rule.
//
// Termination ends the relationship for good and cannot be undone. Risk or Customer Support
// submits it; a different Risk or Customer Support person approves it. On approval everything is
// applied together: payments refused, API keys switched off, webhooks stopped, portal view-only,
// waiting requests withdrawn, settlement held for 90 days and block list entries created. On day
// 90 FinOps makes the final payment (or earlier, with a reason) and the status becomes Closed.

import type { SuspensionScope } from './suspensions';

export type TerminationType = 'fraud' | 'compliance' | 'merchant_request' | 'breach' | 'commercial' | 'other';
export const TERMINATION_TYPES: TerminationType[] = ['fraud', 'compliance', 'merchant_request', 'breach', 'commercial', 'other'];
export const TERMINATION_TYPE_LABEL: Record<TerminationType, string> = {
  fraud: 'Fraud',
  compliance: 'Compliance / KYC',
  merchant_request: 'Merchant request',
  breach: 'Breach of contract',
  commercial: 'Commercial',
  other: 'Other',
};
/** Types that need a case reference. */
export const terminationNeedsCase = (t: TerminationType) => t === 'fraud' || t === 'compliance';

/** Same three levels as suspension: whole merchant, one country (its MID and sub-merchants), one sub-merchant. */
export type TerminationScope = SuspensionScope;

export const HOLD_DAYS = 90;
export const DAY_MS = 86_400_000;
export const HOLD_MS = HOLD_DAYS * DAY_MS;

export const NOTE_MIN = 10;
export const NOTE_MAX = 1000;
export const CASE_MAX = 50;

/** What the merchant sees (email and a message at the top of every portal page). Never the reason. */
export const MERCHANT_CLOSED_TITLE = 'Your Mobi account has been closed';
export const MERCHANT_CLOSED_MESSAGE = 'Payments are no longer accepted. Any remaining balance will be paid after a 90-day holding period. Contact support@mobi.xyz if you have questions.';
/** After the final payment: portal access is removed. */
export const MERCHANT_FINAL_TITLE = 'Your Mobi account is closed';
export const MERCHANT_FINAL_MESSAGE = 'Your final payment has been sent. Portal access has ended. Contact support@mobi.xyz if you have questions.';

export const TERMINATION_FAILED_MESSAGE = 'Termination could not be completed. Nothing has changed. Try again.';

export type TerminationStatus = 'pending' | 'rejected' | 'withdrawn' | 'terminated' | 'closed';
export const TERMINATION_STATUS_LABEL: Record<TerminationStatus, string> = {
  pending: 'Waiting for approval',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
  terminated: 'Terminated',
  closed: 'Closed',
};

export interface CurrencyBalance {
  currency: string;
  amount: number;
}

/** One block list entry the termination will create (number masked to its last 4 characters). */
export interface BlockPreview {
  type: BlockEntryType;
  masked: string;
}

export type BlockEntryType = 'registration' | 'bank_account' | 'person_id';
export const BLOCK_TYPE_LABEL: Record<BlockEntryType, string> = { registration: 'Company registration (SSM)', bank_account: 'Bank account', person_id: 'Director / owner ID' };

/** The impact summary shown before submitting and to the approver. */
export interface TerminationImpact {
  businesses: number;
  subMerchants: number;
  activeKeys: number;
  waitingRequests: number;
  /** Successful pay-ins not yet settled (SAMPLE data from Transactions). */
  unsettled: CurrencyBalance[];
  blockEntries: BlockPreview[];
}

/** One currency's final payment. Deductions are SIMULATED in the prototype. */
export interface FinalPaymentLine {
  currency: string;
  held: number;
  chargebacks: number;
  recalls: number;
  fees: number;
  amount: number;
}

export interface FinalPayment {
  status: 'not_due' | 'due' | 'paid' | 'no_payment';
  /** True when FinOps paid before day 90. */
  early: boolean;
  reason: string | null;
  lines: FinalPaymentLine[];
  by: string | null;
  byId: string | null;
  at: number | null;
  /** Last 4 digits of the bank account the payment was sent to. */
  bankLast4: string | null;
}

export interface Termination {
  id: string;
  gmid: string;
  scope: TerminationScope;
  country: string | null;
  subMerchantId: string | null;
  type: TerminationType;
  caseRef: string;
  note: string;
  status: TerminationStatus;
  createdBy: string;
  createdById: string;
  createdRole: string;
  createdAt: number;
  /** Impact when it was submitted (the approver sees it recalculated). */
  impact: TerminationImpact;
  decidedBy: string | null;
  decidedById: string | null;
  decidedAt: number | null;
  decisionNote: string | null;
  terminatedAt: number | null;
  holdEndsAt: number | null;
  /** SIMULATED: days moved forward with "Move to day 90" (prototype only). */
  simulatedDays: number;
  finalPayment: FinalPayment | null;
  /** Block list entries created on approval. */
  blockEntryIds: string[];
  /** Waiting requests withdrawn on approval, e.g. "CR-0012 (Bank details)". */
  withdrawn: string[];
  /** API key sets switched off on approval. */
  keysRevoked: string[];
}

/** A termination as the merchant page shows it. */
export interface TerminationView extends Termination {
  merchantName: string;
  countryName: string | null;
  subMerchantName: string | null;
  /** "Whole merchant", "Malaysia (with its sub-merchants)", "Sub-merchant Kedai Maju". */
  scopeText: string;
  /** Day of the holding period (1–90) once terminated. */
  day: number | null;
  /** The final payment is due (day 90 reached, possibly simulated). */
  due: boolean;
  /** Money held now (SAMPLE data), per currency. */
  held: CurrencyBalance[];
  /** Final payment breakdown to show FinOps (deductions SIMULATED). */
  breakdown: FinalPaymentLine[];
  /** Fresh impact summary (pending only). */
  liveImpact: TerminationImpact | null;
}

/** What a country MID or sub-merchant is under right now. */
export interface TerminationEffect {
  terminated: boolean;
  terminationId: string | null;
  via: TerminationScope | null;
  status: TerminationStatus | null;
}

/** Masks a number to its last 4 characters: "••••0123". */
export const maskLast4 = (v: string) => {
  const clean = (v ?? '').replace(/[\s-]/g, '');
  return clean.length <= 4 ? '••••' : `••••${clean.slice(-4)}`;
};

/** Simulated deductions (prototype): chargebacks 1.2%, bank recalls 0.3%, fees 0.4% of the held amount. */
export function finalLines(held: CurrencyBalance[]): FinalPaymentLine[] {
  const r = (n: number) => Math.round(n * 100) / 100;
  return held.map((h) => {
    const chargebacks = r(h.amount * 0.012);
    const recalls = r(h.amount * 0.003);
    const fees = r(h.amount * 0.004);
    return { currency: h.currency, held: r(h.amount), chargebacks, recalls, fees, amount: r(h.amount - chargebacks - recalls - fees) };
  });
}
