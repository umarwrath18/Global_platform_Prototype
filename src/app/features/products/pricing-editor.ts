import { AfterViewInit, ChangeDetectionStrategy, Component, computed, ElementRef, inject, input, OnInit, output, signal, viewChild } from '@angular/core';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { DateField, displayDate } from '../../shared/date-field';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import {
  addDays,
  calculateFee,
  classifyPeriod,
  DraftIssue,
  FLOW_LABEL,
  fmtSlash,
  mdrWarnings,
  money,
  overlapMessage,
  periodText,
  PricingDraft,
  pricingHeadline,
  pricingSummary,
  PricingTechnique,
  PricingVersion,
  ProductFlow,
  ProductPricingView,
  techniqueLabel,
  TECHNIQUES,
  usesVaBanks,
  VA_BANKS,
  validatePrimary,
  VOLUME_PERIOD_LABEL,
  VolumePeriod,
  VolumeTier,
  groupMethods,
} from '../../core/merchants/products';
import { countryName } from '../../core/merchants/onboarding-config';
import { TIER_BASIS_LABEL, TierBasis, validateHostTiers } from '../../core/hosts/host-pricing';
import { Icon } from '../../shared/icon';
import { DecimalPipe } from '@angular/common';

export interface PricingPreset {
  flow: ProductFlow;
  methodCode: string | null;
  /** Editing: the version this replaces. */
  editOf: string | null;
  /** Sub-merchant to start with (Merchant Pricing); null = merchant level. */
  subMerchantId?: string | null;
}

const STEPS = ['Scope', 'Technique', 'Configure Rules', 'Summary'] as const;
const FLAGS: Record<string, string> = { MY: '🇲🇾', ID: '🇮🇩', VN: '🇻🇳' };
const DEFAULT_TIERS: VolumeTier[] = [
  { minVolume: 0, maxVolume: 1_000_000, mdrPct: 1.5, fixedFee: 0 },
  { minVolume: 1_000_000, maxVolume: 5_000_000, mdrPct: 1.2, fixedFee: 0 },
  { minVolume: 5_000_000, maxVolume: null, mdrPct: 1.0, fixedFee: 0 },
];

/** Parses a number field: empty → null, otherwise a number (NaN when not one). */
const n = (v: string): number | null => (v.trim() === '' ? null : Number(v.replace(/,/g, '')));

/**
 * The MID primary pricing editor (Pricing Engine §7.4 with the §8.5 differences): Scope → Technique →
 * Configure Rules → Summary, then save (onboarding) or submit for FinOps approval. Subscription fees
 * and promotions are set separately (Secondary charges). Editing keeps the scope and technique of the
 * version it replaces. The server re-checks everything.
 */
@Component({
  selector: 'app-pricing-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, DecimalPipe, DateField, CodePrompt],
  templateUrl: './pricing-editor.html',
  styleUrl: './products.scss',
  // Shown inside a side sheet: header, scrolling body, footer. The sheet passes Esc / backdrop to requestClose().
  host: { class: 'editor-sheet' },
})
export class PricingEditor implements OnInit, AfterViewInit {
  private readonly api = inject(MerchantApi);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly view = input.required<ProductPricingView>();
  readonly preset = input.required<PricingPreset>();
  /** `mid`: from Product & Payment Config (§8.5). `merchant`: from Merchant Pricing (§7.4). Both open in a side sheet. */
  readonly variant = input<'mid' | 'merchant' | 'cost'>('mid');
  /**
   * Host pricing (variant 'cost'): saves through this instead of merchant pricing. Same
   * models, rules and calculator; no sub-merchants or secondary charges; FinOps approves.
   */
  readonly costSubmit = input<((draft: PricingDraft, editOf: string | null, extra: { tierBasis: TierBasis | null }) => Promise<PricingVersion>) | null>(null);
  readonly saved = output<{ version: PricingVersion; view: ProductPricingView }>();
  readonly closed = output<void>();

  protected readonly steps = STEPS;
  protected readonly techniques = TECHNIQUES;
  protected readonly flowLabel = FLOW_LABEL;
  protected readonly vaBankList = VA_BANKS;
  protected readonly volumePeriods = Object.entries(VOLUME_PERIOD_LABEL) as [VolumePeriod, string][];
  protected readonly techniqueLabel = techniqueLabel;
  protected readonly slash = fmtSlash;
  protected readonly money = money;

  protected readonly step = signal(0);
  protected readonly errors = signal<string[]>([]);
  protected readonly overlap = signal<string | null>(null);
  protected readonly saving = signal(false);
  protected readonly serverError = signal<string | null>(null);
  protected readonly done = signal<PricingVersion | null>(null);
  /** Inline "Discard this pricing draft?" in the sheet footer (instead of a browser dialog). */
  protected readonly askDiscard = signal(false);
  /** USD fixed fee: the server asked for an authenticator code. */
  protected readonly codeAsk = signal(false);
  protected readonly codeError = signal<string | null>(null);
  private readonly codePrompt = viewChild(CodePrompt);
  protected readonly day = displayDate;
  protected readonly eyebrow = computed(() => (this.variant() === 'cost' ? 'Host pricing · what the host charges Mobi' : this.variant() === 'merchant' ? 'Merchant Pricing' : 'Product & Payment Config'));
  protected readonly cost = computed(() => this.variant() === 'cost');
  /** Who the pricing is for, in scope lists. */
  protected readonly party = computed(() => (this.cost() ? 'Host' : 'Merchant'));

  // Scope
  protected readonly flow = signal<ProductFlow>('payin');
  protected readonly methodCode = signal('');
  /** Merchant Pricing: sub-merchant scope; '' = Master Merchant. */
  protected readonly subMerchantId = signal('');
  protected readonly vaBanks = signal<string[]>([]);
  protected readonly vaOpen = signal(false);
  // Technique
  protected readonly technique = signal<PricingTechnique | null>('variable_rate');
  // Rules (as typed)
  protected readonly mdr = signal('1.5');
  protected readonly fixedFee = signal('0');
  protected readonly minimumFee = signal('0');
  protected readonly currency = signal('');
  protected readonly volumePeriod = signal<VolumePeriod>('monthly');
  /** Host pricing (cost mode): every Volume-Based tier is a percentage or a fixed fee, never both. */
  protected readonly tierBasis = signal<TierBasis>('percentage');
  protected readonly tierBases = Object.entries(TIER_BASIS_LABEL) as [TierBasis, string][];
  protected readonly tiers = signal<{ min: string; max: string; mdr: string; fee: string }[]>([]);
  protected readonly startDate = signal('');
  protected readonly endChecked = signal(false);
  protected readonly endDate = signal('');
  // Calculator
  protected readonly calcAmount = signal('100000');
  protected readonly calcVolume = signal('500000');
  protected readonly editing = computed<PricingVersion | null>(() => {
    const id = this.preset().editOf;
    return id ? (this.view().versions.find((v) => v.id === id) ?? null) : null;
  });
  protected readonly local = computed(() => this.view().currency);
  protected readonly flag = computed(() => FLAGS[this.view().country] ?? '');
  protected readonly cname = computed(() => countryName(this.view().country));
  protected readonly onboarding = computed(() => this.view().mode === 'onboarding');

  /** Only switched-on (saved) products can be priced. */
  protected readonly options = computed(() => {
    const on = new Set(this.view().config.products.filter((p) => p.enabled).map((p) => p.methodCode));
    return this.view().methods.filter((m) => on.has(m.code));
  });
  protected readonly flowOptions = computed(() => (['payin', 'payout'] as ProductFlow[]).map((f) => ({ flow: f, enabled: this.options().some((m) => m.flow === f) })));
  protected readonly methodsInFlow = computed(() => this.options().filter((m) => m.flow === this.flow()));
  protected readonly methodGroups = computed(() => groupMethods(this.methodsInFlow()));
  protected readonly method = computed(() => this.view().methods.find((m) => m.code === this.methodCode()) ?? null);
  protected readonly showVa = computed(() => !this.cost() && usesVaBanks(this.view().country, this.methodCode()));
  protected readonly vaButton = computed(() => (!this.vaBanks().length ? 'Select VA Banks' : this.vaBanks().length === VA_BANKS.length ? 'All VA Banks' : `${this.vaBanks().length} bank(s) selected`));
  protected readonly vaSummary = computed(() => (this.vaBanks().length && this.vaBanks().length < VA_BANKS.length ? this.vaBanks().map((b) => VA_BANKS.find((x) => x.code === b)!.name).join(', ') : 'All'));
  protected readonly subtitle = computed(() => (this.cost() ? `${this.view().merchantName} · ${countryName(this.view().country)}` : `${this.view().merchantName} - ${this.view().mid ? `MID ${this.view().mid}` : this.view().applicationId}`));
  protected readonly title = computed(() =>
    this.cost()
      ? this.editing() ? `Change host pricing (new version of v${this.editing()!.version})` : 'Set host pricing'
      : this.editing() ? `Edit Pricing (new version of v${this.editing()!.version})` : 'Configure Primary Pricing',
  );
  protected readonly settlement = computed(() => (this.flow() === 'payin' ? (this.view().config.settlement[this.methodCode()] ?? null) : null));
  protected readonly usd = computed(() => this.technique() === 'fixed_fee' && this.currency() === 'USD');
  protected readonly localEquivalent = computed(() => (n(this.fixedFee()) ?? 0) * this.view().usdRate);

  /** The draft as the server will receive it. */
  protected readonly draft = computed<PricingDraft>(() => {
    const t = this.technique();
    return {
      flow: this.flow(),
      methodCode: this.methodCode(),
      subMerchantId: this.subMerchantId() || null,
      vaBanks: this.showVa() && this.vaBanks().length < VA_BANKS.length ? this.vaBanks() : [],
      technique: t,
      currency: t === 'fixed_fee' ? this.currency() || this.local() : this.local(),
      mdrPct: t === 'variable_rate' || t === 'variable_plus_fixed' || t === 'higher_of' ? (n(this.mdr()) ?? NaN) : null,
      fixedFee: t === 'fixed_fee' || t === 'variable_plus_fixed' ? (n(this.fixedFee()) ?? NaN) : null,
      minimumFee: t === 'variable_rate' || t === 'higher_of' ? (n(this.minimumFee()) ?? 0) : null,
      volumePeriod: t === 'volume_based' ? (this.cost() ? 'monthly' : this.volumePeriod()) : null,
      tiers:
        t !== 'volume_based'
          ? null
          : this.tiers().map((x) => {
              const tier = { minVolume: n(x.min) ?? NaN, maxVolume: n(x.max), mdrPct: n(x.mdr) ?? NaN, fixedFee: n(x.fee) ?? 0 };
              // Host tiers carry one basis only: the other field is 0.
              if (this.cost()) return this.tierBasis() === 'percentage' ? { ...tier, fixedFee: 0 } : { ...tier, mdrPct: 0, fixedFee: n(x.fee) ?? NaN };
              return tier;
            }),
      historical: null,
      startDate: this.startDate(),
      endDate: this.endChecked() ? this.endDate() || null : null,
    };
  });

  protected readonly subName = computed(() => this.view().subMerchants.find((x) => x.id === this.subMerchantId())?.name ?? null);
  /** Sub-merchant chosen while the merchant has no merchant-level rule in this corridor (§7.4 Step 1). */
  protected readonly noMerchantLevel = computed(() => !!this.subMerchantId() && !this.view().versions.some((v) => !v.subMerchantId && ['active', 'scheduled', 'pending_approval'].includes(v.status)));
  protected readonly scopeText = computed(() => `Scope: ${this.cname()} / ${this.view().merchantName}${this.subName() ? ` / ${this.subName()}` : ' / Master Merchant'} / ${FLOW_LABEL[this.flow()]} / ${this.method()?.name ?? '–'}${this.showVa() ? ` / VA Banks: ${this.vaSummary()}` : ''}`);
  protected readonly effectiveSentence = computed(() => (this.startDate() && this.endChecked() && this.endDate() ? `Effective: ${fmtSlash(this.startDate())} – ${fmtSlash(this.endDate())}` : null));
  protected readonly supersession = computed(() => {
    const c = classifyPeriod(this.draft(), this.view().versions, this.editing()?.id);
    return c.kind === 'supersession' ? c.message : null;
  });
  protected readonly warnings = computed(() => mdrWarnings(this.draft(), this.method() ?? undefined));
  protected readonly summary = computed(() => pricingSummary({ ...this.draft(), usd: this.usdInfo() }));
  protected readonly period = computed(() => periodText(this.draft()).replace('Ongoing', 'Present'));
  protected readonly needsVolume = computed(() => this.technique() === 'volume_based');
  protected readonly calc = computed(() => {
    const d = this.draft();
    const amount = n(this.calcAmount()) ?? 0;
    const volume = n(this.calcVolume()) ?? 0;
    return calculateFee({ ...d, usd: this.usdInfo(), localCurrency: this.local() }, { amount, periodVolume: volume, date: this.startDate() || this.view().today, usdRate: this.view().usdRateInfo });
  });

  // ------------------------------------------------- summary step (same patterns as the detail sheets)
  private readonly usdInfo = computed(() =>
    this.usd() ? { fixedFeeUsd: n(this.fixedFee()) ?? 0, usdExchangeRate: this.view().usdRate, localEquivalent: this.localEquivalent(), localEquivalentCurrency: this.local(), rateDate: this.view().usdRateInfo?.rateDate, rateSource: this.view().usdRateInfo?.source } : null,
  );
  /** The rate itself and one line of context, for the summary block. */
  protected readonly headline = computed(() => pricingHeadline({ ...this.draft(), usd: this.usdInfo() }));
  /** The version being edited, as a summary block (it stays in effect until the new one starts). */
  protected readonly currentHeadline = computed(() => {
    const e = this.editing();
    return e ? pricingHeadline(e) : null;
  });
  protected volumePeriodLabel(p: VolumePeriod | null) {
    return p ? VOLUME_PERIOD_LABEL[p] : 'Monthly';
  }
  protected readonly appliesTo = computed(() => (this.cost() ? 'Every payment Mobi sends through this host' : (this.subName() ?? 'Master Merchant')));
  /** Volume tiers as table rows; the one the calculator lands in is marked. */
  protected readonly tierRows = computed(() => {
    const vol = n(this.calcVolume()) ?? 0;
    const tiers = this.draft().tiers ?? [];
    const fmt = (v: number) => new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(v);
    return tiers.map((t) => ({
      range: t.maxVolume === null ? `${fmt(t.minVolume)} and above` : `${fmt(t.minVolume)} – ${fmt(t.maxVolume)}`,
      mdr: `${Number((t.mdrPct || 0).toFixed(4))}%`,
      fee: t.fixedFee > 0 ? money(t.fixedFee, this.local()) : '–',
      hit: t.minVolume <= vol && (t.maxVolume === null || vol < t.maxVolume),
    }));
  });
  /** Fee as a share of the test amount. */
  protected readonly effectiveRate = computed(() => {
    const amount = n(this.calcAmount()) ?? 0;
    const c = this.calc();
    return amount > 0 && c.currency === this.local() ? `${Number(((c.fee / amount) * 100).toFixed(3))}%` : null;
  });

  /** "100000" → "100,000" in the calculator fields; the value is read back without commas. */
  protected grouped(v: string) {
    const x = n(v);
    if (x === null || !Number.isFinite(x)) return v;
    const [int, dec] = v.replace(/,/g, '').split('.');
    return new Intl.NumberFormat('en-GB').format(Number(int)) + (dec !== undefined ? '.' + dec : '');
  }

  protected setCalc(which: 'amount' | 'volume', raw: string) {
    const clean = raw.replace(/[^\d.]/g, '');
    (which === 'amount' ? this.calcAmount : this.calcVolume).set(clean);
  }

  ngOnInit() {
    const p = this.preset();
    const tomorrow = addDays(this.view().today, 1);
    this.currency.set(this.local());
    this.tiers.set(DEFAULT_TIERS.map((t) => ({ min: String(t.minVolume), max: t.maxVolume === null ? '' : String(t.maxVolume), mdr: String(t.mdrPct), fee: String(t.fixedFee) })));
    this.startDate.set(this.view().today);
    this.flow.set(p.flow);
    const e = this.editing();
    if (e) {
      this.prefill(e);
      // Start date: the version's start if in the future, otherwise tomorrow (§7.7).
      this.startDate.set(e.startDate > this.view().today ? e.startDate : tomorrow);
      this.step.set(2);
      return;
    }
    if (!this.flowOptions().find((f) => f.flow === p.flow)?.enabled) this.flow.set(this.flowOptions().find((f) => f.enabled)?.flow ?? 'payin');
    if (p.methodCode && this.options().some((m) => m.code === p.methodCode)) this.methodCode.set(p.methodCode);
    if (p.subMerchantId && this.view().subMerchants.some((x) => x.id === p.subMerchantId)) this.subMerchantId.set(p.subMerchantId);
  }

  ngAfterViewInit() {
    queueMicrotask(() => this.host.nativeElement.querySelector<HTMLElement>('.sheet-body select, .sheet-body input, .sheet-body button.t-card')?.focus());
  }

  private prefill(e: PricingVersion) {
    this.flow.set(e.flow);
    this.methodCode.set(e.methodCode);
    this.subMerchantId.set(e.subMerchantId ?? '');
    this.vaBanks.set(e.vaBanks.length ? [...e.vaBanks] : usesVaBanks(this.view().country, e.methodCode) ? VA_BANKS.map((b) => b.code) : []);
    this.technique.set(e.technique);
    this.currency.set(e.currency);
    if (e.mdrPct !== null) this.mdr.set(String(e.mdrPct));
    if (e.fixedFee !== null) this.fixedFee.set(String(e.usd ? e.usd.fixedFeeUsd : e.fixedFee));
    if (e.minimumFee !== null) this.minimumFee.set(String(e.minimumFee));
    if (e.volumePeriod) this.volumePeriod.set(e.volumePeriod);
    const basis = (e as PricingVersion & { tierBasis?: TierBasis | null }).tierBasis;
    if (basis) this.tierBasis.set(basis);
    if (e.tiers) this.tiers.set(e.tiers.map((t) => ({ min: String(t.minVolume), max: t.maxVolume === null ? '' : String(t.maxVolume), mdr: String(t.mdrPct), fee: String(t.fixedFee) })));
    if (e.endDate) {
      this.endChecked.set(true);
      this.endDate.set(e.endDate);
    }
  }

  /** Esc or a click outside the sheet: an overlap error is dismissed first; a draft asks before it's discarded. */
  requestClose() {
    if (this.done()) return this.closed.emit();
    if (this.askDiscard()) return this.askDiscard.set(false);
    if (this.codeAsk()) return this.codeAsk.set(false);
    if (this.overlap()) return this.overlap.set(null);
    this.cancel();
  }

  /** True once past step 1, so closing it would lose work. */
  hasProgress() {
    return !this.done() && this.step() > 0;
  }

  // ------------------------------------------------------------ scope

  protected setFlow(f: ProductFlow) {
    this.flow.set(f);
    this.methodCode.set('');
    this.vaBanks.set([]);
  }

  protected setMethod(code: string) {
    this.methodCode.set(code);
    this.vaBanks.set([]);
  }

  protected toggleBank(code: string) {
    this.vaBanks.update((list) => (list.includes(code) ? list.filter((b) => b !== code) : [...list, code]));
  }

  protected selectAllBanks(on: boolean) {
    this.vaBanks.set(on ? VA_BANKS.map((b) => b.code) : []);
  }

  // ------------------------------------------------------------ technique and rules

  /** Selecting any method card resets the currency to local (USD-1). */
  protected setTechnique(t: PricingTechnique | null) {
    this.technique.set(t);
    this.currency.set(this.local());
  }

  protected setEndChecked(on: boolean) {
    this.endChecked.set(on);
    if (!on) this.endDate.set('');
  }

  protected setTier(i: number, key: 'min' | 'max' | 'mdr' | 'fee', value: string) {
    this.tiers.update((list) => list.map((t, j) => (j === i ? { ...t, [key]: value } : t)));
  }

  protected addTier() {
    const last = this.tiers()[this.tiers().length - 1];
    this.tiers.update((list) => [...list, { min: last?.max || '0', max: '', mdr: '1.0', fee: '0' }]);
  }

  protected removeTier(i: number) {
    this.tiers.update((list) => list.filter((_, j) => j !== i));
  }

  protected readonly canAddTier = computed(() => {
    const last = this.tiers()[this.tiers().length - 1];
    return !last || last.max.trim() !== '';
  });

  // ------------------------------------------------------------ navigation

  protected readonly canNext = computed(() => (this.step() === 0 ? !!this.method() : true));

  protected next() {
    if (this.step() === 2 && !this.checkRules()) return;
    if (this.step() < STEPS.length - 1) this.go(this.step() + 1);
  }

  protected back() {
    this.errors.set([]);
    this.overlap.set(null);
    // Editing keeps scope and technique, so it starts at Configure Rules.
    if (this.step() > (this.editing() ? 2 : 0)) this.go(this.step() - 1);
  }

  private go(step: number) {
    this.step.set(step);
    queueMicrotask(() => this.host.nativeElement.querySelector<HTMLElement>('.editor-body select, .editor-body input, .editor-body button')?.focus());
  }

  /** Step 3 → 4: validation box, then the overlap check (§7.4). */
  private checkRules(): boolean {
    let issues: DraftIssue[] = validatePrimary(this.draft(), this.endChecked());
    if (this.cost() && this.technique() === 'volume_based') issues = [...issues.filter((i) => i.field !== 'tiers'), ...validateHostTiers(this.draft().tiers ?? [], this.tierBasis())];
    if (this.startDate() && this.startDate() < this.view().today) issues.push({ field: 'startDate', message: "Start date can't be in the past" });
    this.errors.set([...new Set(issues.map((i) => i.message))]);
    if (issues.length) return false;
    const c = classifyPeriod(this.draft(), this.view().versions, this.editing()?.id);
    if (c.kind === 'overlap') {
      this.overlap.set(overlapMessage(c.existing, this.view().merchantName, this.method()?.name ?? this.methodCode(), this.subName()));
      return false;
    }
    this.overlap.set(null);
    return true;
  }

  protected editDates() {
    this.overlap.set(null);
    queueMicrotask(() => this.host.nativeElement.querySelector<HTMLElement>('#pe-start')?.focus());
  }

  protected cancel() {
    if (this.hasProgress()) this.askDiscard.set(true);
    else this.closed.emit();
  }

  /** Saves (onboarding) or submits for FinOps approval from the Summary step. */
  protected async submit() {
    this.errors.set([]);
    await this.send();
  }

  protected submitWithCode(code: string) {
    return this.send(code);
  }

  private async send(code?: string) {
    this.saving.set(true);
    this.serverError.set(null);
    this.codeError.set(null);
    try {
      const submit = this.costSubmit();
      if (submit) {
        const version = await submit(this.draft(), this.editing()?.id ?? null, { tierBasis: this.technique() === 'volume_based' ? this.tierBasis() : null });
        this.done.set(version);
        this.saved.emit({ version, view: this.view() });
        return;
      }
      const res = await this.api.setPricing(this.view().applicationId, { draft: this.draft(), editOf: this.editing()?.id ?? null, ...(code ? { code } : {}) });
      this.codeAsk.set(false);
      this.done.set(res.version);
      this.saved.emit(res);
    } catch (e) {
      const err = toMerchantError(e);
      const mfa = this.codeAsk() ? codeProblem(err.code, (err as { attemptsRemaining?: number }).attemptsRemaining) : null;
      if (err.code === 'MFA_CODE_REQUIRED') this.codeAsk.set(true);
      else if (mfa) {
        this.codeError.set(mfa);
        this.codePrompt()?.reset();
      } else {
        this.codeAsk.set(false);
        this.serverError.set(err.message ?? "We couldn't save the pricing. Your draft is still here.");
      }
    } finally {
      this.saving.set(false);
    }
  }
}
