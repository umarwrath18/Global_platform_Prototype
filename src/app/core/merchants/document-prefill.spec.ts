import { describe, expect, it } from 'vitest';
import { emptyApplicationData } from './application-rules';
import { applyValues, normalise, provenance, simulateSsmExtraction, valueAt } from './document-prefill';
import { buildMobiForm, PrefillError, readMobiForm } from './mobi-form-pdf';

const merchant = { legalName: 'Acme Learning Sdn Bhd', registrationCountry: 'MY', registrationNumber: '202401000001' };

describe('Pre-fill from a document', () => {
  it('reads every field of a filled Mobi form exactly, and checks identity against the global profile', async () => {
    const pdf = await buildMobiForm('MY', merchant, true);
    const r = await readMobiForm(pdf, 'acme-form.pdf', 'MY', merchant);
    expect(r).toMatchObject({ source: 'mobi_form', simulated: false, country: 'MY' });
    const v = Object.fromEntries(r.values.map((x) => [x.field, x.value]));
    expect(v).toMatchObject({
      'business.tradingName': 'Acme Learning',
      'business.localRegistrationNumber': '202401000001',
      'business.incorporationDate': '2019-04-12',
      'business.businessType': 'Sdn Bhd',
      'business.website': 'https://www.acmelearning.example',
      'bank.accountNumber': '514012345678',
      'transaction.dailyLimit': '50000',
      'directors.1.name': 'Tan Mei Ling',
    });
    expect(r.values.every((x) => x.confidence === 'high')).toBe(true);
    expect(r.warnings).toEqual([]);

    // Someone else's form: flagged.
    const other = await readMobiForm(pdf, 'f.pdf', 'MY', { ...merchant, legalName: 'Other Co Sdn Bhd' });
    expect(other.warnings[0]).toMatch(/Other Co Sdn Bhd/);
  });

  it('refuses a blank form, another country’s form and a PDF without form fields', async () => {
    await expect(readMobiForm(await buildMobiForm('MY', merchant), 'blank.pdf', 'MY', merchant)).rejects.toThrow(/empty/);
    await expect(readMobiForm(await buildMobiForm('ID', merchant, true), 'id.pdf', 'MY', merchant)).rejects.toThrow(/for Indonesia/);
    const { PDFDocument } = await import('pdf-lib');
    const plain = await PDFDocument.create();
    plain.addPage();
    await expect(readMobiForm(await plain.save(), 'scan.pdf', 'MY', merchant)).rejects.toBeInstanceOf(PrefillError);
    await expect(readMobiForm(new TextEncoder().encode('not a pdf'), 'x.pdf', 'MY', merchant)).rejects.toThrow(/couldn't open/);
  });

  it('normalises values and lowers confidence for ones that need checking', () => {
    const v = normalise('MY', { 'business.incorporationDate': '31/02/2019', 'business.businessType': 'GmbH', 'business.industry': 'retail & E-COMMERCE', 'business.taxId': 'C 258-1234' });
    const by = Object.fromEntries(v.map((x) => [x.field, x]));
    expect(by['business.incorporationDate'].confidence).toBe('low');
    expect(by['business.businessType'].confidence).toBe('low');
    expect(by['business.industry']).toMatchObject({ value: 'Retail & e-commerce', confidence: 'high' });
    expect(by['business.taxId'].value).toBe('C2581234');
  });

  it('applies chosen values (adding director rows) and tracks what was changed after', () => {
    let d = applyValues(emptyApplicationData('MY'), [
      { field: 'business.taxId', value: 'C1' },
      { field: 'directors.1.name', value: 'Tan' },
      { field: 'transaction.dailyLimit', value: '50000' },
    ]);
    expect(d.directors).toHaveLength(2);
    expect(d.transaction.dailyLimit).toBe(50000);
    d.extraction = { source: 'mobi_form', fileName: 'f.pdf', simulated: false, extractedAt: 0, by: 'X', warnings: [], fields: ['business.taxId', 'directors.1.name', 'transaction.dailyLimit'].map((f) => ({ field: f, label: f, value: valueAt(d, f) })) };
    d = applyValues(d, [{ field: 'business.taxId', value: 'C2' }]);
    expect([...provenance(d)]).toEqual([['business.taxId', 'edited'], ['directors.1.name', 'document'], ['transaction.dailyLimit', 'document']]);
  });

  it('labels the SSM profile reading as simulated', () => {
    const r = simulateSsmExtraction({ ...merchant, registrationNumber: '201901012345' }, 'ssm.pdf');
    expect(r.simulated).toBe(true);
    expect(r.values.find((v) => v.field === 'business.localRegistrationNumber')!.value).toBe('201901012345');
  });
});
