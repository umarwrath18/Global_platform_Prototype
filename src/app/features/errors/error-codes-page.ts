import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { ErrorTaxonomyApi, toErrorApiError } from '../../core/errors/error-api.service';
import {
  CERTAINTY_LABEL,
  CLASSIFICATION_LABEL,
  ErrorAuditEntry,
  ErrorTaxonomyResponse,
  MappingView,
  MATCH_LABEL,
  MOBI_HOST_ID,
  MobiErrorView,
  RETRIABLE_LABEL,
  UNMAPPED_STATUS_LABEL,
  UnmappedStatus,
  UnmappedView,
} from '../../core/errors/error-taxonomy';
import { Icon } from '../../shared/icon';
import { Pager } from '../../shared/pager';
import { fmtWhen } from '../hosts/host-ui';
import { ImportSheet, MappingSheet, MobiErrorSheet, UnmappedSheet } from './error-sheets';

type Tab = 'errors' | 'mappings' | 'unmapped' | 'activity';

/**
 * Error codes (PRD: Mobi Error Taxonomy & Host Error Mapping). Mobi Error Master, Host Error Mapping,
 * the unmapped register and the activity log (`?tab=`). Every internal team except Security Admin can
 * view; only Tech Ops changes anything. Classification and retriable eligibility are reference data:
 * nothing retries or re-routes a payment because of them.
 */
@Component({
  selector: 'app-error-codes-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Pager, MobiErrorSheet, MappingSheet, ImportSheet, UnmappedSheet],
  styleUrls: ['../hosts/hosts.scss', './errors.scss'],
  template: `
<main class="page host-page">
  <div class="host-head">
    <div>
      <h1>Error codes <span class="sample-tag" title="Sample catalogue and mappings. No live host traffic is read in this prototype.">Sample data</span>@if (data() && !data()!.can.manage) { <span class="view-only-tag" title="Only Tech Ops can change error codes and mappings.">View only</span>}</h1>
      <p>Standard Mobi errors, how each host's errors map to them, and host errors that aren't mapped yet.</p>
    </div>
    @if (data()?.can?.manage) {
      <div class="actions">
        @if (tab() === 'errors') {<button type="button" class="btn primary" (click)="errorSheet.set({ e: null, edit: true })"><app-icon name="plus" [size]="16" />Add Mobi error</button>}
        @if (tab() === 'mappings') {
          <button type="button" class="btn" (click)="importOpen.set(true)"><app-icon name="upload" [size]="16" />Import</button>
          <button type="button" class="btn primary" (click)="mappingSheet.set({ m: null, edit: true, prefill: null })"><app-icon name="plus" [size]="16" />Add mapping</button>
        }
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
    <div class="host-kpis" aria-label="Summary">
      <div class="host-kpi"><span>Mobi errors</span><strong>{{ d.summary.activeErrors }}</strong><span>active of {{ d.summary.errors }}</span></div>
      <div class="host-kpi"><span>Host mappings</span><strong>{{ d.summary.activeMappings }}</strong><span>active of {{ d.summary.mappings }}</span></div>
      <div class="host-kpi"><span>Hosts covered</span><strong>{{ hostsCovered() }}</strong><span>with at least one active mapping</span></div>
      <div class="host-kpi" [class.warn]="d.summary.unmappedOpen > 0"><span>Unmapped host errors</span><strong>{{ d.summary.unmappedOpen }}</strong><span>new or under review</span></div>
    </div>

    <nav class="host-tabs" aria-label="Error codes">
      <a [routerLink]="[]" [queryParams]="{ tab: null }" [class.on]="tab() === 'errors'" [attr.aria-current]="tab() === 'errors' ? 'page' : null">Mobi errors</a>
      <a [routerLink]="[]" [queryParams]="{ tab: 'mappings' }" [class.on]="tab() === 'mappings'" [attr.aria-current]="tab() === 'mappings' ? 'page' : null">Host mappings</a>
      <a [routerLink]="[]" [queryParams]="{ tab: 'unmapped' }" [class.on]="tab() === 'unmapped'" [attr.aria-current]="tab() === 'unmapped' ? 'page' : null">Unmapped @if (d.summary.unmappedOpen) {<span class="er-count">{{ d.summary.unmappedOpen }}</span>}</a>
      <a [routerLink]="[]" [queryParams]="{ tab: 'activity' }" [class.on]="tab() === 'activity'" [attr.aria-current]="tab() === 'activity' ? 'page' : null">Activity log</a>
    </nav>

    @switch (tab()) {
      @case ('errors') {
        <section class="panel-card">
          <form class="host-filters" role="search" aria-label="Filter Mobi errors" (submit)="$event.preventDefault()">
            <label class="fld search">Search<input class="f-input" type="search" placeholder="Code or message" [value]="eQ()" (input)="eQ.set(v($event)); ePage.set(0)" /></label>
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
                <thead><tr><th scope="col">Code</th><th scope="col">Message</th><th scope="col">Classification</th><th scope="col">Retriable</th><th scope="col">Outcome</th><th scope="col">Mappings</th><th scope="col">Status</th><th scope="col">Last updated</th></tr></thead>
                <tbody>
                  @for (e of errorsPage(); track e.code) {
                    <tr class="clickable" tabindex="0" (click)="errorSheet.set({ e, edit: false })" (keydown.enter)="errorSheet.set({ e, edit: false })">
                      <td><strong class="mono">{{ e.code }}</strong></td>
                      <td class="wrap"><strong>{{ e.message }}</strong><span class="sub-line">{{ e.category }}</span></td>
                      <td><span class="er-class" [class.tech]="e.classification === 'technical'">{{ classLabel[e.classification] }}</span></td>
                      <td><span class="er-retry" [class]="'er-retry r-' + e.retriable">{{ retryLabel[e.retriable] }}</span></td>
                      <td>@if (e.certainty === 'unknown') {<span class="status warning" title="The payment may have gone through. Check the status with the host first.">Unknown</span>} @else {<span class="muted">Final</span>}</td>
                      <td>{{ e.activeMappings }}@if (e.mappings !== e.activeMappings) {<span class="sub-line">{{ e.mappings - e.activeMappings }} inactive</span>}</td>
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
            <label class="fld">Host<select class="f-input" (change)="mHost.set(v($event)); mPage.set(0)"><option value="">All hosts</option>@for (h of d.hosts; track h.id) {<option [value]="h.id" [selected]="h.id === mHost()">{{ h.name }}</option>}</select></label>
            <label class="fld">Country<select class="f-input" (change)="mCountry.set(v($event)); mMethod.set(''); mPage.set(0)"><option value="">All countries</option>@for (c of d.scopes; track c.country) {<option [value]="c.country" [selected]="c.country === mCountry()">{{ c.countryName }}</option>}</select></label>
            <label class="fld">Payment method<select class="f-input" [disabled]="!mCountry()" (change)="mMethod.set(v($event)); mPage.set(0)"><option value="">All methods</option>@for (x of methodOptions(); track x.code) {<option [value]="x.code" [selected]="x.code === mMethod()">{{ x.name }}</option>}</select></label>
            <label class="fld">Classification<select class="f-input" (change)="mClass.set(v($event)); mPage.set(0)"><option value="">All</option>@for (k of classKeys; track k) {<option [value]="k" [selected]="k === mClass()">{{ classLabel[k] }}</option>}</select></label>
            <label class="fld">Status<select class="f-input" (change)="mStatus.set(v($event)); mPage.set(0)"><option value="">All</option><option value="active" [selected]="mStatus() === 'active'">Active</option><option value="inactive" [selected]="mStatus() === 'inactive'">Inactive</option></select></label>
          </form>
          <p class="er-hint">A country, method or flow filter also shows mappings that apply to all of them (host-wide). When several match, the most specific one wins.</p>
          @if (!mappingsFiltered().length) {
            <div class="empty-state"><h3>No mappings match.</h3><p>Try another search or clear a filter.</p></div>
          } @else {
            <div class="table-wrap">
              <table class="data-table host-table er-table">
                <thead><tr><th scope="col">Host</th><th scope="col">Scope</th><th scope="col">Host error</th><th scope="col">Mobi error</th><th scope="col">Classification</th><th scope="col">Retriable</th><th scope="col">Status</th><th scope="col">Last updated</th></tr></thead>
                <tbody>
                  @for (m of mappingsPage(); track m.id) {
                    <tr class="clickable" tabindex="0" (click)="mappingSheet.set({ m, edit: false, prefill: null })" (keydown.enter)="mappingSheet.set({ m, edit: false, prefill: null })">
                      <td><strong>{{ m.hostName }}</strong><span class="sub-line">{{ m.id }}</span></td>
                      <td class="wrap">{{ m.scopeLabel }}</td>
                      <td class="wrap">@if (m.hostCode) {<strong class="mono">{{ m.hostCode }}</strong> }<span>{{ m.hostMessage }}</span><span class="sub-line">Matched by {{ matchLabel[m.matchType].toLowerCase() }}</span></td>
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

      @case ('unmapped') {
        <p class="er-intro">Host errors from failed transactions that no active mapping resolves. They keep the host's own code and (masked) message and stay <strong>Unclassified</strong>: never Technical or Non-technical, never retriable Yes or No, until they're mapped.</p>
        <section class="panel-card">
          <form class="host-filters" role="search" aria-label="Filter unmapped errors" (submit)="$event.preventDefault()">
            <label class="fld search">Search<input class="f-input" type="search" placeholder="Host code or message" [value]="uQ()" (input)="uQ.set(v($event)); uPage.set(0)" /></label>
            <label class="fld">Host<select class="f-input" (change)="uHost.set(v($event)); uPage.set(0)"><option value="">All hosts</option>@for (h of unmappedHosts(); track h) {<option [value]="h" [selected]="h === uHost()">{{ h }}</option>}</select></label>
            <label class="fld">Status<select class="f-input" (change)="uStatus.set(v($event)); uPage.set(0)"><option value="open" [selected]="uStatus() === 'open'">Open (new or under review)</option><option value="" [selected]="uStatus() === ''">All</option>@for (k of unmappedKeys; track k) {<option [value]="k" [selected]="k === uStatus()">{{ unmappedLabel[k] }}</option>}</select></label>
          </form>
          @if (!unmappedFiltered().length) {
            <div class="empty-state"><div class="icon-tile"><app-icon name="check-circle" /></div><h3>{{ uStatus() === 'open' ? 'No open unmapped errors' : 'Nothing matches' }}</h3><p>{{ uStatus() === 'open' ? 'Every host error seen in failed transactions is mapped, ignored or waiting on nothing.' : 'Try another filter.' }}</p></div>
          } @else {
            <div class="table-wrap">
              <table class="data-table host-table er-table">
                <thead><tr><th scope="col">Host</th><th scope="col">Scope</th><th scope="col">Host error</th><th scope="col">Seen</th><th scope="col">Sample transaction</th><th scope="col">Status</th></tr></thead>
                <tbody>
                  @for (u of unmappedPage(); track u.id) {
                    <tr class="clickable" tabindex="0" (click)="unmappedSheet.set(u)" (keydown.enter)="unmappedSheet.set(u)">
                      <td class="wrap"><strong>{{ u.hostName }}</strong><span class="sub-line">{{ u.id }}</span></td>
                      <td class="wrap">{{ u.countryName }} · {{ u.methodName }} · {{ u.flow === 'payin' ? 'Pay-in' : 'Payout' }}</td>
                      <td class="wrap">@if (u.hostCode) {<strong class="mono">{{ u.hostCode }}</strong> }{{ u.hostMessage || '(no message)' }}<span class="sub-line">Unclassified</span></td>
                      <td>{{ u.count }}×<span class="sub-line">Last {{ when(u.lastSeen) }}</span></td>
                      <td><a class="row-link mono" routerLink="/transactions" [queryParams]="{ flow: u.sample.flow, txn: u.sample.transactionId, range: '30d' }" (click)="$event.stopPropagation()">{{ u.sample.transactionId }}</a></td>
                      <td><span [class]="unmappedTone(u.status)">{{ unmappedLabel[u.status] }}</span>@if (u.status === 'mapped' && u.mappingId) {<span class="sub-line">by {{ u.mappingId }}</span>}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            <app-pager [total]="unmappedFiltered().length" [(page)]="uPage" [(pageSize)]="uPageSize" />
          }
        </section>
      }

      @case ('activity') {
        <section class="panel-card">
          @if (!activity().length) {
            <div class="empty-state"><h3>No activity yet.</h3></div>
          } @else {
            <div class="table-wrap">
              <table class="data-table host-table er-table">
                <thead><tr><th scope="col">When</th><th scope="col">Record</th><th scope="col">Action</th><th scope="col">Changes</th><th scope="col">By</th><th scope="col">Reason</th></tr></thead>
                <tbody>
                  @for (a of activityPage(); track a.id) {
                    <tr>
                      <td>{{ when(a.at) }}</td>
                      <td><strong class="mono">{{ a.entityId }}</strong><span class="sub-line">{{ entityLabel[a.entity] }}</span></td>
                      <td>{{ a.action }}</td>
                      <td class="wrap">@for (c of a.changes; track $index) {<div class="er-change"><span class="muted">{{ c.field }}:</span> @if (c.from) {<s>{{ c.from }}</s> → }{{ c.to || '—' }}</div>} @empty {<span class="muted">—</span>}</td>
                      <td class="wrap">{{ a.actor }}</td>
                      <td class="wrap">{{ a.reason ?? '—' }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            <app-pager [total]="activity().length" [(page)]="aPage" [(pageSize)]="aPageSize" />
          }
        </section>
      }
    }

    @if (errorSheet(); as s) {
      <app-mobi-error-sheet [data]="d" [existing]="s.e" [startInEdit]="s.edit" (saved)="onErrorSaved($event, !!s.e)" (openMapping)="openMapping($event)" (closed)="errorSheet.set(null)" />
    }
    @if (mappingSheet(); as s) {
      <app-mapping-sheet [data]="d" [existing]="s.m" [startInEdit]="s.edit" [prefill]="s.prefill" (saved)="onMappingSaved($event, !!s.m)" (closed)="mappingSheet.set(null)" />
    }
    @if (importOpen()) {
      <app-import-sheet (imported)="onImported($event)" (closed)="importOpen.set(false)" />
    }
    @if (unmappedSheet(); as u) {
      <app-unmapped-sheet [item]="u" [can]="d.can" (changed)="onUnmappedChanged($event)" (mapNow)="mapNow($event)" (closed)="unmappedSheet.set(null)" />
    }
  }
</main>
  `,
})
export class ErrorCodesPage {
  private readonly api = inject(ErrorTaxonomyApi);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  protected readonly tab = computed<Tab>(() => (['mappings', 'unmapped', 'activity'].includes(this.params().get('tab') ?? '') ? (this.params().get('tab') as Tab) : 'errors'));
  protected readonly classLabel = CLASSIFICATION_LABEL;
  protected readonly classKeys = Object.keys(CLASSIFICATION_LABEL) as (keyof typeof CLASSIFICATION_LABEL)[];
  protected readonly retryLabel = RETRIABLE_LABEL;
  protected readonly retryKeys = Object.keys(RETRIABLE_LABEL) as (keyof typeof RETRIABLE_LABEL)[];
  protected readonly certLabel = CERTAINTY_LABEL;
  protected readonly certKeys = Object.keys(CERTAINTY_LABEL) as (keyof typeof CERTAINTY_LABEL)[];
  protected readonly matchLabel = MATCH_LABEL;
  protected readonly unmappedLabel = UNMAPPED_STATUS_LABEL;
  protected readonly unmappedKeys = Object.keys(UNMAPPED_STATUS_LABEL) as UnmappedStatus[];
  protected readonly entityLabel: Record<ErrorAuditEntry['entity'], string> = { mobi_error: 'Mobi error', mapping: 'Host mapping', unmapped: 'Unmapped error' };
  protected readonly when = fmtWhen;

  private linkedId: string | null = null;
  protected readonly data = signal<ErrorTaxonomyResponse | null>(null);
  protected readonly activity = signal<ErrorAuditEntry[]>([]);
  protected readonly error = signal<string | null>(null);
  protected readonly forbidden = signal(false);
  protected readonly toast = signal<string | null>(null);

  protected readonly errorSheet = signal<{ e: MobiErrorView | null; edit: boolean } | null>(null);
  protected readonly mappingSheet = signal<{ m: MappingView | null; edit: boolean; prefill: UnmappedView | null } | null>(null);
  protected readonly importOpen = signal(false);
  protected readonly unmappedSheet = signal<UnmappedView | null>(null);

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
  protected readonly mMethod = signal('');
  protected readonly mClass = signal('');
  protected readonly mStatus = signal('');
  protected readonly mPage = signal(0);
  protected readonly mPageSize = signal(25);

  protected readonly uQ = signal('');
  protected readonly uHost = signal('');
  protected readonly uStatus = signal('open');
  protected readonly uPage = signal(0);
  protected readonly uPageSize = signal(25);

  protected readonly aPage = signal(0);
  protected readonly aPageSize = signal(25);

  protected readonly hostsCovered = computed(() => new Set((this.data()?.mappings ?? []).filter((m) => m.status === 'active' && m.hostId !== MOBI_HOST_ID).map((m) => m.hostId)).size);

  protected readonly errorsFiltered = computed(() => {
    const q = this.eQ().trim().toLowerCase();
    return (this.data()?.errors ?? []).filter(
      (e) =>
        (!q || e.code.toLowerCase().includes(q) || e.message.toLowerCase().includes(q)) &&
        (!this.eClass() || e.classification === this.eClass()) &&
        (!this.eRetry() || e.retriable === this.eRetry()) &&
        (!this.eCert() || e.certainty === this.eCert()) &&
        (!this.eStatus() || e.status === this.eStatus()),
    );
  });
  protected readonly errorsPage = computed(() => this.errorsFiltered().slice(this.ePage() * this.ePageSize(), (this.ePage() + 1) * this.ePageSize()));

  protected readonly methodOptions = computed(() => this.data()?.scopes.find((s) => s.country === this.mCountry())?.methods ?? []);
  protected readonly mappingsFiltered = computed(() => {
    const q = this.mQ().trim().toLowerCase();
    return (this.data()?.mappings ?? []).filter(
      (m) =>
        (!q || m.hostCode.toLowerCase().includes(q) || m.hostMessage.toLowerCase().includes(q) || m.mobiErrorCode.toLowerCase().includes(q) || m.mobiMessage.toLowerCase().includes(q)) &&
        (!this.mHost() || m.hostId === this.mHost()) &&
        (!this.mCountry() || !m.country || m.country === this.mCountry()) &&
        (!this.mMethod() || !m.methodCode || m.methodCode === this.mMethod()) &&
        (!this.mClass() || m.classification === this.mClass()) &&
        (!this.mStatus() || m.status === this.mStatus()),
    );
  });
  protected readonly mappingsPage = computed(() => this.mappingsFiltered().slice(this.mPage() * this.mPageSize(), (this.mPage() + 1) * this.mPageSize()));

  protected readonly unmappedHosts = computed(() => [...new Set((this.data()?.unmapped ?? []).map((u) => u.hostName))].sort());
  protected readonly unmappedFiltered = computed(() => {
    const q = this.uQ().trim().toLowerCase();
    const st = this.uStatus();
    return (this.data()?.unmapped ?? []).filter(
      (u) =>
        (!q || u.hostCode.toLowerCase().includes(q) || u.hostMessage.toLowerCase().includes(q)) &&
        (!this.uHost() || u.hostName === this.uHost()) &&
        (!st || (st === 'open' ? u.status === 'new' || u.status === 'under_review' : u.status === st)),
    );
  });
  protected readonly unmappedPage = computed(() => this.unmappedFiltered().slice(this.uPage() * this.uPageSize(), (this.uPage() + 1) * this.uPageSize()));
  protected readonly activityPage = computed(() => this.activity().slice(this.aPage() * this.aPageSize(), (this.aPage() + 1) * this.aPageSize()));

  constructor() {
    effect(() => {
      this.tab();
      untracked(() => void this.load());
    });
  }

  protected async load() {
    this.error.set(null);
    try {
      const [overview, activity] = await Promise.all([this.api.overview(), this.tab() === 'activity' ? this.api.audit('' as never, '') : Promise.resolve(this.activity())]);
      this.data.set(overview);
      this.activity.set(activity);
      // Deep link from a transaction: /error-codes?tab=unmapped&id=UE-…
      const id = this.params().get('id');
      if (id && id !== this.linkedId) {
        this.linkedId = id;
        const u = overview.unmapped.find((x) => x.id === id);
        if (u) {
          this.uStatus.set('');
          this.unmappedSheet.set(u);
        }
      }
    } catch (e) {
      const err = toErrorApiError(e);
      if (err.code === 'ROLE_NOT_PERMITTED') this.forbidden.set(true);
      else this.error.set(err.message ?? 'Please try again in a moment.');
    }
  }

  protected v(e: Event) {
    return (e.target as HTMLInputElement).value;
  }

  protected unmappedTone(s: UnmappedStatus) {
    return { new: 'status warning', under_review: 'status info', mapped: 'status success', ignored: 'status' }[s];
  }

  protected openMapping(m: MappingView) {
    this.errorSheet.set(null);
    this.mappingSheet.set({ m, edit: false, prefill: null });
  }

  protected mapNow(u: UnmappedView) {
    this.unmappedSheet.set(null);
    this.mappingSheet.set({ m: null, edit: true, prefill: u });
  }

  protected onErrorSaved(e: MobiErrorView, edited: boolean) {
    this.errorSheet.set(null);
    this.flash(`${edited ? 'Saved' : 'Added'} ${e.code}: ${e.message}`);
    void this.load();
  }

  protected onMappingSaved(m: MappingView, edited: boolean) {
    this.mappingSheet.set(null);
    this.flash(`${edited ? 'Mapping saved' : 'Mapping added'}: ${m.hostName} ${m.hostCode || '“' + m.hostMessage + '”'} → ${m.mobiErrorCode}`);
    void this.load();
  }

  protected onImported(saved: number) {
    this.importOpen.set(false);
    this.flash(`Imported ${saved} mapping${saved === 1 ? '' : 's'}.`);
    void this.load();
  }

  protected onUnmappedChanged(u: UnmappedView) {
    this.unmappedSheet.set(null);
    this.flash(`${u.id}: ${UNMAPPED_STATUS_LABEL[u.status]}`);
    void this.load();
  }

  private flash(text: string) {
    this.toast.set(text);
    setTimeout(() => this.toast.set(null), 4000);
  }
}
