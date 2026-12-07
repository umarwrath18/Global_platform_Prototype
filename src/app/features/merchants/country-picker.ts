import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CountryConfigService } from '../../core/merchants/country-config.service';
import { mccCountryCheck } from '../../core/merchants/mcc';
import { MccService } from '../../core/merchants/mcc.service';
import { MerchantApi, MerchantClientError, toMerchantError } from '../../core/merchants/merchant-api.service';
import { accountName, ApplicationStatus, GlobalMerchant } from '../../core/merchants/merchant-models';
import { ONBOARDING_COUNTRIES, PLANNED_COUNTRIES } from '../../core/merchants/onboarding-config';
import { StaffRoleService } from '../../core/merchants/staff-role.service';
import { Icon } from '../../shared/icon';
import { StatusBadge } from '../../shared/merchant-ui';

interface CountryOption {
  code: string;
  name: string;
  currency: string;
  documents: number;
  directors: boolean;
  paused: boolean;
  /** The merchant's MCC isn't available in this country. */
  mccBlocked: boolean;
  /** The merchant's existing accounts here (not rejected). */
  accounts: { id: string; name: string; status: ApplicationStatus }[];
  rejected: string | null;
}

/** Choose a country and open a new Country Application for an existing Global Merchant. */
@Component({
  selector: 'app-country-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, StatusBadge],
  template: `
    <fieldset class="countries">
      <legend class="sr-only">Onboarding country</legend>
      @for (c of options(); track c.code) {
        <label class="c-card" [class.disabled]="c.paused || c.mccBlocked || !!c.accounts.length" [class.selected]="selected() === c.code">
          <input type="radio" name="country" [value]="c.code" [disabled]="c.paused || c.mccBlocked || !!c.accounts.length" [checked]="selected() === c.code" (change)="choose(c.code)" />
          <span class="c-top">
            <span class="cc">{{ c.code }}</span>
            <span class="c-name">{{ c.name }}</span>
            <span class="tag">{{ c.currency }}</span>
          </span>
          @if (c.paused) {
            <span class="c-note warn">New applications are paused for this country.</span>
          } @else if (c.mccBlocked) {
            <span class="c-note warn">MCC {{ merchant().mcc?.code }} isn't available in {{ c.name }}.</span>
          } @else {
            @if (c.accounts.length) {
              <span class="c-note">{{ c.accounts.length }} business{{ c.accounts.length === 1 ? '' : 'es' }}: @for (x of c.accounts; track x.id; let last = $last) {<a [routerLink]="['/applications', x.id]">{{ x.name }}</a>{{ last ? '' : ', ' }}}</span>
              <span class="c-note">Already here. Add another business from the merchant page.</span>
            } @else {
              <span class="c-note">{{ c.documents }} required documents{{ c.directors ? ' · directors' : '' }}</span>
            }
            @if (c.rejected && !c.accounts.length) {
              <span class="c-note warn">{{ c.rejected }} was rejected. This starts a new application.</span>
            }
          }
        </label>
      }
      @for (p of planned; track p.code) {
        <div class="c-card disabled planned" role="group" [attr.aria-label]="p.name + ' (planned)'">
          <span class="c-top">
            <span class="cc">{{ p.code }}</span>
            <span class="c-name">{{ p.name }}</span>
            <span class="tag">Planned</span>
          </span>
          <span class="c-note">Registration isn't open yet.</span>
        </div>
      }
    </fieldset>
    @if (error(); as e) {
      <div class="alert danger compact" role="alert">
        <app-icon name="alert-circle" />
        <div>{{ e.message ?? 'We couldn't create the application. Please try again.' }}</div>
      </div>
    }
    <div class="picker-foot">
      <button type="button" class="btn primary" [disabled]="!selected() || busy() || roles.role() !== 'cs'" (click)="create()">
        @if (busy()) {
          <span class="spinner" aria-hidden="true"></span>Creating…
        } @else {
          {{ selected() ? 'Start ' + selectedName() + ' application' : 'Choose a country' }}<app-icon name="arrow-right" [size]="16" />
        }
      </button>
    </div>
  `,
  styles: `
    .countries {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
      gap: 10px;
      margin: 0;
      padding: 0;
      border: 0;
    }
    .c-card {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 6px;
      padding: 14px;
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      background: var(--surface);
      cursor: pointer;
    }
    .c-card:hover:not(.disabled) {
      border-color: var(--border-strong);
    }
    .c-card.selected {
      border-color: var(--mobi-blue);
      background: var(--mobi-blue-tint);
    }
    .c-card.disabled {
      background: var(--surface-page);
      cursor: default;
    }
    .c-card.planned {
      color: var(--text-subtle);
      border-style: dashed;
    }
    .c-card:focus-within {
      border-color: var(--mobi-blue);
    }
    /* Only the country cards' radio buttons are hidden (the card is the control). */
    .c-card input {
      position: absolute;
      opacity: 0;
      pointer-events: none;
    }
    .c-top {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
    }
    .cc {
      display: inline-grid;
      place-items: center;
      width: 34px;
      height: 24px;
      border-radius: 5px;
      background: var(--surface-muted);
      font-size: 12px;
      font-weight: 800;
      color: var(--text-muted);
    }
    .c-name {
      flex: 1;
      font-weight: 600;
    }
    .c-note {
      font-size: 12px;
      color: var(--text-muted);
    }
    .c-note.warn {
      color: var(--warning);
    }
    .picker-foot {
      display: flex;
      justify-content: flex-end;
      margin-top: 16px;
    }
  `,
})
export class CountryPicker {
  private readonly api = inject(MerchantApi);
  private readonly countryConfig = inject(CountryConfigService);
  private readonly mcc = inject(MccService);
  protected readonly roles = inject(StaffRoleService);

  readonly merchant = input.required<GlobalMerchant>();
  readonly applications = input.required<{ id: string; country: string; status: ApplicationStatus; createdAt: number; account?: { name: string } | null; data?: { business?: { tradingName?: string } } }[]>();
  /** Preselect a country (e.g. "Add account" on the merchant page). */
  readonly preselect = input<string | null>(null);
  readonly opened = output<string>();

  protected readonly planned = PLANNED_COUNTRIES;
  protected readonly selected = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<MerchantClientError | null>(null);

  protected readonly options = computed<CountryOption[]>(() => {
    this.countryConfig.revision();
    const mcc = this.merchant().mcc;
    return Object.values(ONBOARDING_COUNTRIES).map((c) => {
      const apps = this.applications().filter((a) => a.country === c.code);
      const accounts = apps.filter((a) => a.status !== 'rejected').map((a) => ({ id: a.id, name: accountName(a), status: a.status }));
      const rejected = apps.filter((a) => a.status === 'rejected').sort((a, b) => b.createdAt - a.createdAt)[0];
      return {
        code: c.code,
        name: c.name,
        currency: c.currency,
        documents: c.documents.filter((d) => d.required).length,
        directors: c.directors.required,
        paused: c.onboardingEnabled === false,
        mccBlocked: !!mcc && mccCountryCheck(this.mcc.catalogue(), mcc.code, [c.code]).unavailable.length > 0,
        accounts,
        rejected: rejected?.id ?? null,
      };
    });
  });

  protected readonly selectedName = computed(() => ONBOARDING_COUNTRIES[this.selected()]?.name ?? 'country');
  protected readonly current = computed(() => this.options().find((o) => o.code === this.selected()) ?? null);
  constructor() {
    effect(() => {
      const p = this.preselect();
      if (p && !this.selected()) untracked(() => this.choose(p));
    });
  }

  protected choose(code: string) {
    this.selected.set(code);
    this.error.set(null);
  }

  protected async create() {
    this.busy.set(true);
    this.error.set(null);
    try {
      const app = await this.api.createApplication(this.merchant().id, this.selected());
      this.opened.emit(app.id);
    } catch (e) {
      this.error.set(toMerchantError(e));
    } finally {
      this.busy.set(false);
    }
  }
}
