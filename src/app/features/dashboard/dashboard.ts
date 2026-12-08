import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ClientError, toClientError } from '../../core/api/api-error';
import { CountryStatus, WorkspaceContext } from '../../core/api/models';
import { AuthService } from '../../core/auth/auth.service';
import { TransactionsApi } from '../../core/transactions/transactions-api.service';
import { CurrencyAmount, TxnFlow, TxnSummary, TXN_PAGE_SIZES } from '../../core/transactions/transactions';
import { Icon } from '../../shared/icon';

const STATUS_LABEL: Record<CountryStatus, string> = {
  active: 'Active',
  pending: 'Activating',
  failed: 'Activation failed',
};

type Period = 'today' | '7d' | '30d';
const PERIOD_LABEL: Record<Period, string> = { today: 'Today', '7d': 'Last 7 days', '30d': 'Last 30 days' };

interface FlowFigures {
  total: number;
  successful: number;
  failed: number;
  /** Successful ÷ finished (successful + failed + expired); null when nothing has finished. */
  rate: number | null;
  volume: CurrencyAmount[];
}

/**
 * Operations overview. Figures come from the same transaction store as the Transactions page, so
 * the two always agree. The Workspace selector still routes to /dashboard/:country (authorised by
 * the server). Teams without transaction access see a note instead of figures.
 */
@Component({
  selector: 'app-dashboard',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, RouterLink],
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.scss',
})
export class Dashboard {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly txns = inject(TransactionsApi);

  /** Bound from the `:country` route parameter. */
  readonly country = input<string>();

  protected readonly session = this.auth.session;
  protected readonly context = signal<WorkspaceContext | null>(null);
  protected readonly loading = signal(true);
  protected readonly error = signal<ClientError | null>(null);
  protected readonly statusLabel = STATUS_LABEL;

  protected readonly activeCountries = computed(() => this.session()?.countries.filter((c) => c.status === 'active') ?? []);
  protected readonly flows: readonly TxnFlow[] = ['payin', 'payout'];
  protected readonly periods = Object.keys(PERIOD_LABEL) as Period[];
  protected readonly periodLabel = PERIOD_LABEL;
  protected readonly period = signal<Period>('today');
  protected readonly figures = signal<Record<TxnFlow, FlowFigures> | null>(null);
  protected readonly figuresState = signal<'loading' | 'ready' | 'no-access' | 'error'>('loading');

  constructor() {
    effect(() => {
      const code = this.country() ?? null;
      void this.loadContext(code);
    });
    effect(() => {
      const code = this.country() ?? null;
      const period = this.period();
      void this.loadFigures(code, period);
    });
  }

  private async loadFigures(country: string | null, range: Period) {
    this.figuresState.set('loading');
    try {
      const query = { range, country: country?.toUpperCase() ?? '', page: 1, pageSize: TXN_PAGE_SIZES[0] };
      const [payin, payout] = await Promise.all([this.txns.list('payin', query), this.txns.list('payout', query)]);
      this.figures.set({ payin: toFigures(payin.summary), payout: toFigures(payout.summary) });
      this.figuresState.set('ready');
    } catch (e) {
      const status = (e as { status?: number })?.status;
      this.figures.set(null);
      this.figuresState.set(status === 403 ? 'no-access' : 'error');
    }
  }

  protected setPeriod(p: Period) {
    this.period.set(p);
  }

  protected retryFigures() {
    void this.loadFigures(this.country() ?? null, this.period());
  }

  protected amount(a: CurrencyAmount) {
    const digits = a.currency === 'IDR' || a.currency === 'VND' ? 0 : 2;
    return a.amount.toLocaleString('en-MY', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  private async loadContext(code: string | null) {
    this.loading.set(true);
    this.error.set(null);
    try {
      this.context.set(await this.auth.workspaceContext(code));
    } catch (e) {
      this.context.set(null);
      this.error.set(toClientError(e));
    } finally {
      this.loading.set(false);
    }
  }

  protected switchCountry(code: string) {
    this.router.navigate(code ? ['/dashboard', code] : ['/dashboard']);
  }

  protected retry() {
    void this.loadContext(this.country() ?? null);
  }
}

function toFigures(s: TxnSummary): FlowFigures {
  const ok = s.byStatus.successful?.count ?? 0;
  const failed = s.byStatus.failed?.count ?? 0;
  const expired = s.byStatus.expired?.count ?? 0;
  const finished = ok + failed + expired;
  return { total: s.total, successful: ok, failed: failed + expired, rate: finished ? Math.round((ok / finished) * 1000) / 10 : null, volume: s.byStatus.successful?.amounts ?? [] };
}
