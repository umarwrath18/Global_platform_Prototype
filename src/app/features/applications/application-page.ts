import { BLOCK_TYPE_LABEL } from '../../core/merchants/terminations';
import { accountName, regionalId } from '../../core/merchants/merchant-models';
import { countryName } from '../../core/merchants/onboarding-config';
import { SideSheet } from '../../shared/side-sheet';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { MerchantApi, MerchantClientError, toMerchantError } from '../../core/merchants/merchant-api.service';
import {
  ApplicationDetail,
  ApplicationStatus,
  CountryApplication,
  DocumentRecord,
  HistoryEvent,
  READINESS_STATUSES,
  SECTION_LABEL,
  STAFF_ROLE_LABEL,
  StaffRole,
} from '../../core/merchants/merchant-models';
import { ONBOARDING_COUNTRIES } from '../../core/merchants/onboarding-config';
import { StaffRoleService } from '../../core/merchants/staff-role.service';
import { Icon } from '../../shared/icon';
import { StatusBadge, fmtDate, fmtDateTime } from '../../shared/merchant-ui';
import { ApplicationForm } from './application-form';
import { ApplicationSummaryView } from './application-summary';
import { ProductPaymentConfig } from '../products/product-payment-config';
import { ChangeRequestForm } from '../changes/change-request-form';
import { PendingChanges } from '../changes/pending-changes';
import { DocumentSheet } from '../documents/document-sheet';
import { productPhase } from '../../core/merchants/products';
import { ReadinessPanel } from './readiness-panel';
import { ReviewPanel } from './review-panel';
import { StatusTracker } from './status-tracker';
import { HasUnsavedChanges } from './unsaved-changes.guard';

/** Which team owns the next step for each status. */
const NEXT_OWNER: Partial<Record<ApplicationStatus, { role: StaffRole; text: string }>> = {
  draft: { role: 'cs', text: 'Customer Support finishes the application and submits it.' },
  returned: { role: 'cs', text: 'Customer Support makes the requested changes and resubmits.' },
  pending_risk_review: { role: 'risk', text: 'Risk reviews the application.' },
  risk_approved: { role: 'cs', text: 'Customer Support starts setup.' },
  cs_configuration: { role: 'cs', text: 'Customer Support completes Product & Payment Config.' },
  keys_generated: { role: 'cs', text: 'Customer Support starts the integration.' },
  integration: { role: 'cs', text: 'The merchant integrates while Customer Support tracks progress.' },
  go_live_verification: { role: 'cs', text: 'Customer Support runs the go-live checks.' },
};

@Component({
  selector: 'app-application-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, StatusBadge, StatusTracker, ApplicationForm, ApplicationSummaryView, ReviewPanel, ReadinessPanel, ProductPaymentConfig, ChangeRequestForm, PendingChanges, SideSheet, DocumentSheet],
  templateUrl: './application-page.html',
  styleUrl: './application-page.scss',
})
export class ApplicationPage implements HasUnsavedChanges {
  protected readonly countryName = countryName;
  protected readonly bizName = accountName;
  protected readonly rid = regionalId;
  /** The merchant, with this business's own MCC when it has one. The form handles the company itself. */
  protected readonly formMerchant = computed(() => {
    const d = this.detail();
    if (!d) return null;
    const mcc = d.application.account?.mcc;
    return d.application.account ? { ...d.merchant, mcc: mcc ? ({ ...(d.merchant.mcc ?? {}), ...mcc } as typeof d.merchant.mcc) : null } : d.merchant;
  });
  private readonly api = inject(MerchantApi);
  private readonly router = inject(Router);
  protected readonly roles = inject(StaffRoleService);

  /** Bound from the `:id` route parameter. */
  readonly id = input.required<string>();

  private readonly form = viewChild(ApplicationForm);
  private readonly products = viewChild(ProductPaymentConfig);
  private readonly changeRequestForm = viewChild(ChangeRequestForm);
  protected readonly changeForm = signal(false);

  protected readonly detail = signal<ApplicationDetail | null>(null);
  protected readonly loading = signal(true);
  protected readonly error = signal<MerchantClientError | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly retrying = signal(false);
  protected readonly retryError = signal<string | null>(null);

  protected readonly roleLabel = { ...STAFF_ROLE_LABEL, system: 'System', merchant: 'Merchant' } as Record<HistoryEvent['role'], string>;
  protected readonly sectionLabel = SECTION_LABEL;
  protected readonly date = fmtDate;
  protected readonly dateTime = fmtDateTime;

  protected readonly app = computed(() => this.detail()?.application ?? null);
  protected readonly cfg = computed(() => (this.app() ? ONBOARDING_COUNTRIES[this.app()!.country] : null));
  protected readonly role = this.roles.role;
  protected readonly suspended = computed(() => this.detail()?.merchant.lifecycleStatus === 'suspended');
  /** The merchant, or this application's country, is terminated or closed. */
  protected readonly ended = computed(() => {
    const d = this.detail();
    if (!d) return false;
    const m = d.merchant.lifecycleStatus;
    return m === 'terminated' || m === 'closed' || !!this.terminatedCountry();
  });
  /** Set by the server when this application's country is terminated. */
  protected readonly terminatedCountry = computed(() => this.detail()?.countryTerminated ?? false);
  protected readonly blockLabel = BLOCK_TYPE_LABEL;
  protected readonly blNote = signal('');
  protected readonly blBusy = signal(false);
  protected readonly blError = signal<string | null>(null);

  /** Risk: a director / owner ID matched the block list; continue the normal review. */
  protected async continueBlockReview() {
    const a = this.app();
    if (!a) return;
    if (this.blNote().trim().length < 10) return this.blError.set('Enter a note of at least 10 characters.');
    this.blBusy.set(true);
    this.blError.set(null);
    try {
      await this.api.continueBlockReview(a.id, this.blNote().trim());
      this.blNote.set('');
      await this.load();
      this.flash('Block list match reviewed. Continue the review as usual.');
    } catch (e) {
      this.blError.set(toMerchantError(e).message ?? "We couldn't save it.");
    } finally {
      this.blBusy.set(false);
    }
  }
  /** The only onboarding step a suspension stops for an existing application. */
  protected readonly goLiveOnHold = computed(() => this.suspended() && this.app()?.status === 'go_live_verification');
  protected readonly editable = computed(() => this.role() === 'cs' && !this.ended() && ['draft', 'returned'].includes(this.app()?.status ?? ''));
  protected readonly reviewing = computed(() => this.role() === 'risk' && !this.ended() && this.app()?.status === 'pending_risk_review');
  protected readonly inReadiness = computed(() => READINESS_STATUSES.includes(this.app()?.status as ApplicationStatus));
  protected readonly next = computed(() => NEXT_OWNER[this.app()?.status as ApplicationStatus] ?? null);
  protected readonly history = computed(() => [...(this.app()?.history ?? [])].reverse());

  // ------------------------------------------------------------- documents
  /** Customer Support and Risk open documents; the server checks this again and records each open. */
  protected readonly canOpenDocs = computed(() => ['risk', 'cs'].includes(this.role()));
  protected readonly openDoc = signal<DocumentRecord | null>(null);

  protected docLabel(type: string) {
    return this.cfg()?.documents.find((r) => r.type === type)?.label ?? type;
  }

  /** Shows the new history entry without reloading the page (which would close the sheet). */
  protected onDocRecorded(history: HistoryEvent[]) {
    this.detail.update((d) => (d ? { ...d, application: { ...d.application, history } } : d));
  }
  protected readonly rejectionReason = computed(() => this.app()?.history.find((h) => h.toStatus === 'rejected')?.comment ?? '');

  constructor() {
    effect(() => void this.load(this.id()));
  }

  hasUnsavedChanges() {
    return (this.form()?.hasUnsavedChanges() ?? false) || (this.products()?.hasUnsavedChanges() ?? false) || (this.changeRequestForm()?.hasUnsavedChanges() ?? false);
  }

  protected async load(id = this.id()) {
    this.loading.set(true);
    this.error.set(null);
    try {
      this.detail.set(await this.api.getApplication(id));
    } catch (e) {
      this.error.set(toMerchantError(e));
    } finally {
      this.loading.set(false);
    }
  }

  protected switchRole(role: StaffRole) {
    this.roles.set(role);
  }

  protected onSaved(e: { application: CountryApplication; submitted: boolean }) {
    this.replace(e.application);
    if (e.submitted) this.flash(e.application.submissionCount > 1 ? 'Resubmitted for Risk review' : 'Submitted for Risk review');
  }

  protected onClaim(app: CountryApplication) {
    this.replace(app);
  }

  protected onDecided(app: CountryApplication) {
    this.replace(app);
    this.flash(app.status === 'risk_approved' ? 'Approved. Customer Support has been notified.' : app.status === 'returned' ? 'Returned to Customer Support' : 'Application rejected');
  }

  /** Product & Payment Config is shown from setup onwards (CS during onboarding, then Customer Support and FinOps). */
  protected readonly showProducts = computed(() => !!this.app() && productPhase(this.app()!.status) !== 'proposal');

  /** Product changes can complete the onboarding gate and its automatic checklist items. */
  protected async onChangeSubmitted(message: string) {
    this.changeForm.set(false);
    await this.load();
    this.flash(message);
  }

  protected async onChangeAction(message: string) {
    await this.load();
    this.flash(message);
  }

  protected onProductsChanged() {
    void this.load();
  }

  protected onReadiness(e: { application: CountryApplication; message?: string }) {
    this.replace(e.application);
    // Go-live links a Global Account to the merchant, and callback URLs per payment method are part
    // of the details: refresh them.
    void this.load();
    if (e.message) this.flash(e.message);
  }

  /** After a rejection, a retry is a new application linked to the same Global Merchant. */
  protected async startNewApplication() {
    const a = this.app()!;
    this.retrying.set(true);
    this.retryError.set(null);
    try {
      const created = await this.api.createApplication(a.merchantId, a.country);
      this.router.navigate(['/applications', created.id]);
    } catch (e) {
      const err = toMerchantError(e);
      if (err.code === 'APPLICATION_EXISTS' && 'existingApplicationId' in err && err.existingApplicationId) {
        this.router.navigate(['/applications', err.existingApplicationId]);
      } else {
        this.retryError.set(err.message ?? "We couldn't start a new application.");
      }
    } finally {
      this.retrying.set(false);
    }
  }

  private replace(application: CountryApplication) {
    this.detail.update((d) => (d ? { ...d, application } : d));
  }

  private flash(msg: string) {
    this.toast.set(msg);
    setTimeout(() => this.toast.set(null), 3500);
  }
}
