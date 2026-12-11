import { ChangeDetectionStrategy, Component, computed, inject, input, OnInit, output, signal, viewChild } from '@angular/core';
import { HostApi, toHostError } from '../../core/hosts/host-api.service';
import {
  CASHBACK_METRIC_LABEL,
  CASHBACK_TYPE_LABEL,
  cashbackSummary,
  CashbackDraft,
  CashbackMetric,
  CashbackType,
  costSummary,
  CostVersion,
  HostCashback,
  MethodCost,
  validateCashback,
} from '../../core/hosts/host-pricing';
import { addDays, fmtDay, PROMO_EVALUATION_LABEL, PromoEvaluation, techniqueLabel } from '../../core/merchants/products';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { DateField } from '../../shared/date-field';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';
import { fmtWhen } from '../hosts/host-ui';

/** Where a sheet acts: one host × country × payment method. */
export interface HostMethodRef {
  hostId: string;
  hostName: string;
  country: string;
  countryName: string;
  currency: string;
  flow: 'payin' | 'payout';
  methodCode: string;
  methodName: string;
  cost: MethodCost;
}

export type HostDecisionTarget = { item: 'pricing'; v: CostVersion } | { item: 'cashback'; v: HostCashback };

/**
 * FinOps decides a host pricing or cashback change: what is in effect now beside what is proposed,
 * an optional comment (required to reject), then the approver's own current authenticator code.
 */
@Component({
  selector: 'app-host-decision-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, CodePrompt],
  styleUrls: ['./partners.scss'],
  template: `
<app-side-sheet [label]="'Review ' + kindLabel()" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles"><p class="sheet-eyebrow">FinOps · {{ kindLabel() }}</p><h2 class="sheet-title">Review {{ ref().methodName }} {{ target().item === 'cashback' ? 'cashback' : 'pricing' }}</h2><p class="sheet-sub">{{ ref().hostName }} · {{ ref().countryName }} · v{{ target().v.version }}</p></div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    @if (endsSomething()) {<div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div><strong>This turns {{ target().item === 'cashback' ? 'cashback' : 'host pricing' }} off</strong> from {{ day(target().v.startDate) }}. Nothing changes before that date.</div></div>}
    <div class="pt-compare">
      <div><span class="hero-label">In effect now</span><p class="hero-value">{{ currentText() }}</p></div>
      <div class="new"><span class="hero-label">Proposed · from {{ day(target().v.startDate) }}</span><p class="hero-value">{{ proposedText() }}</p></div>
    </div>
    <dl class="sheet-dl">
      <div><dt>Submitted</dt><dd>{{ when(target().v.createdAt) }} · {{ target().v.createdBy }}</dd></div>
      <div><dt>{{ target().item === 'cashback' ? 'Type' : 'Pricing method' }}</dt><dd>{{ kindText() }}</dd></div>
      <div><dt>Effective</dt><dd>{{ day(target().v.startDate) }}{{ target().v.endDate ? ' to ' + day(target().v.endDate!) : ' onwards' }}</dd></div>
    </dl>
    <div class="f-field"><label for="hd-reason">Comment <span class="muted">(optional to approve, required to reject)</span></label><textarea id="hd-reason" class="f-input" rows="3" maxlength="1000" [value]="reason()" (input)="reason.set($any($event.target).value)"></textarea></div>
    @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
  </div>
  <footer class="sheet-foot">
    <span class="sheet-foot-note">What is in effect stays until you approve. You'll confirm with your authenticator code.</span>
    <button type="button" class="btn danger-outline" (click)="ask('reject')" [disabled]="busy()">Reject</button>
    <button type="button" class="btn primary" (click)="ask('approve')" [disabled]="busy()">Approve</button>
  </footer>
  @if (asking(); as a) {
    <app-code-prompt #prompt [title]="a === 'approve' ? 'Approve with your code' : 'Reject with your code'" message="Enter a code from your authenticator app." [confirmLabel]="a === 'approve' ? 'Approve' : 'Reject'" [tone]="a === 'approve' ? 'primary' : 'danger'" [busy]="busy()" [error]="codeError()" (confirmed)="decide(a, $event)" (cancelled)="asking.set(null)" />
  }
</app-side-sheet>
  `,
})
export class HostDecisionSheet {
  private readonly api = inject(HostApi);
  readonly ref = input.required<HostMethodRef>();
  readonly target = input.required<HostDecisionTarget>();
  readonly done = output<string>();
  readonly closed = output<void>();

  protected readonly day = fmtDay;
  protected readonly when = fmtWhen;
  protected readonly reason = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly codeError = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly asking = signal<'approve' | 'reject' | null>(null);
  private readonly prompt = viewChild<CodePrompt>('prompt');

  protected readonly kindLabel = computed(() => (this.target().item === 'cashback' ? 'Host cashback' : 'Host pricing'));
  protected readonly endsSomething = computed(() => {
    const t = this.target();
    return t.item === 'cashback' ? !t.v.enabled : t.v.enabled === false;
  });
  protected readonly currentText = computed(() => {
    const c = this.ref().cost;
    if (this.target().item === 'cashback') return c.cashback.current ? `${cashbackSummary(c.cashback.current)} (v${c.cashback.current.version})` : 'No cashback';
    return c.current ? `${costSummary(c.current)} (v${c.current.version})` : 'No host pricing';
  });
  protected readonly proposedText = computed(() => {
    const t = this.target();
    return t.item === 'cashback' ? cashbackSummary(t.v) : costSummary(t.v);
  });
  protected readonly kindText = computed(() => {
    const t = this.target();
    if (t.item === 'cashback') return t.v.enabled ? CASHBACK_TYPE_LABEL[t.v.type] : 'Turn off';
    return t.v.enabled === false ? 'End host pricing' : techniqueLabel(t.v.technique);
  });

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
    const t = this.target();
    const r = this.ref();
    this.busy.set(true);
    try {
      if (t.item === 'cashback') await this.api.decideCashback(r.hostId, t.v.id, decision, this.reason().trim(), code);
      else await this.api.decideCost(r.hostId, t.v.id, decision, this.reason().trim(), code);
      this.asking.set(null);
      const what = `${r.methodName} ${t.item === 'cashback' ? 'cashback' : 'host pricing'} v${t.v.version}`;
      this.done.emit(decision === 'approve' ? `${what} approved` : `${what} rejected; what is in effect is unchanged`);
    } catch (e) {
      const err = toHostError(e);
      const mfa = codeProblem(err.code, err.attemptsRemaining);
      if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.asking.set(null);
        this.error.set(err.message ?? "We couldn't record the decision.");
      }
    } finally {
      this.busy.set(false);
    }
  }
}

/**
 * Customer Support sets, changes or turns off cashback for one host payment method. A fixed
 * amount per transaction (local currency or USD); conditional cashback needs one volume condition,
 * counted per calendar month or quarter and applied from the moment it is met (never retroactively).
 */
@Component({
  selector: 'app-cashback-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, DateField],
  styleUrls: ['./partners.scss'],
  template: `
<app-side-sheet [label]="title()" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles"><p class="sheet-eyebrow">Customer Support · Host cashback</p><h2 class="sheet-title">{{ title() }}</h2><p class="sheet-sub">{{ ref().hostName }} · {{ ref().methodName }} · {{ ref().countryName }}</p></div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    @if (turnOff()) {
      <p>Cashback stops from the date you choose. Transactions before it keep their cashback. FinOps approves.</p>
      <dl class="sheet-dl"><div><dt>In effect</dt><dd>{{ editSummary() }}</dd></div></dl>
      <div class="f-field"><label for="cb-off">Turn off from <span class="req">*</span></label><app-date-field inputId="cb-off" [min]="tomorrow()" [value]="startDate()" (changed)="startDate.set($event)" /><p class="f-hint">Tomorrow at the earliest.</p></div>
    } @else {
      <fieldset class="f-field">
        <legend class="f-label">Type <span class="req">*</span></legend>
        <div class="seg">
          @for (t of types; track t[0]) {<label class="check-line"><input type="radio" name="cb-type" [checked]="type() === t[0]" (change)="type.set(t[0])" />{{ t[1] }}</label>}
        </div>
        <p class="f-hint">{{ type() === 'conditional' ? 'Paid only once the condition is met in the period, and only on transactions after that (not retroactive).' : 'Paid on every successful transaction.' }}</p>
      </fieldset>
      <div class="f-row">
        <div class="f-field"><label for="cb-amt">Cashback per transaction <span class="req">*</span></label><input id="cb-amt" class="f-input" type="number" step="0.01" min="0" [value]="amount()" (input)="amount.set($any($event.target).value)" /></div>
        <div class="f-field"><label for="cb-cur">Currency</label><select id="cb-cur" class="f-input" (change)="currency.set($any($event.target).value)"><option [value]="ref().currency" [selected]="currency() === ref().currency">{{ ref().currency }}</option><option value="USD" [selected]="currency() === 'USD'">USD</option></select>@if (currency() === 'USD') {<p class="f-hint">Converted per transaction at the previous day's closing rate (simulated).</p>}</div>
      </div>
      @if (type() === 'conditional') {
        <div class="f-row">
          <div class="f-field"><label for="cb-metric">Condition</label><select id="cb-metric" class="f-input" (change)="metric.set($any($event.target).value)">@for (m of metrics; track m[0]) {<option [value]="m[0]" [selected]="metric() === m[0]">{{ m[1] }}</option>}</select></div>
          <div class="f-field"><label for="cb-op">Operator</label><select id="cb-op" class="f-input" (change)="op.set($any($event.target).value)"><option value=">=" [selected]="op() === '>='">≥ at least</option><option value=">" [selected]="op() === '>'">&gt; more than</option></select></div>
          <div class="f-field"><label for="cb-val">{{ metric() === 'gpv' ? 'GPV (' + ref().currency + ')' : 'Transactions' }} <span class="req">*</span></label><input id="cb-val" class="f-input" type="number" min="0" [value]="value()" (input)="value.set($any($event.target).value)" /></div>
          <div class="f-field"><label for="cb-per">Evaluation period</label><select id="cb-per" class="f-input" (change)="period.set($any($event.target).value)">@for (p of periods; track p[0]) {<option [value]="p[0]" [selected]="period() === p[0]">{{ p[1] }}</option>}</select></div>
        </div>
      }
      <div class="f-row dates">
        <div class="f-field"><label for="cb-start">Start date <span class="req">*</span></label><app-date-field inputId="cb-start" [min]="today()" [value]="startDate()" (changed)="startDate.set($event)" /></div>
        <div class="f-field"><label for="cb-end">End date <span class="muted">(optional)</span></label><app-date-field inputId="cb-end" [min]="startDate() || today()" [value]="endDate()" (changed)="endDate.set($event)" /></div>
      </div>
      <p class="pt-foot">Preview: {{ preview() }}</p>
    }
    @if (errors().length) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>@for (e of errors(); track e) {<p>{{ e }}</p>}</div></div>}
  </div>
  <footer class="sheet-foot">
    <span class="sheet-foot-note">FinOps approves before it takes effect.</span>
    <button type="button" class="btn" (click)="close()" [disabled]="busy()">Cancel</button>
    <button type="button" class="btn primary" (click)="submit()" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Submit for FinOps approval</button>
  </footer>
</app-side-sheet>
  `,
})
export class CashbackSheet implements OnInit {
  private readonly api = inject(HostApi);
  readonly ref = input.required<HostMethodRef>();
  /** The cashback being changed or turned off (null = new). */
  readonly editOf = input<HostCashback | null>(null);
  readonly turnOff = input(false);
  readonly today = input.required<string>();
  readonly done = output<string>();
  readonly closed = output<void>();

  protected readonly types = Object.entries(CASHBACK_TYPE_LABEL) as [CashbackType, string][];
  protected readonly metrics = Object.entries(CASHBACK_METRIC_LABEL) as [CashbackMetric, string][];
  protected readonly periods = Object.entries(PROMO_EVALUATION_LABEL) as [PromoEvaluation, string][];

  protected readonly type = signal<CashbackType>('unconditional');
  protected readonly amount = signal('');
  protected readonly currency = signal('');
  protected readonly metric = signal<CashbackMetric>('gpv');
  protected readonly op = signal<'>=' | '>'>('>=');
  protected readonly value = signal('');
  protected readonly period = signal<PromoEvaluation>('monthly');
  protected readonly startDate = signal('');
  protected readonly endDate = signal<string | null>(null);
  protected readonly errors = signal<string[]>([]);
  protected readonly busy = signal(false);

  protected readonly tomorrow = computed(() => addDays(this.today(), 1));
  protected readonly title = computed(() => (this.turnOff() ? 'Turn off cashback' : this.editOf() ? `Change cashback (new version of v${this.editOf()!.version})` : 'Set cashback'));
  protected readonly editSummary = computed(() => (this.editOf() ? `${cashbackSummary(this.editOf()!)} · v${this.editOf()!.version}` : '—'));
  protected readonly draft = computed<CashbackDraft>(() => {
    const r = this.ref();
    const num = (s: string) => (s.trim() === '' ? null : Number(s));
    return {
      country: r.country, flow: r.flow, methodCode: r.methodCode, enabled: !this.turnOff(), type: this.type(), amount: num(this.amount()), currency: this.currency() || r.currency,
      condition: this.type() === 'conditional' ? { metric: this.metric(), op: this.op(), value: num(this.value()) ?? NaN, evaluationPeriod: this.period() } : null,
      startDate: this.startDate(), endDate: this.turnOff() ? null : this.endDate() || null,
    };
  });
  protected readonly preview = computed(() => cashbackSummary(this.draft()));

  ngOnInit() {
    const e = this.editOf();
    this.currency.set(this.ref().currency);
    this.startDate.set(this.turnOff() ? this.tomorrow() : this.today());
    if (e) {
      this.type.set(e.type);
      this.amount.set(e.amount === null ? '' : String(e.amount));
      this.currency.set(e.currency);
      if (e.condition) {
        this.metric.set(e.condition.metric);
        this.op.set(e.condition.op);
        this.value.set(String(e.condition.value));
        this.period.set(e.condition.evaluationPeriod);
      }
      if (!this.turnOff() && e.startDate > this.today()) this.startDate.set(e.startDate);
    }
  }

  protected close() {
    if (!this.busy()) this.closed.emit();
  }

  protected async submit() {
    const d = this.draft();
    const issues = this.turnOff() ? (d.startDate > this.today() ? [] : [{ message: 'Cashback can be turned off from tomorrow at the earliest.' }]) : validateCashback(d, this.ref().currency);
    if (!this.turnOff() && d.startDate && d.startDate < this.today()) issues.push({ field: 'startDate', message: "Start date can't be in the past" } as never);
    this.errors.set([...new Set(issues.map((i) => i.message))]);
    if (issues.length) return;
    this.busy.set(true);
    try {
      const c = await this.api.setCashback(this.ref().hostId, d, this.editOf()?.id ?? null);
      this.done.emit(`${this.ref().methodName} cashback v${c.version} sent to FinOps for approval`);
    } catch (e) {
      this.errors.set([toHostError(e).message ?? "We couldn't submit the cashback."]);
    } finally {
      this.busy.set(false);
    }
  }
}

/** Customer Support ends host pricing for one method from a future date (FinOps approves). */
@Component({
  selector: 'app-end-pricing-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, DateField],
  styleUrls: ['./partners.scss'],
  template: `
<app-side-sheet label="End host pricing" (dismiss)="close()">
  <header class="sheet-head">
    <div class="sheet-titles"><p class="sheet-eyebrow">Customer Support · Host pricing</p><h2 class="sheet-title">End host pricing</h2><p class="sheet-sub">{{ ref().hostName }} · {{ ref().methodName }} · {{ ref().countryName }}</p></div>
    <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
  </header>
  <div class="sheet-body">
    <p>From this date no host pricing applies to {{ ref().methodName }}, so margin can't be worked out until new pricing is set. Earlier transactions keep their pricing. FinOps approves.</p>
    <dl class="sheet-dl"><div><dt>In effect</dt><dd>{{ summary() }} · v{{ version().version }}</dd></div></dl>
    <div class="f-field"><label for="ep-date">End from <span class="req">*</span></label><app-date-field inputId="ep-date" [min]="tomorrow()" [value]="date()" (changed)="date.set($event)" /><p class="f-hint">Tomorrow at the earliest; pricing never ends retroactively.</p></div>
    @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
  </div>
  <footer class="sheet-foot">
    <button type="button" class="btn" (click)="close()" [disabled]="busy()">Cancel</button>
    <button type="button" class="btn danger" (click)="submit()" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Submit for FinOps approval</button>
  </footer>
</app-side-sheet>
  `,
})
export class EndPricingSheet implements OnInit {
  private readonly api = inject(HostApi);
  readonly ref = input.required<HostMethodRef>();
  readonly version = input.required<CostVersion>();
  readonly today = input.required<string>();
  readonly done = output<string>();
  readonly closed = output<void>();

  protected readonly date = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly tomorrow = computed(() => addDays(this.today(), 1));
  protected readonly summary = computed(() => costSummary(this.version()));

  ngOnInit() {
    this.date.set(this.tomorrow());
  }

  protected close() {
    if (!this.busy()) this.closed.emit();
  }

  protected async submit() {
    if (!this.date() || this.date() <= this.today()) return this.error.set('Choose a date from tomorrow.');
    const v = this.version();
    this.busy.set(true);
    this.error.set(null);
    try {
      const { flow, methodCode, subMerchantId, vaBanks, technique, currency, mdrPct, fixedFee, minimumFee, volumePeriod, tiers, historical } = v;
      const r = await this.api.setCost(this.ref().hostId, this.ref().country, { flow, methodCode, subMerchantId, vaBanks, technique, currency, mdrPct, fixedFee, minimumFee, volumePeriod, tiers, historical, startDate: this.date(), endDate: null } as never, v.id, { enabled: false });
      this.done.emit(`End of ${this.ref().methodName} host pricing from ${fmtDay(r.startDate)} sent to FinOps for approval`);
    } catch (e) {
      this.error.set(toHostError(e).message ?? "We couldn't submit it.");
    } finally {
      this.busy.set(false);
    }
  }
}
