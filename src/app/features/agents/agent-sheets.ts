import { ChangeDetectionStrategy, Component, computed, inject, input, OnInit, output, signal, viewChild } from '@angular/core';
import { AgentApi, toAgentError } from '../../core/agents/agent-api.service';
import {
  AGENT_METHOD_LABEL,
  agentFeeSummary,
  AgentFeeDraft,
  AgentFeeRequest,
  AgentFlow,
  AgentMerchantRow,
  AgentPricingMethod,
  calculateAgentFee,
  RateFee,
  rateFeeText,
  validateAgentFee,
} from '../../core/agents/agent-fees';
import { addDays, fmtDay, money } from '../../core/merchants/products';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { DateField } from '../../shared/date-field';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';
import { fmtWhen } from '../hosts/host-ui';

export const FLOW_LABEL: Record<AgentFlow, string> = { payin: 'Pay-in', payout: 'Payout' };

/** One payment method row in the configure sheet. */
interface Row {
  methodCode: string;
  methodName: string;
  include: boolean;
  /** Approved now or scheduled: this submission replaces it from the new date. */
  editOf: string | null;
  currentText: string | null;
  pendingText: string | null;
  method: AgentPricingMethod;
  commissionPct: string;
  toMobiRate: string;
  toMobiFee: string;
  toMerchantRate: string;
  toMerchantFee: string;
  mobiToAgentRate: string;
  mobiToAgentFee: string;
}

const n = (s: string) => (s.trim() === '' ? null : Number(s));
const rate = (r: string, f: string): RateFee | null => (n(r) === null && n(f) === null ? null : { ratePct: n(r), fixedFee: n(f) });

/**
 * Customer Support sets agent fees for one merchant account (corridor) and flow: every enabled
 * payment method needs one, each with its own pricing method. Effective from tomorrow at the
 * earliest; FinOps approves the whole submission.
 */
@Component({
  selector: 'app-agent-configure-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, DateField],
  styleUrls: ['../partners/partners.scss', './agents.scss'],
  template: `
<app-side-sheet label="Configure agent fees" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles"><p class="sheet-eyebrow">Customer Support · Agent fees</p><h2 class="sheet-title">Configure agent fees</h2><p class="sheet-sub">{{ agentName() }} · {{ account().merchantName }} · {{ account().countryName }} ({{ account().currency }})</p></div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    <fieldset class="ag-flow"><legend>Flow</legend>
      @for (f of flows(); track f) {<label class="ag-radio"><input type="radio" name="ag-flow" [checked]="flow() === f" (change)="setFlow(f)" />{{ flowLabel[f] }}</label>}
    </fieldset>
    <p class="f-hint">Applies to every sub-merchant of {{ account().merchantName }} in {{ account().countryName }}. Every enabled {{ flowLabel[flow()] }} method needs an agent fee.</p>
    @if (missingNow().length) {<div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div><strong>Agent fees are missing for {{ missingNow().join(', ') }}.</strong> Include {{ missingNow().length === 1 ? 'it' : 'them' }} below; the submission is refused otherwise.</div></div>}

    @for (r of rows(); track r.methodCode; let i = $index) {
      <section class="ag-method" [class.off]="!r.include">
        <div class="ag-method-head">
          <label class="ag-check"><input type="checkbox" [checked]="r.include" [disabled]="!!r.pendingText" (change)="patch(i, { include: $any($event.target).checked })" /><strong>{{ r.methodName }}</strong></label>
          <span class="sub-line">@if (r.pendingText) {Waiting for FinOps: {{ r.pendingText }}} @else if (r.currentText) {Now: {{ r.currentText }}} @else {<span class="warn-text">No agent fee</span>}</span>
        </div>
        @if (r.include) {
          <div class="ag-grid">
            <label class="fld">Pricing method<select class="f-input" [attr.aria-label]="r.methodName + ' pricing method'" (change)="patch(i, { method: $any($event.target).value })">@for (m of methods; track m[0]) {<option [value]="m[0]" [selected]="m[0] === r.method">{{ m[1] }}</option>}</select></label>
            @if (r.method === 'mdr_based') {
              <label class="fld">Agent commission (% of merchant MDR) <span class="req">*</span><input class="f-input" inputmode="decimal" [attr.aria-label]="r.methodName + ' agent commission'" [value]="r.commissionPct" (input)="patch(i, { commissionPct: $any($event.target).value })" /></label>
            } @else {
              <label class="fld">Agent Pricing to Mobi · rate % <span class="req">*</span><input class="f-input" inputmode="decimal" [attr.aria-label]="r.methodName + ' agent pricing to Mobi rate'" [value]="r.toMobiRate" (input)="patch(i, { toMobiRate: $any($event.target).value })" /></label>
              <label class="fld">Agent Pricing to Mobi · fixed fee ({{ account().currency }})<input class="f-input" inputmode="decimal" [attr.aria-label]="r.methodName + ' agent pricing to Mobi fixed fee'" [value]="r.toMobiFee" (input)="patch(i, { toMobiFee: $any($event.target).value })" /></label>
              <details class="ag-optional"><summary>Record-only values (optional, not used to calculate)</summary>
                <div class="ag-grid">
                  <label class="fld">Agent-to-Merchant · rate %<input class="f-input" inputmode="decimal" [value]="r.toMerchantRate" (input)="patch(i, { toMerchantRate: $any($event.target).value })" /></label>
                  <label class="fld">Agent-to-Merchant · fixed fee<input class="f-input" inputmode="decimal" [value]="r.toMerchantFee" (input)="patch(i, { toMerchantFee: $any($event.target).value })" /></label>
                  <label class="fld">Mobi-to-Agent · rate %<input class="f-input" inputmode="decimal" [value]="r.mobiToAgentRate" (input)="patch(i, { mobiToAgentRate: $any($event.target).value })" /></label>
                  <label class="fld">Mobi-to-Agent · fixed fee<input class="f-input" inputmode="decimal" [value]="r.mobiToAgentFee" (input)="patch(i, { mobiToAgentFee: $any($event.target).value })" /></label>
                </div>
              </details>
            }
          </div>
          <p class="f-hint">{{ example(r) }}</p>
        }
      </section>
    }

    <div class="ag-grid">
      <div class="f-field"><label for="ag-start">Effective from <span class="req">*</span></label><app-date-field inputId="ag-start" [min]="tomorrow()" [value]="start()" (changed)="start.set($event)" /><p class="f-hint">Tomorrow at the earliest; agent fees never apply retroactively.</p></div>
      <div class="f-field"><label for="ag-end">End date <span class="muted">(optional)</span></label><app-date-field inputId="ag-end" [min]="start() || tomorrow()" [value]="end()" (changed)="end.set($event)" /></div>
    </div>
    @if (issues().length) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div><ul class="plain">@for (m of issues(); track m) {<li>{{ m }}</li>}</ul></div></div>}
  </div>
  <footer class="sheet-foot">
    <span class="sheet-foot-note">FinOps approves before anything changes.</span>
    <button type="button" class="btn" (click)="close()" [disabled]="busy()">Cancel</button>
    <button type="button" class="btn primary" (click)="submit()" [disabled]="busy()">{{ busy() ? 'Submitting…' : 'Submit for approval' }}</button>
  </footer>
</app-side-sheet>
  `,
})
export class AgentConfigureSheet implements OnInit {
  private readonly api = inject(AgentApi);
  readonly agentId = input.required<string>();
  readonly agentName = input.required<string>();
  readonly account = input.required<AgentMerchantRow>();
  readonly today = input.required<string>();
  readonly initialFlow = input<AgentFlow>('payin');
  readonly done = output<string>();
  readonly closed = output<void>();

  protected readonly flowLabel = FLOW_LABEL;
  protected readonly methods = Object.entries(AGENT_METHOD_LABEL) as [AgentPricingMethod, string][];
  protected readonly flow = signal<AgentFlow>('payin');
  protected readonly rows = signal<Row[]>([]);
  protected readonly start = signal('');
  protected readonly end = signal('');
  protected readonly issues = signal<string[]>([]);
  protected readonly busy = signal(false);
  protected readonly tomorrow = computed(() => addDays(this.today(), 1));
  protected readonly flows = computed(() => (['payin', 'payout'] as AgentFlow[]).filter((f) => this.account().methods.some((m) => m.flow === f)));
  protected readonly missingNow = computed(() => this.rows().filter((r) => !r.include && !r.currentText && !r.pendingText).map((r) => r.methodName));

  ngOnInit() {
    this.start.set(this.tomorrow());
    this.setFlow(this.flows().includes(this.initialFlow()) ? this.initialFlow() : (this.flows()[0] ?? 'payin'));
  }

  protected setFlow(f: AgentFlow) {
    this.flow.set(f);
    this.issues.set([]);
    const cur = this.account().currency;
    this.rows.set(
      this.account().methods.filter((m) => m.flow === f).map((m) => {
        const base = m.scheduled ?? m.current;
        const txn = base?.method === 'txn_value';
        const s = (x: number | null | undefined) => (x === null || x === undefined ? '' : String(x));
        return {
          methodCode: m.methodCode, methodName: m.methodName,
          include: !m.pending && !m.current && !m.scheduled,
          editOf: base?.id ?? null,
          currentText: base ? `${agentFeeSummary(base, cur)} (v${base.version}${m.scheduled ? `, from ${fmtDay(m.scheduled.startDate)}` : ''})` : null,
          pendingText: m.pending ? agentFeeSummary(m.pending, cur) : null,
          method: base?.method ?? 'mdr_based',
          commissionPct: s(base?.commissionPct),
          toMobiRate: txn ? s(base!.agentToMobi?.ratePct) : '', toMobiFee: txn ? s(base!.agentToMobi?.fixedFee) : '',
          toMerchantRate: txn ? s(base!.agentToMerchant?.ratePct) : '', toMerchantFee: txn ? s(base!.agentToMerchant?.fixedFee) : '',
          mobiToAgentRate: txn ? s(base!.mobiToAgent?.ratePct) : '', mobiToAgentFee: txn ? s(base!.mobiToAgent?.fixedFee) : '',
        };
      }),
    );
  }

  protected patch(i: number, p: Partial<Row>) {
    this.rows.update((rs) => rs.map((r, j) => (j === i ? { ...r, ...p } : r)));
  }

  private draft(r: Row): AgentFeeDraft {
    return r.method === 'mdr_based'
      ? { methodCode: r.methodCode, method: 'mdr_based', commissionPct: n(r.commissionPct), agentToMobi: null, agentToMerchant: null, mobiToAgent: null }
      : { methodCode: r.methodCode, method: 'txn_value', commissionPct: null, agentToMobi: rate(r.toMobiRate, r.toMobiFee), agentToMerchant: rate(r.toMerchantRate, r.toMerchantFee), mobiToAgent: rate(r.mobiToAgentRate, r.mobiToAgentFee) };
  }

  /** A worked example on 1,000 of the corridor's currency (MDR based assumes a 2% merchant MDR). */
  protected example(r: Row): string {
    const cur = this.account().currency;
    const d = this.draft(r);
    if (validateAgentFee(d, r.methodName).length) return r.method === 'mdr_based' ? 'Agent fee = merchant MDR amount × commission %.' : 'Agent fee = transaction amount × rate % + fixed fee.';
    const amount = cur === 'IDR' || cur === 'VND' ? 1_000_000 : 1000;
    const fee = calculateAgentFee(d, cur, amount, amount * 0.02);
    return r.method === 'mdr_based'
      ? `Example: on ${money(amount, cur)} with a 2% merchant MDR (${money(amount * 0.02, cur)}), the agent earns ${money(fee ?? 0, cur)}.`
      : `Example: on ${money(amount, cur)}, the agent earns ${money(fee ?? 0, cur)} (${rateFeeText(d.agentToMobi, cur)}).`;
  }

  protected close() {
    if (!this.busy()) this.closed.emit();
  }

  protected async submit() {
    const chosen = this.rows().filter((r) => r.include);
    const issues = chosen.flatMap((r) => validateAgentFee(this.draft(r), r.methodName).map((i) => i.message));
    if (!chosen.length) issues.push('Choose at least one payment method.');
    if (!this.start() || this.start() < this.tomorrow()) issues.push('Agent fees take effect from tomorrow at the earliest.');
    if (this.end() && this.end() < this.start()) issues.push('The end date must be on or after the effective date.');
    if (this.missingNow().length) issues.push(`Agent fees are missing for ${this.missingNow().join(', ')}. Every enabled ${FLOW_LABEL[this.flow()]} method needs one.`);
    this.issues.set(issues);
    if (issues.length) return;
    this.busy.set(true);
    try {
      const a = this.account();
      const r = await this.api.submit(this.agentId(), {
        gmid: a.gmid, applicationId: a.applicationId, flow: this.flow(), startDate: this.start(), endDate: this.end() || null,
        items: chosen.map((x) => ({ draft: this.draft(x), editOf: x.editOf })),
      });
      this.done.emit(`Agent fees for ${r.items.length} method${r.items.length === 1 ? '' : 's'} submitted to FinOps (${r.id})`);
    } catch (e) {
      const err = toAgentError(e);
      this.issues.set(err.errors.length ? [...new Set(err.errors.map((x) => x.message))] : [err.message ?? 'We couldn’t submit this. Please try again.']);
    } finally {
      this.busy.set(false);
    }
  }
}

/**
 * FinOps decides one agent fee submission (all its methods together): what is in effect beside what
 * is proposed, a comment (required to reject), then the approver's own authenticator code.
 */
@Component({
  selector: 'app-agent-decision-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, CodePrompt],
  styleUrls: ['../partners/partners.scss', './agents.scss'],
  template: `
<app-side-sheet label="Review agent fees" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles"><p class="sheet-eyebrow">FinOps · Agent fees · {{ request().id }}</p><h2 class="sheet-title">Review agent fees</h2><p class="sheet-sub">{{ request().agentName }} · {{ request().merchantName }} · {{ request().countryName }} · {{ flowLabel[request().flow] }}</p></div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    @if (late()) {<div class="alert danger compact" role="note"><app-icon name="alert-circle" /><div><strong>The effective date ({{ day(request().startDate) }}) is no longer in the future.</strong> It can only be rejected; Customer Support can submit a new one.</div></div>}
    @for (it of request().items; track it.version.id) {
      <div class="pt-compare">
        <div><span class="hero-label">{{ it.methodName }} · in effect now</span><p class="hero-value">{{ it.previous }}</p></div>
        <div class="new"><span class="hero-label">Proposed · v{{ it.version.version }} · {{ methodLabel[it.version.method] }}</span><p class="hero-value">{{ summary(it.version) }}</p>
          @if (it.version.method === 'txn_value' && (it.version.agentToMerchant || it.version.mobiToAgent)) {<p class="sub-line">Record only: Agent-to-Merchant {{ rf(it.version.agentToMerchant) }} · Mobi-to-Agent {{ rf(it.version.mobiToAgent) }}</p>}
        </div>
      </div>
    }
    <dl class="sheet-dl">
      <div><dt>Submitted</dt><dd>{{ when(request().createdAt) }} · {{ request().createdBy }}</dd></div>
      <div><dt>Effective</dt><dd>{{ day(request().startDate) }}{{ request().endDate ? ' to ' + day(request().endDate!) : ' onwards' }}</dd></div>
    </dl>
    <div class="f-field"><label for="ad-reason">Comment <span class="muted">(optional to approve, required to reject)</span></label><textarea id="ad-reason" class="f-input" rows="3" maxlength="1000" [value]="reason()" (input)="reason.set($any($event.target).value)"></textarea></div>
    @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
  </div>
  <footer class="sheet-foot">
    <span class="sheet-foot-note">You can't decide a request you submitted. You'll confirm with your authenticator code.</span>
    <button type="button" class="btn danger-outline" (click)="ask('reject')" [disabled]="busy()">Reject</button>
    <button type="button" class="btn primary" (click)="ask('approve')" [disabled]="busy() || late()">Approve</button>
  </footer>
  @if (asking(); as a) {
    <app-code-prompt #prompt [title]="a === 'approve' ? 'Approve with your code' : 'Reject with your code'" message="Enter a code from your authenticator app." [confirmLabel]="a === 'approve' ? 'Approve' : 'Reject'" [tone]="a === 'approve' ? 'primary' : 'danger'" [busy]="busy()" [error]="codeError()" (confirmed)="decide(a, $event)" (cancelled)="asking.set(null)" />
  }
</app-side-sheet>
  `,
})
export class AgentDecisionSheet {
  private readonly api = inject(AgentApi);
  readonly request = input.required<AgentFeeRequest>();
  readonly today = input.required<string>();
  readonly done = output<string>();
  readonly closed = output<void>();

  protected readonly flowLabel = FLOW_LABEL;
  protected readonly methodLabel = AGENT_METHOD_LABEL;
  protected readonly day = fmtDay;
  protected readonly when = fmtWhen;
  protected readonly reason = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly codeError = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly asking = signal<'approve' | 'reject' | null>(null);
  private readonly prompt = viewChild<CodePrompt>('prompt');
  protected readonly late = computed(() => this.request().startDate <= this.today());
  protected readonly summary = (v: AgentFeeRequest['items'][number]['version']) => agentFeeSummary(v, this.request().currency);
  protected readonly rf = (r: RateFee | null) => rateFeeText(r, this.request().currency);

  protected close() {
    if (!this.busy()) this.closed.emit();
  }

  protected ask(decision: 'approve' | 'reject') {
    this.error.set(null);
    if (decision === 'reject' && this.reason().trim().length < 5) return this.error.set('Give the reason for rejecting (at least 5 characters).');
    this.codeError.set(null);
    this.asking.set(decision);
  }

  protected async decide(decision: 'approve' | 'reject', code: string) {
    this.busy.set(true);
    try {
      const r = await this.api.decide(this.request().id, decision, this.reason().trim(), code);
      this.asking.set(null);
      this.done.emit(decision === 'approve' ? `Agent fees ${r.id} approved; they take effect on ${fmtDay(r.startDate)}` : `Agent fees ${r.id} rejected; what is in effect is unchanged`);
    } catch (e) {
      const err = toAgentError(e);
      const mfa = codeProblem(err.code, err.attemptsRemaining);
      if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.asking.set(null);
        this.error.set(err.message ?? 'We couldn’t record the decision. Please try again.');
      }
    } finally {
      this.busy.set(false);
    }
  }
}
