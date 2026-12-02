import type { PDFFont, PDFPage } from 'pdf-lib';
import { ExtractionResult, FORM_DIRECTORS, identityWarnings, normalise, prefillFields } from './document-prefill';
import { GlobalMerchant } from './merchant-models';
import { ONBOARDING_COUNTRIES } from './onboarding-config';

// Mobi's fillable application form (PDF), one per country. The merchant fills it in any PDF
// reader; Customer Support uploads it and the form fields are read exactly (no OCR needed).
// pdf-lib is loaded only when a form is built or read.

export const FORM_VERSION = 'v1';
export const formId = (country: string) => `MOBI-APP-${country}-${FORM_VERSION}`;

/** PDF field names can't contain dots (they mean nesting), so paths use "__". */
const pdfName = (path: string) => path.replace(/\./g, '__');
const pathOf = (name: string) => name.replace(/__/g, '.');

export class PrefillError extends Error {}

type Merchant = Pick<GlobalMerchant, 'legalName' | 'registrationCountry' | 'registrationNumber'>;

/** Builds the blank form (or one filled with sample values, for trying the flow). */
export async function buildMobiForm(country: string, merchant: Merchant, sample = false): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const cfg = ONBOARDING_COUNTRIES[country];
  const doc = await PDFDocument.create();
  doc.setTitle(`Mobi merchant application · ${cfg.name}`);
  doc.setAuthor('Mobi');
  doc.setKeywords(['MOBI-APP', country, FORM_VERSION, formId(country)]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const form = doc.getForm();
  const values = sample ? sampleValues(country, merchant) : {};

  const W = 595, H = 842, M = 48, GAP = 16, COL = (W - 2 * M - GAP) / 2;
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;
  const ink = rgb(0.07, 0.11, 0.2), muted = rgb(0.4, 0.45, 0.52), line = rgb(0.75, 0.79, 0.85);
  const text = (t: string, x: number, size: number, f: PDFFont = font, color = ink) => page.drawText(t, { x, y, size, font: f, color });
  const ensure = (h: number) => {
    if (y - h < M) {
      page = doc.addPage([W, H]);
      y = H - M;
    }
  };

  text('mobi', M, 20, bold, rgb(0.05, 0.36, 0.73));
  y -= 26;
  text(`Merchant application · ${cfg.name}`, M, 16, bold);
  y -= 16;
  text(`Form ${formId(country)}. Fill in this PDF and return it to your Mobi Customer Support contact.`, M, 9, font, muted);
  y -= 12;
  text('Use the PDF itself (not a printout or scan) so the details can be read. Mobi still checks every value.', M, 9, font, muted);
  y -= 10;
  const id = form.createTextField('mobi__form');
  id.setText(formId(country));
  id.enableReadOnly();
  id.addToPage(page, { x: W - M - 150, y: H - M - 8, width: 150, height: 14, font, borderWidth: 0, textColor: muted });
  id.setFontSize(7);

  let col = 0;
  const field = (path: string, label: string, wide = false) => {
    const width = wide ? W - 2 * M : COL;
    if (wide && col === 1) {
      col = 0;
      y -= 40;
    }
    if (col === 0) ensure(42);
    const x = M + (wide ? 0 : col * (COL + GAP));
    page.drawText(label, { x, y: y - 10, size: 8.5, font, color: muted });
    const f = form.createTextField(pdfName(path));
    if (values[path]) f.setText(values[path]);
    f.addToPage(page, { x, y: y - 32, width, height: 18, font, borderColor: line, borderWidth: 1 });
    f.setFontSize(9);
    if (wide || col === 1) {
      col = 0;
      y -= 40;
    } else col = 1;
  };
  const section = (title: string) => {
    if (col === 1) {
      col = 0;
      y -= 40;
    }
    ensure(70);
    y -= 14;
    page.drawText(title, { x: M, y: y - 4, size: 11, font: bold, color: ink });
    page.drawLine({ start: { x: M, y: y - 9 }, end: { x: W - M, y: y - 9 }, thickness: 0.5, color: line });
    y -= 14;
  };

  section('Company');
  field('mobi.legalName', 'Registered company name (as in the registration certificate)', true);
  const byPath = new Map(prefillFields(country).map((f) => [f.field, f]));
  const hint = (p: string, extra: string) => `${byPath.get(p)!.label}${extra}`;
  field('business.tradingName', hint('business.tradingName', ''));
  field('business.localRegistrationNumber', hint('business.localRegistrationNumber', cfg.localRegistration.hint ? ` (${cfg.localRegistration.hint})` : ''));
  field('business.incorporationDate', hint('business.incorporationDate', ' (DD/MM/YYYY)'));
  field('business.businessType', hint('business.businessType', ` (${cfg.businessTypes.join(', ')})`.slice(0, 70)));
  field('business.taxId', hint('business.taxId', ''));
  if (cfg.secondaryTaxId) field('business.secondaryTaxId', hint('business.secondaryTaxId', ' (if any)'));
  field('business.website', hint('business.website', ''));
  field('business.industry', hint('business.industry', ' (e.g. Retail & e-commerce)'));
  field('business.address', hint('business.address', ''), true);

  section('Contact');
  field('contact.phone', 'Phone number (with country code)');
  field('contact.email', 'Email address');
  field('contact.currentAddress', 'Current address (leave empty if same as registered)', true);

  section('Settlement bank account');
  for (const b of cfg.bankFields) field(`bank.${b.key}`, `${b.label}${b.required ? '' : ' (optional)'}`);

  section('Transactions');
  field('transaction.dailyLimit', `Daily transaction limit (${cfg.currency})`);
  field('transaction.minTransactionValue', `Minimum transaction value (${cfg.currency}, optional)`);

  section('Directors');
  for (let i = 0; i < FORM_DIRECTORS; i++) {
    field(`directors.${i}.name`, `Director ${i + 1}: full name`);
    field(`directors.${i}.nationality`, `Director ${i + 1}: nationality`);
    field(`directors.${i}.idNumber`, `Director ${i + 1}: ${cfg.directors.idLabel}`);
    field(`directors.${i}.contactNumber`, `Director ${i + 1}: contact number`);
  }
  if (col === 1) y -= 40;
  ensure(30);
  page.drawText('Documents (company registration, director IDs, bank proof) are uploaded separately.', { x: M, y: y - 14, size: 8.5, font, color: muted });
  return doc.save();
}

/** Reads a filled Mobi form. Throws PrefillError with a message for the user when it can't. */
export async function readMobiForm(bytes: ArrayBuffer | Uint8Array, fileName: string, country: string, merchant: Merchant): Promise<ExtractionResult> {
  const { PDFDocument, PDFTextField } = await import('pdf-lib');
  const cfg = ONBOARDING_COUNTRIES[country];
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    const msg = String((e as Error)?.message ?? '');
    throw new PrefillError(/encrypt/i.test(msg) ? 'This PDF is password-protected. Remove the password and upload it again.' : "We couldn't open this file as a PDF.");
  }
  const raw: Record<string, string> = {};
  for (const f of doc.getForm().getFields()) {
    if (f instanceof PDFTextField) raw[pathOf(f.getName())] = f.getText() ?? '';
  }
  const id = raw['mobi.form'] || (doc.getKeywords() ?? '').split(/[\s,]+/).find((k) => k.startsWith('MOBI-APP-')) || '';
  if (!id) {
    throw new PrefillError(
      Object.keys(raw).length
        ? "This PDF isn't a Mobi application form."
        : "This PDF has no form fields to read. Upload the filled Mobi form itself, not a printout or scan, or type the details instead.",
    );
  }
  const formCountry = id.split('-')[2];
  if (formCountry !== country) {
    throw new PrefillError(`This form is for ${ONBOARDING_COUNTRIES[formCountry]?.name ?? formCountry}. Upload the ${cfg.name} form.`);
  }
  const values = normalise(country, raw, 'high');
  if (!values.length) throw new PrefillError('The form is empty. Ask the merchant to fill it in, or type the details instead.');
  return {
    source: 'mobi_form',
    fileName,
    simulated: false,
    country,
    values,
    warnings: identityWarnings(merchant, country, { legalName: raw['mobi.legalName']?.trim() || undefined, registrationNumber: raw['business.localRegistrationNumber']?.replace(/[\s-]/g, '') || undefined }),
  };
}

/** Sample answers for "Download a filled sample" (plain ASCII so the PDF fonts can show them). */
function sampleValues(country: string, merchant: Merchant): Record<string, string> {
  const name = merchant.legalName.replace(/[^\x20-\x7E]/g, '');
  const brand = name.replace(/\b(sdn\.? bhd\.?|berhad|pt|tbk|llc|jsc|co\.?,? ltd\.?|company limited)\b/gi, '').replace(/[.,]/g, '').trim() || 'Sample Trading';
  const slug = brand.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'sample';
  const sameReg = merchant.registrationCountry === country ? merchant.registrationNumber : '';
  const common = {
    'mobi.legalName': name,
    'business.tradingName': brand,
    'business.website': `www.${slug}.example`,
    'business.industry': 'Retail & e-commerce',
    'contact.email': `finance@${slug}.example`,
    'bank.accountName': name,
    'transaction.minTransactionValue': '1',
  };
  const per: Record<string, Record<string, string>> = {
    MY: {
      'business.localRegistrationNumber': /^\d{12}$/.test(sameReg) ? sameReg : '201901012345',
      'business.incorporationDate': '12/04/2019',
      'business.businessType': 'Sdn Bhd',
      'business.taxId': 'C2581234567',
      'business.address': 'Level 8, Menara Sample, Jalan Ampang, 50450 Kuala Lumpur',
      'contact.phone': '+60 3 2161 0000',
      'bank.bankName': 'Maybank',
      'bank.accountNumber': '514012345678',
      'bank.swiftCode': 'MBBEMYKL',
      'transaction.dailyLimit': '50,000',
      'directors.0.name': 'Ahmad bin Ismail',
      'directors.0.nationality': 'Malaysian',
      'directors.0.idNumber': '800101-14-5678',
      'directors.0.contactNumber': '+60 12 345 6789',
      'directors.1.name': 'Tan Mei Ling',
      'directors.1.nationality': 'Malaysian',
      'directors.1.idNumber': '850315-10-1234',
      'directors.1.contactNumber': '+60 16 222 3344',
    },
    ID: {
      'business.localRegistrationNumber': /^\d{13}$/.test(sameReg) ? sameReg : '9120001234567',
      'business.incorporationDate': '03/02/2020',
      'business.businessType': 'PT',
      'business.taxId': '012345678901234',
      'business.address': 'Jl. Jend. Sudirman Kav. 52, Jakarta Selatan 12190',
      'contact.phone': '+62 21 5050 1234',
      'bank.bankName': 'Bank Central Asia',
      'bank.accountNumber': '1234567890',
      'bank.bankCode': '014',
      'transaction.dailyLimit': '750,000,000',
      'directors.0.name': 'Budi Santoso',
      'directors.0.nationality': 'Indonesian',
      'directors.0.idNumber': '3171234567890001',
      'directors.0.contactNumber': '+62 812 3456 7890',
    },
    VN: {
      'business.localRegistrationNumber': /^\d{10}$/.test(sameReg) ? sameReg : '0312345678',
      'business.incorporationDate': '15/06/2018',
      'business.businessType': 'Single-member LLC',
      'business.taxId': '0312345678',
      'business.address': '12 Nguyen Hue, Ben Nghe Ward, District 1, Ho Chi Minh City',
      'contact.phone': '+84 28 3822 1234',
      'bank.bankName': 'Vietcombank',
      'bank.branch': 'Ho Chi Minh City',
      'bank.accountNumber': '0071001234567',
      'bank.swiftCode': 'BFTVVNVX',
      'transaction.dailyLimit': '1,000,000,000',
      'directors.0.name': 'Nguyen Van An',
      'directors.0.nationality': 'Vietnamese',
      'directors.0.idNumber': '079190001234',
      'directors.0.contactNumber': '+84 90 555 1234',
    },
  };
  return { ...common, ...(per[country] ?? {}) };
}
