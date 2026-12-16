import { APPROVAL_PRIORITY_LABEL, ApplicationData, ApprovalPriority, connectionTypeLabel, Director, DocumentRecord, GlobalMerchant, merchantCategoryLabel, StaffRole } from './merchant-models';
import { CountryOnboardingConfig, countryName } from './onboarding-config';
import { mccLabel, type MccRef } from './mcc';

// Changes after Risk approval. Once Risk has approved a merchant, anything Risk reviewed (legal
// identity, and each country's business details, bank / settlement account, directors and
// transaction settings, and documents) changes only through a request that Risk approves. Contact
// details stay directly editable and are recorded. The profile request covers the legal identity
// and the MCC together. Products and pricing keep their own flows.

export type ChangeScope = 'merchant_profile' | 'country_details';
export type ChangeSection = 'identity' | 'businessName' | 'business' | 'bank' | 'transaction' | 'directors' | 'documents';
export type ChangeStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

export const CHANGE_SECTION_LABEL: Record<ChangeSection, string> = {
  identity: 'Profile change',
  businessName: 'Business name',
  business: 'Business details',
  bank: 'Bank / settlement account',
  transaction: 'Transaction settings',
  directors: 'Directors',
  documents: 'Documents',
};

export const CHANGE_STATUS_LABEL: Record<ChangeStatus, string> = { pending: 'Waiting for Risk', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' };

/** One field's change as shown and recorded. Sensitive values (bank account numbers) are masked here. */
export interface FieldChange {
  field: string;
  label: string;
  from: string;
  to: string;
}

export type IdentityValue = Pick<GlobalMerchant, 'legalName' | 'registrationCountry' | 'registrationNumber'>;
/** The Risk-controlled profile fields: legal identity plus the MCC (present only when it changes). */
export type ProfileValue = IdentityValue & { mcc?: MccRef | null };
export type BusinessNameValue = { name: string };
export type SectionValue = ProfileValue | BusinessNameValue | ApplicationData['business'] | ApplicationData['bank'] | ApplicationData['transaction'] | Director[] | DocumentRecord[];

/** A change request as the server stores it. `proposed` (the full new value) is never sent to the browser. */
export interface ChangeRequestRecord {
  id: string;
  scope: ChangeScope;
  section: ChangeSection;
  merchantId: string;
  applicationId: string | null;
  country: string | null;
  changes: FieldChange[];
  proposed: SectionValue;
  reason: string;
  requestedBy: string;
  requestedById: string;
  requestedRole: StaffRole;
  requestedAt: number;
  status: ChangeStatus;
  decidedBy: string | null;
  decidedRole: StaffRole | null;
  decidedAt: number | null;
  decisionComment: string | null;
  /** Documents section only: the files in place when the request was made, for a side-by-side view. */
  previousDocuments?: DocumentRecord[];
  /** Profile changes with a new MCC: countries where the proposed MCC is restricted (flagged to Risk). */
  restrictedIn?: string[];
}

/** Documents section: `proposedDocuments` (file details only) is sent so Risk can open both versions. */
export type ChangeRequest = Omit<ChangeRequestRecord, 'proposed' | 'requestedById'> & { proposedDocuments?: DocumentRecord[] };

/** Merchant profile history: direct edits, MCC set before approval, and profile change requests. */
export interface ProfileEvent {
  at: number;
  merchantId: string;
  action: 'contact_updated' | 'identity_updated' | 'mcc_set' | 'change_requested' | 'change_approved' | 'change_rejected' | 'change_withdrawn';
  changes: FieldChange[];
  reason: string | null;
  by: string;
  role: StaffRole;
  requestId: string | null;
  comment: string | null;
  /** Countries where a new MCC is restricted (flag only). */
  restrictedIn?: string[];
}

export const PROFILE_ACTION_LABEL: Record<ProfileEvent['action'], string> = {
  contact_updated: 'Contact details updated',
  identity_updated: 'Legal identity updated',
  mcc_set: 'MCC set',
  change_requested: 'Profile change requested',
  change_approved: 'Profile change approved',
  change_rejected: 'Profile change rejected',
  change_withdrawn: 'Profile change withdrawn',
};

export interface CreateChangeRequest {
  section: ChangeSection;
  value: unknown;
  reason: string;
}

/** Bank fields shown masked everywhere outside the edit form. */
export const SENSITIVE_BANK_FIELDS = ['accountNumber'];

export function maskValue(value: string): string {
  const v = value.replace(/\s+/g, '');
  return v ? `•••• ${v.slice(-4)}` : '';
}

const shown = (v: string | number | null | undefined) => (v === null || v === undefined || v === '' ? 'Not set' : String(v));

const BUSINESS_LABEL: Record<keyof ApplicationData['business'], string> = {
  approvalPriority: 'Approval priority',
  tradingName: 'Merchant trading name',
  legalName: 'Registered company name',
  localRegistrationNumber: 'Business registration number',
  incorporationDate: 'Date of incorporation',
  businessType: 'Company type',
  taxId: 'Tax registration number',
  secondaryTaxId: 'Second tax registration number',
  website: 'Website URL',
  industry: 'Nature of business',
  address: 'Registered address',
};

/** The per-method callback URLs are technical settings, changed directly: not part of a change request. */
const TRANSACTION_LABEL: Record<Exclude<keyof ApplicationData['transaction'], 'ipnByMethod' | 'ipnCallbackUrlSandbox'>, string> = {
  dailyLimit: 'Daily transaction limit',
  minTransactionValue: 'Minimum transaction value',
  merchantCategory: 'Merchant category',
  connectionType: 'Merchant connection type',
  ipnCallbackUrl: 'IPN callback URL',
  sendReceipts: 'Send payment receipts to customers',
};

const person = (d: Director) => `${d.name || 'Unnamed'} (${d.idNumber || 'no ID'})`;

/** Field-by-field description of a change, with bank account numbers masked. */
export function describeChange(section: ChangeSection, before: SectionValue, after: SectionValue, cfg?: CountryOnboardingConfig): FieldChange[] {
  const out: FieldChange[] = [];
  const add = (field: string, label: string, from: string, to: string) => from !== to && out.push({ field, label, from, to });
  if (section === 'identity') {
    const a = before as ProfileValue;
    const b = after as ProfileValue;
    add('legalName', 'Legal name', a.legalName, b.legalName);
    add('registrationCountry', 'Registration country', countryName(a.registrationCountry), countryName(b.registrationCountry));
    add('registrationNumber', 'Registration number', a.registrationNumber, b.registrationNumber);
    if (b.mcc !== undefined) add('mcc', 'MCC', mccLabel(a.mcc ?? null), mccLabel(b.mcc));
  } else if (section === 'businessName') {
    add('businessName', 'Business name', (before as BusinessNameValue).name, (after as BusinessNameValue).name);
  } else if (section === 'business') {
    const a = before as ApplicationData['business'];
    const b = after as ApplicationData['business'];
    for (const key of Object.keys(BUSINESS_LABEL) as (keyof ApplicationData['business'])[]) {
      const label =
        key === 'localRegistrationNumber' && cfg ? cfg.localRegistration.label : key === 'taxId' && cfg ? cfg.taxId.label : key === 'secondaryTaxId' && cfg?.secondaryTaxId ? cfg.secondaryTaxId.label : BUSINESS_LABEL[key];
      const value = (v: string) => (key === 'approvalPriority' ? (APPROVAL_PRIORITY_LABEL[v as ApprovalPriority] ?? shown(v)) : shown(v));
      add(`business.${key}`, label, value(a[key] ?? ''), value(b[key] ?? ''));
    }
  } else if (section === 'transaction') {
    const a = before as ApplicationData['transaction'];
    const b = after as ApplicationData['transaction'];
    const value = (key: keyof ApplicationData['transaction'], v: unknown) =>
      key === 'merchantCategory' ? (merchantCategoryLabel(v as string) ?? shown(v as string)) : key === 'connectionType' ? (connectionTypeLabel(v as string) ?? shown(v as string)) : key === 'sendReceipts' ? (v ? 'On' : 'Off') : shown(v as string | number | null);
    for (const key of Object.keys(TRANSACTION_LABEL) as (keyof typeof TRANSACTION_LABEL)[]) {
      add(`transaction.${key}`, key === 'dailyLimit' || key === 'minTransactionValue' ? `${TRANSACTION_LABEL[key]}${cfg ? ` (${cfg.currency})` : ''}` : TRANSACTION_LABEL[key], value(key, a?.[key]), value(key, b?.[key]));
    }
  } else if (section === 'bank') {
    const a = before as ApplicationData['bank'];
    const b = after as ApplicationData['bank'];
    const keys = cfg ? cfg.bankFields.map((f) => f.key) : [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const key of keys) {
      const label = cfg?.bankFields.find((f) => f.key === key)?.label ?? key;
      const mask = SENSITIVE_BANK_FIELDS.includes(key);
      if ((a[key] ?? '') === (b[key] ?? '')) continue;
      out.push({ field: `bank.${key}`, label, from: mask ? maskValue(a[key] ?? '') || 'Not set' : shown(a[key]), to: mask ? maskValue(b[key] ?? '') || 'Not set' : shown(b[key]) });
    }
  } else if (section === 'directors') {
    const a = (before as Director[]).map(person).join('; ');
    const b = (after as Director[]).map(person).join('; ');
    const idsChanged = JSON.stringify((before as Director[]).map(({ id: _, ...d }) => d)) !== JSON.stringify((after as Director[]).map(({ id: _, ...d }) => d));
    if (idsChanged) out.push({ field: 'directors', label: 'Directors', from: a || 'None', to: b || 'None' });
  } else {
    const list = (docs: DocumentRecord[]) => docs.map((d) => `${cfg?.documents.find((r) => r.type === d.type)?.label ?? d.type}: ${d.fileName}`).join('; ');
    const a = list(before as DocumentRecord[]);
    const b = list(after as DocumentRecord[]);
    if (a !== b) out.push({ field: 'documents', label: 'Documents', from: a || 'None', to: b || 'None' });
  }
  return out;
}

/** An item on the shared Approvals page. Decisions happen on the linked page. */
export interface ApprovalItem {
  kind: 'change' | 'mcc' | 'pricing' | 'sub_merchant' | 'suspension_review' | 'reactivation' | 'settlement_release' | 'cost_pricing' | 'termination' | 'final_payment' | 'block_removal' | 'agent_fee';
  id: string;
  title: string;
  merchantId: string;
  merchantName: string;
  applicationId: string | null;
  country: string | null;
  summary: string;
  requestedBy: string;
  requestedRole: string;
  requestedAt: number;
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn';
  approverTeam: StaffRole;
  /** Teams that may decide it when more than one can (e.g. Risk and Customer Support). Default: approverTeam only. */
  approverTeams?: StaffRole[];
  decidedAt: number | null;
  link: string[];
  /** Query parameters for the link (e.g. which sub-merchant to open). */
  query?: Record<string, string>;
}

export interface ApprovalsView {
  /** Waiting for the acting team (Risk, FinOps), the team's own open requests (Customer Support), or all (CS, read only). */
  pending: ApprovalItem[];
  /** Recent decisions relevant to the acting team. */
  recent: ApprovalItem[];
  heading: string;
  canDecide: boolean;
  /** Every item the acting team can see, any status (the inbox's "All" and "Decided" views). */
  all?: ApprovalItem[];
}
