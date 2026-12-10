import { ChangeDetectionStrategy, Component, computed, effect, inject, input, OnInit, output, signal, untracked, viewChild } from '@angular/core';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import { MerchantDetail } from '../../core/merchants/merchant-models';
import { ONBOARDING_COUNTRIES } from '../../core/merchants/onboarding-config';
import { StaffRoleService } from '../../core/merchants/staff-role.service';
import {
  BLOCK_TYPE_LABEL,
  CASE_MAX,
  HOLD_DAYS,
  MERCHANT_CLOSED_MESSAGE,
  MERCHANT_CLOSED_TITLE,
  NOTE_MAX,
  NOTE_MIN,
  TerminationImpact,
  TerminationScope,
  TerminationType,
  terminationNeedsCase,
  TERMINATION_TYPE_LABEL,
  TERMINATION_TYPES,
} from '../../core/merchants/terminations';
import { fmtMoney } from '../../core/transactions/transactions';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';

/**
 * Submit a termination (PRD 4.4): what to terminate, reason type, case, internal note and the
 * impact summary. Asks for an authenticator code; nothing changes until a different Risk or
 * Customer Support person approves it.
 */
@Component({
  selector: 'app-terminate-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, CodePrompt],
  template: `
@let d = detail();
<app-side-sheet size="editor" [label]="title()" (dismiss)="dismiss()">
  <header class="sheet-head">
    <div class="sheet-titles">
      <p class="sheet-eyebrow">{{ roles.role() === 'risk' ? 'Risk action' : 'Customer Support action' }} · needs a second person</p>
      <h2 class="sheet-title">{{ title() }}</h2>
      <p class="sheet-sub">{{ d.merchant.legalName }} · {{ d.merchant.id }}</p>
    </div>
    <button type="button" class="sheet-close" (click)="dismiss()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>

  <div class="sheet-body">
    <div class="alert danger compact" role="note"><app-icon name="alert-circle" /><div><strong>Termination cannot be undone.</strong> It ends the relationship for good. To pause a merchant, use Suspend.</div></div>

    <section class="sheet-section">
      <h3>What to terminate</h3>
      <div class="trm-options" role="radiogroup" aria-label="What to terminate">
        <label class="trm-opt" [class.on]="scope() === 'merchant'">
          <input type="radio" name="trm-scope" [checked]="scope() === 'merchant'" (change)="setScope('merchant')" />
          <span><strong>Whole merchant</strong>Every country and every sub-merchant</span>
        </label>
        <label class="trm-opt" [class.on]="scope() === 'country'" [class.disabled]="!countries().length">
          <input type="radio" name="trm-scope" [disabled]="!countries().length" [checked]="scope() === 'country'" (change)="setScope('country')" />
          <span><strong>One country</strong>That country's MID and its sub-merchants</span>
        </label>
        @if (scope() === 'country') {
          <select class="f-input trm-pick" aria-label="Country" (change)="country.set($any($event.target).value)">
            @for (c of countries(); track c) {<option [value]="c" [selected]="c === country()">{{ countryName(c) }}</option>}
          </select>
        }
        <label class="trm-opt" [class.on]="scope() === 'sub_merchant'" [class.disabled]="!subs().length">
          <input type="radio" name="trm-scope" [disabled]="!subs().length" [checked]="scope() === 'sub_merchant'" (change)="setScope('sub_merchant')" />
          <span><strong>One sub-merchant</strong>{{ subs().length ? 'Only that sub-merchant' : 'No sub-merchants to terminate' }}</span>
        </label>
        @if (scope() === 'sub_merchant') {
          <select class="f-input trm-pick" aria-label="Sub-merchant" (change)="subId.set($any($event.target).value)">
            @for (s of subs(); track s.id) {<option [value]="s.id" [selected]="s.id === subId()">{{ s.displayName }} · {{ countryName(s.country) }}</option>}
          </select>
        }
      </div>
    </section>

    <div class="trm-grid">
      <div>
        <label class="f-label" for="trm-type">Reason type <span class="req">*</span></label>
        <select id="trm-type" class="f-input" (change)="type.set($any($event.target).value)">
          @for (t of types; track t) {<option [value]="t" [selected]="t === type()">{{ typeLabel[t] }}</option>}
        </select>
      </div>
      <div>
        <label class="f-label" for="trm-case">Case reference@if (caseRequired()) { <span class="req">*</span>}</label>
        <input id="trm-case" class="f-input" [attr.maxlength]="caseMax" [value]="caseRef()" (input)="caseRef.set($any($event.target).value)" placeholder="e.g. RISK-2026-0142" />
      </div>
    </div>

    <div>
      <label class="f-label" for="trm-note">Internal note <span class="req">*</span></label>
      <textarea id="trm-note" class="f-input" rows="4" [attr.maxlength]="noteMax" [value]="note()" (input)="note.set($any($event.target).value)"></textarea>
      <p class="f-hint">{{ noteMin }} to {{ noteMax }} characters · {{ note().trim().length }} so far. Internal only. The merchant never sees it.</p>
    </div>

    <div class="trm-impact" role="note" aria-live="polite">
      <h3>What happens when it's approved</h3>
      @if (impactError(); as e) {
        <p>{{ e }}</p>
      } @else if (impact(); as i) {
        <ul>
          <li>{{ i.businesses }} business{{ i.businesses === 1 ? '' : 'es' }} and {{ i.subMerchants }} sub-merchant{{ i.subMerchants === 1 ? '' : 's' }}: status Terminated</li>
          <li>All new pay-ins and payouts refused (MERCHANT_TERMINATED)</li>
          <li>{{ i.activeKeys }} active API key{{ i.activeKeys === 1 ? '' : 's' }} switched off; webhooks stop</li>
          <li>Merchant Portal becomes view-only</li>
          <li>{{ i.waitingRequests }} waiting request{{ i.waitingRequests === 1 ? '' : 's' }} withdrawn</li>
          <li>Settlement held for {{ holdDays }} days, then FinOps makes the final payment.
            @if (i.unsettled.length) { Unsettled now: {{ moneyList(i.unsettled) }} <span class="sim-tag">Sample data</span>} @else { Nothing unsettled now.}
          </li>
          @if (i.blockEntries.length) {
            <li>Block list: {{ i.blockEntries.length }} entr{{ i.blockEntries.length === 1 ? 'y' : 'ies' }}
              <ul class="trm-blocks">@for (b of i.blockEntries; track $index) {<li>{{ blockLabel[b.type] }} <span class="mono">{{ b.masked }}</span></li>}</ul>
            </li>
          } @else {
            <li>No block list entries{{ scope() === 'merchant' ? ' (already listed)' : scope() === 'country' ? ' (only whole-merchant terminations add entries)' : ' (only a sub-merchant that is a separate company adds entries)' }}</li>
          }
          <li>Changes are blocked after termination</li>
        </ul>
      } @else {
        <p>Working it out…</p>
      }
    </div>

    <section class="sheet-section">
      <h3>Message to the merchant (on approval)</h3>
      <div class="trm-msg"><strong>{{ closedTitle }}</strong><p>{{ closedMessage }}</p></div>
      <p class="f-hint">Never mentions the reason, fraud or the case.</p>
    </section>

    @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
  </div>

  @if (codeAsk()) {
    <app-code-prompt title="Confirm it's you" message="Enter a code from your authenticator app to submit this termination." confirmLabel="Submit for approval" tone="danger" [busy]="busy()" [error]="codeError()" (confirmed)="submit($event)" (cancelled)="codeAsk.set(false)" />
  } @else {
    <footer class="sheet-foot">
      <span class="sheet-foot-note">A different Risk or Customer Support person must approve it.</span>
      <button type="button" class="btn" (click)="dismiss()" [disabled]="busy()">Cancel</button>
      <button type="button" class="btn danger" (click)="submit()" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Submit for approval</button>
    </footer>
  }
</app-side-sheet>
  `,
  styles: `
    .trm-options { display: grid; gap: 8px; }
    .trm-opt { display: flex; gap: 10px; align-items: flex-start; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; cursor: pointer; }
    .trm-opt.on { border-color: var(--danger); background: var(--danger-bg); }
    .trm-opt.disabled { opacity: 0.6; cursor: not-allowed; }
    .trm-opt strong { display: block; }
    .trm-pick { margin-left: 28px; width: calc(100% - 28px); }
    .trm-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
    .trm-impact { border: 1px solid var(--danger-border); background: var(--danger-bg); border-radius: 12px; padding: 14px 16px; }
    .trm-impact h3 { margin: 0 0 8px; font-size: 14px; color: var(--danger); }
    .trm-impact p { margin: 0; }
    .trm-impact ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
    .trm-blocks { margin-top: 4px !important; }
    .trm-msg { border: 1px dashed var(--border-strong); border-radius: 10px; padding: 12px 14px; background: var(--surface-muted, #fbfcfe); }
    .trm-msg p { margin: 4px 0 0; }
    .sim-tag { display: inline-block; font-size: 11px; font-weight: 600; padding: 1px 6px; border-radius: 6px; background: var(--warning-bg); color: var(--warning); margin-left: 4px; }
    @media (max-width: 600px) { .trm-grid { grid-template-columns: minmax(0, 1fr); } }
  `,
})
export class TerminateSheet implements OnInit {
  private readonly api = inject(MerchantApi);
  protected readonly roles = inject(StaffRoleService);
  private readonly prompt = viewChild(CodePrompt);

  readonly detail = input.required<MerchantDetail>();
  readonly preset = input<{ scope?: TerminationScope; country?: string | null; subMerchantId?: string | null } | null>(null);
  readonly done = output<string>();
  readonly closed = output<void>();

  protected readonly types = TERMINATION_TYPES;
  protected readonly typeLabel = TERMINATION_TYPE_LABEL;
  protected readonly blockLabel = BLOCK_TYPE_LABEL;
  protected readonly holdDays = HOLD_DAYS;
  protected readonly noteMin = NOTE_MIN;
  protected readonly noteMax = NOTE_MAX;
  protected readonly caseMax = CASE_MAX;
  protected readonly closedTitle = MERCHANT_CLOSED_TITLE;
  protected readonly closedMessage = MERCHANT_CLOSED_MESSAGE;
  protected readonly countryName = (c: string | null | undefined) => (c ? (ONBOARDING_COUNTRIES[c]?.name ?? c) : '');
  protected readonly moneyList = (l: { currency: string; amount: number }[]) => l.map((b) => fmtMoney(b.amount, b.currency)).join(' · ');

  protected readonly scope = signal<TerminationScope>('merchant');
  protected readonly country = signal('');
  protected readonly subId = signal('');
  protected readonly type = signal<TerminationType>('fraud');
  protected readonly caseRef = signal('');
  protected readonly note = signal('');
  protected readonly impact = signal<TerminationImpact | null>(null);
  protected readonly impactError = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly codeAsk = signal(false);
  protected readonly codeError = signal<string | null>(null);

  /** Live countries that aren't terminated yet. */
  protected readonly countries = computed(() =>
    this.detail()
      .applications.filter((a) => a.status === 'operational' && !this.detail().terminationEffects.countries[a.country]?.terminated)
      .map((a) => a.country)
      .filter((c, i, all) => all.indexOf(c) === i),
  );
  protected readonly subs = computed(() => this.detail().subMerchants.filter((s) => s.status !== 'rejected' && !this.detail().terminationEffects.subMerchants[s.id]?.terminated));
  protected readonly caseRequired = computed(() => terminationNeedsCase(this.type()));
  protected readonly title = computed(() => (this.scope() === 'sub_merchant' ? 'Terminate sub-merchant' : this.scope() === 'country' ? 'Terminate country' : 'Terminate merchant'));

  constructor() {
    // Refresh the impact summary whenever the target changes.
    effect(() => {
      const target = { scope: this.scope(), country: this.scope() === 'country' ? this.country() : null, subMerchantId: this.scope() === 'sub_merchant' ? this.subId() : null };
      const gmid = this.detail().merchant.id;
      untracked(() => {
        this.impact.set(null);
        this.impactError.set(null);
        this.api
          .terminationImpact(gmid, target)
          .then((i) => this.impact.set(i))
          .catch((e) => this.impactError.set(toMerchantError(e).message ?? "We couldn't work out the impact."));
      });
    });
  }

  ngOnInit() {
    const p = this.preset();
    this.country.set(p?.country ?? this.countries()[0] ?? '');
    this.subId.set(p?.subMerchantId ?? this.subs()[0]?.id ?? '');
    if (p?.scope) this.scope.set(p.scope);
  }

  protected setScope(s: TerminationScope) {
    this.scope.set(s);
    this.error.set(null);
  }

  protected dismiss() {
    if (this.busy()) return;
    if (this.codeAsk()) return this.codeAsk.set(false);
    this.closed.emit();
  }

  protected async submit(code?: string) {
    const note = this.note().trim();
    if (this.caseRequired() && !this.caseRef().trim()) return this.error.set('Enter a case reference.');
    if (note.length < NOTE_MIN || note.length > NOTE_MAX) return this.error.set(`Enter an internal note of ${NOTE_MIN} to ${NOTE_MAX} characters.`);
    this.busy.set(true);
    this.error.set(null);
    this.codeError.set(null);
    try {
      const t = await this.api.terminate(this.detail().merchant.id, {
        scope: this.scope(),
        country: this.scope() === 'country' ? this.country() : null,
        subMerchantId: this.scope() === 'sub_merchant' ? this.subId() : null,
        type: this.type(),
        caseRef: this.caseRef().trim(),
        note,
        ...(code ? { code } : {}),
      });
      this.codeAsk.set(false);
      this.done.emit(`Termination ${t.id} sent for approval`);
    } catch (e) {
      const err = toMerchantError(e) as { code?: string; message?: string; attemptsRemaining?: number };
      const mfa = this.codeAsk() ? codeProblem(err.code, err.attemptsRemaining) : null;
      if (err.code === 'MFA_CODE_REQUIRED') this.codeAsk.set(true);
      else if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.codeAsk.set(false);
        this.error.set(err.message ?? "We couldn't submit the termination.");
      }
    } finally {
      this.busy.set(false);
    }
  }
}
