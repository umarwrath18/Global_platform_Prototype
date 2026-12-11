import { ChangeDetectionStrategy, Component, inject, input, OnDestroy, OnInit, output, signal } from '@angular/core';
import { MerchantApi, MerchantClientError, toMerchantError } from '../../core/merchants/merchant-api.service';
import { CHARGE_KIND_LABEL, ChargeApprovalItem, FLOW_LABEL, fmtDay, METRIC_SHORT, money, PRICING_STATUS_LABEL, PRICING_STATUS_TONE, PricingStatus, PROMO_EVALUATION_LABEL, PROMO_TYPE_LABEL } from '../../core/merchants/products';
import { codeProblem } from '../../shared/code-prompt';
import { DemoAuthenticatorService } from '../../shared/demo-authenticator';
import { Icon } from '../../shared/icon';
import { fmtDateTime } from '../../shared/merchant-ui';
import { SideSheet } from '../../shared/side-sheet';

/**
 * FinOps decision on a subscription fee or promotion change (PRD Features 3–5): what changes, then
 * Approve or Reject in the sheet with a current authenticator code. The server enforces FinOps only
 * and maker ≠ checker. Used by the Approvals inbox.
 */
@Component({
  selector: 'app-charge-decision-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet],
  styleUrl: './pricing.scss',
  template: `
@let i = item();
@let c = i.charge;
<app-side-sheet [label]="kindLabel[c.kind] + ' detail'" (dismiss)="dismiss()">
  <header class="sheet-head">
    <div class="sheet-titles">
      <p class="sheet-eyebrow">{{ kindLabel[c.kind] }}</p>
      <h2 class="sheet-title">{{ i.methodName }} · v{{ c.version }} <span [class]="'status ' + tone[c.status]">{{ statusLabel[c.status] }}</span></h2>
      <p class="sheet-sub">{{ i.merchantName }} · {{ i.subMerchantName ?? 'Master Merchant' }} · {{ flowLabel[c.flow] }}</p>
    </div>
    <button type="button" class="sheet-close" (click)="dismiss()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    <div class="sheet-hero">
      <div>
        <span class="hero-label">{{ c.enabled ? 'Proposed' : 'Turn off' }}</span>
        <p class="hero-value">{{ i.proposed }}</p>
        <p class="hero-sub">Now: {{ i.current ?? 'None in effect' }}</p>
      </div>
      <div class="hero-facts">
        <div class="hero-fact"><span>Effective</span><strong>{{ day(c.startDate) }} – {{ c.endDate ? day(c.endDate) : 'Ongoing' }}</strong></div>
        <div class="hero-fact"><span>Requested by</span><strong>{{ c.createdBy }}</strong></div>
      </div>
    </div>
    <section class="sheet-section">
      <h3>Details</h3>
      <dl class="sheet-dl">
        <div><dt>Merchant</dt><dd>{{ i.merchantName }}</dd></div>
        <div><dt>Applies to</dt><dd>{{ i.subMerchantName ?? 'Master Merchant' }}</dd></div>
        <div><dt>Corridor</dt><dd>{{ i.countryName }}</dd></div>
        <div><dt>Payment Method</dt><dd>{{ i.methodName }} · {{ flowLabel[c.flow] }}</dd></div>
        @if (!c.enabled) {
          <div class="wide"><dt>Change</dt><dd>No {{ kindLabel[c.kind].toLowerCase() }} applies from {{ day(c.startDate) }}.</dd></div>
        } @else if (c.subscription; as s) {
          <div><dt>Monthly fee</dt><dd>{{ money(s.monthlyFee, s.currency) }}</dd></div>
          <div><dt>Currency</dt><dd>{{ s.currency }}</dd></div>
        } @else if (c.promotion; as p) {
          <div><dt>Promotion type</dt><dd>{{ promoType[p.type] }}</dd></div>
          @if (p.type === 'unconditional') {
            <div><dt>Promotional MDR</dt><dd>{{ p.mdrPct }}%</dd></div>
          } @else {
            <div><dt>Evaluation period</dt><dd>{{ periodLabel[p.evaluationPeriod ?? 'monthly'] }}</dd></div>
            <div><dt>Metric</dt><dd>{{ metric[p.metric ?? 'gpv'] }}</dd></div>
            <div class="wide"><dt>Conditions</dt><dd>@for (x of p.conditions ?? []; track $index) {<div>{{ metric[p.metric ?? 'gpv'] }} {{ x.op }} {{ volume(x.value) }} → {{ x.mdrPct }}%</div>}</dd></div>
            <div class="wide"><dt>How it applies</dt><dd>From the transaction after the threshold is met in the {{ p.evaluationPeriod === 'quarterly' ? 'quarter' : 'month' }} – never to earlier transactions.</dd></div>
          }
        }
        <div class="wide"><dt>Effective period</dt><dd>{{ day(c.startDate) }} – {{ c.endDate ? day(c.endDate) : 'Ongoing' }}</dd></div>
        <div><dt>Version</dt><dd>v{{ c.version }}</dd></div>
        <div><dt>Created by</dt><dd>{{ c.createdBy }} · {{ dateTime(c.createdAt) }}</dd></div>
        @if (c.rejectionReason) {<div class="wide"><dt>Rejection reason</dt><dd>{{ c.rejectionReason }}</dd></div>}
      </dl>
    </section>
    @if (c.status === 'pending_approval' && canDecide() && i.ownSubmission) {<p class="pa-own">You submitted this change, so someone else must approve it.</p>}
  </div>
  @if (decision(); as d) {
    <div class="sheet-confirm" role="group" aria-labelledby="cd-title">
      <h3 id="cd-title">{{ d === 'approve' ? 'Approve v' + c.version : 'Reject v' + c.version }}</h3>
      @if (d === 'reject') {
        <label class="f-label" for="cd-reason">Reason for rejecting</label>
        <textarea id="cd-reason" class="f-input pa-reason" rows="3" maxlength="1000" [value]="reason()" (input)="reason.set($any($event.target).value)"></textarea>
      } @else {
        <p>v{{ c.version }} takes effect on {{ day(c.startDate) }}.</p>
      }
      <label class="f-label" for="cd-code">Confirm it's you: enter the code from your authenticator app</label>
      <input id="cd-code" class="code-input" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" (input)="setCode($any($event.target).value, $any($event.target))" (keydown.enter)="confirm()" />
      @if (error(); as e) {<p class="f-error" role="alert"><app-icon name="alert-circle" [size]="16" />{{ e }}</p>}
      <div class="sheet-confirm-actions">
        <button type="button" class="btn" (click)="decision.set(null)" [disabled]="busy()">Back</button>
        <button type="button" class="btn" [class.primary]="d === 'approve'" [class.danger]="d === 'reject'" (click)="confirm()" [disabled]="busy() || code().length !== 6 || (d === 'reject' && !reason().trim())">
          @if (busy()) {<span class="spinner" aria-hidden="true"></span>}{{ d === 'approve' ? 'Confirm approval' : 'Reject' }}
        </button>
      </div>
    </div>
  } @else {
    <footer class="sheet-foot">
      <span class="sheet-foot-note">{{ c.createdBy }} · {{ dateTime(c.createdAt) }}</span>
      @if (c.status === 'pending_approval' && canDecide() && !i.ownSubmission) {
        <button type="button" class="btn danger-outline" (click)="start('reject')">Reject</button>
        <button type="button" class="btn primary" (click)="start('approve')">Approve</button>
      } @else {
        <button type="button" class="btn primary" (click)="dismiss()">Close</button>
      }
    </footer>
  }
</app-side-sheet>
  `,
})
export class ChargeDecisionSheet implements OnInit, OnDestroy {
  private readonly api = inject(MerchantApi);
  readonly item = input.required<ChargeApprovalItem>();
  readonly canDecide = input(false);
  readonly startWith = input<'approve' | 'reject' | null>(null);
  readonly decided = output<{ decision: 'approve' | 'reject'; text: string }>();
  readonly failed = output<string>();
  readonly closed = output<void>();

  protected readonly decision = signal<'approve' | 'reject' | null>(null);
  protected readonly reason = signal('');
  protected readonly code = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly kindLabel = CHARGE_KIND_LABEL;
  protected readonly flowLabel = FLOW_LABEL;
  protected readonly statusLabel = { ...PRICING_STATUS_LABEL, pending_approval: 'Pending Approval' } as Record<PricingStatus, string>;
  protected readonly tone = PRICING_STATUS_TONE;
  protected readonly promoType = PROMO_TYPE_LABEL;
  protected readonly periodLabel = PROMO_EVALUATION_LABEL;
  protected readonly metric = METRIC_SHORT;
  protected readonly day = fmtDay;
  protected readonly dateTime = fmtDateTime;
  protected readonly money = money;
  protected readonly volume = (n: number) => new Intl.NumberFormat('en-GB').format(n);
  private readonly restore: () => void;

  constructor() {
    // The demo authenticator shows the signed-in user's code, for the re-authentication step.
    const demo = inject(DemoAuthenticatorService);
    const before = demo.sessionWanted();
    demo.sessionWanted.set(true);
    demo.prompts.update((n) => n + 1);
    this.restore = () => {
      demo.sessionWanted.set(before);
      demo.prompts.update((n) => n - 1);
    };
  }

  ngOnInit() {
    const s = this.startWith();
    if (s) this.start(s);
  }

  ngOnDestroy() {
    this.restore();
  }

  protected start(d: 'approve' | 'reject') {
    this.decision.set(d);
    this.reason.set('');
    this.code.set('');
    this.error.set(null);
    setTimeout(() => document.querySelector<HTMLElement>('.sheet-confirm textarea, .sheet-confirm input')?.focus());
  }

  protected dismiss() {
    if (this.busy()) return;
    if (this.decision()) this.decision.set(null);
    else this.closed.emit();
  }

  protected setCode(value: string, el: HTMLInputElement) {
    const digits = value.replace(/\D/g, '').slice(0, 6);
    if (digits !== value) el.value = digits;
    this.code.set(digits);
    this.error.set(null);
  }

  protected async confirm() {
    const d = this.decision();
    const i = this.item();
    if (!d || this.busy() || (d === 'reject' && !this.reason().trim())) return;
    if (!/^\d{6}$/.test(this.code())) {
      this.error.set('Enter the 6-digit code.');
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.api.decideCharge(i.applicationId, i.charge.id, { decision: d, reason: this.reason().trim(), code: this.code() });
      const what = CHARGE_KIND_LABEL[i.charge.kind];
      this.decided.emit({ decision: d, text: `${d === 'approve' ? 'Approved' : 'Rejected'} – ${what.toLowerCase()} for ${i.methodName}, ${i.merchantName}.` });
    } catch (e) {
      const err = toMerchantError(e) as MerchantClientError & { attemptsRemaining?: number };
      const mfa = codeProblem(String(err.code), err.attemptsRemaining);
      if (mfa) this.error.set(mfa);
      else this.failed.emit(`Could not ${d} – ${err.message ?? 'please try again.'}`);
    } finally {
      this.busy.set(false);
    }
  }
}
