import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { ErrorTaxonomyApi, toErrorApiError } from '../../core/errors/error-api.service';
import {
  CERTAINTY_LABEL,
  CLASSIFICATION_LABEL,
  ErrorTaxonomyResponse,
  MATCH_LABEL,
  RETRIABLE_LABEL,
} from '../../core/errors/error-taxonomy';
import { Icon } from '../../shared/icon';
import { Pager } from '../../shared/pager';
import { fmtWhen } from '../hosts/host-ui';
import { ImportSheet } from './error-sheets';

type Tab = 'errors' | 'mappings';

/**
 * Error codes (PRD: Mobi Error Taxonomy & Host Error Mapping). Mobi Error Master and Host Error Mapping
 * (`?tab=`), read-only tables. Rows don't open a sheet; the only change path is the mappings CSV import (Tech Ops).
 * Every internal team except Security Admin can view. Classification and retriable eligibility are reference data:
 * nothing retries or re-routes a payment because of them.
 */
@Component({
  selector: 'app-error-codes-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Pager, ImportSheet],
  styleUrls: ['../hosts/hosts.scss', './errors.scss'],
  template: `
<main class="page host-page">
  <div class="host-head">
    <div>
      <h1>Error codes <span class="sample-tag" title="Sample catalogue and mappings. No live host traffic is read in this prototype.">Sample data</span>@if (data() && !data()!.can.manage) { <span class="view-only-tag" title="Only Tech Ops can import mappings.">View only</span>}</h1>
      <p>Standard Mobi errors and how each host's errors map to them.</p>
    </div>
    @if (data()?.can?.manage && tab() === 'mappings') {
      <div class="actions">
        <button type="button" class="btn primary" (click)="importOpen.set(true)"><app-icon name="upload" [size]="16" />Import</button>
      </div>
    }
  </div>

  @if (!forbidden()) {<div class="host-banner info er-note" role="note"><app-icon name="info" /><div><strong>Reference data only.</strong> Classification and retriable eligibility explain a failure. Nothing retries or re-routes a payment because of them.</div></div>}

  @if (toast(); as t) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}

  @if (forbidden()) {
    <div class="empty-state" role="alert"><div class="icon-tile"><app-icon name="lock" /></div><h3>No access to error codes</h3><p>Your team doesn't work with error codes. Ask Tech Ops if you need a host error explained.</p></div>
  } @else if (error(); as e) {
    <div class="empty-state" role="alert"><div class="icon-tile"><app-icon name="alert-circle" /></div><h3>We couldn't load error codes</h3><p>{{ e }}</p><button type="button" class="btn" (click)="load()">Try again</button></div>
  } @else if (!data()) {
    <section class="panel-card"><div class="skeleton-rows" aria-busy="true" aria-label="Loading error codes"><span></span><span></span><span></span></div></section>
  } @else {
    @let d = data()!;
    <nav class="host-tabs" aria-label="Error codes">
      <a [routerLink]="[]" [queryParams]="{ tab: null }" [class.on]="tab() === 'errors'" [attr.aria-current]="tab() === 'errors' ? 'page' : null">Mobi errors</a>
      <a [routerLink]="[]" [queryParams]="{ tab: 'mappings' }" [class.on]="tab() === 'mappings'" [attr.aria-current]="tab() === 'mappings' ? 'page' : null">Host mappings</a>
    </nav>

    @switch (tab()) {
      @case ('errors') {
        <section class="panel-card">
          <form class="host-filters" role="search" aria-label="Filter Mobi errors" (submit)="$event.preventDefault()">
            <label class="fld search">Search<input class="f-input" type="search" placeholder="Code, message or description" [value]="eQ()" (input)="eQ.set(v($event)); ePage.set(0)" /></label>
            <label class="fld">Classification<select class="f-input" (change)="eClass.set(v($event)); ePage.set(0)"><option value="">All</option>@for (k of classKeys; track k) {<option [value]="k" [selected]="k === eClass()">{{ classLabel[k] }}</option>}</select></label>
            <label class="fld">Retriable<select class="f-input" (change)="eRetry.set(v($event)); ePage.set(0)"><option value="">All</option>@for (k of retryKeys; track k) {<option [value]="k" [selected]="k === eRetry()">{{ retryLabel[k] }}</option>}</select></label>
            <label class="fld">Outcome certainty<select class="f-input" (change)="eCert.set(v($event)); ePage.set(0)"><option value="">All</option>@for (k of certKeys; track k) {<option [value]="k" [selected]="k === eCert()">{{ certLabel[k] }}</option>}</select></label>
            <label class="fld">Status<select class="f-input" (change)="eStatus.set(v($event)); ePage.set(0)"><option value="">All</option><option value="active" [selected]="eStatus() === 'active'">Active</option><option value="inactive" [selected]="eStatus() === 'inactive'">Inactive</option></select></label>
          </form>
          @if (!errorsFiltered().length) {
            <div class="empty-state"><h3>No Mobi errors match.</h3><p>Try another search or clear a filter.</p></div>
          } @else {
            <div class="table-wrap">
              <table class="data-table host-table er-table">
                <thead><tr><th scope="col">Code</th><th scope="col">Message</th><th scope="col">Description</th><th scope="col">Classification</th><th scope="col">Retriable</th><th scope="col">Status</th><th scope="col">Last updated</th></tr></thead>
                <tbody>
                  @for (e of errorsPage(); track e.code) {
                    <tr>
                      <td><strong class="mono">{{ e.code }}</strong></td>
                      <td class="wrap"><strong>{{ e.message }}</strong><span class="sub-line">{{ e.category }}</span></td>
                      <td class="wrap">{{ e.description }}</td>
                      <td><span class="er-class" [class.tech]="e.classification === 'technical'">{{ classLabel[e.classification] }}</span></td>
                      <td><span class="er-retry" [class]="'er-retry r-' + e.retriable">{{ retryLabel[e.retriable] }}</span></td>
                      <td><span [class]="e.status === 'active' ? 'status success' : 'status'">{{ e.status === 'active' ? 'Active' : 'Inactive' }}</span></td>
                      <td>{{ when(e.updatedAt) }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            <app-pager [total]="errorsFiltered().length" [(page)]="ePage" [(pageSize)]="ePageSize" />
          }
        </section>
      }

      @case ('mappings') {
        <section class="panel-card">
          <form class="host-filters" role="search" aria-label="Filter host mappings" (submit)="$event.preventDefault()">
            <label class="fld search">Search<input class="f-input" type="search" placeholder="Host code, host message or Mobi code" [value]="mQ()" (input)="mQ.set(v($event)); mPage.set(0)" /></label>
            <label class="fld">Country<select class="f-input" (change)="mCountry.set(v($event)); mPage.set(0)"><option value="">All countries</option>@for (c of d.scopes; track c.country) {<option [value]="c.country" [selected]="c.country === mCountry()">{{ c.countryName }}</option>}</select></label>
            <label class="fld">Host<select class="f-input" (change)="mHost.set(v($event)); mPage.set(0)"><option value="">All hosts</option>@for (h of d.hosts; track h.id) {<option [value]="h.id" [selected]="h.id === mHost()">{{ h.name }}</option>}</select></label>
            <label class="fld">Classification<select class="f-input" (change)="mClass.set(v($event)); mPage.set(0)"><option value="">All</option>@for (k of classKeys; track k) {<option [value]="k" [selected]="k === mClass()">{{ classLabel[k] }}</option>}</select></label>
            <label class="fld">Status<select class="f-input" (change)="mStatus.set(v($event)); mPage.set(0)"><option value="">All</option><option value="active" [selected]="mStatus() === 'active'">Active</option><option value="inactive" [selected]="mStatus() === 'inactive'">Inactive</option></select></label>
          </form>
          <p class="er-hint">A country filter also shows mappings that apply to every country (host-wide). When several match, the most specific one wins.</p>
          @if (!mappingsFiltered().length) {
            <div class="empty-state"><h3>No mappings match.</h3><p>Try another search or clear a filter.</p></div>
          } @else {
            <div class="table-wrap">
              <table class="data-table host-table er-table">
                <thead><tr><th scope="col">Host</th><th scope="col">Host error</th><th scope="col">Mobi error</th><th scope="col">Classification</th><th scope="col">Retriable</th><th scope="col">Status</th><th scope="col">Last updated</th></tr></thead>
                <tbody>
                  @for (m of mappingsPage(); track m.id) {
                    <tr>
                      <td><strong>{{ m.hostName }}</strong><span class="sub-line">{{ m.id }}</span></td>
                      <td class="wrap">@if (m.hostCode) {<strong class="mono">{{ m.hostCode }}</strong>{{ " " }}}<span>{{ m.hostMessage }}</span><span class="sub-line">Matched by {{ matchLabel[m.matchType].toLowerCase() }}</span></td>
                      <td class="wrap"><strong class="mono">{{ m.mobiErrorCode }}</strong> {{ m.mobiMessage }}@if (m.mobiStatus === 'inactive') {<span class="sub-line danger-text">Mobi error inactive</span>}</td>
                      <td><span class="inherited" title="Inherited from the Mobi error">@if (m.classification) {{{ classLabel[m.classification] }}} @else {—}</span></td>
                      <td><span class="inherited" title="Inherited from the Mobi error">@if (m.retriable) {{{ retryLabel[m.retriable] }}} @else {—}</span></td>
                      <td><span [class]="m.status === 'active' ? 'status success' : 'status'">{{ m.status === 'active' ? 'Active' : 'Inactive' }}</span></td>
                      <td>{{ when(m.updatedAt) }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            <app-pager [total]="mappingsFiltered().length" [(page)]="mPage" [(pageSize)]="mPageSize" />
          }
        </section>
      }

    }

    @if (importOpen()) {
      <app-import-sheet (imported)="onImported($event)" (closed)="importOpen.set(false)" />
    }
  }
</main>
  `,
})
export class ErrorCodesPage {
  private readonly api = inject(ErrorTaxonomyApi);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  protected readonly tab = computed<Tab>(() => (['mappings'].includes(this.params().get('tab') ?? '') ? (this.params().get('tab') as Tab) : 'errors'));
  protected readonly classLabel = CLASSIFICATION_LABEL;
  protected readonly classKeys = Object.keys(CLASSIFICATION_LABEL) as (keyof typeof CLASSIFICATION_LABEL)[];
  protected readonly retryLabel = RETRIABLE_LABEL;
  protected readonly retryKeys = Object.keys(RETRIABLE_LABEL) as (keyof typeof RETRIABLE_LABEL)[];
  protected readonly certLabel = CERTAINTY_LABEL;
  protected readonly certKeys = Object.keys(CERTAINTY_LABEL) as (keyof typeof CERTAINTY_LABEL)[];
  protected readonly matchLabel = MATCH_LABEL;
  protected readonly when = fmtWhen;

  protected readonly data = signal<ErrorTaxonomyResponse | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly forbidden = signal(false);
  protected readonly toast = signal<string | null>(null);

  protected readonly importOpen = signal(false);

  protected readonly eQ = signal('');
  protected readonly eClass = signal('');
  protected readonly eRetry = signal('');
  protected readonly eCert = signal('');
  protected readonly eStatus = signal('');
  protected readonly ePage = signal(0);
  protected readonly ePageSize = signal(25);

  protected readonly mQ = signal('');
  protected readonly mHost = signal('');
  protected readonly mCountry = signal('');
  protected readonly mClass = signal('');
  protected readonly mStatus = signal('');
  protected readonly mPage = signal(0);
  protected readonly mPageSize = signal(25);

  protected readonly errorsFiltered = computed(() => {
    const q = this.eQ().trim().toLowerCase();
    return (this.data()?.errors ?? []).filter(
      (e) =>
        (!q || e.code.toLowerCase().includes(q) || e.message.toLowerCase().includes(q) || e.description.toLowerCase().includes(q)) &&
        (!this.eClass() || e.classification === this.eClass()) &&
        (!this.eRetry() || e.retriable === this.eRetry()) &&
        (!this.eCert() || e.certainty === this.eCert()) &&
        (!this.eStatus() || e.status === this.eStatus()),
    );
  });
  protected readonly errorsPage = computed(() => this.errorsFiltered().slice(this.ePage() * this.ePageSize(), (this.ePage() + 1) * this.ePageSize()));

  protected readonly mappingsFiltered = computed(() => {
    const q = this.mQ().trim().toLowerCase();
    return (this.data()?.mappings ?? []).filter(
      (m) =>
        (!q || m.hostCode.toLowerCase().includes(q) || m.hostMessage.toLowerCase().includes(q) || m.mobiErrorCode.toLowerCase().includes(q) || m.mobiMessage.toLowerCase().includes(q)) &&
        (!this.mHost() || m.hostId === this.mHost()) &&
        (!this.mCountry() || !m.country || m.country === this.mCountry()) &&
        (!this.mClass() || m.classification === this.mClass()) &&
        (!this.mStatus() || m.status === this.mStatus()),
    );
  });
  protected readonly mappingsPage = computed(() => this.mappingsFiltered().slice(this.mPage() * this.mPageSize(), (this.mPage() + 1) * this.mPageSize()));

  constructor() {
    effect(() => {
      this.tab();
      untracked(() => void this.load());
    });
  }

  protected async load() {
    this.error.set(null);
    try {
      const overview = await this.api.overview();
      this.data.set(overview);
    } catch (e) {
      const err = toErrorApiError(e);
      if (err.code === 'ROLE_NOT_PERMITTED') this.forbidden.set(true);
      else this.error.set(err.message ?? 'Please try again in a moment.');
    }
  }

  protected v(e: Event) {
    return (e.target as HTMLInputElement).value;
  }

  protected onImported(saved: number) {
    this.importOpen.set(false);
    this.flash(`Imported ${saved} mapping${saved === 1 ? '' : 's'}.`);
    void this.load();
  }

  private flash(text: string) {
    this.toast.set(text);
    setTimeout(() => this.toast.set(null), 4000);
  }
}
