import { ChangeDetectionStrategy, Component, inject, output, signal } from '@angular/core';
import { ErrorTaxonomyApi, IMPORT_COLUMNS, IMPORT_TEMPLATE, parseCsv, toErrorApiError } from '../../core/errors/error-api.service';
import { ImportRowResult } from '../../core/errors/error-taxonomy';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';

const v = (e: Event) => (e.target as HTMLInputElement).value;
const REASON_HINT = 'At least 5 characters. Kept in the audit trail.';

/** Field errors from a 422, keyed by field. */
function fieldErrors(e: unknown): { message: string | null; fields: Record<string, string> } {
  const err = toErrorApiError(e);
  const fields: Record<string, string> = {};
  for (const x of err.errors ?? []) fields[x.field] = x.message;
  return { message: Object.keys(fields).length ? null : (err.message ?? "That didn't work. Please try again."), fields };
}

// ------------------------------------------------------------------ bulk import (the only way to change mappings in the UI)

@Component({
  selector: 'app-import-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SideSheet, Icon],
  styleUrls: ['../hosts/hosts.scss', './errors.scss'],
  template: `
<app-side-sheet size="wide" label="Import host error mappings" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles">
      <p class="sheet-eyebrow">Error codes · Host mappings</p>
      <h2 class="sheet-title">Import host error mappings</h2>
      <p class="sheet-sub">Add a host's error list in one go, without a code change. Every row is checked before anything is saved.</p>
    </div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    <div class="f-field">
      <label for="im-csv">CSV rows <span class="req">*</span></label>
      <textarea id="im-csv" class="f-input mono er-csv" rows="7" spellcheck="false" [value]="text()" (input)="text.set(v($event)); preview.set(null)"></textarea>
      <p class="f-hint">Columns: <span class="mono">{{ columns }}</span>. Host = the Host code (e.g. PBB) or MOBI. Leave country, method or flow empty for host-wide. Match = code or message. <button type="button" class="link-button" (click)="useTemplate()">Use the sample rows</button></p>
    </div>
    <div class="er-file"><label class="btn sm"><app-icon name="upload" [size]="14" />Choose CSV file<input type="file" accept=".csv,text/csv" class="sr-only" (change)="readFile($event)" /></label>@if (fileName()) {<span class="muted">{{ fileName() }}</span>}</div>
    @if (parseError(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}

    @if (preview(); as p) {
      <div class="er-preview-sum" aria-live="polite">
        <span class="status success">{{ count('ok') }} ready</span>
        @if (count('duplicate')) {<span class="status warning">{{ count('duplicate') }} already mapped</span>}
        @if (count('error')) {<span class="status danger">{{ count('error') }} with errors</span>}
        <span class="muted">Only ready rows are saved.</span>
      </div>
      <div class="table-wrap">
        <table class="data-table er-table">
          <thead><tr><th scope="col">Row</th><th scope="col">Host</th><th scope="col">Scope</th><th scope="col">Host error</th><th scope="col">Mobi error</th><th scope="col">Result</th></tr></thead>
          <tbody>
            @for (r of p; track r.row) {
              <tr>
                <td>{{ r.row }}</td>
                <td>{{ r.input['host'] }}</td>
                <td class="wrap">{{ scope(r) }}</td>
                <td class="wrap">@if (r.input['host_error_code']) {<strong class="mono">{{ r.input['host_error_code'] }}</strong> }{{ r.input['host_error_message'] }}</td>
                <td class="mono">{{ r.input['mobi_error_code'] }}</td>
                <td class="wrap"><span [class]="tone(r.result)">{{ r.result === 'ok' ? (r.mappingId ? 'Saved ' + r.mappingId : 'Ready') : r.result === 'duplicate' ? 'Already mapped' : 'Error' }}</span>@for (m of r.messages; track $index) {<span class="sub-line">{{ m }}</span>}</td>
              </tr>
            }
          </tbody>
        </table>
      </div>
      @if (count('ok')) {
        <div class="f-field">
          <label for="im-reason">Reason <span class="req">*</span></label>
          <textarea id="im-reason" class="f-input" rows="2" maxlength="500" [class.invalid]="!!reasonError()" [value]="reason()" (input)="reason.set(v($event))"></textarea>
          @if (reasonError(); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">{{ reasonHint }} Applies to every imported row.</p>}
        </div>
      }
    }
    @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
  </div>
  <footer class="sheet-foot">
    <span class="sheet-foot-note"></span>
    <button type="button" class="btn" (click)="close()" [disabled]="busy()">Cancel</button>
    @if (!preview()) {
      <button type="button" class="btn primary" (click)="check()" [disabled]="busy() || !text().trim()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Check rows</button>
    } @else {
      <button type="button" class="btn primary" (click)="commit()" [disabled]="busy() || !count('ok')">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Import {{ count('ok') }} row{{ count('ok') === 1 ? '' : 's' }}</button>
    }
  </footer>
</app-side-sheet>
  `,
})
export class ImportSheet {
  private readonly api = inject(ErrorTaxonomyApi);
  readonly imported = output<number>();
  readonly closed = output<void>();

  protected readonly v = v;
  protected readonly columns = IMPORT_COLUMNS.join(', ');
  protected readonly reasonHint = REASON_HINT;
  protected readonly text = signal('');
  protected readonly fileName = signal('');
  protected readonly preview = signal<ImportRowResult[] | null>(null);
  protected readonly reason = signal('');
  protected readonly reasonError = signal<string | null>(null);
  protected readonly parseError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);

  protected scope(r: ImportRowResult) {
    return [r.input['country'], r.input['method'], r.input['flow']].filter(Boolean).join(' · ') || 'Host-wide';
  }

  protected count(r: ImportRowResult['result']) {
    return (this.preview() ?? []).filter((x) => x.result === r).length;
  }

  protected tone(r: ImportRowResult['result']) {
    return r === 'ok' ? 'status success' : r === 'duplicate' ? 'status warning' : 'status danger';
  }

  protected useTemplate() {
    this.text.set(IMPORT_TEMPLATE);
    this.preview.set(null);
  }

  protected async readFile(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    if (f.size > 200_000) return this.parseError.set('That file is too large. Import up to 500 rows at a time.');
    this.fileName.set(f.name);
    this.text.set(await f.text());
    this.preview.set(null);
  }

  private rows() {
    this.parseError.set(null);
    const rows = parseCsv(this.text());
    if (!rows.length) this.parseError.set('Add a header row and at least one data row.');
    else if (!('host' in rows[0]) || !('mobi_error_code' in rows[0])) this.parseError.set(`The header row needs these columns: ${this.columns}.`);
    else return rows;
    return null;
  }

  protected async check() {
    const rows = this.rows();
    if (!rows) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      this.preview.set((await this.api.importMappings(rows, false)).rows);
    } catch (e) {
      this.error.set(fieldErrors(e).message ?? 'Check the rows and try again.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async commit() {
    const rows = this.rows();
    if (!rows) return;
    this.busy.set(true);
    this.error.set(null);
    this.reasonError.set(null);
    try {
      const res = await this.api.importMappings(rows, true, this.reason());
      this.preview.set(res.rows);
      if (res.saved) this.imported.emit(res.saved);
    } catch (e) {
      const f = fieldErrors(e);
      this.reasonError.set(f.fields['reason'] ?? null);
      this.error.set(f.fields['reason'] ? null : f.message);
    } finally {
      this.busy.set(false);
    }
  }

  protected close() {
    if (!this.busy()) this.closed.emit();
  }
}

// ------------------------------------------------------------------ unmapped error
