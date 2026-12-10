import { ChecklistItem, RegionalMidView, StaffRole } from './merchant-models';

// Sub-merchants: lightweight child records under a parent merchant (same GMID). They don't repeat
// the parent's registration or integration: no documents, directors, bank details, MCC or keys of
// their own. Each one has exactly one parent, can be a separate legal entity (legal name and
// registration number) or trade under the parent, gets a lightweight Risk review, and goes live
// in one country (CS) with its own live MID once the parent is live there and neither is
// suspended. Products, pricing and settlement are the parent's for that country.

export type SubMerchantStatus = 'draft' | 'pending_risk_review' | 'approved' | 'rejected' | 'live';

export const SUB_MERCHANT_STATUS_LABEL: Record<SubMerchantStatus, string> = {
  draft: 'Draft',
  pending_risk_review: 'Pending Risk review',
  approved: 'Approved by Risk',
  rejected: 'Rejected',
  live: 'Live',
};

/** Checks CS completes before a sub-merchant goes live (the parent's integration is reused). */
export const SUB_MERCHANT_CHECKS: { key: string; label: string }[] = [
  { key: 'live_transaction', label: 'Live low-value test transaction succeeded' },
  { key: 'merchant_signoff', label: 'Merchant go-live sign-off received' },
];

/** A document attached to a separate-legal-entity registration (prototype: file name and size only; the file itself is not stored). */
export interface SubMerchantDocument {
  kind: 'incorporation' | 'other';
  name: string;
  size: number;
}

/** What the merchant sees in the Merchant Portal. */
export type SubMerchantPortalStatus = 'submitted' | 'under_review' | 'approved' | 'rejected' | 'live';
export const PORTAL_STATUS_LABEL: Record<SubMerchantPortalStatus, string> = {
  submitted: 'Submitted',
  under_review: 'Under review',
  approved: 'Approved',
  rejected: 'Rejected',
  live: 'Live',
};

export interface SubMerchantEvent {
  at: number;
  action: string;
  by: string;
  role: StaffRole | 'system' | 'merchant';
  comment: string | null;
}

export interface SubMerchantView {
  id: string;
  displayName: string;
  /** Set only on sub-merchants registered before the current form; null: trades under the parent. */
  legalEntity: { legalName: string; registrationNumber: string } | null;
  /** Null on sub-merchants registered before these fields were collected. */
  email: string | null;
  website: string | null;
  tradingLicenseUrl: string | null;
  /** Country of jurisdiction: one where the parent has applied; it goes live there. */
  country: string;
  status: SubMerchantStatus;
  createdVia: 'ops' | 'parent';
  createdBy: string;
  createdAt: number;
  lifecycleStatus: 'active' | 'suspended' | 'terminated' | 'closed';
  lifecycleReason: string | null;
  goLiveChecks: ChecklistItem[];
  history: SubMerchantEvent[];
  mid: RegionalMidView | null;
  /** Why it can't go live right now (approved sub-merchants only), or null. */
  goLiveBlocker: string | null;
  /** The parent's application in this country, whose products, pricing and settlement apply. */
  parentApplicationId: string | null;
  /** The parent's account it trades under (when the parent has several in the country). */
  accountName: string | null;
  inherited: { products: { name: string; pricing: string | null; settlement: string | null }[] };
  /** Merchant Portal registrations (absent on ones added by Customer Support before these fields). */
  description: string | null;
  jurisdiction: string | null;
  /** Method codes the sub-merchant uses (the parent's methods only); null: all of the parent's. */
  methods: string[] | null;
  documents: SubMerchantDocument[];
  submittedRole: 'cs' | 'merchant' | null;
  reviewStartedAt: number | null;
  decisionComment: string | null;
  resubmissions: number;
  portalStatus: SubMerchantPortalStatus | null;
}

/** Merchant Portal: register a sub-merchant (sent straight to Risk). */
export interface PortalSubMerchantRequest {
  structure: 'trades_under_parent' | 'separate_entity';
  displayName: string;
  email: string;
  website: string;
  description: string;
  /** Country of jurisdiction (any country). */
  jurisdiction: string;
  /** Operating country: one where the parent is live (sets the MID and currency). */
  country: string;
  /** The parent's account in that country (when it has several). */
  accountId?: string;
  methods: string[];
  legalName?: string;
  registrationNumber?: string;
  documents?: SubMerchantDocument[];
}

export interface PortalSubMerchantOptions {
  /** Operating countries: where the parent is live, with the parent's pay-in methods there. */
  countries: { code: string; name: string; currency: string; applicationId: string; accountName: string; methods: { code: string; name: string }[] }[];
  /** Why the merchant can't register one right now, or null. */
  blocked: string | null;
}

export interface CreateSubMerchantRequest {
  /** Country of jurisdiction. */
  country: string;
  /** Business name. */
  displayName: string;
  email: string;
  website: string;
  tradingLicenseUrl?: string | null;
  /** The parent's account in the country (when it has several). Default: the main account. */
  applicationId?: string | null;
  /** Send straight to Risk instead of saving a draft. */
  submit?: boolean;
  route?: 'ops' | 'parent';
}
