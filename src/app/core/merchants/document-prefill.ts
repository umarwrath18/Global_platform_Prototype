import { ApplicationData, GlobalMerchant } from './merchant-models';
import { INDUSTRIES, ONBOARDING_COUNTRIES } from './onboarding-config';

// Pre-filling a country application from a document (instead of typing everything).
//
// Two sources:
// - 'mobi_form': Mobi's own fillable application form (PDF). Its form fields are read exactly.
// - 'ssm_profile': a Malaysian SSM company profile. SIMULATED in this prototype: it does not read
//   scanned or government documents; it returns sample values and says so.
//
// Nothing is applied without the user's review. What was applied is recorded on the application
// (data.extraction), so Risk can see which values came from a document and which were changed after.

export type PrefillSource = 'mobi_form' | 'ssm_profile';
export type Confidence = 'high' | 'medium' | 'low';

export const PREFILL_SOURCE_LABEL: Record<PrefillSource, string> = {
  mobi_form: 'Mobi application form',
  ssm_profile: 'SSM company profile',
};

/** Max directors the Mobi form carries. */
export const FORM_DIRECTORS = 4;

export interface PrefillField {
  /** Path in ApplicationData, e.g. business.taxId, bank.accountNumber, directors.0.name. */
  field: string;
  label: string;
  section: 'business' | 'contact' | 'bank' | 'transaction' | 'directors';
}

export interface ExtractedValue extends PrefillField {
  value: string;
  confidence: Confidence;
  /** Why the confidence is lower, or how the value was normalised. */
  note?: string;
}

export interface ExtractionResult {
  source: PrefillSource;
  fileName: string;
  /** True when the values were not really read from the file (prototype). */
  simulated: boolean;
  country: string;
  values: ExtractedValue[];
  /** Checks against what's already known (e.g. the legal name in the global profile). */
  warnings: string[];
}

/** What was applied, stored on the application data. */
export interface DocumentExtraction {
  source: PrefillSource;
  fileName: string;
  simulated: boolean;
  extractedAt: number;
  by: string;
  fields: { field: string; label: string; value: string }[];
  warnings: string[];
}

/** The fields a document can fill for a country, in form order. */
export function prefillFields(country: string): PrefillField[] {
  const cfg = ONBOARDING_COUNTRIES[country];
  const out: PrefillField[] = [
    { field: 'business.tradingName', label: 'Merchant trading name', section: 'business' },
    { field: 'business.localRegistrationNumber', label: cfg.localRegistration.label, section: 'business' },
    { field: 'business.incorporationDate', label: 'Date of incorporation', section: 'business' },
    { field: 'business.businessType', label: 'Company type', section: 'business' },
    { field: 'business.taxId', label: cfg.taxId.label, section: 'business' },
  ];
  if (cfg.secondaryTaxId) out.push({ field: 'business.secondaryTaxId', label: cfg.secondaryTaxId.label, section: 'business' });
  out.push(
    { field: 'business.website', label: 'Website URL', section: 'business' },
    { field: 'business.industry', label: 'Nature of business', section: 'business' },
    { field: 'business.address', label: 'Registered address', section: 'business' },
    { field: 'contact.phone', label: 'Phone number', section: 'contact' },
    { field: 'contact.email', label: 'Email address', section: 'contact' },
    { field: 'contact.currentAddress', label: 'Current address', section: 'contact' },
  );
  for (const f of cfg.bankFields) out.push({ field: `bank.${f.key}`, label: f.label, section: 'bank' });
  out.push(
    { field: 'transaction.dailyLimit', label: `Daily transaction limit (${cfg.currency})`, section: 'transaction' },
    { field: 'transaction.minTransactionValue', label: `Minimum transaction value (${cfg.currency})`, section: 'transaction' },
  );
  for (let i = 0; i < FORM_DIRECTORS; i++) {
    const n = `Director ${i + 1}`;
    out.push(
      { field: `directors.${i}.name`, label: `${n}: name`, section: 'directors' },
      { field: `directors.${i}.nationality`, label: `${n}: nationality`, section: 'directors' },
      { field: `directors.${i}.idNumber`, label: `${n}: ${cfg.directors.idLabel}`, section: 'directors' },
      { field: `directors.${i}.contactNumber`, label: `${n}: contact number`, section: 'directors' },
    );
  }
  return out;
}

/** The current value at a path, as text ('' when empty). */
export function valueAt(data: ApplicationData, path: string): string {
  const [section, key, sub] = path.split('.');
  if (section === 'directors') {
    const d = data.directors[Number(key)];
    return d ? String((d as unknown as Record<string, string>)[sub] ?? '') : '';
  }
  const v = (data as unknown as Record<string, Record<string, unknown>>)[section]?.[key];
  return v === null || v === undefined ? '' : String(v);
}

let uid = 0;
const newId = () => `x${Date.now().toString(36)}${uid++}`;

/** Writes the chosen values into a copy of the data. Director rows are added as needed. */
export function applyValues(data: ApplicationData, values: { field: string; value: string }[]): ApplicationData {
  const d = structuredClone(data);
  for (const { field, value } of values) {
    const [section, key, sub] = field.split('.');
    if (section === 'directors') {
      const i = Number(key);
      while (d.directors.length <= i) d.directors.push({ id: newId(), name: '', contactNumber: '', nationality: '', profileUrl: '', idNumber: '' });
      (d.directors[i] as unknown as Record<string, string>)[sub] = value;
    } else if (section === 'transaction') {
      const n = Number(value.replace(/,/g, ''));
      (d.transaction as unknown as Record<string, unknown>)[key] = value.trim() === '' || !Number.isFinite(n) ? null : n;
    } else if (section === 'contact' && key === 'currentAddress') {
      d.contact.currentAddress = value;
      if (value) d.contact.sameAsRegistered = false;
    } else {
      (d as unknown as Record<string, Record<string, string>>)[section][key] = value;
    }
  }
  return d;
}

/** Per applied field: still as extracted, or changed after. */
export function provenance(data: ApplicationData): Map<string, 'document' | 'edited'> {
  const out = new Map<string, 'document' | 'edited'>();
  for (const f of data.extraction?.fields ?? []) out.set(f.field, same(valueAt(data, f.field), f.value) ? 'document' : 'edited');
  return out;
}

const same = (a: string, b: string) => a.trim().replace(/\s+/g, ' ') === b.trim().replace(/\s+/g, ' ');

// ----------------------------------------------------------- normalising raw values

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Turns raw text from a document into form values, with a confidence and a note for each. */
export function normalise(country: string, raw: Record<string, string>, base: Confidence = 'high'): ExtractedValue[] {
  const cfg = ONBOARDING_COUNTRIES[country];
  const out: ExtractedValue[] = [];
  for (const f of prefillFields(country)) {
    let value = (raw[f.field] ?? '').replace(/\s+/g, ' ').trim();
    if (!value) continue;
    let confidence: Confidence = base;
    let note: string | undefined;
    const key = f.field.split('.')[1];
    if (f.field === 'business.incorporationDate') {
      const iso = toIsoDate(value);
      if (iso) {
        if (iso !== value) note = `Read as ${value}`;
        value = iso;
      } else {
        confidence = 'low';
        note = 'Not a date we recognise. Check it.';
      }
    } else if (f.field === 'business.businessType') {
      const match = cfg.businessTypes.find((t) => t.toLowerCase() === value.toLowerCase());
      if (match) value = match;
      else {
        confidence = 'low';
        note = `Not a company type for ${cfg.name}. Choose one in the form.`;
      }
    } else if (f.field === 'business.industry') {
      const match = INDUSTRIES.find((t) => t.toLowerCase() === value.toLowerCase());
      if (match) value = match;
      else {
        confidence = 'low';
        note = 'Not in the list of business natures. Choose one in the form.';
      }
    } else if (f.section === 'transaction') {
      const n = Number(value.replace(/[^\d.]/g, ''));
      if (value.replace(/[^\d.]/g, '') && Number.isFinite(n)) {
        if (String(n) !== value) note = `Read as ${value}`;
        value = String(n);
      } else {
        confidence = 'low';
        note = 'Not a number.';
      }
    } else if (f.field === 'business.website' && !/^https?:\/\//i.test(value)) {
      value = `https://${value}`;
      note = 'Added https://';
    } else if (['localRegistrationNumber', 'taxId', 'accountNumber'].includes(key)) {
      const compact = value.replace(/[\s-]/g, '');
      if (compact !== value) note = `Read as ${value}`;
      value = compact;
    }
    out.push({ ...f, value, confidence, ...(note ? { note } : {}) });
  }
  return out;
}

function toIsoDate(v: string): string | null {
  let m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); // DD/MM/YYYY (Malaysia, Indonesia, Vietnam)
  if (m) return valid(+m[3], +m[2], +m[1]);
  m = v.match(/^(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\s+(\d{4})$/); // 12 April 2019
  if (m && MONTHS.includes(m[2].toLowerCase())) return valid(+m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
  return null;
}

function valid(y: number, mo: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Compares a document's identity with the global profile. */
export function identityWarnings(merchant: Pick<GlobalMerchant, 'legalName' | 'registrationCountry' | 'registrationNumber'>, country: string, doc: { legalName?: string; registrationNumber?: string }): string[] {
  const out: string[] = [];
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (doc.legalName && norm(doc.legalName) !== norm(merchant.legalName)) out.push(`The document names “${doc.legalName}”, but the merchant is “${merchant.legalName}”.`);
  if (doc.registrationNumber && merchant.registrationCountry === country && norm(doc.registrationNumber) !== norm(merchant.registrationNumber)) {
    out.push(`The registration number in the document (${doc.registrationNumber}) differs from the global profile (${merchant.registrationNumber}).`);
  }
  return out;
}

// ----------------------------------------------------------------- SSM (simulated)

/**
 * SIMULATED SSM company profile reading (Malaysia). This prototype doesn't read scanned or
 * government documents; it returns sample values built around the merchant's own name and number
 * so the review step can be tried. A real build would use a document-AI service.
 */
export function simulateSsmExtraction(merchant: Pick<GlobalMerchant, 'legalName' | 'registrationCountry' | 'registrationNumber'>, fileName: string): ExtractionResult {
  const regNo = merchant.registrationCountry === 'MY' && /^\d{12}$/.test(merchant.registrationNumber) ? merchant.registrationNumber : '201901012345';
  const raw: Record<string, string> = {
    'business.localRegistrationNumber': regNo,
    'business.incorporationDate': '12/04/2019',
    'business.businessType': /berhad/i.test(merchant.legalName) && !/sdn/i.test(merchant.legalName) ? 'Berhad' : 'Sdn Bhd',
    'business.address': 'Level 12, Menara Sample, Jalan Sultan Ismail, 50250 Kuala Lumpur',
    'directors.0.name': 'Ahmad bin Ismail',
    'directors.0.nationality': 'Malaysian',
    'directors.0.idNumber': '800101-14-5678',
    'directors.1.name': 'Tan Mei Ling',
    'directors.1.nationality': 'Malaysian',
    'directors.1.idNumber': '850315-10-1234',
  };
  const values = normalise('MY', raw, 'medium').map((v) =>
    v.field === 'business.localRegistrationNumber' ? { ...v, confidence: 'high' as Confidence } : v.field === 'business.address' ? { ...v, confidence: 'low' as Confidence, note: 'Address lines are often split across the page. Check it.' } : v,
  );
  return { source: 'ssm_profile', fileName, simulated: true, country: 'MY', values, warnings: identityWarnings(merchant, 'MY', { legalName: merchant.legalName, registrationNumber: regNo }) };
}
