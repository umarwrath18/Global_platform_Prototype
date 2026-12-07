import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CountryConfigService } from '../../core/merchants/country-config.service';
import { mccCountryCheck } from '../../core/merchants/mcc';
import { MccService } from '../../core/merchants/mcc.service';
import { MerchantApi, MerchantClientError, toMerchantError } from '../../core/merchants/merchant-api.service';
import { ApplicationStatus, DEFAULT_ACCOUNT_NAME, GlobalMerchant } from '../../core/merchants/merchant-models';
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
        <label class="c-card" [class.disabled]="c.paused || c.mccBlocked" [class.selected]="selected() === c.code">
          <input type="radio" name="country" [value]="c.code" [disabled]="c.paused || c.mccBlocked" [checked]="selected() === c.code" (change)="choose(c.code)" />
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
              <span class="c-note">{{ c.accounts.length }} account{{ c.accounts.length === 1 ? '' : 's' }}: @for (x of c.accounts; track x.id; let last = $last) {<a [routerLink]="['/applications', x.id]">{{ x.name }}</a>{{ last ? '' : ', ' }}}</span>
              <span class="c-note">Select to open another account here.</span>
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
    @if (selected(); as sel) {
      @let cur = current();
      <div class="acct">
        <h3>{{ cur?.accounts?.length ? 'New account in ' + selectedName() : 'Account in ' + selectedName() }}</h3>
        <p class="f-hint">{{ cur?.accounts?.length ? 'Each account is a full application with its own Risk review, MID, settlement bank account, products and pricing.' : 'Optional: name it if the merchant may open more accounts here later (e.g. by brand or channel).' }}</p>
        <div class="f-grid">
          <div class="f-field">
            <label class="f-label" for="acct-name">Account name @if (cur?.accounts?.length || company() === 'different') {<span class="req">*</span>} @else {<span class="muted">(optional)</span>}</label>
            <input id="acct-name" class="f-input" maxlength="80" [placeholder]="cur?.accounts?.length ? 'e.g. Online store, Kids Academy' : 'Main account'" [value]="accountName()" (input)="accountName.set($any($event.target).value)" />
          </div>
        </div>
        <fieldset class="co">
          <legend class="f-label">Company</legend>
          <label [class.on]="company() === 'same'"><input type="radio" name="co" [checked]="company() === 'same'" (change)="company.set('same')" /><span><strong>Same company</strong><br />{{ merchant().legalName }} · {{ merchant().registrationNumber }}</span></label>
          <label [class.on]="company() === 'different'"><input type="radio" name="co" [checked]="company() === 'different'" (change)="company.set('different')" /><span><strong>A different company</strong><br />Its own registration, documents and directors (full KYB)</span></label>
        </fieldset>
        @if (company() === 'different') {
          <div class="f-grid">
            <div class="f-field"><label class="f-label" for="co-name">Registered company name <span class="req">*</span></label><input id="co-name" class="f-input" [value]="legalName()" (input)="legalName.set($any($event.target).value)" /></div>
            <div class="f-field"><label class="f-label" for="co-reg">Company registration number <span class="req">*</span></label><input id="co-reg" class="f-input" [value]="registrationNumber()" (input)="registrationNumber.set($any($event.target).value)" /></div>
          </div>
        }
      </div>
    }
    @if (error(); as e) {
      <div class="alert danger compact" role="alert">
        <app-icon name="alert-circle" />
        <div>{{ e.message ?? 'We couldn't create the application. Please try again.' }}</div>
      </div>
    }
    <div class="picker-foot">
      <button type="button" class="btn primary" [disabled]="!selected() || busy() || roles.role() !== 'cs' || !ready()" (click)="create()">
        @if (busy()) {
          <span class="spinner" aria-hidden="true"></span>Creating…
        } @else {
          {{ selected() ? (current()?.accounts?.length ? 'Start new ' + selectedName() + ' account' : 'Start ' + selectedName() + ' application') : 'Choose a country' }}<app-icon name="arrow-right" [size]="16" />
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
    .acct { margin-top: 18px; padding: 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
    .acct h3 { margin: 0 0 4px; font-size: 15px; }
    .co { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 12px 0; padding: 0; border: 0; }
    .co legend { margin-bottom: 6px; }
    .co label { display: flex; gap: 10px; align-items: flex-start; padding: 12px; border: 1px solid var(--border); border-radius: 10px; font-size: 13px; cursor: pointer; }
    .co label.on { border-color: var(--mobi-blue); background: var(--mobi-blue-tint); }
    @media (max-width: 600px) { .co { grid-template-columns: 1fr; } }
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
  readonly applications = input.required<{ id: string; country: string; status: ApplicationStatus; createdAt: number; account?: { name: string } | null }[]>();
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
      const accounts = apps.filter((a) => a.status !== 'rejected').map((a) => ({ id: a.id, name: a.account?.name || DEFAULT_ACCOUNT_NAME, status: a.status }));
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
  protected readonly accountName = signal('');
  protected readonly company = signal<'same' | 'different'>('same');
  protected readonly legalName = signal('');
  protected readonly registrationNumber = signal('');
  protected readonly current = computed(() => this.options().find((o) => o.code === this.selected()) ?? null);
  /** A further account needs a name; a different company its name and number. */
  protected readonly ready = computed(() => {
    const needsName = !!this.current()?.accounts.length || this.company() === 'different';
    if (needsName && this.accountName().trim().length < 2) return false;
    return this.company() === 'same' || (this.legalName().trim().length >= 2 && this.registrationNumber().trim().length >= 3);
  });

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
      const name = this.accountName().trim();
      const different = this.company() === 'different';
      const app = await this.api.createApplication(
        this.merchant().id,
        this.selected(),
        name || different ? { accountName: name, company: this.company(), ...(different ? { legalName: this.legalName().trim(), registrationNumber: this.registrationNumber().trim() } : {}) } : undefined,
      );
      this.opened.emit(app.id);
    } catch (e) {
      this.error.set(toMerchantError(e));
    } finally {
      this.busy.set(false);
    }
  }
}
