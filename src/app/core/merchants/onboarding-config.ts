import { COUNTRY_CATALOGUE } from '../mock-server/seed';
import { ReadinessStage } from './merchant-models';

// Per-country onboarding rules. NOTE: these values are illustrative and have NOT been
// approved by Mobi Risk, Legal or Product. They are the defaults for Country Configuration:
// at runtime `ONBOARDING_COUNTRIES` holds the live configuration (see applyCountryConfigs).
// Currency and the product catalog (Pricing Engine §3.3) are fixed here.

export interface FieldRule {
  key: string;
  label: string;
  required: boolean;
  /** Optional format check with a user-facing hint. */
  pattern?: string;
  hint?: string;
}

export interface DocumentRule {
  type: string;
  label: string;
  required: boolean;
  hint?: string;
}

/** A product in the country catalog (Pricing Engine §3.3). */
export interface PaymentMethodRule {
  code: string;
  name: string;
  flow: 'payin' | 'payout';
  /** Usual maximum MDR %: the pricing editor warns above it (hard limit 10%). */
  typicalMaxMdr: number;
  /** Option group in pickers, e.g. "E-Wallets" (Pricing Engine §3.1). Ungrouped when absent. */
  group?: string;
}

export interface DirectorRules {
  required: boolean;
  minCount: number;
  note: string;
  /** Label of the ID / passport field, e.g. "NRIC / Passport No.". */
  idLabel: string;
    /** The national ID's name and format (e.g. NRIC: 12 digits, YYMMDD-PB-####). Each director gives this or a passport, not both. */
    nationalId?: { name: string; pattern: string; example: string };
}

export interface CountryOnboardingConfig {
  code: string;
  name: string;
  currency: string;
  /** Preset for phone numbers, e.g. +60. It can be changed per number. */
  dialCode: string;
  /** Company types. */
  businessTypes: string[];
  localRegistration: FieldRule;
  taxId: FieldRule;
  /** A second tax registration, where the country has one (Malaysia: SST). */
  secondaryTaxId?: FieldRule;
  bankFields: FieldRule[];
  directors: DirectorRules;
  documents: DocumentRule[];
  paymentMethods: PaymentMethodRule[];
  /** False pauses new country applications. Existing applications continue. Default: true. */
  onboardingEnabled?: boolean;
  /** Permitted ways to create sub-merchants in this country. Absent: see subMerchantRoutes(). */
  subMerchantCreation?: SubMerchantRoutes;
}

export interface SubMerchantRoutes {
  /** Customer Support create sub-merchants in the portal. */
  opsInitiated: boolean;
  /** The parent merchant creates them (needs a merchant-facing portal, which doesn't exist yet). */
  parentInitiated: boolean;
}

/** Routes in force for a country. Default: Ops-initiated only, because no merchant-facing portal exists. */
export function subMerchantRoutes(cfg: Pick<CountryOnboardingConfig, 'subMerchantCreation'> | undefined): SubMerchantRoutes {
  return { opsInitiated: cfg?.subMerchantCreation?.opsInitiated ?? true, parentInitiated: cfg?.subMerchantCreation?.parentInitiated ?? true };
}

const pm = (code: string, name: string, flow: PaymentMethodRule['flow'], typicalMaxMdr: number, group?: string): PaymentMethodRule => ({ code, name, flow, typicalMaxMdr, ...(group ? { group } : {}) });
/** Pricing Engine §3.1 group labels. */
const EWALLETS = 'E-Wallets';
const EWALLET_PAYOUT = 'E-Wallet';
/** Bank Transfer payout, in every corridor. */
const PAYOUT = pm('bank_transfer_payout', 'Bank Transfer', 'payout', 5);

// Launched countries: registration is open here. See PLANNED_COUNTRIES for the roadmap.
export const ONBOARDING_COUNTRIES: Record<string, CountryOnboardingConfig> = {
  MY: {
    ...COUNTRY_CATALOGUE['MY'],
    dialCode: '+60',
    businessTypes: ['Sdn Bhd', 'Berhad', 'Sole proprietorship', 'Partnership', 'LLP'],
    localRegistration: { key: 'localRegistrationNumber', label: 'SSM Registration No.', required: true, pattern: '^\\d{12}$', hint: '12 digits, e.g. 201901012345' },
    taxId: { key: 'taxId', label: 'Tax Identification No. (TIN)', required: true, hint: 'Issued by LHDN' },
    secondaryTaxId: { key: 'secondaryTaxId', label: 'SST Registration No.', required: false, hint: 'Only if the business is SST-registered' },
    bankFields: [
      { key: 'bankName', label: 'Bank name', required: true },
      { key: 'accountName', label: 'Account holder name', required: true, hint: 'Must match the registered company name' },
      { key: 'accountNumber', label: 'Bank account number', required: true, pattern: '^\\d{10,16}$', hint: '10–16 digits' },
      { key: 'swiftCode', label: 'SWIFT / BIC', required: false, pattern: '^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$', hint: '8 or 11 characters' },
    ],
    directors: { required: true, minCount: 1, note: 'Add every director of the company.', idLabel: 'NRIC / Passport No.', nationalId: { name: 'NRIC', pattern: '^\\d{6}-?\\d{2}-?\\d{4}$', example: '850101-14-5678' } },
    documents: [
      { type: 'ssm_profile', label: 'SSM company profile (Section 14 / e-Info)', required: true },
      { type: 'director_id', label: 'Director NRIC / passport copies', required: true },
      { type: 'bank_statement', label: 'Bank statement (latest 3 months)', required: true },
      { type: 'sst_certificate', label: 'SST registration certificate', required: false },
    ],
    // §3.3 products first (seed data depends on their order), then the §3.1 additions.
    paymentMethods: [
      pm('fpx', 'FPX', 'payin', 1.8), pm('duitnow_qr', 'DuitNow QR', 'payin', 1.5), pm('tng', "Touch 'n Go", 'payin', 2.5, EWALLETS), pm('grabpay', 'GrabPay', 'payin', 5, EWALLETS), pm('cards', 'Cards', 'payin', 3.5),
      pm('boost', 'Boost', 'payin', 2.5, EWALLETS), pm('shopeepay', 'ShopeePay', 'payin', 2.5, EWALLETS), pm('ezycash', 'EzyCash - COTC', 'payin', 3),
      PAYOUT,
      pm('boost_payout', 'Boost', 'payout', 5, EWALLET_PAYOUT), pm('tng_payout', "Touch 'n Go", 'payout', 5, EWALLET_PAYOUT), pm('grabpay_payout', 'GrabPay', 'payout', 5, EWALLET_PAYOUT), pm('shopeepay_payout', 'ShopeePay', 'payout', 5, EWALLET_PAYOUT),
    ],
  },
  ID: {
    ...COUNTRY_CATALOGUE['ID'],
    dialCode: '+62',
    businessTypes: ['PT', 'PT PMA', 'CV', 'Sole proprietorship'],
    localRegistration: { key: 'localRegistrationNumber', label: 'NIB', required: true, pattern: '^\\d{13}$', hint: '13 digits' },
    taxId: { key: 'taxId', label: 'NPWP', required: true, pattern: '^\\d{15,16}$', hint: '15 or 16 digits, no punctuation' },
    bankFields: [
      { key: 'bankName', label: 'Bank name', required: true },
      { key: 'accountName', label: 'Account holder name', required: true },
      { key: 'accountNumber', label: 'Bank account number', required: true, pattern: '^\\d{8,16}$', hint: '8–16 digits' },
      { key: 'bankCode', label: 'Bank code / SWIFT', required: false, hint: 'Bank code (3 digits) or SWIFT (8 or 11 characters)' },
    ],
    directors: { required: true, minCount: 1, note: 'Add every director, including the President Director.', idLabel: 'KTP / Passport No.' },
    documents: [
      { type: 'nib_certificate', label: 'NIB certificate (OSS)', required: true },
      { type: 'deed_of_establishment', label: 'Deed of establishment (Akta Pendirian)', required: true },
      { type: 'npwp_card', label: 'Company NPWP card', required: true },
      { type: 'director_id', label: 'Director KTP / passport copies', required: true },
      { type: 'bank_statement', label: 'Bank account proof', required: true },
    ],
    paymentMethods: [
      pm('va', 'Virtual Account', 'payin', 1.5), pm('qris', 'QRIS', 'payin', 1.0), pm('dana', 'DANA', 'payin', 2.5, EWALLETS), pm('ovo', 'OVO', 'payin', 2.5, EWALLETS),
      pm('linkaja', 'LinkAja', 'payin', 2.5, EWALLETS), pm('shopee', 'Shopee', 'payin', 2.5, EWALLETS),
      PAYOUT,
      pm('ovo_payout', 'OVO', 'payout', 5, EWALLET_PAYOUT), pm('dana_payout', 'DANA', 'payout', 5, EWALLET_PAYOUT), pm('linkaja_payout', 'LinkAja', 'payout', 5, EWALLET_PAYOUT), pm('shopeepay_payout', 'ShopeePay', 'payout', 5, EWALLET_PAYOUT),
    ],
  },
  VN: {
    ...COUNTRY_CATALOGUE['VN'],
    dialCode: '+84',
    businessTypes: ['Single-member LLC', 'Multi-member LLC', 'Joint Stock Company', 'Partnership', 'Private enterprise'],
    localRegistration: { key: 'localRegistrationNumber', label: 'Enterprise Registration No. (ERC)', required: true, pattern: '^\\d{10}$', hint: '10 digits' },
    taxId: { key: 'taxId', label: 'Tax Code (MST)', required: true, pattern: '^\\d{10}$', hint: '10 digits, usually the same as the ERC' },
    bankFields: [
      { key: 'bankName', label: 'Bank name', required: true },
      { key: 'branch', label: 'Bank branch', required: true, hint: 'Required for VND settlement in Vietnam' },
      { key: 'accountName', label: 'Account holder name', required: true },
      { key: 'accountNumber', label: 'Bank account number', required: true, pattern: '^\\d{6,19}$', hint: '6–19 digits' },
      { key: 'swiftCode', label: 'SWIFT', required: false, pattern: '^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$', hint: '8 or 11 characters' },
    ],
    directors: { required: true, minCount: 1, note: 'Add every director, including the legal representative.', idLabel: 'CCCD / Passport No.' },
    documents: [
      { type: 'erc', label: 'Enterprise registration certificate (ERC)', required: true },
      { type: 'legal_rep_id', label: 'Legal representative ID / passport', required: true },
      { type: 'bank_confirmation', label: 'Bank account confirmation letter', required: true },
    ],
    paymentMethods: [pm('vietqr', 'VietQR', 'payin', 1.2), pm('momo', 'MoMo', 'payin', 2.5), pm('zalopay', 'ZaloPay', 'payin', 5), pm('bank_transfer', 'Bank Transfer', 'payin', 5), PAYOUT],
  },
};

/** Planned expansion: shown in the country picker, but registration isn't open yet. */
export const PLANNED_COUNTRIES: { code: string; name: string; currency: string }[] = [
  { code: 'IN', name: 'India', currency: 'INR' },
  { code: 'PH', name: 'Philippines', currency: 'PHP' },
  { code: 'AE', name: 'United Arab Emirates', currency: 'AED' },
];

/** Dial codes offered in phone fields. The country's own code is preset. */
export const DIAL_CODES = ['+60', '+62', '+84', '+65', '+66', '+63', '+91', '+971', '+852', '+86', '+61', '+44', '+1'];

const DEFAULT_COUNTRIES: Record<string, CountryOnboardingConfig> = JSON.parse(JSON.stringify(ONBOARDING_COUNTRIES));

/** The shipped defaults, before any Country Configuration changes. Returns a copy. */
export function defaultCountryConfig(code: string): CountryOnboardingConfig | undefined {
  const cfg = DEFAULT_COUNTRIES[code];
  return cfg ? JSON.parse(JSON.stringify(cfg)) : undefined;
}

/**
 * Replaces the live rules with configuration loaded from the (simulated) backend. Entries are
 * updated in place so existing imports of ONBOARDING_COUNTRIES see the change.
 */
export function applyCountryConfigs(configs: CountryOnboardingConfig[]) {
  for (const cfg of configs) {
    if (!ONBOARDING_COUNTRIES[cfg.code]) continue; // Adding countries is not supported yet.
    const target = ONBOARDING_COUNTRIES[cfg.code];
    for (const key of Object.keys(target)) delete (target as any)[key];
    Object.assign(target, JSON.parse(JSON.stringify(cfg)));
  }
}

/** Rules an application is shown against: its submission snapshot once submitted, otherwise the live configuration. */
export function rulesFor(app: { country: string; status: string; rulesSnapshot?: CountryOnboardingConfig }): CountryOnboardingConfig {
  const editable = app.status === 'draft' || app.status === 'returned';
  return (!editable && app.rulesSnapshot) || ONBOARDING_COUNTRIES[app.country];
}

/** Restores the shipped defaults (used by tests and demo resets). */
export function resetCountryConfigs() {
  applyCountryConfigs(Object.keys(DEFAULT_COUNTRIES).map((code) => defaultCountryConfig(code)!));
}

/** Countries a Global Merchant may be incorporated in (step 1, the Global profile). Country applications are limited to ONBOARDING_COUNTRIES. */
export const REGISTRATION_COUNTRIES: { code: string; name: string }[] = [
  { code: 'MY', name: 'Malaysia' },
  { code: 'ID', name: 'Indonesia' },
  { code: 'VN', name: 'Vietnam' },
  { code: 'TH', name: 'Thailand' },
  { code: 'PH', name: 'Philippines' },
  { code: 'SG', name: 'Singapore' },
  { code: 'HK', name: 'Hong Kong' },
  { code: 'AU', name: 'Australia' },
  { code: 'GB', name: 'United Kingdom' },
  { code: 'US', name: 'United States' },
];

export function countryName(code: string): string {
  return REGISTRATION_COUNTRIES.find((c) => c.code === code)?.name ?? PLANNED_COUNTRIES.find((c) => c.code === code)?.name ?? code;
}

/** Nature of business. */
export const INDUSTRIES = [
  'Retail & e-commerce',
  'Food & beverage',
  'Travel & hospitality',
  'Education',
  'Healthcare',
  'Professional services',
  'Digital goods & software',
  'Gaming',
  'Financial services',
  'Logistics & transport',
  'Telecoms & utilities',
  'Media & entertainment',
  'Non-profit',
  'Other',
];

/**
 * CS readiness checklists for Malaysia Phase 1 (RD-01..RD-12). `naAllowed` marks the only items
 * where "Not applicable" may be chosen (with a reason). Every business starts its own checklist:
 * nothing is inherited from another business of the same merchant.
 */
export const READINESS_CHECKLISTS: Record<ReadinessStage, { key: string; label: string; naAllowed?: boolean }[]> = {
  configuration: [
    { key: 'settlement_account', label: 'Settlement bank account confirmed' },
    { key: 'payment_methods', label: 'Approved payment methods enabled for the country' },
    { key: 'pricing_loaded', label: 'Approved MDR pricing loaded' },
    { key: 'merchant_portal', label: 'Merchant portal access prepared', naAllowed: true },
  ],
  integration: [
    { key: 'docs_shared', label: 'Integration guide shared with the merchant', naAllowed: true },
    { key: 'sandbox_tests', label: 'Sandbox test transactions passed' },
    { key: 'webhook_verified', label: 'Webhook / callback endpoint verified' },
  ],
  go_live: [
    { key: 'live_transaction', label: 'Live low-value test transaction succeeded' },
    { key: 'settlement_test', label: 'Settlement report reconciled' },
    { key: 'merchant_signoff', label: 'Merchant go-live sign-off received' },
  ],
};

/** Verification is shown generically; no provider has been confirmed (see docs). */
export const VERIFICATION_PROVIDER_LABEL = 'Automated verification';

let allCountries: { code: string; name: string }[] | null = null;
/** Every country (ISO 3166-1 alpha-2) with its English name, for "Country of jurisdiction". */
export function worldCountries(): { code: string; name: string }[] {
  if (allCountries) return allCountries;
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const out: { code: string; name: string }[] = [];
  const A = 65;
  for (let i = 0; i < 26; i++) {
    for (let j = 0; j < 26; j++) {
      const code = String.fromCharCode(A + i, A + j);
      if (['EU', 'EZ', 'UN', 'ZZ', 'QO', 'XA', 'XB', 'AA', 'XK'].includes(code)) continue;
      let name = '';
      try {
        name = names.of(code) ?? '';
      } catch {
        name = '';
      }
      if (name && name !== code && !/^Unknown/.test(name)) out.push({ code, name });
    }
  }
  allCountries = out.sort((a, b) => a.name.localeCompare(b.name));
  return allCountries;
}
