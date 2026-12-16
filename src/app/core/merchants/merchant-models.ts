import type { BlockListMatch } from './block-list';
import type { TerminationEffect, TerminationView } from './terminations';
import type { DocumentExtraction } from './document-prefill';
import type { BusinessHold, SuspensionEffect, SuspensionView } from './suspensions';
// API contract for Merchant Management & Onboarding (Batch 2).
// The UI depends only on these shapes; the simulated backend can be replaced by Mobi's
// real merchant services without changing the screens.

import type { MccAuditEvent, MccChangeRequest, MccRef, MerchantMcc } from './mcc';
import type { CountryOnboardingConfig } from './onboarding-config';
import type { ProductGap } from './products';
import type { ChangeRequest, ProfileEvent } from './change-requests';
import type { SubMerchantView } from './sub-merchants';

/** Prototype-only: the internal team the signed-in user is acting as. */
export type StaffRole = 'sales' | 'risk' | 'cs' | 'finops';

/**
 * Customer Support took over Sales / Operations (Dec 2026). 'sales' remains only in older records;
 * Customer Support sees what was addressed to Sales / Operations.
 */
export function seesNotification(audience: readonly string[], role: string): boolean {
  return audience.includes(role) || (role === 'cs' && audience.includes('sales'));
}

export const STAFF_ROLE_LABEL: Record<StaffRole, string> = {
  sales: 'Customer Support', // Customer Support took over Sales / Operations; older records keep 'sales'.
  risk: 'Risk',
  cs: 'Customer Support',
  /** Prototype only: approves or rejects pricing changes after onboarding, nothing else. */
  finops: 'FinOps',
};

// ------------------------------------------------------------------ Global Merchant

/** Derived from the merchant's country applications, never set by hand. */
export type GlobalMerchantStatus = 'onboarding' | 'active' | 'no_active_applications';

/** Terminated: ended for good, money held for 90 days. Closed: final payment made, portal access removed. */
export type MerchantLifecycleStatus = 'active' | 'suspended' | 'terminated' | 'closed';
export interface MerchantLifecycleEvent { at: number; action: 'suspended' | 'reactivated' | 'terminated' | 'closed'; by: string; role: StaffRole; reason: string; fromStatus: MerchantLifecycleStatus; toStatus: MerchantLifecycleStatus; merchantId?: string; /** What was suspended or reactivated, its type, case and controls (suspensions). */ detail?: string; }

export interface PrimaryContact {
  name: string;
  email: string;
  phone: string;
}

export interface GlobalMerchant {
  id: string;
  legalName: string;
  registrationCountry: string;
  registrationNumber: string;
  primaryContact: PrimaryContact;
  globalStatus: GlobalMerchantStatus;
  lifecycleStatus: MerchantLifecycleStatus;
  lifecycleReason?: string | null;
  /** How many of the merchant's live businesses are suspended: none, some (partial) or every one (all). Staff only. */
  suspensionSummary?: { live: number; suspended: number; state: 'none' | 'partial' | 'all' };
  lifecycleUpdatedAt?: number | null;
  lifecycleUpdatedBy?: string | null;
  /** Batch 1 Global Account used for portal login; created on the first country go-live. */
  linkedAccountId: string | null;
  /** Set when CS created this merchant after a possible-duplicate warning (name, email or phone). Shown to Risk. */
  duplicateOverride?: { reason: string; by: string; at: number; matches: string[] } | null;
  /** Merchant category code of the parent merchant (sub-merchants use this one). Absent: not captured. */
  mcc?: MerchantMcc | null;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  demo: boolean;
}

export interface CreateMerchantRequest {
  legalName: string;
  registrationCountry: string;
  registrationNumber: string;
  primaryContact: PrimaryContact;
  /** Set after the user has seen a possible name, email or phone match and confirmed it is a different organisation. */
  confirmNotDuplicate?: boolean;
  /** Why it is not a duplicate (at least 5 characters). Required with confirmNotDuplicate; kept for Risk. */
  duplicateReason?: string;
}

/** Most businesses (country applications that are not rejected) one Global Merchant can have in the MVP. */
/** A Risk claim lapses after this long without being released. */
export const CLAIM_LAPSE_MS = 30 * 60_000;
export const MAX_BUSINESSES_PER_MERCHANT = 20;
export const BUSINESS_NAME_MIN = 3;
export const BUSINESS_NAME_MAX = 100;

/** Names compare equal ignoring case, accents, punctuation and extra spaces ("Café  Ltd." = "cafe ltd"). */
export function normaliseBusinessName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export type UpdateMerchantRequest = Partial<CreateMerchantRequest>;

// -------------------------------------------------------------- Country Application

export type ApplicationStatus =
  | 'draft'
  | 'pending_risk_review'
  | 'returned'
  | 'rejected'
  | 'risk_approved'
  | 'cs_configuration'
  | 'keys_generated'
  | 'integration'
  | 'go_live_verification'
  | 'operational';

export const REVIEW_STATUSES: ApplicationStatus[] = ['draft', 'pending_risk_review', 'returned', 'rejected'];
export const READINESS_STATUSES: ApplicationStatus[] = [
  'risk_approved',
  'cs_configuration',
  'keys_generated',
  'integration',
  'go_live_verification',
  'operational',
];

export const APPLICATION_STATUS_LABEL: Record<ApplicationStatus, string> = {
  draft: 'Draft',
  pending_risk_review: 'Pending Risk review',
  returned: 'Returned for correction',
  rejected: 'Rejected',
  risk_approved: 'Risk approved',
  cs_configuration: 'Product & Payment Config',
  keys_generated: 'Ready to integrate',
  integration: 'Merchant integration',
  go_live_verification: 'Go-live verification',
  operational: 'Operational',
};

export const GLOBAL_STATUS_LABEL: Record<GlobalMerchantStatus, string> = {
  onboarding: 'Onboarding',
  active: 'Active',
  no_active_applications: 'No active applications',
};

export type SectionKey = 'business' | 'contact' | 'bank' | 'transaction' | 'directors' | 'documents';

/** Where a field problem is. `pricing` is used by Product & Payment Config (Stage 4), not the application form. */
export type IssueSection = SectionKey | 'pricing';

export const SECTION_LABEL: Record<SectionKey | 'review', string> = {
  business: 'Business information',
  contact: 'Contact information',
  bank: 'Bank details',
  transaction: 'Transaction settings',
  directors: 'Directors',
  documents: 'Documents',
  review: 'Preview',
};

/** Orders the Risk review queue. Default: Medium. */
export type ApprovalPriority = 'urgent' | 'high' | 'medium' | 'low';

export const APPROVAL_PRIORITY_LABEL: Record<ApprovalPriority, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };
export const APPROVAL_PRIORITIES = Object.keys(APPROVAL_PRIORITY_LABEL) as ApprovalPriority[];
/** Sort rank: Urgent first. Unknown values sort as Medium. */
export const priorityRank = (p: string | null | undefined) => ({ urgent: 0, high: 1, medium: 2, low: 3 })[p as ApprovalPriority] ?? 2;

export interface Director {
  id: string;
  name: string;
  /** Phone number including the country code, e.g. +60 12 345 6789. */
  contactNumber: string;
  nationality: string;
  /** Optional website or LinkedIn profile. */
  profileUrl: string;
  /** ID or passport number. The label depends on the country (NRIC, KTP, CCCD). */
  idNumber: string;
}

export interface DocumentRecord {
  id: string;
  type: string;
  fileName: string;
  sizeKb: number;
  uploadedAt: number;
  /** Sample record created by the prototype; no file content is stored. */
  sample: boolean;
  /** Who uploaded it (set by the server when the file first appears). Absent on older and sample records. */
  uploadedBy?: string;
  uploadedByRole?: StaffRole;
}

/** Opening or downloading a document, recorded in the application history. */
export type DocumentAccess = 'view' | 'download';

/** The merchant's business size, used for risk monitoring and limits. */
export type MerchantCategory = 'enterprise' | 'sme' | 'micro';

export const MERCHANT_CATEGORY_LABEL: Record<MerchantCategory, string> = { enterprise: 'Enterprise', sme: 'SME', micro: 'Micro' };
export const MERCHANT_CATEGORY_HINT = "The merchant's business size, used for risk monitoring and limits.";
export const MERCHANT_CATEGORIES = Object.keys(MERCHANT_CATEGORY_LABEL) as MerchantCategory[];

/** The label for a stored category, or null when it is empty or not one of the categories. */
export const merchantCategoryLabel = (c: string | null | undefined): string | null => MERCHANT_CATEGORY_LABEL[c as MerchantCategory] ?? null;

/** How the merchant connects to Mobi. */
export type ConnectionType = 'direct' | 'psp' | 'payfac' | 'marketplace' | 'platform';

export const CONNECTION_TYPE_LABEL: Record<ConnectionType, string> = {
  direct: 'Direct Merchant',
  psp: 'PSP',
  payfac: 'Payment Facilitator (aggregator)',
  marketplace: 'Marketplace',
  platform: 'Platform (SaaS)',
};
export const CONNECTION_TYPES = Object.keys(CONNECTION_TYPE_LABEL) as ConnectionType[];
export const connectionTypeLabel = (c: string | null | undefined): string | null => CONNECTION_TYPE_LABEL[c as ConnectionType] ?? null;

export const MAX_SETTLEMENT_EMAILS = 4;

export interface ApplicationData {
  business: {
    approvalPriority: ApprovalPriority;
    tradingName: string;
    /** Registered company name. Absent: the merchant's (global profile). A different name or number makes it a different company (full KYB). */
    legalName?: string;
    /** Local registration number (e.g. SSM, NIB, ERC). Taken from the profile when registered in the same country. */
    localRegistrationNumber: string;
    /** YYYY-MM-DD. */
    incorporationDate: string;
    /** Company type. Options depend on the country. */
    businessType: string;
    taxId: string;
    /** A second tax registration where the country has one (Malaysia: SST). */
    secondaryTaxId: string;
    website: string;
    /** Nature of business. */
    industry: string;
    /** Registered address. */
    address: string;
  };
  contact: {
    /** Including the country code, e.g. +60 12 345 6789. */
    phone: string;
    email: string;
    currentAddress: string;
    /** The current address is the registered address. */
    sameAsRegistered: boolean;
    /** Who receives settlement reports. 1 to 4. */
    settlementEmails: string[];
  };
  bank: Record<string, string>;
  transaction: {
    /** Local currency. */
    dailyLimit: number | null;
    /** Local currency. Optional. */
    minTransactionValue: number | null;
    merchantCategory: MerchantCategory | '';
    connectionType: ConnectionType | '';
    /** https only. Required before go-live, not at submission. The default for every payment method. */
    ipnCallbackUrl: string;
    /** Optional separate callback URL for sandbox testing. The production URL above is the one go-live needs. */
    ipnCallbackUrlSandbox?: string;
    /**
     * Optional different callback URL per payment method (method code → https URL). A method
     * without one uses ipnCallbackUrl. Absent on older records: every method uses the default.
     */
    ipnByMethod?: Record<string, string>;
    /** Send payment receipts to customers. */
    sendReceipts: boolean;
  };
  directors: Director[];
  documents: DocumentRecord[];
  /** Values pre-filled from a document (absent: typed in). See document-prefill.ts. */
  extraction?: DocumentExtraction | null;
}

/** Where a field value was copied from when the application was created. */
export type PrefillSource = { field: string; from: 'global_profile' | 'application'; applicationId?: string; country?: string };

export interface Corrections {
  reason: string;
  sections: SectionKey[];
}

export type VerificationResult = 'pass' | 'review' | 'fail';

export interface VerificationCheck {
  name: string;
  result: VerificationResult;
  detail: string;
}

/** Simulated evidence from a not-yet-selected verification provider. Never decides on its own. */
export interface VerificationEvidence {
  provider: string;
  simulated: true;
  ranAt: number;
  checks: VerificationCheck[];
}

export interface ChecklistItem {
  key: string;
  label: string;
  done: boolean;
  doneAt: number | null;
  doneBy: string | null;
}

export type ReadinessStage = 'configuration' | 'integration' | 'go_live';

export interface Readiness {
  configuration: ChecklistItem[];
  integration: ChecklistItem[];
  go_live: ChecklistItem[];
  /** Sample key-set reference only; no credentials exist. */
  keySet: { reference: string; generatedAt: number; environment: 'production' | 'sandbox'; simulated: true } | null;
}

export interface HistoryEvent {
  at: number;
  action: string;
  by: string;
  role: StaffRole | 'system' | 'merchant';
  fromStatus: ApplicationStatus | null;
  toStatus: ApplicationStatus | null;
  comment?: string;
  sections?: SectionKey[];
}

/** The merchant's last test notification to the IPN callback URL (simulated). */
export interface WebhookTest {
  at: number;
  by: string;
  url: string;
  ok: boolean;
  detail: string;
}

/** IPN callback URL per country, as the merchant sees it in the Merchant Portal. */
export interface WebhookSetting {
  applicationId: string;
  accountName: string;
  country: string;
  countryName: string;
  live: boolean;
  /** Set when this business is suspended, paused or under review: the merchant can view it but not change it. */
  hold: BusinessHold | null;
  /** Production callback URL (required before go-live; changes need an authenticator code). */
  url: string;
  lastTest: WebhookTest | null;
  /** A URL Customer Support proposed; the current one stays live until the merchant tests and confirms it. */
  pendingChange: { url: string; requestedBy: string; at: number; tested: boolean } | null;
  /** Separate sandbox callback URL for testing (optional; no code needed). Empty when not set. */
  sandboxUrl: string;
  sandboxLastTest: WebhookTest | null;
  /** The business's switched-on payment methods and where each one's notifications go. */
  methods: IpnMethodView[];
}

/** One payment method's callback URL: its own, or the default for the business. */
export interface IpnMethodView {
  code: string;
  name: string;
  /** The method's own URL, or null when it uses the default. */
  url: string | null;
  /** Where notifications for this method go now (its own URL, else the default). */
  effectiveUrl: string;
  /** Last test to the method's own URL (null when it uses the default: see the default's test). */
  lastTest: WebhookTest | null;
}

/** Where notifications for one payment method go: its own URL, else the business default. */
export const ipnUrlFor = (t: { ipnCallbackUrl: string; ipnByMethod?: Record<string, string> }, methodCode: string): string => t.ipnByMethod?.[methodCode] || t.ipnCallbackUrl;

/**
 * A merchant account: one business in one country with its own MID. A merchant can have several
 * per country, each a full application. Absent on older records: the merchant's main account,
 * for the company in the global profile.
 */
export interface MerchantAccountInfo {
  name: string;
  /** Null: the company in the global profile. Otherwise a different company (its own KYB). */
  legalEntity: { legalName: string; registrationNumber: string } | null;
  /** The account's MCC. Absent: the merchant's MCC. */
  mcc?: MccRef | null;
}

/** Shown only if a business has neither a name nor a trading name yet. */
export const DEFAULT_ACCOUNT_NAME = 'Business';

/** A business's name: the name it was given, else its trading name ("Nusantara Kids", "Nusantara Home Retail"). */
export const accountName = (app: { account?: { name?: string } | null; data?: { business?: { tradingName?: string } } }) =>
  app.account?.name || app.data?.business?.tradingName?.trim() || DEFAULT_ACCOUNT_NAME;

/**
 * Regional ID: one per merchant per country, grouping the merchant's businesses there
 * (e.g. RID-MY-109001 for GM-109001 in Malaysia). Exists from the first business in the country.
 */
export const regionalId = (gmid: string, country: string) => `RID-${country}-${gmid.replace(/\D/g, '')}`;

/** Other non-rejected accounts of the merchant, and records elsewhere that share key details (Risk review). */
export interface AccountContext {
  siblings: { id: string; name: string; country: string; status: ApplicationStatus; company: string; mid: string | null }[];
  duplicates: string[];
}

export interface CountryApplication {
  /** A director / owner ID matched the block list: Risk chooses Continue review or Reject. */
  blockListMatch?: BlockListMatch | null;
  /** Account name, company and MCC (several accounts per country). */
  account?: MerchantAccountInfo | null;
  /** After go-live: awaiting until CS sees the first real transaction and confirms it. Absent on businesses that went live before this check. */
  firstTransaction?: { status: 'awaiting' | 'confirmed'; at?: number; by?: string } | null;
  /** A callback URL change asked for by CS on a live business. The current URL stays live until the merchant tests and confirms this one. */
  ipnChange?: { url: string; requestedBy: string; at: number; test: WebhookTest | null } | null;
  /** Risk reviewer working on this application; others are blocked from deciding until it is released or lapses. */
  claim?: { by: string; userId: string; at: number } | null;
  /** Warn-only: the company just changed, so directors, bank details and documents may belong to the other company. Never auto-cleared. */
  companyChangeWarning?: string | null;
  /** The merchant's last test notification (Merchant Portal → API keys → Webhooks). */
  webhookTest?: WebhookTest | null;
  /** Last test to the sandbox callback URL. */
  webhookTestSandbox?: WebhookTest | null;
  /** Last test per payment method that has its own callback URL (method code → result). */
  webhookTests?: Record<string, WebhookTest>;
  id: string;
  merchantId: string;
  /** Internal merchant entity (ME) the application is for. Absent on older records: the merchant's parent entity. Never shown. */
  entityId?: string;
  country: string;
  /** Region for the live MID, stored when the application is created. Never derived from an MID string. */
  regionCode?: string;
  currency: string;
  status: ApplicationStatus;
  data: ApplicationData;
  prefill: PrefillSource[];
  /** Global profile values as they were when the application was last submitted. */
  submittedProfile: (Pick<GlobalMerchant, 'legalName' | 'registrationCountry' | 'registrationNumber'> & { mcc?: MccRef | null }) | null;
  corrections: Corrections | null;
  verification: VerificationEvidence | null;
  readiness: Readiness;
  /** Country rules in force at the last submission. Drafts and returned applications follow the live configuration. */
  rulesSnapshot?: CountryOnboardingConfig;
  previousApplicationId: string | null;
  submissionCount: number;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  /** Who last submitted it to Risk (they can't also confirm its go-live). */
  preparedBy?: { userId: string | null; name: string };
  history: HistoryEvent[];
  demo: boolean;
}

export interface ApplicationSummary {
  id: string;
  merchantId: string;
  merchantName: string;
  /** Business name (its trading name unless it was given one). */
  accountName?: string;
  country: string;
  currency: string;
  status: ApplicationStatus;
  /** Approval priority from the application. Orders the Risk review queue. */
  priority: ApprovalPriority;
  submissionCount: number;
  createdAt: number;
  updatedAt: number;
  /** Live MID issued for this application, if any. */
  liveMid: Pick<RegionalMidView, 'mid' | 'source'> | null;
}

export interface MerchantSummary extends GlobalMerchant {
  applications: ApplicationSummary[];
  lastUpdatedAt: number;
  /** Sub-merchants under this (parent) merchant. */
  subMerchantCount: number;
}

/** A live regional MID as staff see it. Region and country come from the record, never from the MID string. */
export interface RegionalMidView {
  mid: string;
  regionCode: string;
  country: string;
  environment: 'live';
  /** `migrated`: assigned by the data upgrade from recorded go-live evidence, not at go-live itself. */
  source: 'go_live' | 'migrated';
  issuedAt: number;
  /** For migrated MIDs: when the recorded go-live happened. */
  goLiveEvidenceAt: number | null;
  applicationId: string | null;
}

export interface MerchantDetail {
  /** Terminations of the merchant, a country or a sub-merchant (newest first). */
  terminations: TerminationView[];
  merchant: GlobalMerchant;
  applications: CountryApplication[];
  lifecycleEvents: MerchantLifecycleEvent[];
  /** Live regional MIDs of the merchant's entities. */
  mids: RegionalMidView[];
  /** MCC audit history, latest first. */
  mccEvents: MccAuditEvent[];
  /** The pending MCC change request, if any. */
  mccRequest: MccChangeRequest | null;
  /** True once the merchant has been approved by Risk: MCC changes then need Risk approval. */
  mccChangeNeedsRisk: boolean;
  /** Pending change requests for the merchant and its countries. */
  pendingChanges: ChangeRequest[];
  /** Profile history (contact edits, identity edits and requests), latest first. */
  profileEvents: ProfileEvent[];
  /** Sub-merchants under this (parent) merchant. */
  subMerchants: SubMerchantView[];
  /** Suspensions of the merchant, its countries and sub-merchants, newest first. */
  suspensions: SuspensionView[];
  /** What each live country MID and each sub-merchant is under right now. */
  effects: { countries: Record<string, SuspensionEffect>; subMerchants: Record<string, SuspensionEffect> };
  /** What each live country MID and sub-merchant is terminated by, if anything. */
  terminationEffects: { countries: Record<string, TerminationEffect>; subMerchants: Record<string, TerminationEffect> };
}

export interface ApplicationDetail {
  application: CountryApplication;
  merchant: GlobalMerchant;
  /** The live MID issued when this application went live, if any. */
  mid: RegionalMidView | null;
  /** Set when the application is operational but no MID could be assigned safely. */
  midIssue: string | null;
  /** True once the merchant has been approved by Risk: MCC changes then need Risk approval. */
  mccChangeNeedsRisk: boolean;
  /** This application's country is terminated (nothing can change). */
  countryTerminated?: boolean;
  /** During Product & Payment Config: what still stops "Confirm onboarding". Null at other stages. */
  productGaps: ProductGap[] | null;
  /** Switched-on payment methods and their callback URLs (default or their own). */
  ipnMethods: IpnMethodView[];
  /** Change requests for this country after Risk approval, latest first. */
  changes: ChangeRequest[];
  /** The merchant's other accounts and duplicate warnings, for Risk. */
  accountContext?: AccountContext;
}

export type ReviewDecision = 'approve' | 'return' | 'reject';

export interface ReviewRequest {
  decision: ReviewDecision;
  comment: string;
  sections?: SectionKey[];
  evidenceReviewed: boolean;
}

export type ReadinessAction =
  | { action: 'start_configuration' }
  | { action: 'set_item'; stage: ReadinessStage; key: string; done: boolean }
  | { action: 'generate_keys' }
  | { action: 'confirm_first_transaction' }
  | { action: 'confirm_onboarding' }
  | { action: 'start_integration' }
  /** Customer Support returns the country to Product & Payment Config before go-live. Needs a reason. */
  | { action: 'step_back'; reason: string }
  | { action: 'set_ipn'; url: string; method?: string; environment?: 'production' | 'sandbox' }
  | { action: 'request_go_live' }
  | { action: 'confirm_go_live' };

// ------------------------------------------------------------------- notifications

export type NotificationEvent =
  | 'termination_requested'
  | 'termination_decided'
  | 'merchant_terminated'
  | 'final_payment_due'
  | 'merchant_closed'
  | 'submitted'
  | 'resubmitted'
  | 'returned'
  | 'approved'
  | 'rejected'
  | 'configuration_ready'
  | 'go_live'
  | 'mcc_change_requested'
  | 'mcc_change_decided'
  | 'pricing_approval_requested'
  | 'pricing_decided'
  | 'payment_method_deactivated'
  | 'pricing_alert'
  | 'change_requested'
  | 'change_decided'
  | 'sub_merchant_submitted'
  | 'sub_merchant_decided'
  | 'sub_merchant_live'
  | 'merchant_suspended'
  | 'suspension_reviewed'
  | 'merchant_reactivated'
  | 'reactivation_requested'
  | 'settlement_release_requested'
  | 'settlement_released'
  | 'portal_invited';

export interface PortalNotification {
  id: string;
  at: number;
  event: NotificationEvent;
  title: string;
  body: string;
  /** Empty for merchant-level notifications (MCC changes), which link to the merchant instead. */
  applicationId: string;
  merchantId: string;
  /** Country of the application (absent on records created before this field existed). */
  country?: string;
  audience: StaffRole[];
  /** Target behaviour: an automatic email. Not sent; recorded as simulated. Absent for in-app-only notifications. */
  email?: { to: string[]; subject: string; status: 'simulated' };
  readBy: StaffRole[];
}

export type MerchantApiErrorCode =
  | 'CONNECTION_TYPE_LOCKED'
  | 'BUSINESS_ON_HOLD'
  | 'STALE_VERSION'
  | 'CLAIMED_BY_OTHER'
  | 'BUSINESS_LIMIT_REACHED'
  | 'SAME_PERSON'
  | 'MERCHANT_TERMINATED'
  | 'ACCOUNT_CLOSED'
  | 'BLOCK_LIST_MATCH'
  | 'BLOCK_LIST_REVIEW'
  | 'ACCOUNT_EXISTS'
  | 'KEY_ALREADY_COLLECTED'
  | 'SHARE_INVALID'
  | 'SHARE_USED'
  | 'SHARE_EXPIRED'
  | 'SHARE_LOCKED'
  | 'SHARE_CODE_INVALID'
  | 'VALIDATION_FAILED'
  | 'DEACTIVATION_SCHEDULED'
  | 'MFA_CODE_REQUIRED'
  | 'DUPLICATE_MERCHANT'
  | 'POSSIBLE_DUPLICATE'
  | 'APPLICATION_EXISTS'
  | 'COUNTRY_NOT_SUPPORTED'
  | 'ROLE_NOT_PERMITTED'
  | 'INVALID_TRANSITION'
  | 'APPLICATION_INCOMPLETE'
  | 'CHECKLIST_INCOMPLETE'
  | 'IPN_REQUIRED'
  | 'TEST_REQUIRED'
  | 'MERCHANT_SUSPENDED'
  | 'PERMISSION_REQUIRED'
  | 'CONFIG_CONFLICT'
  | 'MID_CONFLICT'
  | 'PARENT_NOT_OPERATIONAL'
  | 'MIGRATION_PENDING'
  | 'DATA_UNREADABLE'
  | 'DATA_VERSION_UNSUPPORTED'
  | 'MCC_NOT_AVAILABLE'
  | 'MCC_CHANGE_PENDING'
  | 'MCC_CHANGE_REQUIRED'
  | 'PRODUCT_CONFIG_INCOMPLETE'
  | 'PRICING_WILL_BE_CANCELLED'
  | 'PRODUCT_HAS_ACTIVE_PRICING'
  | 'PRICING_PENDING'
  | 'PRICING_OVERLAP'
  | 'SERVICE_UNAVAILABLE'
  | 'CHANGE_REQUEST_REQUIRED'
  | 'CHANGE_PENDING'
  | 'SUB_MERCHANT_ROUTE_NOT_ALLOWED'
  | 'NOT_FOUND';

export interface MerchantApiError {
  code: MerchantApiErrorCode;
  message?: string;
  existingMerchantId?: string;
  existingApplicationId?: string;
  /** On POSSIBLE_DUPLICATE: what matched (name, email or phone) and the other merchant. */
  matches?: { kind: 'name' | 'email' | 'phone'; merchantId: string; legalName: string; status: string }[];
  errors?: FieldIssue[];
}

export interface FieldIssue {
  section: IssueSection;
  field: string;
  message: string;
}
