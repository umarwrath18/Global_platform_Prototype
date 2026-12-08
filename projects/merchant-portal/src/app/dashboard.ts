import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DATE_PRESET_LABEL, DatePreset, formatAmount, MerchantPortalOverview, TransactionSummary } from '@gp/core/merchants/merchant-portal';
import { MerchantPortalApi } from '@gp/core/merchants/merchant-portal-api.service';
import { MerchantSelfApi, SelfOverview } from '@gp/core/merchants/merchant-self-api.service';
import { Icon } from '@gp/shared/icon';
import { fmtDateTime } from '@gp/shared/merchant-ui';

/** Merchant Dashboard: available balance and a minimal transaction summary. Nothing else. */
@Component({
  selector: 'app-merchant-dashboard',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, RouterLink],
  styleUrl: './merchant-portal.scss',
  template: `
    <main class="page">
      <div class="portal-head">
        <div>
          <h1>Dashboard</h1>
          <p class="sub">{{ overview()?.merchant?.name ?? '' }}</p>
        </div>
        @if (self()?.live !== false && (overview()?.sampleData || summary()?.sampleData)) {
          <span class="sample-tag" title="No live transaction or balance service is connected yet. Figures are generated sample data.">Sample data · not live</span>
        }
      </div>

      @if (self(); as o) {
        @if (!o.live) {
          <!-- Not live yet: no balance or transactions can exist, so show what to do instead of zero tiles. -->
          <section class="panel-card" aria-labelledby="sandbox-h">
            <div class="panel-head">
              <div><h2 id="sandbox-h">You’re in sandbox</h2><p>Balance and transactions appear here once Mobi takes a business live.</p></div>
            </div>
            <div class="panel-body">
              @if (o.countries.length) {
                <ul class="sbx-status">
                  @for (c of o.countries; track c.applicationId) {
                    <li><strong>{{ c.accountName }}</strong><span class="muted">{{ c.name }}</span><span class="sbx-stage">{{ c.label }}</span></li>
                  }
                </ul>
              }
              <ol class="sbx-steps">
                <li><strong>Collect your sandbox keys.</strong> <a routerLink="/api-keys">API keys</a></li>
                <li><strong>Set your webhook URL</strong> so Mobi can send payment notifications. <a routerLink="/api-keys" fragment="webhooks">Webhooks</a></li>
                <li><strong>Build and test</strong> your integration with sandbox payments. No real money moves.</li>
                <li><strong>Mobi verifies and takes you live.</strong> Production keys, balance and live transactions then appear.</li>
              </ol>
            </div>
          </section>
        }
      }

      @if (self()?.live !== false) {
      <!-- ---------------------------------------- Available balance -->
      <section class="panel-card" aria-labelledby="balance-h">
        <div class="panel-head">
          <div>
            <h2 id="balance-h">Available balance</h2>
            @if (overview(); as o) {
              <p>As of {{ dateTime(o.asOf) }}</p>
            }
          </div>
        </div>
        <div class="panel-body">
          @if (overviewError()) {
            <div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>We couldn’t load your balance. <button type="button" class="link-button" (click)="loadOverview()">Try again</button></div></div>
          } @else if (!overview()) {
            <div class="balances"><span class="skel big"></span></div>
          } @else if (!overview()!.balances.length) {
            <p class="empty-line">No balance yet. Your balance appears once a country is live.</p>
          } @else {
            <div class="balances">
              @for (b of overview()!.balances; track b.currency) {
                <div class="balance">
                  <span class="cur">{{ b.currency }}</span>
                  <span class="amt">{{ amount(b.available, b.currency) }}</span>
                </div>
              }
            </div>
          }
        </div>
      </section>

      <!-- ---------------------------------------- Transaction summary -->
      <section class="panel-card" aria-labelledby="summary-h">
        <div class="panel-head">
          <div><h2 id="summary-h">Transactions</h2><p>{{ presetLabel[range()] }}</p></div>
          <div class="seg" role="radiogroup" aria-label="Date range">
            @for (p of presets; track p) {
              <button type="button" role="radio" [attr.aria-checked]="range() === p" [class.on]="range() === p" (click)="setRange(p)">{{ presetLabel[p] }}</button>
            }
          </div>
        </div>
        <div class="panel-body">
          @if (summaryError()) {
            <div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>We couldn’t load the transaction summary. <button type="button" class="link-button" (click)="loadSummary()">Try again</button></div></div>
          } @else {
            <div class="stats" [class.loading]="summaryLoading()" [attr.aria-busy]="summaryLoading()">
              <div class="stat">
                <span class="label">Total transactions</span>
                <span class="value">{{ summary()?.total ?? '—' }}</span>
              </div>
              <div class="stat ok">
                <span class="label"><i class="dot"></i>Successful</span>
                <span class="value">{{ summary()?.successful ?? '—' }}</span>
              </div>
              <div class="stat bad">
                <span class="label"><i class="dot"></i>Failed</span>
                <span class="value">{{ summary()?.failed ?? '—' }}</span>
              </div>
            </div>
            @if (summary()?.total === 0) {
              <p class="empty-line">No transactions in this period.</p>
            }
            <a class="link-button view-all" routerLink="/transactions">View my transactions <app-icon name="arrow-right" [size]="14" /></a>
          }
        </div>
      </section>
      }
    </main>
  `,
  styles: `
    .sbx-status { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 8px; }
    .sbx-status li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; padding: 10px 14px; border: 1px solid var(--border); border-radius: 10px; font-size: 14px; }
    .sbx-stage { margin-left: auto; font-size: 13px; font-weight: 600; color: var(--mobi-blue); }
    .sbx-steps { margin: 0; padding-left: 20px; display: grid; gap: 10px; font-size: 14px; line-height: 1.5; }
    .sbx-steps a { margin-left: 4px; }
  `,
})
export class MerchantDashboard {
  private readonly api = inject(MerchantPortalApi);
  private readonly selfApi = inject(MerchantSelfApi);
  /** Live status and onboarding stage per business; null until loaded (or if it fails: show the figures). */
  protected readonly self = signal<SelfOverview | null>(null);

  protected readonly presets: DatePreset[] = ['today', '7d', '30d'];
  protected readonly presetLabel = DATE_PRESET_LABEL;
  protected readonly range = signal<DatePreset>('today');
  protected readonly overview = signal<MerchantPortalOverview | null>(null);
  protected readonly overviewError = signal(false);
  protected readonly summary = signal<TransactionSummary | null>(null);
  protected readonly summaryLoading = signal(false);
  protected readonly summaryError = signal(false);
  protected readonly amount = formatAmount;
  protected readonly dateTime = fmtDateTime;
  private summaryRequest = 0;

  constructor() {
    void this.loadOverview();
    void this.loadSummary();
    this.selfApi.overview().then((o) => this.self.set(o), () => this.self.set(null));
  }

  protected async loadOverview() {
    this.overviewError.set(false);
    this.overview.set(null);
    try {
      this.overview.set(await this.api.overview());
    } catch {
      this.overviewError.set(true);
    }
  }

  protected setRange(p: DatePreset) {
    if (p === this.range()) return;
    this.range.set(p);
    void this.loadSummary();
  }

  protected async loadSummary() {
    // Only the latest range's answer is shown if the user switches quickly.
    const id = ++this.summaryRequest;
    this.summaryLoading.set(true);
    this.summaryError.set(false);
    try {
      const s = await this.api.summary(this.range());
      if (id === this.summaryRequest) this.summary.set(s);
    } catch {
      if (id === this.summaryRequest) this.summaryError.set(true);
    } finally {
      if (id === this.summaryRequest) this.summaryLoading.set(false);
    }
  }
}
