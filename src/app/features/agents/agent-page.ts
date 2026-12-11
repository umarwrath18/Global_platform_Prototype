import { ChangeDetectionStrategy, Component, computed, inject, OnInit, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AgentApi, toAgentError } from '../../core/agents/agent-api.service';
import { AGENT_METHOD_LABEL, agentFeeSummary, AgentDetailResponse, AgentFeeRequest, AgentFeeVersion, AgentFlow, AgentMerchantRow } from '../../core/agents/agent-fees';
import { fmtDay } from '../../core/merchants/products';
import { ONBOARDING_COUNTRIES } from '../../core/merchants/onboarding-config';
import { Icon } from '../../shared/icon';
import { fmtWhen } from '../hosts/host-ui';
import { AgentConfigureSheet, AgentDecisionSheet, FLOW_LABEL } from './agent-sheets';

const REQ_STATUS: Record<AgentFeeRequest['status'], { label: string; tone: string }> = {
  pending: { label: 'Waiting for FinOps', tone: 'warning' },
  approved: { label: 'Approved', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'danger' },
  withdrawn: { label: 'Withdrawn', tone: '' },
};

/**
 * One agent: the merchants it brought to Mobi (sample assignment), each merchant account's agent fee
 * per payment method, and its requests. Customer Support configures; FinOps reviews pending requests.
 */
@Component({
  selector: 'app-agent-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, AgentConfigureSheet, AgentDecisionSheet],
  styleUrls: ['../hosts/hosts.scss', '../partners/partners.scss', './agents.scss'],
  template: `
<main class="page host-page">
  <a routerLink="/agent-fees" class="back-link"><app-icon name="arrow-left" [size]="14" />Agent Fees</a>
  @if (error(); as e) {
    <div class="empty-state" role="alert"><div class="icon-tile"><app-icon name="alert-circle" /></div><h3>We couldn't load this agent</h3><p>{{ e }}</p><button type="button" class="btn" (click)="load()">Try again</button></div>
  } @else if (!data()) {
    <div class="skeleton-rows" aria-busy="true" aria-label="Loading agent"><span></span><span></span><span></span></div>
  } @else {
    @let d = data()!;
    <div class="host-head">
      <div>
        <h1>{{ d.agent.name }} <span class="sample-tag" title="Sample agent and merchant assignment; agent onboarding is not part of this prototype.">Sample data</span></h1>
        <p>{{ d.agent.id }} · {{ cname(d.agent.country) }} · {{ d.agent.contact }}</p>
      </div>
    </div>
    @if (toast(); as t) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}
    @if (missingTotal()) {<div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div><strong>Agent fees are missing for {{ missingTotal() }} payment method{{ missingTotal() === 1 ? '' : 's' }}.</strong> Transactions on those methods earn no agent fee until one is approved.</div></div>}

    @if (pending().length) {
      <section class="panel-card">
        <h2 class="card-title">Waiting for FinOps</h2>
        <div class="table-wrap"><table class="data-table host-table">
          <thead><tr><th scope="col">Request</th><th scope="col">Merchant account</th><th scope="col">Methods</th><th scope="col">Effective</th><th scope="col">Submitted</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
          <tbody>
            @for (r of pending(); track r.id) {
              <tr [class.hit]="r.id === focus()">
                <td class="mono">{{ r.id }}<span class="sub-line">{{ flowLabel[r.flow] }}</span></td>
                <td>{{ r.merchantName }}<span class="sub-line">{{ r.countryName }} · {{ r.currency }}</span></td>
                <td class="wrap">@for (it of r.items; track it.version.id) {<span class="sub-line">{{ it.methodName }}: {{ sum(it.version) }}</span>}</td>
                <td>{{ day(r.startDate) }}{{ r.endDate ? ' – ' + day(r.endDate) : ' onwards' }}</td>
                <td>{{ r.createdBy }}<span class="sub-line">{{ when(r.createdAt) }}</span></td>
                <td><div class="row-actions">
                  @if (d.can.decide) {<button type="button" class="btn sm primary" (click)="reviewing.set(r)">Review</button>}
                  @if (d.can.edit) {<button type="button" class="btn sm" (click)="withdraw(r)" [disabled]="busy()">Withdraw</button>}
                </div></td>
              </tr>
            }
          </tbody>
        </table></div>
      </section>
    }

    @if (!d.merchants.length) {
      <section class="panel-card"><div class="empty-state"><h3>No merchants are assigned to this agent.</h3><p>Merchant assignment is sample data in this prototype; there is nothing to configure yet.</p></div></section>
    }
    @for (m of d.merchants; track m.applicationId) {
      <section class="panel-card ag-account">
        <div class="ag-account-head">
          <div><h3>{{ m.merchantName }} · {{ m.countryName }}</h3><span class="sub-line">{{ m.gmid }} · MID {{ m.mid }} · {{ m.currency }} · {{ m.subMerchants }} sub-merchant{{ m.subMerchants === 1 ? '' : 's' }} (agent fees apply to all)</span></div>
          @if (d.can.edit) {<div class="row-actions">@for (f of flowsOf(m); track f) {<button type="button" class="btn sm" (click)="configure(m, f)">Configure {{ flowLabel[f] }}</button>}</div>}
        </div>
        <div class="table-wrap"><table class="data-table host-table">
          <thead><tr><th scope="col">Payment method</th><th scope="col">Pricing method</th><th scope="col">Agent fee in effect</th><th scope="col">Scheduled</th><th scope="col">Waiting for FinOps</th></tr></thead>
          <tbody>
            @for (x of m.methods; track x.flow + x.methodCode) {
              <tr>
                <td>{{ x.methodName }}<span class="sub-line">{{ flowLabel[x.flow] }}</span></td>
                <td>{{ x.current ? methodLabel[x.current.method] : x.scheduled ? methodLabel[x.scheduled.method] : '—' }}</td>
                <td class="wrap">@if (x.current; as c) {<span>{{ sum(c, m.currency) }}</span><span class="sub-line">v{{ c.version }} · from {{ day(c.startDate) }}{{ c.endDate ? ' to ' + day(c.endDate) : '' }}</span>} @else if (!x.scheduled && !x.pending) {<span class="status warning">Missing</span>} @else {<span class="muted">None yet</span>}</td>
                <td class="wrap">@if (x.scheduled; as s) {<span>{{ sum(s, m.currency) }}</span><span class="sub-line">v{{ s.version }} · from {{ day(s.startDate) }}</span>} @else {<span class="muted">—</span>}</td>
                <td class="wrap">@if (x.pending; as p) {<span class="warn-text">{{ sum(p, m.currency) }}</span><span class="sub-line">from {{ day(p.startDate) }}</span>} @else {<span class="muted">—</span>}</td>
              </tr>
            }
          </tbody>
        </table></div>
      </section>
    }

    @if (decided().length) {
      <section class="panel-card">
        <h2 class="card-title">Decided requests</h2>
        <div class="table-wrap"><table class="data-table host-table">
          <thead><tr><th scope="col">Request</th><th scope="col">Merchant account</th><th scope="col">Methods</th><th scope="col">Status</th><th scope="col">Decided</th><th scope="col">Comment</th></tr></thead>
          <tbody>
            @for (r of decided(); track r.id) {
              <tr [class.hit]="r.id === focus()">
                <td class="mono">{{ r.id }}<span class="sub-line">{{ flowLabel[r.flow] }} · from {{ day(r.startDate) }}</span></td>
                <td>{{ r.merchantName }}<span class="sub-line">{{ r.countryName }}</span></td>
                <td class="wrap">{{ names(r) }}</td>
                <td><span class="status {{ reqStatus[r.status].tone }}">{{ reqStatus[r.status].label }}</span></td>
                <td>{{ r.decidedBy ?? '—' }}@if (r.decidedAt) {<span class="sub-line">{{ when(r.decidedAt) }}</span>}</td>
                <td class="wrap">{{ r.reason || '—' }}</td>
              </tr>
            }
          </tbody>
        </table></div>
      </section>
    }

    @if (configuring(); as c) {<app-agent-configure-sheet [agentId]="d.agent.id" [agentName]="d.agent.name" [account]="c.account" [initialFlow]="c.flow" [today]="d.today" (done)="onDone($event)" (closed)="configuring.set(null)" />}
    @if (reviewing(); as r) {<app-agent-decision-sheet [request]="r" [today]="d.today" (done)="onDone($event)" (closed)="reviewing.set(null)" />}
  }
</main>
  `,
})
export class AgentPage implements OnInit {
  private readonly api = inject(AgentApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly params = toSignal(this.route.paramMap, { initialValue: this.route.snapshot.paramMap });

  protected readonly flowLabel = FLOW_LABEL;
  protected readonly methodLabel = AGENT_METHOD_LABEL;
  protected readonly reqStatus = REQ_STATUS;
  protected readonly day = fmtDay;
  protected readonly when = fmtWhen;
  protected readonly cname = (c: string) => ONBOARDING_COUNTRIES[c]?.name ?? c;

  protected readonly data = signal<AgentDetailResponse | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly configuring = signal<{ account: AgentMerchantRow; flow: AgentFlow } | null>(null);
  protected readonly reviewing = signal<AgentFeeRequest | null>(null);
  protected readonly focus = signal<string | null>(this.route.snapshot.queryParamMap.get('request'));

  protected readonly pending = computed(() => (this.data()?.requests ?? []).filter((r) => r.status === 'pending'));
  protected readonly decided = computed(() => (this.data()?.requests ?? []).filter((r) => r.status !== 'pending').sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0)).slice(0, 20));
  protected readonly missingTotal = computed(() => (this.data()?.merchants ?? []).reduce((n, m) => n + m.missing.length, 0));

  ngOnInit() {
    void this.load(true);
  }

  protected async load(first = false) {
    this.error.set(null);
    try {
      const d = await this.api.agent(this.params().get('id') ?? '');
      this.data.set(d);
      // From the Approvals inbox: open the request FinOps came to review.
      const want = first ? this.focus() : null;
      const r = want ? d.requests.find((x) => x.id === want && x.status === 'pending') : null;
      if (r && d.can.decide) this.reviewing.set(r);
    } catch (e) {
      const err = toAgentError(e);
      this.error.set(err.code === 'NOT_FOUND' ? 'This agent doesn’t exist.' : (err.message ?? 'Please try again in a moment.'));
    }
  }

  protected sum(v: AgentFeeVersion, currency = v.currency) {
    return agentFeeSummary(v, currency);
  }

  protected names(r: AgentFeeRequest) {
    return r.items.map((i) => i.methodName).join(', ');
  }

  protected flowsOf(m: AgentMerchantRow): AgentFlow[] {
    return (['payin', 'payout'] as AgentFlow[]).filter((f) => m.methods.some((x) => x.flow === f));
  }

  protected configure(account: AgentMerchantRow, flow: AgentFlow) {
    this.configuring.set({ account, flow });
  }

  protected async withdraw(r: AgentFeeRequest) {
    if (!confirm(`Withdraw ${r.id}? FinOps will no longer see it.`)) return;
    this.busy.set(true);
    try {
      await this.api.cancel(r.id);
      await this.onDone(`${r.id} withdrawn`);
    } catch (e) {
      this.toast.set(null);
      this.error.set(toAgentError(e).message ?? 'We couldn’t withdraw it.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async onDone(message: string) {
    this.configuring.set(null);
    this.reviewing.set(null);
    this.toast.set(message);
    setTimeout(() => this.toast.set(null), 5000);
    await this.load();
    void this.router.navigate([], { queryParams: { request: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }
}
