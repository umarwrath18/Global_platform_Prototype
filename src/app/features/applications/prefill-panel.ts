import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { AuthService } from '../../core/auth/auth.service';
import { documentFileError, registeredInCountry } from '../../core/merchants/application-rules';
import { Confidence, ExtractedValue, ExtractionResult, PREFILL_SOURCE_LABEL, PrefillSource, provenance, simulateSsmExtraction, valueAt } from '../../core/merchants/document-prefill';
import { ApplicationData, CountryApplication, GlobalMerchant, SECTION_LABEL, SectionKey } from '../../core/merchants/merchant-models';
import { ONBOARDING_COUNTRIES } from '../../core/merchants/onboarding-config';
import { Icon } from '../../shared/icon';
import { fmtDateTime } from '../../shared/merchant-ui';
import { SideSheet } from '../../shared/side-sheet';

export interface PrefillApplied {
  result: ExtractionResult;
  values: ExtractedValue[];
  by: string;
  /** Attach the uploaded file as this document type (SSM profile). */
  attach: { type: string; file: File } | null;
}

const CONF_LABEL: Record<Confidence, string> = { high: 'Exact', medium: 'Check', low: 'Needs review' };

/**
 * "Fill in manually or pre-fill from a document" on a country application. Reads the Mobi
 * application form (fillable PDF) exactly; the Malaysian SSM profile reading is simulated. Every
 * value is reviewed before it is applied.
 */
@Component({
  selector: 'app-prefill-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet],
  template: `
    <section class="pf panel-card" aria-labelledby="pf-title">
      <div class="pf-main">
        <span class="pf-icon" aria-hidden="true"><app-icon name="file" [size]="20" /></span>
        <div class="pf-text">
          <h2 id="pf-title">Fill in manually, or pre-fill from a document</h2>
          @if (summary(); as s) {
            <p>
              <strong>{{ s.count }} field{{ s.count === 1 ? '' : 's' }}</strong> pre-filled from {{ s.file }} ({{ sourceLabel[s.source] }}{{ s.simulated ? ', simulated' : '' }}) · {{ dateTime(s.at) }}
              @if (s.changed) { · <span class="pf-changed">{{ s.changed }} changed after</span>}
            </p>
          } @else {
            <p>Type the details in the sections below, or upload a document and review what we read. Nothing is filled until you confirm.</p>
          }
        </div>
        <div class="pf-actions">
          <label class="btn" [class.disabled]="busy()">
            <app-icon name="upload" [size]="15" />{{ busy() === 'mobi_form' ? 'Reading…' : 'Upload Mobi form' }}
            <input type="file" accept=".pdf,application/pdf" hidden [disabled]="!!busy()" (change)="upload('mobi_form', $any($event.target))" />
          </label>
          @if (country() === 'MY') {
            <label class="btn" [class.disabled]="busy()" title="Simulated in this prototype">
              <app-icon name="upload" [size]="15" />{{ busy() === 'ssm_profile' ? 'Reading…' : 'Upload SSM profile' }}
              <input type="file" accept=".pdf,.jpg,.jpeg,.png" hidden [disabled]="!!busy()" (change)="upload('ssm_profile', $any($event.target))" />
            </label>
          }
        </div>
      </div>
      <p class="pf-links">
        Mobi application form for {{ countryName() }}:
        <button type="button" class="link-button" (click)="download(false)">Download blank form (PDF)</button>
        ·
        <button type="button" class="link-button" (click)="download(true)">Download a filled sample</button>
        <span class="muted"> · Send the blank form to the merchant to fill in, then upload it here.</span>
      </p>
      @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
    </section>

    @if (result(); as r) {
      <app-side-sheet size="wide" label="Review details from the document" (dismiss)="close()">
        <header class="sheet-head">
          <div class="sheet-titles">
            <p class="sheet-eyebrow">{{ sourceLabel[r.source] }}</p>
            <h2 class="sheet-title">Review what we read</h2>
            <p class="sheet-sub">{{ r.fileName }} · {{ r.values.length }} value{{ r.values.length === 1 ? '' : 's' }} found</p>
          </div>
          <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
        </header>
        <div class="sheet-body">
          @if (r.simulated) {
            <div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div><strong>Simulated reading.</strong> This prototype doesn't read scanned or government documents. These are sample values so you can try the review step. Check each one against the document.</div></div>
          } @else {
            <div class="alert info compact" role="note"><app-icon name="info" /><div>Read from the form fields of the PDF, exactly as typed. Mobi still validates every value in the form.</div></div>
          }
          @for (w of r.warnings; track w) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div><strong>Check the document.</strong> {{ w }}</div></div>}

          <div class="pf-bar">
            <span>{{ chosenCount() }} of {{ rows().length }} selected</span>
            <button type="button" class="link-button" (click)="selectAll(true)">Select all</button>
            <button type="button" class="link-button" (click)="selectAll(false)">Clear</button>
          </div>

          @for (g of groups(); track g.section) {
            <h3 class="pf-h">{{ sectionLabel[g.section] }}</h3>
            <div class="table-wrap">
              <table class="data-table pf-table">
                <thead><tr><th scope="col" class="pf-check"><span class="sr-only">Use</span></th><th scope="col">Field</th><th scope="col">From the document</th><th scope="col">Now in the form</th></tr></thead>
                <tbody>
                  @for (v of g.rows; track v.field) {
                    <tr [class.off]="!chosen().has(v.field)">
                      <td class="pf-check"><input type="checkbox" [id]="'pf-' + v.field" [checked]="chosen().has(v.field)" (change)="toggle(v.field, $any($event.target).checked)" [attr.aria-label]="'Use ' + v.label" /></td>
                      <td><label [for]="'pf-' + v.field">{{ v.label }}</label></td>
                      <td class="pf-val">
                        <span>{{ v.value }}</span>
                        <span class="pf-conf" [class]="'pf-conf ' + v.confidence">{{ confLabel[v.confidence] }}</span>
                        @if (v.note) {<div class="sub-line">{{ v.note }}</div>}
                      </td>
                      <td class="pf-val">
                        @if (current(v.field); as cur) {
                          @if (cur === v.value) {<span class="muted">Same</span>} @else {<span>{{ cur }}</span><div class="sub-line">{{ chosen().has(v.field) ? 'Will be replaced' : 'Kept' }}</div>}
                        } @else {<span class="muted">Empty</span>}
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }

          @if (r.source === 'ssm_profile') {
            <label class="pf-attach"><input type="checkbox" [checked]="attach()" (change)="attach.set($any($event.target).checked)" /> Also attach this file as the <strong>SSM company profile</strong> document</label>
          }
        </div>
        <footer class="sheet-foot">
          <span class="sheet-foot-note">Values with “Needs review” aren’t selected. Existing values are kept unless you select them.</span>
          <button type="button" class="btn" (click)="close()">Cancel</button>
          <button type="button" class="btn primary" [disabled]="!chosenCount()" (click)="apply()">Fill {{ chosenCount() }} field{{ chosenCount() === 1 ? '' : 's' }}</button>
        </footer>
      </app-side-sheet>
    }
  `,
  styles: `
    .pf { margin-bottom: 16px; padding: 16px 20px; }
    .pf-main { display: flex; gap: 14px; align-items: flex-start; flex-wrap: wrap; }
    .pf-icon { display: grid; place-items: center; width: 40px; height: 40px; border-radius: 10px; background: var(--mobi-blue-tint); color: var(--mobi-blue); flex: none; }
    .pf-text { flex: 1; min-width: 240px; }
    .pf-text h2 { margin: 0 0 4px; font-size: 15px; }
    .pf-text p { margin: 0; font-size: 13px; color: var(--text-muted); line-height: 1.5; }
    .pf-changed { color: var(--warning); font-weight: 600; }
    .pf-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .pf-actions .btn { cursor: pointer; }
    .pf-actions .btn.disabled { opacity: 0.6; pointer-events: none; }
    .pf-links { margin: 12px 0 0; font-size: 13px; }
    .pf-links .link-button { font-size: 13px; }
    .alert { margin-top: 12px; }
    .pf-bar { display: flex; gap: 14px; align-items: center; margin: 16px 0 4px; font-size: 13px; }
    .pf-bar span { flex: 1; color: var(--text-muted); }
    .pf-h { margin: 18px 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); }
    .table-wrap, .pf-h, .pf-bar, .alert, .pf-attach { flex: none; }
    .pf-table td { white-space: normal; vertical-align: top; }
    .pf-table td label { cursor: pointer; }
    .pf-check { width: 36px; }
    .pf-val { overflow-wrap: anywhere; min-width: 140px; }
    tr.off td:not(.pf-check) { opacity: 0.55; }
    .pf-conf { display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .pf-conf.high { background: var(--success-tint, #e7f6ee); color: var(--success, #137a43); }
    .pf-conf.medium { background: var(--mobi-blue-tint); color: var(--mobi-blue); }
    .pf-conf.low { background: var(--warning-tint, #fff4e0); color: var(--warning, #9a5b00); }
    .sub-line { font-size: 12px; color: var(--text-muted); }
    .pf-attach { display: flex; gap: 8px; align-items: center; margin-top: 16px; font-size: 13px; }
  `,
})
export class PrefillPanel {
  private readonly auth = inject(AuthService);
  readonly application = input.required<CountryApplication>();
  readonly merchant = input.required<GlobalMerchant>();
  readonly data = input.required<ApplicationData>();
  readonly applied = output<PrefillApplied>();

  protected readonly sourceLabel = PREFILL_SOURCE_LABEL;
  protected readonly confLabel = CONF_LABEL;
  protected readonly sectionLabel = SECTION_LABEL;
  protected readonly dateTime = fmtDateTime;
  protected readonly busy = signal<PrefillSource | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly result = signal<ExtractionResult | null>(null);
  protected readonly chosen = signal<Set<string>>(new Set());
  protected readonly attach = signal(true);
  private file: File | null = null;

  protected readonly country = computed(() => this.application().country);
  protected readonly countryName = computed(() => ONBOARDING_COUNTRIES[this.country()].name);
  /** The registration number comes from the global profile when registered in this country. */
  private readonly lockedFields = computed(() => (registeredInCountry(this.merchant(), this.country()) ? new Set(['business.localRegistrationNumber']) : new Set<string>()));

  protected readonly rows = computed(() => (this.result()?.values ?? []).filter((v) => !this.lockedFields().has(v.field)));
  protected readonly groups = computed(() => {
    const out: { section: SectionKey; rows: ExtractedValue[] }[] = [];
    for (const v of this.rows()) {
      const g = out.find((x) => x.section === v.section) ?? (out.push({ section: v.section, rows: [] }), out[out.length - 1]);
      g.rows.push(v);
    }
    return out;
  });
  protected readonly chosenCount = computed(() => this.rows().filter((v) => this.chosen().has(v.field)).length);

  protected readonly summary = computed(() => {
    const x = this.data().extraction;
    if (!x?.fields.length) return null;
    const p = provenance(this.data());
    return { count: x.fields.length, changed: [...p.values()].filter((s) => s === 'edited').length, file: x.fileName, source: x.source, simulated: x.simulated, at: x.extractedAt };
  });

  protected current(field: string) {
    return valueAt(this.data(), field);
  }

  protected async upload(source: PrefillSource, input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.error.set(null);
    const problem = documentFileError(file.name, Math.max(1, Math.round(file.size / 1024)));
    if (problem) return this.error.set(`${file.name}: ${problem}`);
    if (source === 'mobi_form' && !/\.pdf$/i.test(file.name)) return this.error.set('The Mobi application form is a PDF. Upload the filled PDF.');
    this.busy.set(source);
    let PrefillErrorClass: (new (...a: never[]) => Error) | null = null;
    try {
      let r: ExtractionResult;
      if (source === 'mobi_form') {
        const { readMobiForm, PrefillError } = await import('../../core/merchants/mobi-form-pdf');
        PrefillErrorClass = PrefillError;
        r = await readMobiForm(await file.arrayBuffer(), file.name, this.country(), this.merchant());
      } else {
        await new Promise((res) => setTimeout(res, 600)); // a real reading service takes a moment
        r = simulateSsmExtraction(this.merchant(), file.name);
      }
      this.file = file;
      this.attach.set(true);
      // Pre-select values that are clear and don't overwrite something different.
      this.chosen.set(new Set(r.values.filter((v) => v.confidence !== 'low' && (!this.current(v.field) || this.current(v.field) === v.value)).map((v) => v.field)));
      this.result.set(r);
    } catch (e) {
      this.error.set(PrefillErrorClass && e instanceof PrefillErrorClass ? e.message : "We couldn't read this file. Try again, or type the details instead.");
    } finally {
      this.busy.set(null);
    }
  }

  protected toggle(field: string, on: boolean) {
    this.chosen.update((s) => {
      const n = new Set(s);
      if (on) n.add(field);
      else n.delete(field);
      return n;
    });
  }

  protected selectAll(on: boolean) {
    this.chosen.set(on ? new Set(this.rows().map((v) => v.field)) : new Set());
  }

  protected close() {
    this.result.set(null);
    this.file = null;
  }

  protected apply() {
    const r = this.result();
    if (!r) return;
    this.applied.emit({
      result: r,
      values: this.rows().filter((v) => this.chosen().has(v.field)),
      by: this.auth.session()?.user.name ?? 'Customer Support',
      attach: r.source === 'ssm_profile' && this.attach() && this.file ? { type: 'ssm_profile', file: this.file } : null,
    });
    this.close();
  }

  protected async download(sample: boolean) {
    this.error.set(null);
    try {
      const { buildMobiForm, formId } = await import('../../core/merchants/mobi-form-pdf');
      const bytes = await buildMobiForm(this.country(), this.merchant(), sample);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${formId(this.country())}${sample ? '-sample' : ''}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch {
      this.error.set("We couldn't create the form. Please try again.");
    }
  }
}
