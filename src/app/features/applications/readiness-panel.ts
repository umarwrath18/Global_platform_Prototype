import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { AuthService } from '../../core/auth/auth.service';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import { ApplicationStatus, ChecklistItem, CountryApplication, IpnMethodView, ReadinessAction, ReadinessStage } from '../../core/merchants/merchant-models';
import { rulesFor } from '../../core/merchants/onboarding-config';
import { gapCount, ProductGap } from '../../core/merchants/products';

/** Configuration items set automatically from Product & Payment Config (not ticked by hand). */
const DERIVED_KEYS = new Set(['payment_methods', 'pricing_loaded']);
import { Icon } from '../../shared/icon';
import { isStrictValidation } from '../../core/merchants/validation-mode';
import { fmtDateTime } from '../../shared/merchant-ui';

interface StageView {
  key: 'configuration' | 'keys' | 'integration' | 'go_live';
  title: string;
  description: string;
  state: 'done' | 'current' | 'upcoming';
  checklist: ReadinessStage | null;
}

const ORDER: ApplicationStatus[] = ['risk_approved', 'cs_configuration', 'keys_generated', 'integration', 'go_live_verification', 'operational'];

/** CS operational readiness after Risk approval. All downstream steps are simulated in this batch. */
@Component({
  selector: 'app-readiness-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  templateUrl: './readiness-panel.html',
  styleUrl: './panels.scss',
})
export class ReadinessPanel {
  private readonly api = inject(MerchantApi);
  private readonly auth = inject(AuthService);

  readonly application = input.required<CountryApplication>();
  readonly canAct = input(false);
  /** A suspended merchant can be prepared but can't go live until Risk reactivates it. */
  readonly suspended = input(false);
  /** During Product & Payment Config: what still stops "Confirm onboarding". */
  readonly productGaps = input<ProductGap[] | null>(null);
  /** Stage 4 badge: products not priced + Pay-in products without a cycle, or 1 if no products are on. */
  protected readonly gaps = computed(() => gapCount(this.productGaps() ?? []));

  protected openConfig(e: Event) {
    e.preventDefault();
    const el = document.getElementById('product-config');
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el?.querySelector<HTMLElement>('h2')?.focus();
  }
  protected readonly derived = DERIVED_KEYS;
  readonly changed = output<{ application: CountryApplication; message?: string }>();

  protected readonly busy = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly dateTime = fmtDateTime;

  protected readonly cfg = computed(() => rulesFor(this.application()));
  /** Unsaved IPN callback URL; null while unchanged. */
  protected readonly ipnDraft = signal<string | null>(null);
  protected readonly ipnEditable = computed(() => ['cs_configuration', 'keys_generated', 'integration', 'go_live_verification', 'operational'].includes(this.application().status));
  /** The IPN box sits in the stage being worked on: the go-live stage during final checks, else integration. */
  protected readonly ipnStage = computed(() => (this.application().status === 'go_live_verification' ? 'go_live' : 'integration'));
  /** Customer Support change the IPN callback URL directly (no Risk approval). */
  readonly canEditIpn = input(false);
  /** Switched-on payment methods and their callback URLs (default or their own). */
  readonly ipnMethods = input<IpnMethodView[]>([]);
  protected readonly methodEditing = signal<string | null>(null);
  protected readonly methodDraft = signal('');

  protected editMethod(m: IpnMethodView) {
    this.error.set(null);
    this.methodDraft.set(m.url ?? '');
    this.methodEditing.set(m.code);
  }

  /** A method's own callback URL; an empty URL means "same as the default". */
  protected async saveMethod(m: IpnMethodView, url: string) {
    this.busy.set(`ipn:${m.code}`);
    this.error.set(null);
    try {
      const app = await this.api.setIpn(this.application().id, url.trim(), m.code);
      this.methodEditing.set(null);
      this.changed.emit({ application: app, message: url.trim() ? `Callback URL for ${m.name} saved` : `${m.name} now uses the default callback URL` });
    } catch (e) {
      this.error.set(toMerchantError(e).message ?? "We couldn't save the callback URL.");
    } finally {
      this.busy.set(null);
    }
  }

  protected async saveIpn() {
    const url = (this.ipnDraft() ?? '').trim();
    this.busy.set('set_ipn');
    this.error.set(null);
    try {
      const app = await this.api.setIpn(this.application().id, url);
      this.ipnDraft.set(null);
      this.changed.emit({ application: app, message: 'IPN callback URL saved' });
    } catch (e) {
      this.error.set(toMerchantError(e).message ?? "We couldn't save the IPN callback URL.");
    } finally {
      this.busy.set(null);
    }
  }


  protected readonly stages = computed<StageView[]>(() => {
    const i = ORDER.indexOf(this.application().status);
    const state = (start: number, end: number): StageView['state'] => (i >= end ? 'done' : i >= start ? 'current' : 'upcoming');
    return [
      { key: 'configuration', title: 'Product & Payment Config', description: 'Switch on products, then set settlement and pricing for the country.', state: state(0, 2), checklist: 'configuration' },
      { key: 'keys', title: 'Ready to integrate', description: 'Setup confirmed. The merchant integrates with sandbox keys from the Merchant Portal; production keys are issued at go-live.', state: i >= 2 ? 'done' : 'upcoming', checklist: null },
      { key: 'integration', title: 'Merchant integration', description: 'The merchant builds and tests in sandbox.', state: state(2, 4), checklist: 'integration' },
      { key: 'go_live', title: 'Go-live verification', description: 'Final checks before the country goes live.', state: state(4, 5), checklist: 'go_live' },
    ];
  });

  protected items(stage: ReadinessStage): ChecklistItem[] {
    return this.application().readiness[stage];
  }

  protected readonly strict = isStrictValidation();

  protected allDone(stage: ReadinessStage) {
    return this.items(stage).every((i) => i.done);
  }

  /** Guided mode lets the next step go ahead and completes any open items. */
  protected canAdvance(stage: ReadinessStage) {
    return !this.strict || this.allDone(stage);
  }

  protected checklistOpen(stage: ReadinessStage) {
    const s = this.application().status;
    return this.canAct() && ((stage === 'configuration' && s === 'cs_configuration') || (stage === 'integration' && s === 'integration') || (stage === 'go_live' && s === 'go_live_verification'));
  }

  protected toggle(stage: ReadinessStage, item: ChecklistItem, done: boolean) {
    void this.run({ action: 'set_item', stage, key: item.key, done }, `${stage}:${item.key}`);
  }

  protected readonly stepBackOpen = signal(false);
  protected readonly stepReason = signal('');
  /** Customer Support can return to configuration after onboarding is confirmed and before go-live. */
  protected readonly canStepBack = computed(() => this.canAct() && ['keys_generated', 'integration', 'go_live_verification'].includes(this.application().status));
  protected readonly currentStageKey = computed(() => ({ keys_generated: 'keys', integration: 'integration', go_live_verification: 'go_live' } as Record<string, string>)[this.application().status] ?? '');

  protected async stepBack() {
    await this.run({ action: 'step_back', reason: this.stepReason().trim() }, 'step_back', 'Stepped back to Product & Payment Config');
    if (!this.error()) {
      this.stepBackOpen.set(false);
      this.stepReason.set('');
    }
  }

  /** The stage action whose error shows next to its button. */
  protected readonly errorAt = signal<string | null>(null);

  protected async run(action: ReadinessAction, busyKey: string = action.action, message?: string) {
    this.busy.set(busyKey);
    this.error.set(null);
    this.errorAt.set(null);
    try {
      const app = await this.api.readiness(this.application().id, action, ['request_go_live', 'confirm_go_live'].includes(action.action) ? this.application().updatedAt : undefined);
      if (action.action === 'confirm_go_live') void this.auth.refresh();
      this.changed.emit({ application: app, message });
    } catch (e) {
      this.error.set(toMerchantError(e).message ?? "We couldn't save that step. Please try again.");
      // Stage buttons show the problem right below themselves (the top of the panel may be off screen).
      this.errorAt.set(['confirm_onboarding', 'start_integration', 'request_go_live', 'confirm_go_live', 'step_back'].includes(action.action) ? action.action : null);
    } finally {
      this.busy.set(null);
    }
  }
}
