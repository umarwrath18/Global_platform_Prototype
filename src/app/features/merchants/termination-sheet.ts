import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { AuthService } from '../../core/auth/auth.service';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import { StaffRoleService } from '../../core/merchants/staff-role.service';
import { BLOCK_TYPE_LABEL, HOLD_DAYS, TerminationImpact, TerminationView, TERMINATION_STATUS_LABEL, TERMINATION_TYPE_LABEL } from '../../core/merchants/terminations';
import { fmtMoney } from '../../core/transactions/transactions';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { Icon } from '../../shared/icon';
import { fmtDate, fmtDateTime } from '../../shared/merchant-ui';
import { SideSheet } from '../../shared/side-sheet';

export type TerminationMode = 'view' | 'approve' | 'final-payment';

/**
 * One termination: the case, the impact, and the step this login can take. A different Risk or
 * Customer Support person approves or rejects; FinOps makes the final payment (deductions are
 * SIMULATED in the prototype and labelled as such).
 */
@Component({
  selector: 'app-termination-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, CodePrompt],
  template: `
@let t = termination();
<app-side-sheet size="editor" [label]="heading()" (dismiss)="dismiss()">
  <header class="sheet-head">
    <div class="sheet-titles">
      <p class="sheet-eyebrow">{{ t.id }} · {{ statusLabel[t.status] }}</p>
      <h2 class="sheet-title">{{ heading() }}</h2>
      <p class="sheet-sub">{{ t.merchantName }} · {{ t.gmid }} · {{ t.scopeText }}</p>
    </div>
    <button type="button" class="sheet-close" (click)="dismiss()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>

  <div class="sheet-body">
    <dl class="kv trm-kv">
      <div><dt>Reason type</dt><dd>{{ typeLabel[t.type] }}</dd></div>
      <div><dt>Case reference</dt><dd>{{ t.caseRef || '—' }}</dd></div>
      <div><dt>Submitted</dt><dd>{{ dateTime(t.createdAt) }} · {{ t.createdBy }}</dd></div>
      @if (t.decidedAt) {<div><dt>{{ t.status === 'rejected' ? 'Rejected' : t.status === 'withdrawn' ? 'Withdrawn' : 'Approved' }}</dt><dd>{{ dateTime(t.decidedAt) }} · {{ t.decidedBy }}</dd></div>}
      @if (t.holdEndsAt) {<div><dt>Holding period</dt><dd>@if (t.status === 'terminated') {Day {{ t.day }} of {{ holdDays }} · }ends {{ date(t.holdEndsAt) }}@if (t.simulatedDays) { <span class="sim-tag">Simulated +{{ t.simulatedDays }} days</span>}</dd></div>}
    </dl>
    <div class="trm-note"><span>Internal note</span><p>{{ t.note }}</p></div>
    @if (t.decisionNote) {<div class="trm-note"><span>{{ t.status === 'rejected' ? 'Rejection reason' : 'Approver note' }}</span><p>{{ t.decisionNote }}</p></div>}

    @if (t.status === 'pending' && impact(); as i) {
      <div class="trm-impact" role="note">
        <h3>What happens on approval</h3>
        <ul>
          <li>{{ i.businesses }} business{{ i.businesses === 1 ? '' : 'es' }} and {{ i.subMerchants }} sub-merchant{{ i.subMerchants === 1 ? '' : 's' }}: Terminated</li>
          <li>Pay-ins and payouts refused · {{ i.activeKeys }} API key{{ i.activeKeys === 1 ? '' : 's' }} switched off · webhooks stop</li>
          <li>Merchant Portal view-only · {{ i.waitingRequests }} waiting request{{ i.waitingRequests === 1 ? '' : 's' }} withdrawn</li>
          <li>Settlement held for {{ holdDays }} days@if (i.unsettled.length) {: {{ moneyList(i.unsettled) }} <span class="sim-tag">Sample data</span>}</li>
          <li>Block list: @if (i.blockEntries.length) {@for (b of i.blockEntries; track $index) {{{ $first ? '' : ', ' }}{{ blockLabel[b.type] }} <span class="mono">{{ b.masked }}</span>}} @else {none}</li>
        </ul>
      </div>
    }

    @if (t.status === 'terminated' || t.status === 'closed') {
      <section class="sheet-section">
        <h3>Applied on approval</h3>
        <ul class="trm-list">
          <li>API keys switched off: {{ t.keysRevoked.length ? t.keysRevoked.join(', ') : 'none active' }}</li>
          <li>Waiting requests withdrawn: {{ t.withdrawn.length ? t.withdrawn.join(', ') : 'none' }}</li>
          <li>Block list entries: {{ t.blockEntryIds.length ? t.blockEntryIds.join(', ') : 'none' }}</li>
        </ul>
      </section>
    }

    @if (t.status === 'terminated' || t.finalPayment?.status === 'paid' || t.finalPayment?.status === 'no_payment') {
      <section class="sheet-section">
        <h3>Final payment <span class="sim-tag">Simulated deductions</span></h3>
        @if (lines().length) {
          <div class="table-wrap">
            <table class="data-table trm-table">
              <thead><tr><th scope="col">Currency</th><th scope="col">Held</th><th scope="col">Chargebacks</th><th scope="col">Recalls</th><th scope="col">Fees</th><th scope="col">To pay</th></tr></thead>
              <tbody>
                @for (l of lines(); track l.currency) {
                  <tr><td>{{ l.currency }}</td><td>{{ money(l.held, l.currency) }}</td><td>−{{ money(l.chargebacks, l.currency) }}</td><td>−{{ money(l.recalls, l.currency) }}</td><td>−{{ money(l.fees, l.currency) }}</td><td><strong>{{ money(l.amount, l.currency) }}</strong></td></tr>
                }
              </tbody>
            </table>
          </div>
          <p class="f-hint">Held amounts come from the sample transaction data. Chargebacks, recalls and fees are simulated percentages, not real figures.</p>
        } @else {
          <p class="muted">No money is held. Nothing is due.</p>
        }
        @if (t.finalPayment; as fp) {
          @if (fp.status === 'paid' || fp.status === 'no_payment') {
            <p>{{ fp.status === 'paid' ? 'Paid' : 'No payment due, recorded' }} {{ dateTime(fp.at ?? 0) }} by {{ fp.by }}@if (fp.bankLast4) { · to bank account ending {{ fp.bankLast4 }}}@if (fp.early) { · before day {{ holdDays }}}</p>
            @if (fp.reason) {<div class="trm-note"><span>Reason</span><p>{{ fp.reason }}</p></div>}
          }
        }
      </section>
    }

    @if (mode() === 'approve' && canDecide()) {
      <div class="alert danger compact" role="note"><app-icon name="alert-circle" /><div><strong>This cannot be undone.</strong> Approving applies everything above at once.</div></div>
      <div>
        <label class="f-label" for="trm-dnote">Reason <span class="muted">(required to reject, 10–500 characters)</span></label>
        <textarea id="trm-dnote" class="f-input" rows="3" maxlength="500" [value]="note()" (input)="note.set($any($event.target).value)"></textarea>
      </div>
    }
    @if (mode() === 'final-payment' && canPay()) {
      @if (!t.due || total() <= 0) {
        <div>
          <label class="f-label" for="trm-preason">Reason <span class="req">*</span></label>
          <textarea id="trm-preason" class="f-input" rows="3" maxlength="500" [value]="note()" (input)="note.set($any($event.target).value)"></textarea>
          <p class="f-hint">{{ !t.due ? 'Paying before day ' + holdDays + ' needs a reason (10–500 characters).' : 'No payment is due. Record why (10–500 characters).' }}</p>
        </div>
      }
    }
    @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
  </div>

  @if (codeAsk()) {
    <app-code-prompt title="Confirm it's you" [message]="codeMessage()" [confirmLabel]="codeLabel()" tone="danger" [busy]="busy()" [error]="codeError()" (confirmed)="run(pending()!, $event)" (cancelled)="codeAsk.set(false)" />
  } @else {
    <footer class="sheet-foot">
      @if (mode() === 'approve' && canDecide()) {
        <button type="button" class="btn" (click)="dismiss()" [disabled]="busy()">Cancel</button>
        <button type="button" class="btn danger-outline" (click)="run('reject')" [disabled]="busy()">Reject</button>
        <button type="button" class="btn danger" (click)="run('approve')" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Approve termination</button>
      } @else if (mode() === 'final-payment' && canPay()) {
        <button type="button" class="btn" (click)="dismiss()" [disabled]="busy()">Cancel</button>
        <button type="button" class="btn primary" (click)="run('pay')" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}{{ total() > 0 ? 'Make final payment' : 'Record no payment due' }}</button>
      } @else {
        @if (canWithdraw()) {<button type="button" class="btn danger-outline" (click)="withdraw()" [disabled]="busy()">Withdraw</button>}
        <button type="button" class="btn" (click)="dismiss()">Close</button>
      }
    </footer>
  }
</app-side-sheet>
  `,
  styles: `
    .trm-kv { margin: 0; }
    .trm-note { display: grid; gap: 4px; }
    .trm-note span { font-size: 12px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .trm-note p { margin: 0; white-space: pre-wrap; }
    .trm-impact { border: 1px solid var(--danger-border); background: var(--danger-bg); border-radius: 12px; padding: 14px 16px; }
    .trm-impact h3 { margin: 0 0 8px; font-size: 14px; color: var(--danger); }
    .trm-impact ul, .trm-list { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
    .sim-tag { display: inline-block; font-size: 11px; font-weight: 600; padding: 1px 6px; border-radius: 6px; background: var(--warning-bg); color: var(--warning); margin-left: 4px; vertical-align: middle; }
    .trm-table td, .trm-table th { padding-left: 8px; padding-right: 8px; font-size: 13px; }
  `,
})
export class TerminationSheet {
  private readonly api = inject(MerchantApi);
  private readonly auth = inject(AuthService);
  protected readonly roles = inject(StaffRoleService);
  private readonly prompt = viewChild(CodePrompt);

  readonly termination = input.required<TerminationView>();
  readonly mode = input<TerminationMode>('view');
  readonly done = output<string>();
  readonly closed = output<void>();

  protected readonly typeLabel = TERMINATION_TYPE_LABEL;
  protected readonly statusLabel = TERMINATION_STATUS_LABEL;
  protected readonly blockLabel = BLOCK_TYPE_LABEL;
  protected readonly holdDays = HOLD_DAYS;
  protected readonly money = fmtMoney;
  protected readonly date = fmtDate;
  protected readonly dateTime = fmtDateTime;
  protected readonly moneyList = (l: { currency: string; amount: number }[]) => l.map((b) => fmtMoney(b.amount, b.currency)).join(' · ');

  protected readonly note = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly codeAsk = signal(false);
  protected readonly codeError = signal<string | null>(null);
  protected readonly pending = signal<'approve' | 'reject' | 'pay' | null>(null);

  private readonly me = computed(() => this.auth.session()?.user.id);
  protected readonly impact = computed<TerminationImpact | null>(() => this.termination().liveImpact ?? this.termination().impact);
  protected readonly canDecide = computed(() => {
    const r = this.roles.role();
    return (r === 'risk' || r === 'cs') && this.termination().status === 'pending' && this.termination().createdById !== this.me();
  });
  protected readonly canWithdraw = computed(() => this.termination().status === 'pending' && this.termination().createdById === this.me());
  protected readonly canPay = computed(() => this.roles.role() === 'finops' && this.termination().status === 'terminated');
  protected readonly lines = computed(() => this.termination().finalPayment?.lines?.length ? this.termination().finalPayment!.lines : this.termination().breakdown);
  protected readonly total = computed(() => this.termination().breakdown.reduce((s, l) => s + Math.max(0, l.amount), 0));
  protected readonly heading = computed(() => {
    const t = this.termination();
    if (this.mode() === 'approve' && this.canDecide()) return 'Approve termination';
    if (this.mode() === 'final-payment' && this.canPay()) return 'Final payment';
    return t.status === 'pending' ? 'Termination waiting for approval' : `Termination · ${TERMINATION_STATUS_LABEL[t.status]}`;
  });
  protected readonly codeMessage = computed(() =>
    this.pending() === 'approve' ? 'Enter a code from your authenticator app. Approving cannot be undone.' : this.pending() === 'reject' ? 'Enter a code from your authenticator app to reject.' : 'Enter a code from your authenticator app to record the final payment.',
  );
  protected readonly codeLabel = computed(() => (this.pending() === 'approve' ? 'Approve termination' : this.pending() === 'reject' ? 'Reject' : this.total() > 0 ? 'Make final payment' : 'Record no payment due'));

  protected dismiss() {
    if (this.busy()) return;
    if (this.codeAsk()) return this.codeAsk.set(false);
    this.closed.emit();
  }

  protected async run(step: 'approve' | 'reject' | 'pay', code?: string) {
    const t = this.termination();
    const note = this.note().trim();
    if (step === 'reject' && (note.length < 10 || note.length > 500)) return this.error.set('Enter a reason of 10 to 500 characters to reject.');
    if (step === 'pay' && (!t.due || this.total() <= 0) && (note.length < 10 || note.length > 500)) return this.error.set('Enter a reason of 10 to 500 characters.');
    this.pending.set(step);
    this.busy.set(true);
    this.error.set(null);
    this.codeError.set(null);
    try {
      const body = step === 'pay' ? { reason: note } : { decision: step, note };
      const r = await this.api.terminationAction(t.id, step === 'pay' ? 'final-payment' : 'decision', { ...body, ...(code ? { code } : {}) });
      this.codeAsk.set(false);
      this.done.emit(step === 'approve' ? `${r.scopeText} terminated` : step === 'reject' ? `Termination ${r.id} rejected` : `${r.merchantName}${r.scope === 'merchant' ? '' : ' · ' + r.scopeText} closed`);
    } catch (e) {
      const err = toMerchantError(e) as { code?: string; message?: string; attemptsRemaining?: number };
      const mfa = this.codeAsk() ? codeProblem(err.code, err.attemptsRemaining) : null;
      if (err.code === 'MFA_CODE_REQUIRED') this.codeAsk.set(true);
      else if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.codeAsk.set(false);
        this.error.set(err.message ?? 'Termination could not be completed. Nothing has changed. Try again.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  protected async withdraw() {
    this.busy.set(true);
    this.error.set(null);
    try {
      const r = await this.api.terminationAction(this.termination().id, 'withdraw');
      this.done.emit(`Termination ${r.id} withdrawn`);
    } catch (e) {
      this.error.set(toMerchantError(e).message ?? "We couldn't withdraw it.");
    } finally {
      this.busy.set(false);
    }
  }
}
