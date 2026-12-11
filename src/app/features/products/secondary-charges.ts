import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import {
  addDays,
  CHARGE_KIND_LABEL,
  ChargeDraft,
  ChargeKind,
  chargeSummary,
  classifyPeriod,
  FLOW_LABEL,
  fmtDay,
  groupMethods,
  money,
  nextSubscriptionCharge,
  periodText,
  PRICING_STATUS_LABEL,
  PRICING_STATUS_TONE,
  PROMO_EVALUATION_LABEL,
  PromoCondition,
  PromoEvaluation,
  Promotion,
  ProductFlow,
  ProductPricingView,
  SecondaryCharge,
  validateCharge,
  VolumeMetric,
} from '../../core/merchants/products';
import { DateField } from '../../shared/date-field';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';

/** "Set", "Change" or "Turn off" a charge. */
type EditorMode = { kind: ChargeKind; action: 'new' } | { kind: ChargeKind; action: 'change' | 'off'; of: SecondaryCharge };

const n = (v: string): number | null => (v.trim() === '' ? null : Number(v.replace(/,/g, '')));

/**
 * Secondary charges (PRD Epic 1, Features 3 and 4) for one MID: subscription fees and promotions,
 * each per merchant or sub-merchant × flow × payment method, with its own dates, version history
 * and approval. Set, change, turn off or cancel in a side sheet. The server re-checks everything.
 */
@Component({
  selector: 'app-secondary-charges',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, DateField],
  styleUrl: './products.scss',
  template: `
@let v = view();
<section class="panel-card step-card sc-card" aria-labelledby="sc-title">
  <header class="step-head">
    <span class="step-num" aria-hidden="true"><app-icon name="plus" [size]="14" /></span>
    <h2 id="sc-title">Secondary charges</h2>
    <div class="step-tools">
      <label class="toggle-line"><input type="checkbox" role="switch" [checked]="history()" (change)="history.set($any($event.target).checked)" />Show history</label>
      @if (maker()) {
        <button type="button" class="btn sm" [disabled]="!products().length" (click)="openNew('subscription')"><app-icon name="plus" [size]="14" />Subscription fee</button>
        <button type="button" class="btn sm" [disabled]="!products().length" (click)="openNew('promotion')"><app-icon name="plus" [size]="14" />Promotion</button>
      }
    </div>
  </header>
  <p class="step-note"><app-icon name="info" [size]="14" />Set separately from primary pricing. A subscription fee is charged in addition to it; a promotion replaces it while it applies, and can apply when no primary pricing is set. {{ v.mode === 'change' ? 'Changes and turning a charge off need FinOps approval.' : 'During onboarding, charges apply when saved.' }}</p>

  <div class="table-wrap">
    <table class="data-table pricing-table">
      <thead><tr><th scope="col">Charge</th><th scope="col">Payment method</th><th scope="col">Details</th><th scope="col">Effective</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
      <tbody>
        @for (c of rows(); track c.id) {
          <tr [class.faded]="c.status === 'expired' || c.status === 'cancelled' || c.status === 'rejected'">
            <td>{{ kindLabel[c.kind] }}<div class="sub-line">v{{ c.version }}</div></td>
            <td>{{ methodName(c.methodCode) }}<div class="sub-line">{{ flowLabel[c.flow] }} · {{ subName(c.subMerchantId) }}</div></td>
            <td>
              <span [class.muted]="!c.enabled">{{ summary(c) }}</span>
              @if (nextCharge(c); as nx) {<div class="sub-line">Next charge {{ day(nx.date) }} for {{ nx.forMonth }}</div>}
            </td>
            <td>{{ period(c) }}</td>
            <td>
              <span [class]="'status ' + tone[c.status]">{{ statusLabel[c.status] }}</span>
              @if (c.status === 'rejected' && c.rejectionReason) {<div class="sub-line">{{ c.rejectionReason }}</div>}
            </td>
            <td class="row-actions">
              @if (maker() && canChange(c)) {
                <button type="button" class="btn sm ghost" (click)="openChange(c, 'change')">Change</button>
                @if (c.status === 'active') {<button type="button" class="btn sm ghost" (click)="openChange(c, 'off')">Turn off</button>}
              }
              @if (maker() && canCancel(c)) {<button type="button" class="btn sm ghost" (click)="askCancel(c)">Cancel</button>}
            </td>
          </tr>
        } @empty {
          <tr><td colspan="6" class="muted empty-row">{{ history() ? 'No secondary charges yet.' : 'No subscription fees or promotions in effect or waiting.' }}</td></tr>
        }
      </tbody>
    </table>
  </div>
  @if (note(); as m) {<p class="step-note" role="status"><app-icon name="check-circle" [size]="14" />{{ m }}</p>}
</section>

@if (editor(); as e) {
  <app-side-sheet size="editor" [label]="title()" (dismiss)="closeEditor()">
    <header class="sheet-head">
      <div class="sheet-titles">
        <p class="sheet-eyebrow">Secondary charges · {{ v.merchantName }}</p>
        <h2 class="sheet-title">{{ title() }}</h2>
        <p class="sheet-sub">{{ v.countryName }} · {{ v.currency }}{{ v.mid ? ' · MID ' + v.mid : '' }}</p>
      </div>
      <button type="button" class="sheet-close" (click)="closeEditor()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
    </header>
    <div class="sheet-body editor-body">
      @if (e.action !== 'new') {
        <div class="sheet-hero">
          <div>
            <span class="hero-label">Current · v{{ e.of.version }} · {{ kindLabel[e.kind] }}</span>
            <p class="hero-value">{{ summary(e.of) }}</p>
            <p class="hero-sub">{{ methodName(e.of.methodCode) }} · {{ flowLabel[e.of.flow] }} · {{ subName(e.of.subMerchantId) }} · {{ period(e.of) }}</p>
          </div>
        </div>
      }
      @if (errors().length) {
        <div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div><strong>Please fix the following:</strong><ul class="err-list">@for (m of errors(); track m) {<li>{{ m }}</li>}</ul></div></div>
      }

      @if (e.action === 'new') {
        <div class="f-row">
          <div class="f-field">
            <span class="f-label" id="sc-flow">Flow Type</span>
            <div class="seg" role="radiogroup" aria-labelledby="sc-flow">
              @for (f of flows; track f) {
                <button type="button" role="radio" [attr.aria-checked]="flow() === f" [class.on]="flow() === f" [disabled]="!hasFlow(f)" (click)="setFlow(f)">{{ flowLabel[f] }}</button>
              }
            </div>
          </div>
          <div class="f-field">
            <label for="sc-method">Payment Method <span class="req">*</span></label>
            <select id="sc-method" class="f-input" (change)="methodCode.set($any($event.target).value)">
              <option value="" [selected]="!methodCode()">Select payment method</option>
              @for (g of methodGroups(); track $index) {
                @if (g.label) {<optgroup [label]="g.label">@for (m of g.items; track m.code) {<option [value]="m.code" [selected]="m.code === methodCode()">{{ m.name }}</option>}</optgroup>}
                @else {@for (m of g.items; track m.code) {<option [value]="m.code" [selected]="m.code === methodCode()">{{ m.name }}</option>}}
              }
            </select>
          </div>
          @if (v.subMerchants.length) {
            <div class="f-field">
              <label for="sc-sub">Applies to</label>
              <select id="sc-sub" class="f-input" [disabled]="v.mode !== 'change'" (change)="subMerchantId.set($any($event.target).value)">
                <option value="" [selected]="!subMerchantId()">Master Merchant</option>
                @for (sm of v.subMerchants; track sm.id) {<option [value]="sm.id" [selected]="sm.id === subMerchantId()">{{ sm.name }}</option>}
              </select>
              @if (v.mode !== 'change') {<p class="f-hint">Sub-merchant charges can be set once onboarding is confirmed.</p>}
            </div>
          }
        </div>
      }

      @if (e.action === 'off') {
        <p>From the date below, no {{ kindLabel[e.kind].toLowerCase() }} applies to {{ methodName(e.of.methodCode) }} for {{ subName(e.of.subMerchantId) }}. The current one stays in effect until then{{ v.mode === 'change' ? ', and until FinOps approves' : '' }}.</p>
        <div class="f-row dates">
          <div class="f-field"><label for="sc-off">Turn off from <span class="req">*</span></label><app-date-field inputId="sc-off" [min]="offMin()" [value]="startDate()" (changed)="startDate.set($event)" /></div>
        </div>
      } @else if (e.kind === 'subscription') {
        <div class="f-row">
          <div class="f-field"><label for="sc-fee">Monthly Subscription Fee <span class="req">*</span></label><span class="f-affix"><span class="prefix" aria-hidden="true">{{ v.currency }}</span><input id="sc-fee" class="f-input" type="number" step="0.01" min="0" [value]="fee()" (input)="fee.set($any($event.target).value)" /></span><p class="f-hint">Charged on the 1st of each month for the previous month, in addition to the primary pricing.</p></div>
        </div>
      } @else {
        <div class="f-row">
          <div class="f-field wide">
            <label for="sc-ptype">Promotion Type</label>
            <select id="sc-ptype" class="f-input" (change)="promoType.set($any($event.target).value)">
              <option value="unconditional" [selected]="promoType() === 'unconditional'">Unconditional – promotional MDR for the whole period</option>
              <option value="conditional" [selected]="promoType() === 'conditional'">Conditional – promotional MDR once a volume threshold is met</option>
            </select>
          </div>
          @if (promoType() === 'unconditional') {
            <div class="f-field"><label for="sc-pmdr">Promotional MDR % <span class="req">*</span></label><span class="f-affix"><input id="sc-pmdr" class="f-input" type="number" step="0.01" min="0" max="10" [value]="promoMdr()" (input)="promoMdr.set($any($event.target).value)" /><span class="suffix" aria-hidden="true">%</span></span></div>
          } @else {
            <div class="f-field"><label for="sc-per">Evaluation Period</label><select id="sc-per" class="f-input" (change)="promoPeriod.set($any($event.target).value)">@for (p of periods; track p[0]) {<option [value]="p[0]" [selected]="p[0] === promoPeriod()">{{ p[1] }}</option>}</select></div>
            <div class="f-field"><label for="sc-met">Volume Metric</label><select id="sc-met" class="f-input" (change)="promoMetric.set($any($event.target).value)">@for (m of metrics; track m[0]) {<option [value]="m[0]" [selected]="m[0] === promoMetric()">{{ m[1] }}</option>}</select></div>
          }
        </div>
        @if (promoType() === 'conditional') {
          <fieldset class="tiers">
            <legend>Conditions</legend>
            @for (c of conditions(); track $index; let i = $index) {
              <div class="tier cond">
                <span class="tier-n">IF {{ metricShort() }}</span>
                <select class="f-input sm" [attr.aria-label]="'Condition ' + (i + 1) + ' operator'" (change)="setCondition(i, 'op', $any($event.target).value)"><option value=">=" [selected]="c.op === '>='">&gt;=</option><option value=">" [selected]="c.op === '>'">&gt;</option></select>
                <input class="f-input" type="number" min="0" [attr.aria-label]="'Condition ' + (i + 1) + ' threshold'" [value]="c.value" (input)="setCondition(i, 'value', $any($event.target).value)" />
                <span class="tier-n">THEN MDR</span>
                <input class="f-input" type="number" step="0.01" min="0" [attr.aria-label]="'Condition ' + (i + 1) + ' MDR'" [value]="c.mdr" (input)="setCondition(i, 'mdr', $any($event.target).value)" />
                <span>%</span>
                @if (conditions().length > 1) {<button type="button" class="btn sm ghost" (click)="removeCondition(i)" [attr.aria-label]="'Remove condition ' + (i + 1)"><app-icon name="trash" [size]="14" /></button>}
              </div>
            }
            <button type="button" class="btn sm" (click)="addCondition()"><app-icon name="plus" [size]="13" />Add condition</button>
            <p class="f-hint">Volume is counted from the start of each calendar {{ promoPeriod() === 'quarterly' ? 'quarter' : 'month' }}. The promotional MDR applies from the transaction after a threshold is met – never to earlier transactions. The highest threshold met wins; until then the primary pricing applies.</p>
          </fieldset>
        }
      }

      @if (e.action !== 'off') {
        <div class="f-row dates">
          <div class="f-field"><label for="sc-start">Start Date <span class="req">*</span></label><app-date-field inputId="sc-start" [min]="v.today" [value]="startDate()" (changed)="startDate.set($event)" /></div>
          <div class="f-field">
            <label for="sc-end">End Date @if (e.kind === 'promotion') {<span class="req">*</span>} @else {(optional)}</label>
            <app-date-field inputId="sc-end" [min]="startDate()" [value]="endDate()" (changed)="endDate.set($event)" />
            @if (e.kind === 'subscription') {<p class="f-hint">Empty = ongoing until changed or turned off.</p>} @else {<p class="f-hint">Primary pricing resumes automatically after the end date.</p>}
          </div>
        </div>
        @if (supersession(); as s) {<div class="alert info compact" role="status"><app-icon name="info" /><div>{{ s }}</div></div>}
      }

      @if (serverError(); as m) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ m }}</div></div>}
    </div>
    <footer class="sheet-foot">
      <span class="sheet-foot-note">{{ v.mode === 'change' ? 'Goes to FinOps for approval' : 'Applies when saved' }}</span>
      <button type="button" class="btn" (click)="closeEditor()" [disabled]="saving()">Cancel</button>
      <button type="button" class="btn primary" (click)="submit()" [disabled]="saving()">
        @if (saving()) {<span class="spinner" aria-hidden="true"></span>}{{ e.action === 'off' ? (v.mode === 'change' ? 'Submit turn-off' : 'Turn off') : v.mode === 'change' ? 'Submit for Approval' : 'Save' }}
      </button>
    </footer>
  </app-side-sheet>
}

@if (cancelling(); as c) {
  <app-side-sheet [label]="'Cancel ' + kindLabel[c.kind]" (dismiss)="cancelling.set(null)">
    <header class="sheet-head">
      <div class="sheet-titles">
        <p class="sheet-eyebrow">Secondary charges</p>
        <h2 class="sheet-title">Cancel {{ kindLabel[c.kind].toLowerCase() }} v{{ c.version }}?</h2>
        <p class="sheet-sub">{{ methodName(c.methodCode) }} · {{ flowLabel[c.flow] }} · {{ subName(c.subMerchantId) }}</p>
      </div>
      <button type="button" class="sheet-close" (click)="cancelling.set(null)" aria-label="Close"><app-icon name="x" [size]="18" /></button>
    </header>
    <div class="sheet-body">
      <div class="sheet-hero"><div><span class="hero-label">{{ statusLabel[c.status] }}</span><p class="hero-value">{{ summary(c) }}</p><p class="hero-sub">{{ period(c) }}</p></div></div>
      <label class="f-label" for="sc-cancel-reason">Reason (optional)</label>
      <textarea id="sc-cancel-reason" class="f-input" rows="2" maxlength="500" [value]="cancelReason()" (input)="cancelReason.set($any($event.target).value)"></textarea>
      @if (serverError(); as m) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ m }}</div></div>}
    </div>
    <footer class="sheet-foot">
      <span class="sheet-foot-note">It won't take effect. This can't be undone.</span>
      <button type="button" class="btn" (click)="cancelling.set(null)" [disabled]="saving()">Keep it</button>
      <button type="button" class="btn danger" (click)="confirmCancel(c)" [disabled]="saving()">@if (saving()) {<span class="spinner" aria-hidden="true"></span>}Cancel charge</button>
    </footer>
  </app-side-sheet>
}
  `,
})
export class SecondaryCharges {
  private readonly api = inject(MerchantApi);
  readonly view = input.required<ProductPricingView>();
  readonly changed = output<{ view: ProductPricingView; message: string }>();

  protected readonly flowLabel = FLOW_LABEL;
  protected readonly kindLabel = CHARGE_KIND_LABEL;
  protected readonly statusLabel = PRICING_STATUS_LABEL;
  protected readonly tone = PRICING_STATUS_TONE;
  protected readonly summary = chargeSummary;
  protected readonly period = periodText;
  protected readonly day = fmtDay;
  protected readonly flows: ProductFlow[] = ['payin', 'payout'];
  protected readonly periods = Object.entries(PROMO_EVALUATION_LABEL) as [PromoEvaluation, string][];
  protected readonly metrics: [VolumeMetric, string][] = [['gpv', 'GPV (Gross Payment Volume)'], ['gmv', 'GMV (Gross Merchandise Value)'], ['transaction_count', 'Transaction Count']];

  protected readonly history = signal(false);
  protected readonly editor = signal<EditorMode | null>(null);
  protected readonly cancelling = signal<SecondaryCharge | null>(null);
  protected readonly cancelReason = signal('');
  protected readonly saving = signal(false);
  protected readonly errors = signal<string[]>([]);
  protected readonly serverError = signal<string | null>(null);
  protected readonly note = signal<string | null>(null);

  // Draft
  protected readonly flow = signal<ProductFlow>('payin');
  protected readonly methodCode = signal('');
  protected readonly subMerchantId = signal('');
  protected readonly fee = signal('');
  protected readonly promoType = signal<Promotion['type']>('unconditional');
  protected readonly promoMdr = signal('1.0');
  protected readonly promoPeriod = signal<PromoEvaluation>('monthly');
  protected readonly promoMetric = signal<VolumeMetric>('gpv');
  protected readonly conditions = signal<{ op: '>=' | '>'; value: string; mdr: string }[]>([{ op: '>=', value: '10000000', mdr: '1.0' }]);
  protected readonly startDate = signal('');
  protected readonly endDate = signal('');

  protected readonly maker = computed(() => this.view().can.editPricing);
  /** Switched-on (saved) products. */
  protected readonly products = computed(() => {
    const on = new Set(this.view().config.products.filter((p) => p.enabled).map((p) => `${p.flow}:${p.methodCode}`));
    return this.view().methods.filter((m) => on.has(`${m.flow}:${m.code}`));
  });
  protected readonly methodGroups = computed(() => groupMethods(this.products().filter((m) => m.flow === this.flow())));
  protected readonly rows = computed(() => {
    const all = this.view().charges ?? [];
    return this.history() ? all : all.filter((c) => c.status === 'active' || c.status === 'scheduled' || c.status === 'pending_approval');
  });
  protected readonly metricShort = computed(() => (this.promoMetric() === 'transaction_count' ? 'COUNT' : this.promoMetric().toUpperCase()));
  protected readonly offMin = computed(() => {
    const e = this.editor();
    const tomorrow = addDays(this.view().today, 1);
    return e && e.action === 'off' && e.of.startDate >= tomorrow ? addDays(e.of.startDate, 1) : tomorrow;
  });
  protected readonly title = computed(() => {
    const e = this.editor();
    if (!e) return '';
    const what = CHARGE_KIND_LABEL[e.kind];
    return e.action === 'new' ? `Set ${what.toLowerCase()}` : e.action === 'change' ? `Change ${what.toLowerCase()} (new version of v${e.of.version})` : `Turn off ${what.toLowerCase()}`;
  });

  protected readonly draft = computed<ChargeDraft | null>(() => {
    const e = this.editor();
    if (!e) return null;
    const scope = e.action === 'new' ? { flow: this.flow(), methodCode: this.methodCode(), subMerchantId: this.subMerchantId() || null } : { flow: e.of.flow, methodCode: e.of.methodCode, subMerchantId: e.of.subMerchantId };
    if (e.action === 'off') return { kind: e.kind, ...scope, enabled: false, subscription: null, promotion: null, startDate: this.startDate(), endDate: null };
    const promotion: Promotion | null =
      e.kind !== 'promotion'
        ? null
        : this.promoType() === 'unconditional'
          ? { type: 'unconditional', mdrPct: n(this.promoMdr()) ?? NaN }
          : { type: 'conditional', mdrPct: 0, evaluationPeriod: this.promoPeriod(), metric: this.promoMetric(), conditions: this.conditions().map((c): PromoCondition => ({ op: c.op, value: n(c.value) ?? NaN, mdrPct: n(c.mdr) ?? NaN })) };
    return {
      kind: e.kind,
      ...scope,
      enabled: true,
      subscription: e.kind === 'subscription' ? { monthlyFee: n(this.fee()) ?? NaN, currency: this.view().currency } : null,
      promotion,
      startDate: this.startDate(),
      endDate: this.endDate() || null,
    };
  });

  protected readonly supersession = computed(() => {
    const d = this.draft();
    const e = this.editor();
    if (!d || !e || !d.methodCode || !d.startDate) return null;
    const c = classifyPeriod({ ...d, vaBanks: [] }, (this.view().charges ?? []).filter((x) => x.kind === d.kind), e.action === 'new' ? null : e.of.id);
    return c.kind === 'supersession' ? c.message.replace('pricing configuration', CHARGE_KIND_LABEL[d.kind].toLowerCase()).replace('existing pricing', `existing ${CHARGE_KIND_LABEL[d.kind].toLowerCase()}`) : null;
  });

  protected methodName(code: string) {
    return this.view().methods.find((m) => m.code === code)?.name ?? code;
  }

  protected subName(id: string | null | undefined) {
    return id ? (this.view().subMerchants.find((s) => s.id === id)?.name ?? id) : 'Master Merchant';
  }

  protected hasFlow(f: ProductFlow) {
    return this.products().some((m) => m.flow === f);
  }

  protected nextCharge(c: SecondaryCharge) {
    if (c.kind !== 'subscription' || !c.enabled || (c.status !== 'active' && c.status !== 'scheduled')) return null;
    return nextSubscriptionCharge(c, this.view().today);
  }

  /** Change: an active or scheduled charge that's on, with nothing pending in its scope. */
  protected canChange(c: SecondaryCharge) {
    return (c.status === 'active' || c.status === 'scheduled') && c.enabled && !(this.view().charges ?? []).some((o) => o.kind === c.kind && o.flow === c.flow && o.methodCode === c.methodCode && (o.subMerchantId ?? null) === (c.subMerchantId ?? null) && o.status === 'pending_approval');
  }

  /** Onboarding: active, scheduled or pending. After onboarding: scheduled or pending only. */
  protected canCancel(c: SecondaryCharge) {
    return this.view().mode === 'onboarding' ? ['active', 'scheduled', 'pending_approval'].includes(c.status) : ['scheduled', 'pending_approval'].includes(c.status);
  }

  protected setFlow(f: ProductFlow) {
    this.flow.set(f);
    this.methodCode.set('');
  }

  protected setCondition(i: number, key: 'op' | 'value' | 'mdr', value: string) {
    this.conditions.update((list) => list.map((c, j) => (j === i ? { ...c, [key]: value } : c)) as typeof list);
  }

  protected addCondition() {
    this.conditions.update((list) => [...list, { op: '>=', value: '', mdr: '1.0' }]);
  }

  protected removeCondition(i: number) {
    this.conditions.update((list) => list.filter((_, j) => j !== i));
  }

  private reset() {
    this.errors.set([]);
    this.serverError.set(null);
    this.note.set(null);
    this.fee.set('');
    this.promoType.set('unconditional');
    this.promoMdr.set('1.0');
    this.promoPeriod.set('monthly');
    this.promoMetric.set('gpv');
    this.conditions.set([{ op: '>=', value: '10000000', mdr: '1.0' }]);
    this.startDate.set(this.view().today);
    this.endDate.set('');
  }

  protected openNew(kind: ChargeKind) {
    this.reset();
    const first = this.products()[0];
    this.flow.set(first?.flow ?? 'payin');
    this.methodCode.set('');
    this.subMerchantId.set('');
    if (kind === 'promotion') this.endDate.set(addDays(this.view().today, 30));
    this.editor.set({ kind, action: 'new' });
  }

  protected openChange(c: SecondaryCharge, action: 'change' | 'off') {
    this.reset();
    const tomorrow = addDays(this.view().today, 1);
    if (action === 'off') {
      this.startDate.set(c.startDate >= tomorrow ? addDays(c.startDate, 1) : tomorrow);
    } else {
      this.startDate.set(c.startDate > this.view().today ? c.startDate : tomorrow);
      this.endDate.set(c.endDate ?? '');
      if (c.subscription) this.fee.set(String(c.subscription.monthlyFee));
      const p = c.promotion;
      if (p) {
        this.promoType.set(p.type);
        this.promoMdr.set(String(p.mdrPct));
        if (p.evaluationPeriod) this.promoPeriod.set(p.evaluationPeriod);
        if (p.metric) this.promoMetric.set(p.metric);
        if (p.conditions?.length) this.conditions.set(p.conditions.map((x) => ({ op: x.op, value: String(x.value), mdr: String(x.mdrPct) })));
      }
    }
    this.editor.set({ kind: c.kind, action, of: c });
  }

  protected closeEditor() {
    if (!this.saving()) this.editor.set(null);
  }

  protected async submit() {
    const d = this.draft();
    const e = this.editor();
    if (!d || !e) return;
    const issues = validateCharge(d).map((i) => i.message);
    if (d.startDate && d.startDate < this.view().today) issues.push("Start date can't be in the past");
    this.errors.set([...new Set(issues)]);
    if (issues.length) return;
    this.saving.set(true);
    this.serverError.set(null);
    try {
      const res = await this.api.setCharge(this.view().applicationId, { draft: d, editOf: e.action === 'new' ? null : e.of.id });
      this.editor.set(null);
      const what = CHARGE_KIND_LABEL[d.kind];
      const msg = res.charge.status === 'pending_approval' ? `${what} v${res.charge.version} submitted for FinOps approval.` : `${what} v${res.charge.version} saved.`;
      this.note.set(msg);
      this.changed.emit({ view: res.view, message: msg });
    } catch (err) {
      this.serverError.set(toMerchantError(err).message ?? "We couldn't save the charge. Your entries are still here.");
    } finally {
      this.saving.set(false);
    }
  }

  protected askCancel(c: SecondaryCharge) {
    this.serverError.set(null);
    this.cancelReason.set('');
    this.cancelling.set(c);
  }

  protected async confirmCancel(c: SecondaryCharge) {
    this.saving.set(true);
    this.serverError.set(null);
    try {
      const res = await this.api.cancelCharge(this.view().applicationId, c.id, this.cancelReason().trim());
      this.cancelling.set(null);
      const msg = `Cancelled ${CHARGE_KIND_LABEL[c.kind].toLowerCase()} v${c.version}.`;
      this.note.set(msg);
      this.changed.emit({ view: res.view, message: msg });
    } catch (err) {
      this.serverError.set(toMerchantError(err).message ?? "We couldn't cancel the charge.");
    } finally {
      this.saving.set(false);
    }
  }

  /** Money for a subscription fee in the MID's currency (template helper). */
  protected money(v: number) {
    return money(v, this.view().currency);
  }
}
