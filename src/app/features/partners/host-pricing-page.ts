import { ChangeDetectionStrategy, Component, computed, inject, OnInit, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { HostApi, toHostError } from '../../core/hosts/host-api.service';
import {
  cashbackSummary,
  costSummary,
  HOST_AUDIT_ACTION_LABEL,
  HOST_AUDIT_ITEM_LABEL,
  HostAuditAction,
  HostAuditEvent,
  HostAuditItem,
  HostHistoryRow,
  HostPricingOverview,
  HostPricingRow,
} from '../../core/hosts/host-pricing';
import { PAYMENT_FLOW_LABEL } from '../../core/hosts/hosts';
import { ONBOARDING_COUNTRIES } from '../../core/merchants/onboarding-config';
import { fmtDay } from '../../core/merchants/products';
import { Icon } from '../../shared/icon';
import { Pager } from '../../shared/pager';
import { fmtWhen } from '../hosts/host-ui';
import { HostDecisionSheet, HostDecisionTarget, HostMethodRef } from './host-pricing-sheets';

type View = 'pricing' | 'history' | 'audit';

/**
 * Host Pricing (Pricing Engine v1.0, Epic 2): every host's pricing and cashback by country and
 * payment method, the history of what took effect, and the append-only audit log. Kept apart from
 * Merchant Pricing. Changes are made on each host's page; FinOps can also decide pending ones here.
 */
@Component({
  selector: 'app-host-pricing-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Pager, HostDecisionSheet],
  styleUrls: ['../hosts/hosts.scss', './partners.scss'],
  template: `
<main class="page host-page">
  <div class="host-head">
    <div>
      <h1>Host Pricing <span class="sample-tag" title="Sample hosts and simulated figures; no live provider connections exist in this prototype.">Sample data</span></h1>
      <p>What each host charges Mobi and the cashback it gives Mobi, by country and payment method. Customer Support submits changes on the host's page; FinOps approves.</p>
    </div>
  </div>
  <nav class="host-tabs" aria-label="Hosts">
    <a routerLink="/hosts">Hosts</a>
    <a routerLink="/hosts/pricing" class="on" aria-current="page">Host Pricing</a>
    <a routerLink="/hosts" [queryParams]="{ tab: 'activity' }">Activity Log</a>
  </nav>
  <nav class="seg-tabs" aria-label="Host Pricing views">
    @for (t of views; track t[0]) {<a [routerLink]="[]" [queryParams]="{ view: t[0] === 'pricing' ? null : t[0] }" queryParamsHandling="merge" [class.on]="view() === t[0]" [attr.aria-current]="view() === t[0] ? 'page' : null">{{ t[1] }}</a>}
  </nav>

  @if (error(); as e) {
    <div class="empty-state" role="alert"><div class="icon-tile"><app-icon name="alert-circle" /></div><h3>We couldn't load Host Pricing</h3><p>{{ e }}</p><button type="button" class="btn" (click)="load()">Try again</button></div>
  } @else if (!data()) {
    <div class="skeleton-rows" aria-busy="true" aria-label="Loading host pricing"><span></span><span></span><span></span><span></span></div>
  } @else {
    @if (toast(); as t) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}
    @if (data()!.can.decidePricing && data()!.pending) {<div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div><strong>{{ data()!.pending }} change{{ data()!.pending === 1 ? '' : 's' }} waiting for FinOps.</strong> Filter by “Waiting for FinOps” to review them.</div></div>}
    <section class="panel-card">
      <form class="host-filters" role="search" aria-label="Filter host pricing" (submit)="$event.preventDefault()">
        <label class="fld">Country<select class="f-input" (change)="set('country', v($event))"><option value="">All countries</option>@for (c of countries(); track c.code) {<option [value]="c.code" [selected]="c.code === f().country">{{ c.name }}</option>}</select></label>
        <label class="fld">Host<select class="f-input" (change)="set('host', v($event))"><option value="">All hosts</option>@for (h of hosts(); track h.id) {<option [value]="h.id" [selected]="h.id === f().host">{{ h.name }}</option>}</select></label>
        <label class="fld">Flow<select class="f-input" (change)="set('flow', v($event))"><option value="">Pay-in and payout</option><option value="payin" [selected]="f().flow === 'payin'">Pay-in</option><option value="payout" [selected]="f().flow === 'payout'">Payout</option></select></label>
        <label class="fld">Payment method<select class="f-input" (change)="set('method', v($event))"><option value="">All methods</option>@for (m of methods(); track m.code) {<option [value]="m.code" [selected]="m.code === f().method">{{ m.name }}</option>}</select></label>
        @if (view() === 'pricing') {
          <label class="fld">Show<select class="f-input" (change)="set('state', v($event))"><option value="">Everything</option><option value="missing" [selected]="f().state === 'missing'">Host pricing missing</option><option value="pending" [selected]="f().state === 'pending'">Waiting for FinOps</option><option value="cashback" [selected]="f().state === 'cashback'">With cashback</option></select></label>
        } @else {
          <label class="fld">Item<select class="f-input" (change)="set('item', v($event))"><option value="">Pricing and cashback</option>@for (i of items; track i[0]) {<option [value]="i[0]" [selected]="i[0] === f().item">{{ i[1] }}</option>}</select></label>
        }
        @if (view() === 'audit') {
          <label class="fld">Action<select class="f-input" (change)="set('action', v($event))"><option value="">All actions</option>@for (a of actions; track a[0]) {<option [value]="a[0]" [selected]="a[0] === f().action">{{ a[1] }}</option>}</select></label>
        }
        @if (hasFilters()) {<button type="button" class="btn ghost" (click)="clear()">Clear filters</button>}
        @if (view() === 'audit' && auditRows().length) {<button type="button" class="btn" (click)="exportAudit()"><app-icon name="download" [size]="14" />Export CSV</button>}
      </form>

      @if (view() === 'pricing') {
        @if (!pricingRows().length) {
          <div class="empty-state"><h3>Nothing matches these filters.</h3>@if (hasFilters()) {<button type="button" class="btn" (click)="clear()">Clear filters</button>}</div>
        } @else {
          <div class="table-wrap">
            <table class="data-table host-table">
              <thead><tr><th scope="col">Host</th><th scope="col">Country · Method</th><th scope="col">Host pricing (what the host charges Mobi)</th><th scope="col">Cashback (what the host gives Mobi)</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
              <tbody>
                @for (r of pricingPage(); track r.hostId + r.country + r.methodCode) {
                  <tr>
                    <td><a [routerLink]="['/hosts', r.hostId]" [queryParams]="{ tab: 'pricing' }">{{ r.hostName }}</a><span class="sub-line">{{ r.availability === 'available' ? 'Available' : r.availability === 'disabled' ? 'Switched off' : 'Unavailable' }}</span></td>
                    <td>{{ r.countryName }} · {{ r.methodName }}<span class="sub-line">{{ flowLabel[r.flow] }}</span></td>
                    <td class="wrap">
                      @if (r.cost.current; as c) {<span>{{ cost(c) }}</span><span class="sub-line">v{{ c.version }} · from {{ day(c.startDate) }}{{ c.endDate ? ' to ' + day(c.endDate) : '' }}</span>}
                      @else if (r.cost.scheduled; as c) {<span>{{ cost(c) }}</span><span class="sub-line">Starts {{ day(c.startDate) }}</span>}
                      @else {<span class="status warning">Not set</span>}
                      @if (r.cost.endsOn; as e) {<span class="sub-line warn-text">Ends: none from {{ day(e) }}</span>}
                      @if (r.cost.pending; as p) {<span class="sub-line warn-text">Waiting for FinOps: {{ p.enabled === false ? 'end pricing' : cost(p) }} from {{ day(p.startDate) }}</span>}
                    </td>
                    <td class="wrap">
                      @if (r.cost.cashback.current; as c) {<span>{{ cb(c) }}</span><span class="sub-line">v{{ c.version }} · from {{ day(c.startDate) }}{{ c.endDate ? ' to ' + day(c.endDate) : '' }}</span>}
                      @else if (r.cost.cashback.scheduled; as c) {<span>{{ cb(c) }}</span><span class="sub-line">Starts {{ day(c.startDate) }}</span>}
                      @else {<span class="muted">None</span>}
                      @if (r.cost.cashback.pending; as p) {<span class="sub-line warn-text">Waiting for FinOps: {{ p.enabled ? cb(p) : 'turn off' }} from {{ day(p.startDate) }}</span>}
                    </td>
                    <td>
                      <div class="row-actions">
                        @if (data()!.can.decidePricing && r.cost.pending) {<button type="button" class="btn sm primary" (click)="decide(r, { item: 'pricing', v: r.cost.pending! })">Review pricing</button>}
                        @if (data()!.can.decidePricing && r.cost.cashback.pending) {<button type="button" class="btn sm primary" (click)="decide(r, { item: 'cashback', v: r.cost.cashback.pending! })">Review cashback</button>}
                        @if (data()!.can.editPricing) {<a class="btn sm" [routerLink]="['/hosts', r.hostId]" [queryParams]="{ tab: 'pricing' }">Change</a>}
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <app-pager [total]="pricingRows().length" [(page)]="page" [(pageSize)]="pageSize" />
        }
      } @else if (view() === 'history') {
        <p class="pt-foot">Only approved pricing and cashback that took effect. Pending, rejected and withdrawn changes are in the Audit log.</p>
        @if (!historyRows().length) {
          <div class="empty-state"><h3>No history matches these filters.</h3></div>
        } @else {
          <div class="table-wrap">
            <table class="data-table host-table">
              <thead><tr><th scope="col">Host</th><th scope="col">Country · Method</th><th scope="col">Item</th><th scope="col">Version</th><th scope="col">Configuration</th><th scope="col">Effective</th><th scope="col">Approved</th></tr></thead>
              <tbody>
                @for (h of historyPage(); track h.id) {
                  <tr [class.hit]="h.current">
                    <td><a [routerLink]="['/hosts', h.hostId]">{{ h.hostName }}</a></td>
                    <td>{{ h.countryName }} · {{ h.methodName }}<span class="sub-line">{{ flowLabel[h.flow] }}</span></td>
                    <td>{{ itemLabel[h.item] }}<span class="sub-line">{{ h.kind }}</span></td>
                    <td>v{{ h.version }}@if (h.current) { <span class="status success">In effect</span>}</td>
                    <td class="wrap">{{ h.summary }}</td>
                    <td>{{ day(h.startDate) }} – {{ h.endDate ? day(h.endDate) : 'present' }}</td>
                    <td>{{ h.approvedBy ?? '—' }}@if (h.approvedAt) {<span class="sub-line">{{ when(h.approvedAt) }}</span>}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <app-pager [total]="historyRows().length" [(page)]="page" [(pageSize)]="pageSize" />
        }
      } @else {
        <p class="pt-foot">Every submission and decision on host pricing and cashback, newest first. Entries are never edited or deleted.</p>
        @if (!auditRows().length) {
          <div class="empty-state"><h3>No audit entries match these filters.</h3></div>
        } @else {
          <div class="table-wrap">
            <table class="data-table host-table">
              <thead><tr><th scope="col">Date and time</th><th scope="col">User</th><th scope="col">Action</th><th scope="col">Host · Method</th><th scope="col">Previous</th><th scope="col">New</th><th scope="col">Comment</th></tr></thead>
              <tbody>
                @for (a of auditPage(); track a.id) {
                  <tr>
                    <td class="mono">{{ when(a.at) }}</td>
                    <td>{{ a.user }}<span class="sub-line">{{ a.role }}</span></td>
                    <td><strong>{{ actionLabel[a.action] }}</strong><span class="sub-line">{{ itemLabel[a.item] }} v{{ a.version }}</span></td>
                    <td><a [routerLink]="['/hosts', a.hostId]">{{ a.hostName }}</a><span class="sub-line">{{ cname(a.country) }} · {{ a.methodName }} · {{ flowLabel[a.flow] }}</span></td>
                    <td class="wrap">{{ a.previous }}</td>
                    <td class="wrap">{{ a.next }}</td>
                    <td class="wrap">{{ a.reason || '—' }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <app-pager [total]="auditRows().length" [(page)]="page" [(pageSize)]="pageSize" />
        }
      }
    </section>
  }
  @if (deciding(); as d) {<app-host-decision-sheet [ref]="d.ref" [target]="d.target" (done)="onDecided($event)" (closed)="deciding.set(null)" />}
</main>
  `,
})
export class HostPricingPage implements OnInit {
  private readonly api = inject(HostApi);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  protected readonly views: [View, string][] = [['pricing', 'Pricing & cashback'], ['history', 'History'], ['audit', 'Audit log']];
  protected readonly items = Object.entries(HOST_AUDIT_ITEM_LABEL) as [HostAuditItem, string][];
  protected readonly actions = Object.entries(HOST_AUDIT_ACTION_LABEL) as [HostAuditAction, string][];
  protected readonly actionLabel = HOST_AUDIT_ACTION_LABEL;
  protected readonly itemLabel = HOST_AUDIT_ITEM_LABEL;
  protected readonly flowLabel = PAYMENT_FLOW_LABEL;
  protected readonly day = fmtDay;
  protected readonly when = fmtWhen;
  protected readonly cost = costSummary;
  protected readonly cb = cashbackSummary;
  protected readonly cname = (c: string) => ONBOARDING_COUNTRIES[c]?.name ?? c;

  protected readonly data = signal<HostPricingOverview | null>(null);
  protected readonly history = signal<HostHistoryRow[]>([]);
  protected readonly audit = signal<HostAuditEvent[]>([]);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly deciding = signal<{ ref: HostMethodRef; target: HostDecisionTarget } | null>(null);
  protected readonly page = signal(0);
  protected readonly pageSize = signal(25);

  protected readonly view = computed<View>(() => {
    const v = this.params().get('view');
    return v === 'history' || v === 'audit' ? v : 'pricing';
  });
  /** Filters live in the URL so a filtered view can be shared. */
  protected readonly f = computed(() => {
    const p = this.params();
    return { country: p.get('country') ?? '', host: p.get('host') ?? '', flow: p.get('flow') ?? '', method: p.get('method') ?? '', state: p.get('state') ?? '', item: p.get('item') ?? '', action: p.get('action') ?? '' };
  });
  protected readonly hasFilters = computed(() => Object.values(this.f()).some(Boolean));

  protected readonly countries = computed(() => [...new Map((this.data()?.rows ?? []).map((r) => [r.country, { code: r.country, name: r.countryName }])).values()]);
  protected readonly hosts = computed(() => [...new Map((this.data()?.rows ?? []).filter((r) => !this.f().country || r.country === this.f().country).map((r) => [r.hostId, { id: r.hostId, name: r.hostName }])).values()].sort((a, b) => a.name.localeCompare(b.name)));
  protected readonly methods = computed(() => {
    const f = this.f();
    return [...new Map((this.data()?.rows ?? []).filter((r) => (!f.country || r.country === f.country) && (!f.flow || r.flow === f.flow)).map((r) => [r.methodCode, { code: r.methodCode, name: r.methodName }])).values()].sort((a, b) => a.name.localeCompare(b.name));
  });

  private match(r: { country: string; hostId: string; flow: string; methodCode: string }) {
    const f = this.f();
    return (!f.country || r.country === f.country) && (!f.host || r.hostId === f.host) && (!f.flow || r.flow === f.flow) && (!f.method || r.methodCode === f.method);
  }
  protected readonly pricingRows = computed(() => {
    const s = this.f().state;
    return (this.data()?.rows ?? []).filter((r) => this.match(r) && (!s || (s === 'missing' ? !r.cost.current && !r.cost.scheduled : s === 'pending' ? !!(r.cost.pending || r.cost.cashback.pending) : !!(r.cost.cashback.current || r.cost.cashback.scheduled))));
  });
  protected readonly historyRows = computed(() => this.history().filter((h) => this.match(h) && (!this.f().item || h.item === this.f().item)));
  protected readonly auditRows = computed(() => this.audit().filter((a) => this.match(a) && (!this.f().item || a.item === this.f().item) && (!this.f().action || a.action === this.f().action)));
  private slice<T>(rows: T[]) {
    return rows.slice(this.page() * this.pageSize(), (this.page() + 1) * this.pageSize());
  }
  protected readonly pricingPage = computed(() => this.slice(this.pricingRows()));
  protected readonly historyPage = computed(() => this.slice(this.historyRows()));
  protected readonly auditPage = computed(() => this.slice(this.auditRows()));

  ngOnInit() {
    void this.load();
  }

  protected async load() {
    this.error.set(null);
    try {
      const [d, h, a] = await Promise.all([this.api.pricingOverview(), this.api.pricingHistory(), this.api.pricingAudit()]);
      this.data.set(d);
      this.history.set(h);
      this.audit.set(a);
    } catch (e) {
      this.error.set(toHostError(e).message ?? 'Please try again in a moment.');
    }
  }

  protected v(e: Event) {
    return (e.target as HTMLSelectElement).value;
  }

  protected set(key: string, value: string) {
    this.page.set(0);
    void this.router.navigate([], { queryParams: { [key]: value || null, ...(key === 'country' ? { host: null, method: null } : key === 'flow' ? { method: null } : {}) }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  protected clear() {
    this.page.set(0);
    void this.router.navigate([], { queryParams: { view: this.view() === 'pricing' ? null : this.view() }, replaceUrl: true });
  }

  protected decide(r: HostPricingRow, target: HostDecisionTarget) {
    const ref: HostMethodRef = { hostId: r.hostId, hostName: r.hostName, country: r.country, countryName: r.countryName, currency: ONBOARDING_COUNTRIES[r.country]?.currency ?? '', flow: r.flow, methodCode: r.methodCode, methodName: r.methodName, cost: r.cost };
    this.deciding.set({ ref, target });
  }

  protected async onDecided(message: string) {
    this.deciding.set(null);
    this.toast.set(message);
    setTimeout(() => this.toast.set(null), 4000);
    await this.load();
  }

  /** The filtered audit log as CSV (no secrets or credentials are ever in it). */
  protected exportAudit() {
    const cell = (s: string | number | null) => {
      const t = String(s ?? '');
      return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t;
    };
    const head = ['Date and time', 'User', 'Role', 'Action', 'Item', 'Version', 'Host', 'Country', 'Flow', 'Payment method', 'Previous', 'New', 'Status', 'Comment'];
    const lines = this.auditRows().map((a) => [new Date(a.at).toISOString(), a.user, a.role, HOST_AUDIT_ACTION_LABEL[a.action], HOST_AUDIT_ITEM_LABEL[a.item], a.version, a.hostName, a.country, PAYMENT_FLOW_LABEL[a.flow], a.methodName, a.previous, a.next, a.status, a.reason].map(cell).join(','));
    const blob = new Blob([[head.join(','), ...lines].join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `mobi-host-pricing-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }
}
