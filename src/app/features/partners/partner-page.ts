import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { HostApi, toHostError } from '../../core/hosts/host-api.service';
import {
  adapterLabel,
  AUTH_METHOD_LABEL,
  AVAILABILITY_LABEL,
  AvailabilityStatus,
  CostVersion,
  HOST_ENVIRONMENT_LABEL,
  HOST_STATUS_LABEL,
  HostCapabilityView,
  HostDetailResponse,
  hostTypeLabel,
  methodCategory,
  MethodCost,
  PAYMENT_FLOW_LABEL,
} from '../../core/hosts/hosts';
import { countryName, ONBOARDING_COUNTRIES } from '../../core/merchants/onboarding-config';
import { countryProducts, fmtDay, PricingDraft, pricingHeadline, pricingSummary, PricingVersion, ProductPricingView, techniqueLabel, usdRateFor } from '../../core/merchants/products';
import type { TierBasis } from '../../core/hosts/host-pricing';
import { OverrideView, RouteView, RoutingResponse } from '../../core/routing/routing';
import { RoutingApi } from '../../core/routing/routing-api.service';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';
import { HostAction, HostActionSheet } from '../hosts/host-action-sheet';
import { availabilityTone, fmtWhen, statusTone } from '../hosts/host-ui';
import { PricingEditor, PricingPreset } from '../products/pricing-editor';
import { RouteSheet } from '../routing/route-sheet';
import { SecretField } from './secret-field';
import { CashbackSheet, EndPricingSheet, HostDecisionSheet, HostDecisionTarget, HostMethodRef } from './host-pricing-sheets';
import { cashbackSummary, HostCashback } from '../../core/hosts/host-pricing';

interface Row {
  cap: HostCapabilityView;
  cost: MethodCost;
  category: string;
  routing: string;
}

/**
 * A host's page (like a merchant's): payment methods with their host pricing and routing
 * position, routing, integration and credentials, host details, the setup checklist and history.
 */
@Component({
  selector: 'app-partner-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, SideSheet, HostActionSheet, PricingEditor, RouteSheet, SecretField, HostDecisionSheet, CashbackSheet, EndPricingSheet],
  styleUrls: ['../merchants/merchant-detail.scss', './partners.scss'],
  template: `
<main class="page">
  <ol class="crumbs"><li><a routerLink="/hosts">Hosts</a></li><li aria-current="page">{{ d()?.host?.name ?? id() }}</li></ol>
  @if (error(); as e) {
    <div class="empty-state" role="alert"><div class="icon-tile"><app-icon name="alert-circle" /></div><h3>{{ notFound() ? 'Host not found' : "We couldn't load this host" }}</h3><p>{{ e }}</p><a class="btn" routerLink="/hosts">Back to Hosts</a></div>
  } @else if (d(); as x) {
    @let h = x.host;
    <div class="portal-head">
      <div>
        <h1>{{ h.name }} @if (h.sample) {<span class="sample-tag">Sample</span>}</h1>
        <p class="sub"><span class="mono">{{ h.id }}</span> · {{ typeLabel(h.hostType) }} · {{ h.markets.join(', ') || cname(h.registrationCountry) }} · <span [class]="tone(h.status)">{{ statusLabel[h.status] }}</span></p>
      </div>
      @if (x.can.manage) {
        <div class="actions">
          @if (h.status === 'draft') {
            <a class="btn primary" [routerLink]="['/hosts', h.id, 'setup']">Continue setup</a>
          } @else {
            <a class="btn" [routerLink]="['/hosts', h.id, 'setup']"><app-icon name="edit" [size]="14" />Edit</a>
            @if (h.status === 'active') {
              <button type="button" class="btn" (click)="act.set('maintenance')">Maintenance</button>
              <button type="button" class="btn danger-outline" (click)="act.set('disable')">Disable</button>
            } @else if (h.status === 'maintenance') {
              <button type="button" class="btn primary" (click)="act.set('enable')">Re-enable</button>
              <button type="button" class="btn danger-outline" (click)="act.set('disable')">Disable</button>
            } @else {
              <button type="button" class="btn primary" (click)="act.set('enable')">Enable</button>
            }
          }
        </div>
      }
    </div>

    @if (toast(); as t) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}
    @if (savedNote(); as n) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ n }}</div></div>}
    @if (h.maintenance; as m) {<div class="alert warning compact" role="note"><app-icon name="clock" /><div><strong>Under maintenance</strong> since {{ when(m.since) }} by {{ m.by }}: {{ m.reason }}@if (m.until) { · expected end {{ when(m.until) }}}</div></div>}
    @if (h.status === 'disabled' && h.disabledReason) {<div class="alert info compact" role="note"><app-icon name="info" /><div><strong>Disabled.</strong> {{ h.disabledReason }}</div></div>}
    @if (x.can.decidePricing && pendingCount()) {<div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div><strong>{{ pendingCount() }} host pricing or cashback change{{ pendingCount() === 1 ? '' : 's' }} waiting for FinOps.</strong> Review them under Payment methods, pricing &amp; cashback.</div></div>}

    <div class="layout">
      <div class="col-main">
        <section class="panel-card" id="pricing">
          <div class="panel-head"><div><h2>Payment methods, pricing &amp; cashback</h2><p>What {{ h.name }} processes, what it charges Mobi, the cashback it gives Mobi, and where it sits in routing. <a routerLink="/hosts/pricing" [queryParams]="{ host: h.id }">All host pricing</a></p></div>
            @if (x.can.manage) {<a class="btn sm" [routerLink]="['/hosts', h.id, 'setup']" [queryParams]="{ section: 'methods' }"><app-icon name="plus" [size]="14" />Add or remove methods</a>}</div>
          @if (rows().length) {
            <div class="table-wrap">
              <table class="data-table pt-table">
                <thead><tr><th scope="col">Payment method</th><th scope="col">Host pricing</th><th scope="col">Cashback</th><th scope="col">Routing</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  @for (r of rows(); track r.cap.id) {
                    <tr>
                      <td><strong>{{ r.cap.paymentMethodName }}</strong> <span [class]="availTone(r.cap.availabilityStatus)">{{ availLabel[r.cap.availabilityStatus] }}</span><span class="sub-line">{{ r.category }} · {{ r.cap.countryName }}</span></td>
                      <td class="pt-wrap">
                        @if (r.cost.current; as c) {
                          <span class="pt-cost">{{ head(c) }}</span><span class="sub-line">{{ techLabel(c.technique) }} · v{{ c.version }} · from {{ day(c.startDate) }}</span>
                        } @else if (r.cost.scheduled; as c) {
                          <span class="pt-cost">{{ head(c) }}</span><span class="sub-line">Starts {{ day(c.startDate) }}</span>
                        } @else {
                          <span class="status warning">Not set</span>
                        }
                        @if (r.cost.scheduled && r.cost.current; as _) {<span class="sub-line">Next: {{ head(r.cost.scheduled!) }} from {{ day(r.cost.scheduled!.startDate) }}</span>}
                        @if (r.cost.endsOn; as e) {<span class="sub-line warn-text">Ends: none from {{ day(e) }}</span>}
                        @if (r.cost.pending; as p) {<span class="sub-line warn-text">Waiting for FinOps: {{ p.enabled === false ? 'end pricing' : head(p) }} from {{ day(p.startDate) }}</span>}
                        @if (x.can.decidePricing && r.cost.pending) {<button type="button" class="btn sm primary pt-inline" (click)="decideFor.set({ ref: ref(r), target: { item: 'pricing', v: r.cost.pending! } })">Review</button>}
                        @if (x.can.editPricing) {
                          <span class="pt-links">
                            @if (r.cost.pending) {
                              <button type="button" class="link-button" (click)="withdraw(r.cost.pending!)" [disabled]="busy()">Withdraw</button>
                            } @else {
                              <button type="button" class="link-button" (click)="openCost(r)">{{ r.cost.current || r.cost.scheduled ? 'Change' : 'Set pricing' }}</button>
                              @if (r.cost.current && !r.cost.endsOn) {<button type="button" class="link-button" (click)="endFor.set({ ref: ref(r), v: r.cost.current! })">End pricing</button>}
                            }
                          </span>
                        }
                      </td>
                      <td class="pt-wrap">
                        @let cb = r.cost.cashback;
                        @if (cb.current; as c) {<span class="pt-cost">{{ cbText(c) }}</span><span class="sub-line">{{ cbType(c) }} · v{{ c.version }} · from {{ day(c.startDate) }}{{ c.endDate ? ' to ' + day(c.endDate) : '' }}</span>}
                        @else if (cb.scheduled; as c) {<span class="pt-cost">{{ cbText(c) }}</span><span class="sub-line">Starts {{ day(c.startDate) }}</span>}
                        @else {<span class="muted">None</span>}
                        @if (cb.pending; as p) {<span class="sub-line warn-text">Waiting for FinOps: {{ p.enabled ? cbText(p) : 'turn off' }} from {{ day(p.startDate) }}</span>}
                        @if (x.can.decidePricing && cb.pending) {<button type="button" class="btn sm primary pt-inline" (click)="decideFor.set({ ref: ref(r), target: { item: 'cashback', v: cb.pending! } })">Review</button>}
                        @if (x.can.editPricing) {
                          <span class="pt-links">
                            @if (cb.pending) {
                              <button type="button" class="link-button" (click)="withdrawCashback(cb.pending!)" [disabled]="busy()">Withdraw</button>
                            } @else {
                              <button type="button" class="link-button" (click)="cashbackFor.set({ ref: ref(r), editOf: cb.current ?? cb.scheduled, off: false })">{{ cb.current || cb.scheduled ? 'Change' : 'Set cashback' }}</button>
                              @if (cb.current; as c) {<button type="button" class="link-button" (click)="cashbackFor.set({ ref: ref(r), editOf: c, off: true })">Turn off</button>}
                            }
                          </span>
                        }
                      </td>
                      <td class="pt-wrap">{{ r.routing }}</td>
                      <td>
                        <div class="row-actions">
                          @if (x.can.manage) {
                            @if (r.cap.availabilityStatus === 'disabled') {
                              <button type="button" class="btn sm" (click)="setAvail(r.cap, 'available')" [disabled]="busy()">Switch on</button>
                            } @else {
                              <button type="button" class="btn sm ghost" (click)="setAvail(r.cap, 'disabled')" [disabled]="busy()">Switch off</button>
                            }
                          }
                        </div>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            <p class="pt-foot">Customer Support submits host pricing and cashback; FinOps approves every change, and what is in effect stays until then. Cashback is kept apart from host pricing. Switching a method off never changes the host's status.</p>
          } @else {
            <div class="empty-state"><h3>No payment methods yet</h3>@if (x.can.manage) {<a class="btn primary" [routerLink]="['/hosts', h.id, 'setup']" [queryParams]="{ section: 'methods' }">Add payment methods</a>}</div>
          }
        </section>

        <section class="panel-card">
          <div class="panel-head"><div><h2>Routing</h2><p>Where {{ h.name }} sits in each route. Changes here edit the same routes as the Routing page.</p></div><a class="btn sm" routerLink="/routing">Open Routing</a></div>
          <div class="panel-body pt-routes">
            @for (r of myRoutes(); track r.view.key) {
              <div class="pt-route">
                <span class="pt-pos" [class.warn]="r.warn" [class.none]="!r.view.route">{{ r.badge }}</span>
                <div class="pt-route-text"><strong>{{ r.view.countryName }} · {{ r.view.methodName }}</strong><span class="sub-line">{{ r.text }}</span></div>
                @if (routingManage()) {<button type="button" class="btn sm" (click)="routeSheet.set(r.view)">{{ r.view.route ? 'Edit route' : 'Set route' }}</button>}
              </div>
            } @empty {
              <p class="muted">No routes yet: add payment methods first.</p>
            }
            @for (o of myOverrides(); track o.id) {
              <div class="pt-route">
                <span class="pt-pos none"><app-icon name="route" [size]="16" /></span>
                <div class="pt-route-text"><strong>Merchant override · {{ o.merchantName }}</strong><span class="sub-line">{{ o.countryName }} · {{ o.methodName }} pinned to {{ h.name }} · {{ o.fallbackToRoute ? 'falls back to the default route' : 'no fallback' }}</span></div>
                <a class="btn sm" routerLink="/routing" [queryParams]="{ tab: 'overrides' }">Open overrides</a>
              </div>
            }
          </div>
        </section>

        <section class="panel-card">
          <div class="panel-head"><div><h2>Integration</h2><p>How Mobi's integration layer reaches {{ h.name }}.</p></div>@if (x.can.manage) {<a class="btn sm" [routerLink]="['/hosts', h.id, 'setup']" [queryParams]="{ section: 'integration' }"><app-icon name="edit" [size]="14" />Edit</a>}</div>
          <div class="panel-body">
            @if (x.integration; as i) {
              <dl class="kv">
                <div><dt>Adapter</dt><dd>{{ adapter(i.adapterType) || '—' }}</dd></div>
                <div><dt>Environment</dt><dd>{{ envLabel[i.environment] }}</dd></div>
                <div><dt>Authentication</dt><dd>{{ i.authenticationType ? authLabel[i.authenticationType] : '—' }}</dd></div>
                <div class="wide"><dt>API base URL</dt><dd class="mono truncate" [title]="i.apiBaseUrl">{{ i.apiBaseUrl || '—' }}</dd></div>
                <div><dt>Details</dt><dd>@if (i.missing.length) {<span class="status warning">Incomplete</span><span class="sub-line">Missing: {{ i.missing.join(', ') }}</span>} @else {<span class="status success">Complete</span>}</dd></div>
                <div><dt>Host portal login</dt><dd>{{ i.portalUsername || '—' }}</dd></div>
              </dl>
              <div class="pt-secrets">
                @if (i.authenticationType === 'api_key' || i.authenticationType === 'api_key_secret' || i.authenticationType === 'oauth2') {
                  <app-secret-field [detail]="x" kind="apiKey" [label]="i.authenticationType === 'oauth2' ? 'Client secret' : 'API key'" (changed)="onChanged($event, 'Credential saved. It will not be shown again.')" />
                }
                @if (i.authenticationType === 'api_key_secret') {<app-secret-field [detail]="x" kind="secretKey" label="Secret key" (changed)="onChanged($event, 'Credential saved. It will not be shown again.')" />}
                <app-secret-field [detail]="x" kind="portalPassword" label="Host portal password" (changed)="onChanged($event, 'Credential saved. It will not be shown again.')" />
              </div>
            } @else {
              <p class="muted">No integration details yet.</p>
            }
          </div>
        </section>

        <section class="panel-card">
          <div class="panel-head"><div><h2>Host details</h2><p>Who {{ h.name }} is and who to contact.</p></div>@if (x.can.manage) {<a class="btn sm" [routerLink]="['/hosts', h.id, 'setup']"><app-icon name="edit" [size]="14" />Edit</a>}</div>
          <div class="panel-body">
            <dl class="kv">
              <div><dt>Host code</dt><dd class="mono">{{ h.hostCode }}</dd></div>
              <div><dt>Host type</dt><dd>{{ typeLabel(h.hostType) }}</dd></div>
              <div><dt>Country of registration</dt><dd>{{ h.registrationCountry ? cname(h.registrationCountry) : '—' }}</dd></div>
              <div><dt>Operations email</dt><dd class="truncate" [title]="h.contactEmail">{{ h.contactEmail || '—' }}</dd></div>
              <div><dt>Operations phone</dt><dd>{{ h.contactPhone || '—' }}</dd></div>
              <div><dt>Escalation contact</dt><dd>{{ h.escalationContact || '—' }}</dd></div>
              <div><dt>Internal owner</dt><dd>{{ h.ownerTeam || '—' }}</dd></div>
              <div><dt>Created</dt><dd>{{ when(h.createdAt) }} · {{ h.createdBy }}</dd></div>
              @if (h.description) {<div class="wide"><dt>Description</dt><dd>{{ h.description }}</dd></div>}
            </dl>
          </div>
        </section>
      </div>

      <aside class="col-side">
        <section class="panel-card">
          <div class="panel-head"><div><h2>Setup checklist</h2><p>{{ h.status === 'active' || h.status === 'maintenance' ? 'Everything a live host needs.' : 'All of these before it can be enabled.' }}</p></div></div>
          <div class="panel-body">
            <ul class="pt-check">
              @for (c of h.checklist; track c.id) {<li [class.done]="c.done"><app-icon [name]="c.done ? 'check-circle' : 'alert-circle'" [size]="16" /><span>{{ c.label }}</span></li>}
            </ul>
          </div>
        </section>
        <section class="profile-history">
          <div class="panel-head"><div><h2>History</h2><p>Every change, latest first</p></div></div>
          <ol class="timeline">
            @for (a of x.activity.slice(0, historyCount()); track a.id) {
              <li><span class="t-action">{{ a.action }}</span><span class="t-comment">{{ a.details }}</span><span class="t-meta">{{ when(a.timestamp) }} · {{ a.performedBy }}</span></li>
            } @empty {<li class="t-empty">Nothing yet.</li>}
          </ol>
          @if (x.activity.length > historyCount()) {<button type="button" class="btn sm ghost" (click)="historyCount.set(historyCount() + 20)">Show more</button>}
        </section>
      </aside>
    </div>

    @if (act(); as a) {<app-host-action-sheet [detail]="x" [action]="a" (done)="onChanged($event.detail, $event.message)" (closed)="act.set(null)" />}
    @if (costFor(); as c) {
      <app-side-sheet size="editor" label="Host pricing editor" (dismiss)="ed.requestClose()">
        <app-pricing-editor #ed [view]="c.view" [preset]="c.preset" variant="cost" [costSubmit]="c.submit" (saved)="onCostSaved()" (closed)="costFor.set(null)" />
      </app-side-sheet>
    }
    @if (decideFor(); as df) {<app-host-decision-sheet [ref]="df.ref" [target]="df.target" (done)="onPricingDone($event); decideFor.set(null)" (closed)="decideFor.set(null)" />}
    @if (cashbackFor(); as cf) {<app-cashback-sheet [ref]="cf.ref" [editOf]="cf.editOf" [turnOff]="cf.off" [today]="x.today" (done)="onPricingDone($event); cashbackFor.set(null)" (closed)="cashbackFor.set(null)" />}
    @if (endFor(); as ef) {<app-end-pricing-sheet [ref]="ef.ref" [version]="ef.v" [today]="x.today" (done)="onPricingDone($event); endFor.set(null)" (closed)="endFor.set(null)" />}
    @if (routeSheet(); as r) {<app-route-sheet [view]="r" (done)="onRouteSaved()" (closed)="routeSheet.set(null)" />}
  } @else {
    <div class="skeleton-rows" aria-busy="true" aria-label="Loading host"><span></span><span></span><span></span><span></span></div>
  }
</main>
  `,
})
export class PartnerPage {
  private readonly api = inject(HostApi);
  private readonly routingApi = inject(RoutingApi);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  readonly id = input.required<string>();

  protected readonly statusLabel = HOST_STATUS_LABEL;
  protected readonly availLabel = AVAILABILITY_LABEL;
  protected readonly envLabel = HOST_ENVIRONMENT_LABEL;
  protected readonly authLabel = AUTH_METHOD_LABEL;
  protected readonly tone = statusTone;
  protected readonly availTone = availabilityTone;
  protected readonly typeLabel = hostTypeLabel;
  protected readonly adapter = adapterLabel;
  protected readonly cname = countryName;
  protected readonly when = fmtWhen;
  protected readonly day = fmtDay;
  protected readonly techLabel = techniqueLabel;
  protected readonly summary = (v: PricingVersion) => pricingSummary(v);

  protected readonly d = signal<HostDetailResponse | null>(null);
  protected readonly routing = signal<RoutingResponse | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly notFound = signal(false);
  protected readonly toast = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly act = signal<HostAction | null>(null);
  protected readonly costFor = signal<{ view: ProductPricingView; preset: PricingPreset; submit: (draft: PricingDraft, editOf: string | null, extra: { tierBasis: TierBasis | null }) => Promise<PricingVersion> } | null>(null);
  protected readonly decideFor = signal<{ ref: HostMethodRef; target: HostDecisionTarget } | null>(null);
  protected readonly cashbackFor = signal<{ ref: HostMethodRef; editOf: HostCashback | null; off: boolean } | null>(null);
  protected readonly endFor = signal<{ ref: HostMethodRef; v: CostVersion } | null>(null);
  protected readonly cbText = (c: HostCashback) => cashbackSummary(c);
  protected readonly cbType = (c: HostCashback) => (c.type === 'conditional' ? 'Conditional' : 'Unconditional');
  protected readonly routeSheet = signal<RouteView | null>(null);
  protected readonly historyCount = signal(12);

  protected readonly savedNote = computed(() => {
    const s = this.params().get('saved');
    return s === 'setup' ? 'Setup finished. Next: set host pricing for each payment method (FinOps approves it), then enable the host.' : s === 'edit' ? 'Changes saved.' : null;
  });
  protected readonly pendingCount = computed(() => (this.d()?.methodCosts ?? []).reduce((n, c) => n + (c.pending ? 1 : 0) + (c.cashback.pending ? 1 : 0), 0));
  protected readonly routingManage = computed(() => !!this.routing()?.can.manage);

  private readonly myRouteViews = computed(() => {
    const x = this.d();
    const r = this.routing();
    if (!x || !r) return [];
    return r.routes.filter((v) => x.capabilities.some((c) => c.countryCode === v.country && c.paymentMethodCode === v.methodCode));
  });
  protected readonly myRoutes = computed(() => {
    const id = this.d()?.host.id;
    return this.myRouteViews().map((view) => {
      const rt = view.route;
      const i = rt ? rt.hosts.findIndex((h) => h.hostId === id) : -1;
      const opt = view.options.find((o) => o.hostId === id);
      const others = (rt?.hosts ?? []).map((h) => view.options.find((o) => o.hostId === h.hostId)?.name ?? 'Removed host');
      let badge = '—';
      let text = 'No route yet for this method.';
      let warn = false;
      if (rt && i >= 0) {
        if (rt.mode === 'priority') {
          badge = `#${i + 1}`;
          text = `Priority: ${others.join(' → ')} · fallback ${rt.fallback ? 'on' : 'off'}${i > 0 ? ` · takes payments only if ${others.slice(0, i).join(', ')} can't` : ''}`;
        } else if (rt.mode === 'split') {
          badge = `${rt.hosts[i].share}%`;
          const eff = view.effective.find((e) => e.hostId === id)?.share;
          text = `Split: ${rt.hosts.map((h, j) => `${others[j]} ${h.share} %`).join(' / ')}${eff !== undefined && eff !== rt.hosts[i].share ? ` · ${eff} % right now` : ''}`;
          warn = eff !== undefined && eff !== rt.hosts[i].share;
        } else {
          const rank = view.effective.findIndex((e) => e.hostId === id);
          badge = rank === 0 ? '★' : rank > 0 ? `#${rank + 1}` : '–';
          text = `Smart (simulated performance): ${rank === 0 ? 'ranked first now' : rank > 0 ? `ranked #${rank + 1} now` : 'not ranked now'}`;
        }
        if (opt && !opt.eligible) {
          warn = true;
          text += ` · skipped: ${opt.reason}`;
        }
      } else if (rt) {
        text = `Not in this route (${others.join(', ')}).`;
      }
      return { view, badge, text, warn };
    });
  });
  protected readonly myOverrides = computed<OverrideView[]>(() => (this.routing()?.overrides ?? []).filter((o) => o.hostId === this.d()?.host.id));

  protected readonly rows = computed<Row[]>(() => {
    const x = this.d();
    if (!x) return [];
    const routes = this.myRoutes();
    return x.capabilities.map((cap) => {
      const cost = x.methodCosts.find((c) => c.country === cap.countryCode && c.methodCode === cap.paymentMethodCode) ?? { country: cap.countryCode, methodCode: cap.paymentMethodCode, current: null, scheduled: null, pending: null, endsOn: null, cashback: { current: null, scheduled: null, pending: null } };
      const r = routes.find((y) => y.view.country === cap.countryCode && y.view.methodCode === cap.paymentMethodCode);
      return {
        cap,
        cost,
        category: methodCategory(cap.countryCode, cap.paymentMethodCode),
        routing: !r ? '—' : !r.view.route ? 'No route yet' : r.badge === '—' ? 'Not in route' : r.view.route.mode === 'priority' ? `Priority ${r.badge} of ${r.view.route.hosts.length}` : r.view.route.mode === 'split' ? `Split ${r.badge}` : `Smart ${r.badge}`,
      };
    });
  });

  constructor() {
    effect(() => {
      const id = this.id();
      untracked(() => void this.load(id));
    });
  }

  protected async load(id = this.id()) {
    this.error.set(null);
    try {
      const [x, r] = await Promise.all([this.api.detail(id), this.routingApi.overview().catch(() => null)]);
      this.d.set(x);
      this.routing.set(r);
      if (this.params().get('tab') === 'pricing') queueMicrotask(() => document.getElementById('pricing')?.scrollIntoView({ block: 'start' }));
    } catch (e) {
      const err = toHostError(e);
      this.notFound.set(err.code === 'NOT_FOUND');
      this.error.set(err.message ?? 'Please try again in a moment.');
    }
  }

  protected head(v: PricingVersion) {
    return pricingHeadline(v).value;
  }

  protected onChanged(x: HostDetailResponse, message: string) {
    this.act.set(null);
    this.d.set(x);
    this.flash(message);
    void this.routingApi.overview().then((r) => this.routing.set(r)).catch(() => undefined);
  }

  protected async setAvail(cap: HostCapabilityView, to: AvailabilityStatus) {
    const x = this.d();
    if (!x || this.busy()) return;
    this.busy.set(true);
    try {
      this.onChanged(await this.api.setAvailability(x.host.id, cap.id, to), to === 'disabled' ? `${cap.paymentMethodName} switched off; the host is unchanged` : `${cap.paymentMethodName} switched on`);
    } catch (e) {
      this.flash(toHostError(e).message ?? "We couldn't change the payment method.");
    } finally {
      this.busy.set(false);
    }
  }

  /** Opens the merchant pricing editor in cost mode, scoped to this host and the method's country. */
  protected openCost(r: Row) {
    const x = this.d()!;
    const country = r.cap.countryCode;
    const cfg = ONBOARDING_COUNTRIES[country];
    const codes = x.capabilities.filter((c) => c.countryCode === country);
    const methods = countryProducts(cfg).filter((m) => codes.some((c) => c.paymentMethodCode === m.code));
    const versions = x.costVersions.filter((v) => v.country === country);
    const editOf = r.cost.current ?? r.cost.scheduled;
    const view: ProductPricingView = {
      applicationId: `${x.host.id}:${country}`, merchantId: x.host.id, merchantName: x.host.name, mid: null, country, countryName: cfg.name, currency: cfg.currency,
      status: 'operational', mode: 'change', suspended: false, notice: '', inferred: false, methods,
      config: { applicationId: `${x.host.id}:${country}`, products: methods.map((m) => ({ methodCode: m.code, flow: m.flow, enabled: true })), settlement: {}, revision: 0, savedAt: null, savedBy: null },
      versions, charges: [], subMerchants: [], gaps: [], gapCount: 0, can: { editProducts: false, editPricing: true, decidePricing: false, deactivate: false }, productsMessage: null, pricingMessage: null,
      usdRate: usdRateFor(cfg.currency, x.today)?.rate ?? 1, usdRateInfo: usdRateFor(cfg.currency, x.today), today: x.today, now: Date.now(),
    };
    this.costFor.set({
      view,
      preset: { flow: r.cap.paymentFlow, methodCode: r.cap.paymentMethodCode, editOf: editOf?.id ?? null },
      submit: (draft, edit, extra) => this.api.setCost(x.host.id, country, draft, edit, extra),
    });
  }

  protected async onCostSaved() {
    const x = await this.api.detail(this.id());
    this.d.set(x);
  }

  protected async withdraw(v: CostVersion) {
    if (!confirm(`Withdraw host pricing v${v.version}? The cost in effect stays as it is.`)) return;
    this.busy.set(true);
    try {
      await this.api.cancelCost(this.id(), v.id);
      this.d.set(await this.api.detail(this.id()));
      this.flash(`Host pricing v${v.version} withdrawn`);
    } catch (e) {
      this.flash(toHostError(e).message ?? "We couldn't withdraw it.");
    } finally {
      this.busy.set(false);
    }
  }

  protected ref(r: Row): HostMethodRef {
    const x = this.d()!;
    return { hostId: x.host.id, hostName: x.host.name, country: r.cap.countryCode, countryName: r.cap.countryName, currency: ONBOARDING_COUNTRIES[r.cap.countryCode]?.currency ?? '', flow: r.cap.paymentFlow, methodCode: r.cap.paymentMethodCode, methodName: r.cap.paymentMethodName, cost: r.cost };
  }

  protected async onPricingDone(message: string) {
    this.d.set(await this.api.detail(this.id()));
    this.flash(message);
  }

  protected async withdrawCashback(c: HostCashback) {
    if (!confirm(`Withdraw cashback v${c.version}? The cashback in effect stays as it is.`)) return;
    this.busy.set(true);
    try {
      await this.api.cancelCashback(this.id(), c.id);
      this.d.set(await this.api.detail(this.id()));
      this.flash(`Cashback v${c.version} withdrawn`);
    } catch (e) {
      this.flash(toHostError(e).message ?? "We couldn't withdraw it.");
    } finally {
      this.busy.set(false);
    }
  }

  protected async onRouteSaved() {
    this.routeSheet.set(null);
    this.flash('Route saved');
    this.routing.set(await this.routingApi.overview());
  }

  private flash(text: string) {
    this.toast.set(text);
    setTimeout(() => this.toast.set(null), 4000);
  }
}
