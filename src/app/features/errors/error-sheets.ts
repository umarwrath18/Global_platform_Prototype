import { ChangeDetectionStrategy, Component, computed, inject, input, OnInit, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ErrorTaxonomyApi, IMPORT_COLUMNS, IMPORT_TEMPLATE, parseCsv, toErrorApiError } from '../../core/errors/error-api.service';
import {
  CERTAINTY_LABEL,
  CLASSIFICATION_LABEL,
  ERROR_CATEGORIES,
  ErrorAuditEntry,
  ErrorFlow,
  ErrorTaxonomyResponse,
  ImportRowResult,
  MappingView,
  MATCH_LABEL,
  MatchType,
  maskHostText,
  MOBI_HOST_ID,
  MobiErrorView,
  RETRIABLE_LABEL,
  UNMAPPED_STATUS_LABEL,
  UnmappedView,
} from '../../core/errors/error-taxonomy';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';
import { fmtWhen } from '../hosts/host-ui';

const v = (e: Event) => (e.target as HTMLInputElement).value;
const REASON_HINT = 'At least 5 characters. Kept in the audit trail.';

/** Field errors from a 422, keyed by field. */
function fieldErrors(e: unknown): { message: string | null; fields: Record<string, string> } {
  const err = toErrorApiError(e);
  const fields: Record<string, string> = {};
  for (const x of err.errors ?? []) fields[x.field] = x.message;
  return { message: Object.keys(fields).length ? null : (err.message ?? "That didn't work. Please try again."), fields };
}

// ------------------------------------------------------------------ audit list (shared)

@Component({
  selector: 'app-error-history',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['./errors.scss'],
  template: `
    <h3 class="er-sec">History</h3>
    @if (items() === null) {
      <p class="muted">Loading…</p>
    } @else if (!items()!.length) {
      <p class="muted">No changes recorded.</p>
    } @else {
      <ol class="er-history">
        @for (a of items(); track a.id) {
          <li>
            <div class="er-h-head"><strong>{{ a.action }}</strong><span class="muted">{{ when(a.at) }} · {{ a.actor }}</span></div>
            @for (c of a.changes; track $index) {<div class="er-change"><span class="muted">{{ c.field }}:</span> @if (c.from) {<s>{{ c.from }}</s> → }{{ c.to || '—' }}</div>}
            @if (a.reason) {<div class="er-reason">“{{ a.reason }}”</div>}
          </li>
        }
      </ol>
    }
  `,
})
export class ErrorHistory implements OnInit {
  private readonly api = inject(ErrorTaxonomyApi);
  readonly entity = input.required<ErrorAuditEntry['entity']>();
  readonly id = input.required<string>();
  protected readonly items = signal<ErrorAuditEntry[] | null>(null);
  protected readonly when = fmtWhen;

  async ngOnInit() {
    try {
      this.items.set(await this.api.audit(this.entity(), this.id()));
    } catch {
      this.items.set([]);
    }
  }
}

// ------------------------------------------------------------------ Mobi error

@Component({
  selector: 'app-mobi-error-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SideSheet, Icon, ErrorHistory],
  styleUrls: ['../hosts/hosts.scss', './errors.scss'],
  template: `
<app-side-sheet [size]="edit() ? 'editor' : 'detail'" [label]="title()" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles">
      <p class="sheet-eyebrow">Error codes · Mobi error</p>
      <h2 class="sheet-title">{{ title() }}</h2>
      @if (existing(); as e) {<p class="sheet-sub"><span [class]="e.status === 'active' ? 'status success' : 'status'">{{ e.status === 'active' ? 'Active' : 'Inactive' }}</span> · Version {{ e.version }} · Updated {{ when(e.updatedAt) }} by {{ e.updatedBy }}</p>}
      @else {<p class="sheet-sub">The code (ME-####) is issued when you save and is never reused.</p>}
    </div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>

  @if (!edit() && existing(); as e) {
    <div class="sheet-body">
      <dl class="er-dl">
        <div><dt>Description</dt><dd>{{ e.description }}</dd></div>
        <div><dt>Classification</dt><dd><span class="er-class" [class.tech]="e.classification === 'technical'">{{ classLabel[e.classification] }}</span></dd></div>
        <div><dt>Retriable</dt><dd><span class="er-retry" [class]="'er-retry r-' + e.retriable">{{ retryLabel[e.retriable] }}</span>@if (e.retryConditions) {<p class="er-cond">{{ e.retryConditions }}</p>}</dd></div>
        <div><dt>Outcome certainty</dt><dd>@if (e.certainty === 'unknown') {<span class="status warning">Unknown</span><p class="er-cond">The payment may have gone through. Check the status with the host before anyone advises another attempt.</p>} @else {Final: the payment did not go through.}</dd></div>
        <div><dt>Category</dt><dd>{{ e.category }}</dd></div>
        <div><dt>Suggested Support action</dt><dd>{{ e.supportAction || '—' }}</dd></div>
      </dl>
      <p class="er-meta-note">Reference data only. Retriable eligibility never triggers a retry or a route change.</p>

      <h3 class="er-sec">Host mappings ({{ mappings().length }})</h3>
      @if (!mappings().length) {
        <p class="muted">No host error maps to {{ e.code }} yet.</p>
      } @else {
        <ul class="er-maplist">
          @for (m of mappings(); track m.id) {
            <li><button type="button" class="er-maprow" (click)="openMapping.emit(m)"><strong>{{ m.hostName }}</strong><span>@if (m.hostCode) {<span class="mono">{{ m.hostCode }}</span> · }{{ m.hostMessage }}</span><span class="muted">{{ m.scopeLabel }}@if (m.status === 'inactive') { · Inactive}</span></button></li>
          }
        </ul>
      }
      <app-error-history entity="mobi_error" [id]="e.code" />
    </div>
    <footer class="sheet-foot">
      <span class="sheet-foot-note"></span>
      <button type="button" class="btn" (click)="close()">Close</button>
      @if (data().can.manage) {<button type="button" class="btn primary" (click)="startEdit()"><app-icon name="edit" [size]="16" />Edit</button>}
    </footer>
  } @else {
    <div class="sheet-body">
      <div class="f-field">
        <label for="me-msg">Standard message <span class="req">*</span></label>
        <input id="me-msg" class="f-input" maxlength="120" [class.invalid]="err('message')" [value]="message()" (input)="message.set(v($event))" />
        @if (err('message'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">One scenario per Mobi error, e.g. “Insufficient funds”.</p>}
      </div>
      <div class="f-field">
        <label for="me-desc">Description <span class="req">*</span></label>
        <textarea id="me-desc" class="f-input" rows="3" maxlength="600" [class.invalid]="err('description')" [value]="description()" (input)="description.set(v($event))"></textarea>
        @if (err('description'); as m) {<p class="f-error">{{ m }}</p>}
      </div>
      <fieldset class="f-field er-radios" [class.invalid]="err('classification')">
        <legend>Classification <span class="req">*</span></legend>
        <label><input type="radio" name="me-class" [checked]="classification() === 'technical'" (change)="classification.set('technical')" /><span><strong>Technical</strong> Connectivity, timeouts, system or integration failures.</span></label>
        <label><input type="radio" name="me-class" [checked]="classification() === 'non_technical'" (change)="classification.set('non_technical')" /><span><strong>Non-technical</strong> Validation, business rules or customer-related reasons.</span></label>
        @if (err('classification'); as m) {<p class="f-error">{{ m }}</p>}
      </fieldset>
      <fieldset class="f-field er-radios" [class.invalid]="err('retriable')">
        <legend>Retriable eligibility <span class="req">*</span></legend>
        <label><input type="radio" name="me-retry" [checked]="retriable() === 'yes'" (change)="retriable.set('yes')" /><span><strong>Yes</strong> Another attempt may be appropriate.</span></label>
        <label><input type="radio" name="me-retry" [checked]="retriable() === 'no'" (change)="retriable.set('no')" /><span><strong>No</strong> Not without correcting something first.</span></label>
        <label><input type="radio" name="me-retry" [checked]="retriable() === 'conditional'" (change)="retriable.set('conditional')" /><span><strong>Conditional</strong> Only under the conditions written below.</span></label>
        @if (err('retriable'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">Set independently of classification. Reference data only: it never triggers a retry.</p>}
      </fieldset>
      @if (retriable() === 'conditional') {
        <div class="f-field">
          <label for="me-cond">Retry conditions <span class="req">*</span></label>
          <textarea id="me-cond" class="f-input" rows="2" maxlength="400" [class.invalid]="err('retryConditions')" [value]="retryConditions()" (input)="retryConditions.set(v($event))"></textarea>
          @if (err('retryConditions'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">When another attempt may be appropriate, e.g. “only after the status is confirmed with the host”.</p>}
        </div>
      }
      <fieldset class="f-field er-radios" [class.invalid]="err('certainty')">
        <legend>Outcome certainty <span class="req">*</span></legend>
        <label><input type="radio" name="me-cert" [checked]="certainty() === 'final'" (change)="certainty.set('final')" /><span><strong>Final</strong> The payment definitely did not go through.</span></label>
        <label><input type="radio" name="me-cert" [checked]="certainty() === 'unknown'" (change)="certainty.set('unknown')" /><span><strong>Unknown</strong> It may have gone through (e.g. a timeout). Check the status with the host first.</span></label>
        @if (err('certainty'); as m) {<p class="f-error">{{ m }}</p>}
      </fieldset>
      <div class="f-grid">
        <div class="f-field">
          <label for="me-cat">Category <span class="req">*</span></label>
          <select id="me-cat" class="f-input" [class.invalid]="err('category')" (change)="category.set(v($event))">
            <option value="" [selected]="!category()">Select category</option>
            @for (c of categories; track c) {<option [value]="c" [selected]="c === category()">{{ c }}</option>}
          </select>
          @if (err('category'); as m) {<p class="f-error">{{ m }}</p>}
        </div>
        @if (existing()) {
          <div class="f-field">
            <label for="me-status">Status</label>
            <select id="me-status" class="f-input" [class.invalid]="err('status')" (change)="status.set($any(v($event)))">
              <option value="active" [selected]="status() === 'active'">Active</option>
              <option value="inactive" [selected]="status() === 'inactive'">Inactive</option>
            </select>
          </div>
        }
      </div>
      @if (err('status'); as m) {<p class="f-error">{{ m }}</p>}
      <div class="f-field">
        <label for="me-action">Suggested Support action</label>
        <textarea id="me-action" class="f-input" rows="2" maxlength="400" [value]="supportAction()" (input)="supportAction.set(v($event))"></textarea>
        <p class="f-hint">Internal only. Customer-facing messages don't change.</p>
      </div>
      @if (existing() && changesClassification()) {
        <div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div>This changes how {{ existing()!.activeMappings }} active host mapping{{ existing()!.activeMappings === 1 ? '' : 's' }} classify errors from now on. Transactions already resolved keep their original result.</div></div>
      }
      <div class="f-field">
        <label for="me-reason">Reason <span class="req">*</span></label>
        <textarea id="me-reason" class="f-input" rows="2" maxlength="500" [class.invalid]="err('reason')" [value]="reason()" (input)="reason.set(v($event))"></textarea>
        @if (err('reason'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">{{ reasonHint }}</p>}
      </div>
      @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
    </div>
    <footer class="sheet-foot">
      <span class="sheet-foot-note"></span>
      <button type="button" class="btn" (click)="cancelEdit()" [disabled]="busy()">Cancel</button>
      <button type="button" class="btn primary" (click)="save()" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}{{ existing() ? 'Save changes' : 'Add Mobi error' }}</button>
    </footer>
  }
</app-side-sheet>
  `,
})
export class MobiErrorSheet implements OnInit {
  private readonly api = inject(ErrorTaxonomyApi);
  readonly data = input.required<ErrorTaxonomyResponse>();
  readonly existing = input<MobiErrorView | null>(null);
  readonly startInEdit = input(false);
  readonly saved = output<MobiErrorView>();
  readonly openMapping = output<MappingView>();
  readonly closed = output<void>();

  protected readonly v = v;
  protected readonly when = fmtWhen;
  protected readonly classLabel = CLASSIFICATION_LABEL;
  protected readonly retryLabel = RETRIABLE_LABEL;
  protected readonly categories = ERROR_CATEGORIES;
  protected readonly reasonHint = REASON_HINT;

  protected readonly edit = signal(false);
  protected readonly message = signal('');
  protected readonly description = signal('');
  protected readonly classification = signal<'' | 'technical' | 'non_technical'>('');
  protected readonly retriable = signal<'' | 'yes' | 'no' | 'conditional'>('');
  protected readonly retryConditions = signal('');
  protected readonly certainty = signal<'' | 'final' | 'unknown'>('');
  protected readonly category = signal('');
  protected readonly supportAction = signal('');
  protected readonly status = signal<'active' | 'inactive'>('active');
  protected readonly reason = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly errors = signal<Record<string, string>>({});

  protected readonly title = computed(() => (this.existing() ? `${this.existing()!.code} · ${this.existing()!.message}` : 'Add Mobi error'));
  protected readonly mappings = computed(() => this.data().mappings.filter((m) => m.mobiErrorCode === this.existing()?.code));
  protected readonly changesClassification = computed(() => {
    const e = this.existing();
    return !!e && e.activeMappings > 0 && (e.classification !== this.classification() || e.retriable !== this.retriable() || e.certainty !== this.certainty());
  });

  ngOnInit() {
    this.fill();
    this.edit.set(this.startInEdit() || !this.existing());
  }

  private fill() {
    const e = this.existing();
    if (!e) return;
    this.message.set(e.message);
    this.description.set(e.description);
    this.classification.set(e.classification);
    this.retriable.set(e.retriable);
    this.retryConditions.set(e.retryConditions);
    this.certainty.set(e.certainty);
    this.category.set(e.category);
    this.supportAction.set(e.supportAction);
    this.status.set(e.status);
    this.reason.set('');
  }

  protected err(f: string) {
    return this.errors()[f] ?? null;
  }

  protected startEdit() {
    this.fill();
    this.errors.set({});
    this.error.set(null);
    this.edit.set(true);
  }

  protected cancelEdit() {
    if (this.busy()) return;
    if (this.existing()) this.edit.set(false);
    else this.closed.emit();
  }

  protected close() {
    if (!this.busy()) this.closed.emit();
  }

  protected async save() {
    this.busy.set(true);
    this.error.set(null);
    this.errors.set({});
    try {
      const out = await this.api.saveError(this.existing()?.code ?? null, {
        message: this.message(),
        description: this.description(),
        classification: this.classification(),
        retriable: this.retriable(),
        retryConditions: this.retriable() === 'conditional' ? this.retryConditions() : '',
        certainty: this.certainty(),
        category: this.category() as MobiErrorView['category'],
        supportAction: this.supportAction(),
        status: this.status(),
        reason: this.reason(),
      });
      this.saved.emit(out);
    } catch (e) {
      const f = fieldErrors(e);
      this.errors.set(f.fields);
      this.error.set(f.message);
    } finally {
      this.busy.set(false);
    }
  }
}

// ------------------------------------------------------------------ host mapping

@Component({
  selector: 'app-mapping-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SideSheet, Icon, ErrorHistory, RouterLink],
  styleUrls: ['../hosts/hosts.scss', './errors.scss'],
  template: `
<app-side-sheet [size]="edit() ? 'editor' : 'detail'" [label]="title()" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles">
      <p class="sheet-eyebrow">Error codes · Host mapping</p>
      <h2 class="sheet-title">{{ title() }}</h2>
      @if (existing(); as m) {<p class="sheet-sub"><span [class]="m.status === 'active' ? 'status success' : 'status'">{{ m.status === 'active' ? 'Active' : 'Inactive' }}</span> · Version {{ m.version }} · Updated {{ when(m.updatedAt) }} by {{ m.updatedBy }}</p>}
      @else if (prefill()) {<p class="sheet-sub">From unmapped error {{ prefill()!.id }} · seen {{ prefill()!.count }}×</p>}
      @else {<p class="sheet-sub">Connect one host error to a Mobi error. Classification and retriable come from the Mobi error.</p>}
    </div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>

  @if (!edit() && existing(); as m) {
    <div class="sheet-body">
      <dl class="er-dl">
        <div><dt>Host</dt><dd>{{ m.hostName }}@if (m.hostId !== mobiHost && m.hostKnown) { · <a class="link-button" [routerLink]="['/partners', m.hostId]">Partner page</a>}</dd></div>
        <div><dt>Scope</dt><dd>{{ m.scopeLabel }}</dd></div>
        <div><dt>Matched by</dt><dd>{{ matchLabel[m.matchType] }}</dd></div>
        <div><dt>Host code</dt><dd class="mono">{{ m.hostCode || '—' }}</dd></div>
        <div><dt>Host message</dt><dd>{{ m.hostMessage }}</dd></div>
        <div><dt>Mobi error</dt><dd><strong class="mono">{{ m.mobiErrorCode }}</strong> {{ m.mobiMessage }}@if (m.mobiStatus === 'inactive') {<span class="sub-line danger-text">Mobi error inactive: this mapping resolves nothing.</span>}</dd></div>
        <div><dt>Classification</dt><dd class="inherited">@if (m.classification) {{{ classLabel[m.classification] }}} @else {—} <span class="muted">(inherited)</span></dd></div>
        <div><dt>Retriable</dt><dd class="inherited">@if (m.retriable) {{{ retryLabel[m.retriable] }}} @else {—} <span class="muted">(inherited)</span></dd></div>
        <div><dt>Outcome certainty</dt><dd class="inherited">@if (m.certainty) {{{ certLabel[m.certainty] }}} @else {—} <span class="muted">(inherited)</span></dd></div>
      </dl>
      <app-error-history entity="mapping" [id]="m.id" />
    </div>
    <footer class="sheet-foot">
      <span class="sheet-foot-note"></span>
      <button type="button" class="btn" (click)="close()">Close</button>
      @if (data().can.manage) {<button type="button" class="btn primary" (click)="startEdit()"><app-icon name="edit" [size]="16" />Edit</button>}
    </footer>
  } @else {
    <div class="sheet-body">
      <div class="f-field">
        <label for="hm-host">Host <span class="req">*</span></label>
        <select id="hm-host" class="f-input" [disabled]="!!existing()" [class.invalid]="err('hostId')" (change)="hostId.set(v($event)); country.set(''); methodCode.set('')">
          <option value="" [selected]="!hostId()">Select host</option>
          @for (h of data().hosts; track h.id) {<option [value]="h.id" [selected]="h.id === hostId()">{{ h.name }}</option>}
        </select>
        @if (err('hostId'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">Hosts are the partners set up in Partners. “Mobi” is for errors Mobi raises itself.</p>}
      </div>
      <div class="f-grid">
        <div class="f-field">
          <label for="hm-country">Country</label>
          <select id="hm-country" class="f-input" [class.invalid]="err('country')" (change)="country.set(v($event)); methodCode.set('')">
            <option value="" [selected]="!country()">All countries</option>
            @for (c of countryOptions(); track c.country) {<option [value]="c.country" [selected]="c.country === country()">{{ c.countryName }}</option>}
          </select>
          @if (err('country'); as m) {<p class="f-error">{{ m }}</p>}
        </div>
        <div class="f-field">
          <label for="hm-method">Payment method</label>
          <select id="hm-method" class="f-input" [disabled]="!country()" [class.invalid]="err('methodCode')" (change)="methodCode.set(v($event))">
            <option value="" [selected]="!methodCode()">All methods</option>
            @for (x of methodOptions(); track x.code) {<option [value]="x.code" [selected]="x.code === methodCode()">{{ x.name }} ({{ x.flow === 'payin' ? 'Pay-in' : 'Payout' }})</option>}
          </select>
          @if (err('methodCode'); as m) {<p class="f-error">{{ m }}</p>}
        </div>
      </div>
      <div class="f-field">
        <label for="hm-flow">Flow</label>
        <select id="hm-flow" class="f-input" [disabled]="!!methodCode()" [class.invalid]="err('flow')" (change)="flow.set($any(v($event)))">
          <option value="" [selected]="!effectiveFlow()">Pay-in and payout</option>
          <option value="payin" [selected]="effectiveFlow() === 'payin'">Pay-in</option>
          <option value="payout" [selected]="effectiveFlow() === 'payout'">Payout</option>
        </select>
        @if (err('flow'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">Leave scope empty when the error means the same everywhere for this host. Narrow it only when the meaning differs; the most specific mapping wins.</p>}
      </div>
      <fieldset class="f-field er-radios">
        <legend>Match the host error by <span class="req">*</span></legend>
        <label><input type="radio" name="hm-match" [checked]="matchType() === 'code'" (change)="matchType.set('code')" /><span><strong>Host code</strong> Preferred. Stable codes the host documents.</span></label>
        <label><input type="radio" name="hm-match" [checked]="matchType() === 'message'" (change)="matchType.set('message')" /><span><strong>Exact host message</strong> Only when the host sends no stable code. Case and spacing are ignored; nothing else is fuzzy.</span></label>
      </fieldset>
      <div class="f-grid">
        <div class="f-field">
          <label for="hm-code">Host code @if (matchType() === 'code') {<span class="req">*</span>}</label>
          <input id="hm-code" class="f-input mono" maxlength="40" [class.invalid]="err('hostCode')" [value]="hostCode()" (input)="hostCode.set(v($event))" />
          @if (err('hostCode'); as m) {<p class="f-error">{{ m }}</p>}
        </div>
        <div class="f-field">
          <label for="hm-mobi">Mobi error <span class="req">*</span></label>
          <select id="hm-mobi" class="f-input" [class.invalid]="err('mobiErrorCode')" (change)="mobiErrorCode.set(v($event))">
            <option value="" [selected]="!mobiErrorCode()">Select Mobi error</option>
            @for (e of data().errors; track e.code) {<option [value]="e.code" [selected]="e.code === mobiErrorCode()" [disabled]="e.status !== 'active'">{{ e.code }} · {{ e.message }}{{ e.status !== 'active' ? ' (inactive)' : '' }}</option>}
          </select>
          @if (err('mobiErrorCode'); as m) {<p class="f-error">{{ m }}</p>}
        </div>
      </div>
      <div class="f-field">
        <label for="hm-msg">Host message <span class="req">*</span></label>
        <input id="hm-msg" class="f-input" maxlength="300" [class.invalid]="err('hostMessage')" [value]="hostMessage()" (input)="hostMessage.set(v($event))" />
        @if (err('hostMessage'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">{{ matchType() === 'message' ? 'The exact text the host sends.' : 'As the host documents it.' }} Account numbers and emails are masked when saved@if (masked() !== hostMessage().trim() && hostMessage().trim()) {: “{{ masked() }}”}.</p>}
      </div>
      @if (chosen(); as e) {
        <div class="er-inherit" aria-live="polite"><span class="muted">Inherited from {{ e.code }}:</span> {{ classLabel[e.classification] }} · Retriable {{ retryLabel[e.retriable] }} · Outcome {{ certLabel[e.certainty] }}</div>
      }
      @if (existing()) {
        <div class="f-field">
          <label for="hm-status">Status</label>
          <select id="hm-status" class="f-input" (change)="status.set($any(v($event)))">
            <option value="active" [selected]="status() === 'active'">Active</option>
            <option value="inactive" [selected]="status() === 'inactive'">Inactive</option>
          </select>
          @if (err('status'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">Deactivating keeps the history. Transactions already resolved keep their result.</p>}
        </div>
      }
      <div class="f-field">
        <label for="hm-reason">Reason <span class="req">*</span></label>
        <textarea id="hm-reason" class="f-input" rows="2" maxlength="500" [class.invalid]="err('reason')" [value]="reason()" (input)="reason.set(v($event))"></textarea>
        @if (err('reason'); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">{{ reasonHint }}</p>}
      </div>
      @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
    </div>
    <footer class="sheet-foot">
      <span class="sheet-foot-note"></span>
      <button type="button" class="btn" (click)="cancelEdit()" [disabled]="busy()">Cancel</button>
      <button type="button" class="btn primary" (click)="save()" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}{{ existing() ? 'Save changes' : 'Add mapping' }}</button>
    </footer>
  }
</app-side-sheet>
  `,
})
export class MappingSheet implements OnInit {
  private readonly api = inject(ErrorTaxonomyApi);
  readonly data = input.required<ErrorTaxonomyResponse>();
  readonly existing = input<MappingView | null>(null);
  readonly startInEdit = input(false);
  readonly prefill = input<UnmappedView | null>(null);
  readonly saved = output<MappingView>();
  readonly closed = output<void>();

  protected readonly v = v;
  protected readonly when = fmtWhen;
  protected readonly classLabel = CLASSIFICATION_LABEL;
  protected readonly retryLabel = RETRIABLE_LABEL;
  protected readonly certLabel = CERTAINTY_LABEL;
  protected readonly matchLabel = MATCH_LABEL;
  protected readonly mobiHost = MOBI_HOST_ID;
  protected readonly reasonHint = REASON_HINT;

  protected readonly edit = signal(false);
  protected readonly hostId = signal('');
  protected readonly country = signal('');
  protected readonly methodCode = signal('');
  protected readonly flow = signal<'' | ErrorFlow>('');
  protected readonly matchType = signal<MatchType>('code');
  protected readonly hostCode = signal('');
  protected readonly hostMessage = signal('');
  protected readonly mobiErrorCode = signal('');
  protected readonly status = signal<'active' | 'inactive'>('active');
  protected readonly reason = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly errors = signal<Record<string, string>>({});

  protected readonly title = computed(() => {
    const m = this.existing();
    return m ? `${m.hostName} · ${m.hostCode || '“' + m.hostMessage + '”'}` : 'Add host mapping';
  });
  /** Countries the host is registered for (any supported country for Mobi-raised errors). */
  protected readonly countryOptions = computed(() => {
    const h = this.data().hosts.find((x) => x.id === this.hostId());
    return this.data().scopes.filter((s) => !h || !h.countries.length || h.countries.includes(s.country) || s.country === this.country());
  });
  protected readonly methodOptions = computed(() => this.data().scopes.find((s) => s.country === this.country())?.methods ?? []);
  protected readonly effectiveFlow = computed(() => this.methodOptions().find((x) => x.code === this.methodCode())?.flow ?? this.flow());
  protected readonly chosen = computed(() => this.data().errors.find((e) => e.code === this.mobiErrorCode()) ?? null);
  protected readonly masked = computed(() => maskHostText(this.hostMessage().trim()));

  ngOnInit() {
    this.fill();
    this.edit.set(this.startInEdit() || !this.existing());
  }

  private fill() {
    const m = this.existing();
    const p = this.prefill();
    if (m) {
      this.hostId.set(m.hostId);
      this.country.set(m.country ?? '');
      this.methodCode.set(m.methodCode ?? '');
      this.flow.set(m.flow ?? '');
      this.matchType.set(m.matchType);
      this.hostCode.set(m.hostCode);
      this.hostMessage.set(m.hostMessage);
      this.mobiErrorCode.set(m.mobiErrorCode);
      this.status.set(m.status);
    } else if (p) {
      this.hostId.set(p.hostId ?? '');
      this.country.set(p.country);
      this.methodCode.set(p.methodCode);
      this.flow.set(p.flow);
      this.matchType.set(p.hostCode ? 'code' : 'message');
      this.hostCode.set(p.hostCode);
      this.hostMessage.set(p.hostMessage);
      this.reason.set(`Mapping unmapped error ${p.id} (seen ${p.count}×).`);
    }
  }

  protected err(f: string) {
    return this.errors()[f] ?? null;
  }

  protected startEdit() {
    this.fill();
    this.reason.set('');
    this.errors.set({});
    this.error.set(null);
    this.edit.set(true);
  }

  protected cancelEdit() {
    if (this.busy()) return;
    if (this.existing()) this.edit.set(false);
    else this.closed.emit();
  }

  protected close() {
    if (!this.busy()) this.closed.emit();
  }

  protected async save() {
    this.busy.set(true);
    this.error.set(null);
    this.errors.set({});
    try {
      const out = await this.api.saveMapping(this.existing()?.id ?? null, {
        hostId: this.hostId(),
        country: this.country(),
        methodCode: this.methodCode(),
        flow: this.effectiveFlow(),
        matchType: this.matchType(),
        hostCode: this.hostCode(),
        hostMessage: this.hostMessage(),
        mobiErrorCode: this.mobiErrorCode(),
        status: this.status(),
        reason: this.reason(),
      });
      this.saved.emit(out);
    } catch (e) {
      const f = fieldErrors(e);
      this.errors.set(f.fields);
      this.error.set(f.message);
    } finally {
      this.busy.set(false);
    }
  }
}

// ------------------------------------------------------------------ bulk import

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
      <p class="f-hint">Columns: <span class="mono">{{ columns }}</span>. Host = the Partner code (e.g. PBB) or MOBI. Leave country, method or flow empty for host-wide. Match = code or message. <button type="button" class="link-button" (click)="useTemplate()">Use the sample rows</button></p>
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

@Component({
  selector: 'app-unmapped-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SideSheet, Icon, RouterLink, ErrorHistory],
  styleUrls: ['../hosts/hosts.scss', './errors.scss'],
  template: `
<app-side-sheet label="Unmapped host error" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles">
      <p class="sheet-eyebrow">Error codes · Unmapped · {{ item().id }}</p>
      <h2 class="sheet-title">{{ item().hostCode || '“' + item().hostMessage + '”' }}</h2>
      <p class="sheet-sub"><span [class]="tone()">{{ statusLabel[item().status] }}</span> · {{ item().hostName }}</p>
    </div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    <dl class="er-dl">
      <div><dt>Host</dt><dd>{{ item().hostName }}</dd></div>
      <div><dt>Scope</dt><dd>{{ item().countryName }} · {{ item().methodName }} · {{ item().flow === 'payin' ? 'Pay-in' : 'Payout' }}</dd></div>
      <div><dt>Host code</dt><dd class="mono">{{ item().hostCode || '—' }}</dd></div>
      <div><dt>Host message</dt><dd>{{ item().hostMessage || '—' }} <span class="muted">(as received, masked)</span></dd></div>
      <div><dt>Classification</dt><dd>Unclassified</dd></div>
      <div><dt>Retriable</dt><dd>Unknown until mapped</dd></div>
      <div><dt>Seen</dt><dd>{{ item().count }} time{{ item().count === 1 ? '' : 's' }} · first {{ when(item().firstSeen) }} · last {{ when(item().lastSeen) }}</dd></div>
      <div><dt>Latest transaction</dt><dd><a class="row-link mono" routerLink="/transactions" [queryParams]="{ flow: item().sample.flow, txn: item().sample.transactionId, range: '30d' }">{{ item().sample.transactionId }}</a></dd></div>
      @if (item().note) {<div><dt>Note</dt><dd>“{{ item().note }}”<span class="sub-line">{{ item().statusBy }}@if (item().statusAt) { · {{ when(item().statusAt!) }}}</span></dd></div>}
      @if (item().mappingId) {<div><dt>Mapped by</dt><dd class="mono">{{ item().mappingId }}</dd></div>}
    </dl>

    @if (!item().hostKnown && item().status !== 'mapped') {
      <div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div>This provider isn't set up in Partners, so there is no host to map it against yet. Tech Ops sets it up in Partners first.</div></div>
    }

    @if (open() && can().requestMapping) {
      <div class="f-field">
        <label for="um-note">Request a mapping</label>
        <textarea id="um-note" class="f-input" rows="3" maxlength="500" [class.invalid]="!!fieldError()" [value]="text()" (input)="text.set(v($event))" placeholder="e.g. Merchant Tanjung asked what this means; three failures today."></textarea>
        @if (fieldError(); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">Tech Ops sees your note and maps it. The status changes to Under review.</p>}
      </div>
    }
    @if (can().manage && item().status !== 'mapped') {
      <div class="f-field">
        <label for="um-reason">Reason (to ignore or reopen)</label>
        <textarea id="um-reason" class="f-input" rows="2" maxlength="500" [class.invalid]="!!fieldError()" [value]="text()" (input)="text.set(v($event))"></textarea>
        @if (fieldError(); as m) {<p class="f-error">{{ m }}</p>} @else {<p class="f-hint">Ignore only when the error needs no mapping (e.g. a host test code). {{ reasonHint }}</p>}
      </div>
    }
    @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
    <app-error-history entity="unmapped" [id]="item().id" />
  </div>
  <footer class="sheet-foot">
    <span class="sheet-foot-note"></span>
    <button type="button" class="btn" (click)="close()" [disabled]="busy()">Close</button>
    @if (open() && can().requestMapping) {<button type="button" class="btn primary" (click)="request()" [disabled]="busy() || item().status === 'under_review'">{{ item().status === 'under_review' ? 'Already requested' : 'Request mapping' }}</button>}
    @if (can().manage && open()) {
      <button type="button" class="btn" (click)="act('ignore')" [disabled]="busy()">Ignore</button>
      <button type="button" class="btn primary" (click)="mapNow.emit(item())" [disabled]="busy() || !item().hostKnown"><app-icon name="route" [size]="16" />Map now</button>
    }
    @if (can().manage && item().status === 'ignored') {<button type="button" class="btn" (click)="act('reopen')" [disabled]="busy()">Reopen</button>}
  </footer>
</app-side-sheet>
  `,
})
export class UnmappedSheet {
  private readonly api = inject(ErrorTaxonomyApi);
  readonly item = input.required<UnmappedView>();
  readonly can = input.required<{ manage: boolean; requestMapping: boolean }>();
  readonly changed = output<UnmappedView>();
  readonly mapNow = output<UnmappedView>();
  readonly closed = output<void>();

  protected readonly v = v;
  protected readonly when = fmtWhen;
  protected readonly statusLabel = UNMAPPED_STATUS_LABEL;
  protected readonly reasonHint = REASON_HINT;
  protected readonly text = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly fieldError = signal<string | null>(null);
  protected readonly open = computed(() => this.item().status === 'new' || this.item().status === 'under_review');
  protected readonly tone = computed(() => ({ new: 'status warning', under_review: 'status info', mapped: 'status success', ignored: 'status' })[this.item().status]);

  protected async request() {
    await this.run(() => this.api.requestMapping(this.item().id, this.text()));
  }

  protected async act(kind: 'ignore' | 'reopen') {
    await this.run(() => (kind === 'ignore' ? this.api.ignore(this.item().id, this.text()) : this.api.reopen(this.item().id, this.text())));
  }

  private async run(fn: () => Promise<UnmappedView>) {
    this.busy.set(true);
    this.error.set(null);
    this.fieldError.set(null);
    try {
      this.changed.emit(await fn());
    } catch (e) {
      const f = fieldErrors(e);
      this.fieldError.set(Object.values(f.fields)[0] ?? null);
      this.error.set(f.message);
    } finally {
      this.busy.set(false);
    }
  }

  protected close() {
    if (!this.busy()) this.closed.emit();
  }
}
