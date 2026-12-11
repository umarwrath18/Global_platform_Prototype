import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AgentApi, toAgentError } from '../../core/agents/agent-api.service';
import {
  AGENT_AUDIT_ACTION_LABEL,
  AGENT_METHOD_LABEL,
  AgentAuditAction,
  AgentAuditEvent,
  agentFeeSummary,
  AgentFeeRequest,
  AgentHistoryRow,
  AgentListResponse,
  AgentReport,
} from '../../core/agents/agent-fees';
import { ONBOARDING_COUNTRIES } from '../../core/merchants/onboarding-config';
import { addDays, fmtDay, money } from '../../core/merchants/products';
import { DateField } from '../../shared/date-field';
import { Icon } from '../../shared/icon';
import { Pager } from '../../shared/pager';
import { fmtWhen } from '../hosts/host-ui';
import { AgentDecisionSheet, FLOW_LABEL } from './agent-sheets';

type View = 'agents' | 'requests' | 'history' | 'audit' | 'report';

/** CSV cell: quoted when needed; a leading = + - @ is neutralised so spreadsheets don't run it. */
function cell(s: string | number | null | undefined) {
  const t = String(s ?? '');
  return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t;
}
function download(name: string, head: string[], rows: (string | number | null | undefined)[][]) {
  const blob = new Blob([[head.map(cell).join(','), ...rows.map((r) => r.map(cell).join(','))].join('\n')], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Agent Fees (Pricing Engine v1.0, Epic 3): the commission agents earn on the transactions of the
 * merchants they brought to Mobi. Customer Support configures on each agent's page; FinOps approves.
 * History, the append-only audit log and the Merchant-wise Agent Fees Settlement Report live here.
 */
@Component({
  selector: 'app-agent-fees-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, Pager, DateField, AgentDecisionSheet],
  styleUrls: ['../hosts/hosts.scss', '../partners/partners.scss', './agents.scss'],
  template: `
<main class="page host-page">
  <div class="host-head">
    <div>
      <h1>Agent Fees <span class="sample-tag" title="Sample agents and simulated fees from sample transactions; no agent payouts are made.">Sample data</span></h1>
      <p>What agents earn on transactions of the merchants they brought to Mobi. Customer Support submits agent fees; FinOps approves. Agent fees are internal and never shown to merchants.</p>
    </div>
  </div>
  <nav class="seg-tabs" aria-label="Agent Fees views">
    @for (t of views; track t[0]) {<a [routerLink]="[]" [queryParams]="{ view: t[0] === 'agents' ? null : t[0] }" [class.on]="view() === t[0]" [attr.aria-current]="view() === t[0] ? 'page' : null">{{ t[1] }}@if (t[0] === 'requests' && list()?.pending) { ({{ list()!.pending }})}</a>}
  </nav>

  @if (error(); as e) {
    <div class="empty-state" role="alert"><div class="icon-tile"><app-icon name="alert-circle" /></div><h3>We couldn't load Agent Fees</h3><p>{{ e }}</p><button type="button" class="btn" (click)="load()">Try again</button></div>
  } @else if (!list()) {
    <div class="skeleton-rows" aria-busy="true" aria-label="Loading agent fees"><span></span><span></span><span></span></div>
  } @else {
    @if (toast(); as t) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}
    <section class="panel-card">
      @switch (view()) {
        @case ('agents') {
          <div class="table-wrap"><table class="data-table host-table">
            <thead><tr><th scope="col">Agent</th><th scope="col">Merchants</th><th scope="col">Payment methods with an agent fee</th><th scope="col">Waiting for FinOps</th></tr></thead>
            <tbody>
              @for (a of list()!.agents; track a.id) {
                <tr>
                  <td><a [routerLink]="['/agent-fees', a.id]">{{ a.name }}</a><span class="sub-line">{{ a.id }} · {{ cname(a.country) }}</span></td>
                  <td>{{ a.merchants }} merchant{{ a.merchants === 1 ? '' : 's' }}<span class="sub-line">{{ a.accounts }} account{{ a.accounts === 1 ? '' : 's' }} (country)</span></td>
                  <td>@if (!a.methods) {<span class="muted">No merchants</span>} @else {<span>{{ a.configured }} of {{ a.methods }}</span>@if (a.configured < a.methods) { <span class="status warning">{{ a.methods - a.configured }} missing</span>}}</td>
                  <td>@if (a.pending) {<span class="status warning">{{ a.pending }}</span>} @else {<span class="muted">—</span>}</td>
                </tr>
              }
            </tbody>
          </table></div>
        }
        @case ('requests') {
          <form class="host-filters" (submit)="$event.preventDefault()">
            <label class="fld">Status<select class="f-input" (change)="set('status', v($event))"><option value="">Waiting for FinOps</option><option value="all" [selected]="q().status === 'all'">All requests</option></select></label>
          </form>
          @if (!requests().length) {
            <div class="empty-state"><h3>{{ q().status === 'all' ? 'No requests yet.' : 'Nothing is waiting for FinOps.' }}</h3></div>
          } @else {
            <div class="table-wrap"><table class="data-table host-table">
              <thead><tr><th scope="col">Request</th><th scope="col">Agent</th><th scope="col">Merchant account</th><th scope="col">Methods</th><th scope="col">Effective</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
              <tbody>
                @for (r of requests(); track r.id) {
                  <tr>
                    <td class="mono">{{ r.id }}<span class="sub-line">{{ r.createdBy }} · {{ when(r.createdAt) }}</span></td>
                    <td><a [routerLink]="['/agent-fees', r.agentId]">{{ r.agentName }}</a></td>
                    <td>{{ r.merchantName }}<span class="sub-line">{{ r.countryName }} · {{ flowLabel[r.flow] }}</span></td>
                    <td class="wrap">@for (it of r.items; track it.version.id) {<span class="sub-line">{{ it.methodName }}: {{ sum(it.version, r.currency) }}</span>}</td>
                    <td>{{ day(r.startDate) }}{{ r.endDate ? ' – ' + day(r.endDate) : ' onwards' }}</td>
                    <td>{{ statusLabel[r.status] }}@if (r.reason) {<span class="sub-line">{{ r.reason }}</span>}</td>
                    <td>@if (r.status === 'pending' && list()!.can.decide) {<button type="button" class="btn sm primary" (click)="reviewing.set(r)">Review</button>}</td>
                  </tr>
                }
              </tbody>
            </table></div>
          }
        }
        @case ('history') {
          <p class="pt-foot">Approved agent fees that took effect, newest first per method. Read only; pending, rejected and withdrawn requests are in the Audit log.</p>
          @if (!history().length) {<div class="empty-state"><h3>No agent fee has taken effect yet.</h3></div>} @else {
            <div class="table-wrap"><table class="data-table host-table">
              <thead><tr><th scope="col">Agent</th><th scope="col">Merchant · Country</th><th scope="col">Payment method</th><th scope="col">Version</th><th scope="col">Agent fee</th><th scope="col">Effective</th><th scope="col">Approved</th></tr></thead>
              <tbody>
                @for (h of historyPage(); track h.id) {
                  <tr [class.hit]="h.current">
                    <td><a [routerLink]="['/agent-fees', h.agentId]">{{ h.agentName }}</a></td>
                    <td>{{ h.merchantName }}<span class="sub-line">{{ h.countryName }}</span></td>
                    <td>{{ h.methodName }}<span class="sub-line">{{ flowLabel[h.flow] }}</span></td>
                    <td>v{{ h.version }}@if (h.current) { <span class="status success">In effect</span>}</td>
                    <td class="wrap">{{ h.summary }}<span class="sub-line">{{ methodLabel[h.method] }}</span></td>
                    <td>{{ day(h.startDate) }} – {{ h.endDate ? day(h.endDate) : 'present' }}</td>
                    <td>{{ h.approvedBy ?? '—' }}@if (h.approvedAt) {<span class="sub-line">{{ when(h.approvedAt) }}</span>}</td>
                  </tr>
                }
              </tbody>
            </table></div>
            <app-pager [total]="history().length" [(page)]="page" [(pageSize)]="pageSize" />
          }
        }
        @case ('audit') {
          <form class="host-filters" (submit)="$event.preventDefault()">
            <label class="fld">Action<select class="f-input" (change)="set('action', v($event))"><option value="">All actions</option>@for (a of actions; track a[0]) {<option [value]="a[0]" [selected]="a[0] === q().action">{{ a[1] }}</option>}</select></label>
            @if (auditRows().length) {<button type="button" class="btn" (click)="exportAudit()"><app-icon name="download" [size]="14" />Export CSV</button>}
          </form>
          <p class="pt-foot">Every submission and decision, newest first, with the previous and new values. Entries are never edited or deleted.</p>
          @if (!auditRows().length) {<div class="empty-state"><h3>No audit entries match.</h3></div>} @else {
            <div class="table-wrap"><table class="data-table host-table">
              <thead><tr><th scope="col">Date and time</th><th scope="col">User</th><th scope="col">Action</th><th scope="col">Agent · Merchant</th><th scope="col">Previous</th><th scope="col">New</th><th scope="col">Comment</th></tr></thead>
              <tbody>
                @for (a of auditPage(); track a.id) {
                  <tr>
                    <td class="mono">{{ when(a.at) }}</td>
                    <td>{{ a.user }}<span class="sub-line">{{ a.role }}</span></td>
                    <td><strong>{{ actionLabel[a.action] }}</strong><span class="sub-line">{{ a.requestId }} · v{{ a.version }}</span></td>
                    <td><a [routerLink]="['/agent-fees', a.agentId]">{{ a.agentName }}</a><span class="sub-line">{{ a.merchantName }} · {{ cname(a.country) }} · {{ a.methodName }} · {{ flowLabel[a.flow] }}</span></td>
                    <td class="wrap">{{ a.previous }}</td>
                    <td class="wrap">{{ a.next }}</td>
                    <td class="wrap">{{ a.reason || '—' }}</td>
                  </tr>
                }
              </tbody>
            </table></div>
            <app-pager [total]="auditRows().length" [(page)]="page" [(pageSize)]="pageSize" />
          }
        }
        @case ('report') {
          <form class="host-filters" role="search" aria-label="Filter the settlement report" (submit)="$event.preventDefault()">
            <label class="fld">Agent<select class="f-input" (change)="set('agent', v($event))"><option value="">All agents</option>@for (a of list()!.agents; track a.id) {<option [value]="a.id" [selected]="a.id === q().agent">{{ a.name }}</option>}</select></label>
            <label class="fld">Country<select class="f-input" (change)="set('country', v($event))"><option value="">All countries</option>@for (c of countries; track c.code) {<option [value]="c.code" [selected]="c.code === q().country">{{ c.name }}</option>}</select></label>
            <label class="fld">Flow<select class="f-input" (change)="set('flow', v($event))"><option value="">Pay-in and payout</option><option value="payin" [selected]="q().flow === 'payin'">Pay-in</option><option value="payout" [selected]="q().flow === 'payout'">Payout</option></select></label>
            <div class="fld"><label for="rp-from">From</label><app-date-field inputId="rp-from" [max]="q().to" [value]="q().from" (changed)="set('from', $event)" /></div>
            <div class="fld"><label for="rp-to">To</label><app-date-field inputId="rp-to" [min]="q().from" [max]="today()" [value]="q().to" (changed)="set('to', $event)" /></div>
            <label class="fld ag-check"><input type="checkbox" [checked]="q().feeOnly" (change)="set('feeOnly', $any($event.target).checked ? '1' : '')" />With an agent fee only</label>
            @if (report()?.rows?.length) {<button type="button" class="btn" (click)="exportReport()"><app-icon name="download" [size]="14" />Export CSV</button>}
          </form>
          <p class="pt-foot">Merchant-wise Agent Fees Settlement Report: successful pay-ins and successful or pending payouts of merchants with an agent, by transaction date. Up to 3 months at a time. Fees are simulated from sample transactions.</p>
          @if (reportError(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
          @else if (!report()) {<div class="skeleton-rows" aria-busy="true" aria-label="Loading the report"><span></span><span></span></div>}
          @else if (!report()!.rows.length) {<div class="empty-state"><h3>No eligible transactions in this period.</h3></div>}
          @else {
            <div class="ag-totals">@for (t of report()!.totals; track t.currency) {<div><span class="hero-label">{{ t.currency }} · {{ t.withFee }} of {{ t.count }} with a fee</span><strong>{{ m(t.fees, t.currency) }}</strong></div>}</div>
            @if (report()!.truncated) {<div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div>Showing the newest 2,000 rows. Narrow the filters to see the rest; totals cover every row.</div></div>}
            <div class="table-wrap"><table class="data-table host-table">
              <thead><tr><th scope="col">Date</th><th scope="col">Transaction</th><th scope="col">Merchant</th><th scope="col">Method · Status</th><th scope="col">Amount</th><th scope="col">Merchant MDR</th><th scope="col">Agent pricing method</th><th scope="col">Agent fee</th></tr></thead>
              <tbody>
                @for (r of reportPage(); track r.transactionId) {
                  <tr>
                    <td class="mono">{{ when(r.createdAt) }}</td>
                    <td class="mono">{{ r.transactionId }}<span class="sub-line">{{ r.invoiceId }}</span></td>
                    <td>{{ r.merchantName }}<span class="sub-line">{{ r.mid }}{{ r.subMerchantName ? ' · ' + r.subMerchantName : '' }} · {{ cname(r.country) }}</span></td>
                    <td>{{ r.methodName }}<span class="sub-line">{{ flowLabel[r.flow] }} · {{ r.status }}</span></td>
                    <td class="num">{{ m(r.amount, r.currency) }}</td>
                    <td class="num">{{ r.mdrFee === null ? '—' : m(r.mdrFee, r.currency) }}@if (r.agentFee?.mdrPct !== null && r.agentFee) {<span class="sub-line">{{ r.agentFee.mdrPct }}%{{ r.agentFee.mdrFixedFee ? ' + ' + m(r.agentFee.mdrFixedFee, r.currency) : '' }}</span>}</td>
                    <td>@if (r.agentFee; as a) {<span>{{ methodLabel[a.method] }}</span><span class="sub-line">{{ a.agentRate }} · v{{ a.version }}</span>} @else {<span class="status warning">Not configured</span>}</td>
                    <td class="num">@if (r.agentFee; as a) {<strong>{{ m(a.fee, r.currency) }}</strong><span class="sub-line">{{ a.agentName }}</span>} @else {<span class="muted">—</span>}</td>
                  </tr>
                }
              </tbody>
            </table></div>
            <app-pager [total]="report()!.rows.length" [(page)]="page" [(pageSize)]="pageSize" />
          }
        }
      }
    </section>
  }
  @if (reviewing(); as r) {<app-agent-decision-sheet [request]="r" [today]="today()" (done)="onDecided($event)" (closed)="reviewing.set(null)" />}
</main>
  `,
})
export class AgentFeesPage {
  private readonly api = inject(AgentApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  protected readonly views: [View, string][] = [['agents', 'Agents'], ['requests', 'Requests'], ['history', 'History'], ['audit', 'Audit log'], ['report', 'Settlement report']];
  protected readonly actions = Object.entries(AGENT_AUDIT_ACTION_LABEL) as [AgentAuditAction, string][];
  protected readonly actionLabel = AGENT_AUDIT_ACTION_LABEL;
  protected readonly methodLabel = AGENT_METHOD_LABEL;
  protected readonly flowLabel = FLOW_LABEL;
  protected readonly statusLabel: Record<AgentFeeRequest['status'], string> = { pending: 'Waiting for FinOps', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' };
  protected readonly countries = Object.entries(ONBOARDING_COUNTRIES).map(([code, c]) => ({ code, name: c.name }));
  protected readonly day = fmtDay;
  protected readonly when = fmtWhen;
  protected readonly m = money;
  protected readonly cname = (c: string) => ONBOARDING_COUNTRIES[c]?.name ?? c;
  protected readonly sum = agentFeeSummary;

  protected readonly list = signal<AgentListResponse | null>(null);
  protected readonly requests = signal<AgentFeeRequest[]>([]);
  protected readonly history = signal<AgentHistoryRow[]>([]);
  protected readonly audit = signal<AgentAuditEvent[]>([]);
  protected readonly report = signal<AgentReport | null>(null);
  protected readonly reportError = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly reviewing = signal<AgentFeeRequest | null>(null);
  protected readonly page = signal(0);
  protected readonly pageSize = signal(25);

  protected readonly today = computed(() => this.list()?.today ?? new Date().toISOString().slice(0, 10));
  protected readonly view = computed<View>(() => {
    const v = this.params().get('view');
    return v === 'requests' || v === 'history' || v === 'audit' || v === 'report' ? v : 'agents';
  });
  /** Filters live in the URL so a filtered view can be shared. */
  protected readonly q = computed(() => {
    const p = this.params();
    const to = p.get('to') || this.today();
    return { status: p.get('status') ?? '', action: p.get('action') ?? '', agent: p.get('agent') ?? '', country: p.get('country') ?? '', flow: p.get('flow') ?? '', from: p.get('from') || addDays(to, -6), to, feeOnly: p.get('feeOnly') === '1' };
  });

  protected readonly auditRows = computed(() => this.audit().filter((a) => !this.q().action || a.action === this.q().action));
  private slice<T>(rows: T[]) {
    return rows.slice(this.page() * this.pageSize(), (this.page() + 1) * this.pageSize());
  }
  protected readonly historyPage = computed(() => this.slice(this.history()));
  protected readonly auditPage = computed(() => this.slice(this.auditRows()));
  protected readonly reportPage = computed(() => this.slice(this.report()?.rows ?? []));

  constructor() {
    void this.load();
    // Each view loads what it shows, again when its filters change.
    effect(() => {
      const view = this.view();
      const q = this.q();
      if (!this.list()) return;
      untracked(() => void this.loadView(view, q));
    });
  }

  protected async load() {
    this.error.set(null);
    try {
      this.list.set(await this.api.list());
    } catch (e) {
      this.error.set(toAgentError(e).message ?? 'Please try again in a moment.');
    }
  }

  private async loadView(view: View, q: ReturnType<AgentFeesPage['q']>) {
    try {
      if (view === 'requests') this.requests.set(await this.api.requests(q.status === 'all' ? undefined : 'pending'));
      if (view === 'history') this.history.set(await this.api.history());
      if (view === 'audit') this.audit.set(await this.api.audit());
      if (view === 'report') {
        this.report.set(null);
        this.reportError.set(null);
        this.report.set(await this.api.report({ agent: q.agent, country: q.country, flow: q.flow, from: q.from, to: q.to, feeOnly: q.feeOnly }));
      }
    } catch (e) {
      const msg = toAgentError(e).message ?? 'Please try again in a moment.';
      if (view === 'report') this.reportError.set(msg);
      else this.error.set(msg);
    }
  }

  protected v(e: Event) {
    return (e.target as HTMLSelectElement).value;
  }

  protected set(key: string, value: string) {
    this.page.set(0);
    void this.router.navigate([], { queryParams: { [key]: value || null }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  protected async onDecided(message: string) {
    this.reviewing.set(null);
    this.toast.set(message);
    setTimeout(() => this.toast.set(null), 5000);
    await this.load();
    await this.loadView(this.view(), this.q());
  }

  protected exportAudit() {
    download(
      `mobi-agent-fees-audit-${this.today()}.csv`,
      ['Date and time', 'User', 'Role', 'Action', 'Request', 'Version', 'Agent', 'Merchant', 'Country', 'Flow', 'Payment method', 'Previous', 'New', 'Status', 'Comment'],
      this.auditRows().map((a) => [new Date(a.at).toISOString(), a.user, a.role, AGENT_AUDIT_ACTION_LABEL[a.action], a.requestId, a.version, a.agentName, a.merchantName, a.country, FLOW_LABEL[a.flow], a.methodName, a.previous, a.next, a.status, a.reason]),
    );
  }

  /** The report as CSV: the transaction columns plus the agent fee columns (PRD FR-05). */
  protected exportReport() {
    const r = this.report();
    if (!r) return;
    const q = this.q();
    const amt = (n: number | null | undefined, cur: string) => (n === null || n === undefined ? '' : n.toFixed(cur === 'IDR' || cur === 'VND' ? 0 : 2));
    download(
      `mobi-agent-fees-settlement-${q.from}-to-${q.to}.csv`,
      ['Date and time', 'Transaction ID', 'Invoice ID', 'Merchant', 'GMID', 'MID', 'Sub-merchant', 'Country', 'Flow', 'Payment method', 'Status', 'Currency', 'Amount', 'Merchant MDR amount', 'Agent', 'Agent Pricing Method', 'MDR Variable Rate %', 'MDR Fixed Fee', 'Agent rate', 'Agent fee version', 'Agent Fee Amount'],
      r.rows.map((x) => [
        new Date(x.createdAt).toISOString(), x.transactionId, x.invoiceId, x.merchantName, x.gmid, x.mid, x.subMerchantName ?? '', x.country, FLOW_LABEL[x.flow], x.methodName, x.status, x.currency,
        amt(x.amount, x.currency), amt(x.mdrFee, x.currency), x.agentName ?? '', x.agentFee ? AGENT_METHOD_LABEL[x.agentFee.method] : 'Not configured',
        x.agentFee?.mdrPct ?? '', amt(x.agentFee?.mdrFixedFee, x.currency), x.agentFee?.agentRate ?? '', x.agentFee ? `v${x.agentFee.version}` : '', amt(x.agentFee?.fee, x.currency),
      ]),
    );
  }
}
