import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { AuthService } from '../../core/auth/auth.service';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import { ApplicationStatus, BLOCKER_OWNERS, ChecklistItem, CountryApplication, itemState, ReadinessAction, READINESS_ITEM_STATE_LABEL, ReadinessItemState, readinessSummary, ReadinessStage } from '../../core/merchants/merchant-models';
import { READINESS_CHECKLISTS } from '../../core/merchants/onboarding-config';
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
  /** Go-live gate: a successful test notification to the callback URL as it is now. */
  protected readonly callbackTested = computed(() => { const a = this.application(); return !!a.webhookTest?.ok && a.webhookTest.url === a.data.transaction.ipnCallbackUrl; });
  /** Unsaved IPN callback URL; null while unchanged. */
  protected readonly ipnDraft = signal<string | null>(null);
  protected readonly ipnEditable = computed(() => ['cs_configuration', 'keys_generated', 'integration', 'go_live_verification', 'operational'].includes(this.application().status));
  /** The IPN box sits in the stage being worked on: the go-live stage during final checks, else integration. */
  protected readonly ipnStage = computed(() => (this.application().status === 'go_live_verification' ? 'go_live' : 'integration'));
  /** Customer Support change the IPN callback URL directly (no Risk approval). */
  readonly canEditIpn = input(false);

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

  protected readonly stateLabel = READINESS_ITEM_STATE_LABEL;
  protected readonly stateKeys = Object.keys(READINESS_ITEM_STATE_LABEL) as ReadinessItemState[];
  protected readonly stateTone: Record<ReadinessItemState, string> = { not_started: '', in_progress: 'progress', blocked: 'danger', complete: 'success', not_applicable: 'info' };
  protected readonly owners = BLOCKER_OWNERS;
  protected readonly state = itemState;
  protected summary(stage: ReadinessStage) {
    return readinessSummary(this.items(stage));
  }
  protected naAllowed(stage: ReadinessStage, item: ChecklistItem) {
    return READINESS_CHECKLISTS[stage].find((c) => c.key === item.key)?.naAllowed === true;
  }

  /** The item being updated, with the draft values of its editor. */
  protected readonly editing = signal<{ stage: ReadinessStage; key: string; state: ReadinessItemState; evidence: string; description: string; owner: string; nextAction: string; naReason: string } | null>(null);
  protected readonly itemError = signal<string | null>(null);

  protected openEditor(stage: ReadinessStage, item: ChecklistItem) {
    this.itemError.set(null);
    if (this.editing()?.key === item.key) return this.editing.set(null);
    this.editing.set({
      stage,
      key: item.key,
      state: itemState(item),
      evidence: item.autoCompleted ? '' : (item.evidence ?? ''),
      description: item.blocker?.description ?? '',
      owner: item.blocker?.owner ?? '',
      nextAction: item.blocker?.nextAction ?? '',
      naReason: item.naReason ?? '',
    });
  }

  protected patch(p: Partial<NonNullable<ReturnType<typeof this.editing>>>) {
    const e = this.editing();
    if (e) this.editing.set({ ...e, ...p });
  }

  protected async saveItem(item: ChecklistItem) {
    const e = this.editing();
    if (!e) return;
    this.busy.set(`${e.stage}:${item.key}`);
    this.itemError.set(null);
    try {
      const app = await this.api.readiness(this.application().id, {
        action: 'update_item',
        stage: e.stage,
        key: item.key,
        state: e.state,
        evidence: e.evidence,
        blocker: { description: e.description, owner: e.owner, nextAction: e.nextAction },
        naReason: e.naReason,
      });
      this.editing.set(null);
      this.changed.emit({ application: app, message: `${item.label}: ${READINESS_ITEM_STATE_LABEL[e.state]}` });
    } catch (err) {
      this.itemError.set(toMerchantError(err).message ?? "We couldn't save that item. Please try again.");
    } finally {
      this.busy.set(null);
    }
  }

  /** The stage action whose error shows next to its button. */
  protected readonly errorAt = signal<string | null>(null);

  protected async run(action: ReadinessAction, busyKey: string = action.action, message?: string) {
    this.busy.set(busyKey);
    this.error.set(null);
    this.errorAt.set(null);
    try {
      const app = await this.api.readiness(this.application().id, action);
      if (action.action === 'confirm_go_live') void this.auth.refresh();
      this.changed.emit({ application: app, message });
    } catch (e) {
      this.error.set(toMerchantError(e).message ?? "We couldn't save that step. Please try again.");
      // Stage buttons show the problem right below themselves (the top of the panel may be off screen).
      this.errorAt.set(['confirm_onboarding', 'start_integration', 'request_go_live', 'confirm_go_live'].includes(action.action) ? action.action : null);
    } finally {
      this.busy.set(null);
    }
  }
}
