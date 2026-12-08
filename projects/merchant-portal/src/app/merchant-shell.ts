import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AuthService } from '@gp/core/auth/auth.service';
import { MerchantSelfApi } from '@gp/core/merchants/merchant-self-api.service';
import { PortalAccountService } from '@gp/core/merchants/portal-account.service';
import { Icon, IconName } from '@gp/shared/icon';
import { MobiLogo } from '@gp/shared/mobi-logo';
import { PasskeyNudge } from '@gp/shared/passkey-nudge';

/** Merchant navigation. */
const NAV: { label: string; icon: IconName; link: string }[] = [
  { label: 'Dashboard', icon: 'grid', link: '/dashboard' },
  { label: 'My Transactions', icon: 'swap', link: '/transactions' },
  { label: 'Pricing & settings', icon: 'card', link: '/pricing-settings' },
  { label: 'Sub-merchants', icon: 'store', link: '/sub-merchants' },
  { label: 'API keys & webhooks', icon: 'key', link: '/api-keys' },
];

/**
 * Signed-in layout for merchant users. Same look as the internal portal (it shares its styles),
 * but no internal modules, team switcher, global filters, search or staff notifications.
 */
@Component({
  selector: 'app-merchant-shell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, MobiLogo, Icon, PasskeyNudge],
  styleUrl: '../../../../src/app/shared/portal-shell.scss',
  styles: `
    .acct-switch { display: inline-flex; align-items: center; gap: 8px; padding: 0 10px; height: 38px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text-muted); max-width: min(420px, 60vw); }
    .acct-switch select { border: 0; background: transparent; font: inherit; font-size: 14px; font-weight: 600; color: var(--text); min-width: 0; max-width: 100%; text-overflow: ellipsis; cursor: pointer; }
    .acct-switch select:focus { outline: none; }
    .acct-switch:focus-within { border-color: var(--mobi-blue); }
    .acct-one { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; color: var(--text-muted); }
    .sandbox-banner { display: flex; gap: 10px; align-items: flex-start; margin: 16px 24px 0; padding: 12px 16px; border: 1px solid var(--warning-border, #f5c46b); border-radius: 10px; background: var(--warning-tint, #fff8e6); font-size: 13px; line-height: 1.5; }
    @media (max-width: 600px) { .sandbox-banner { margin: 12px 16px 0; } }
  `,
  host: {
    '[class.mobile-open]': 'mobileOpen()',
    '(document:click)': 'onDocumentClick($event)',
    '(document:keydown.escape)': 'menuOpen.set(false); mobileOpen.set(false)',
  },
  template: `
    @if (session(); as s) {
      <aside class="sidebar" aria-label="Main navigation">
        <div class="brand">
          <a routerLink="/dashboard" class="home-link" aria-label="Mobi Merchant Portal home" (click)="mobileOpen.set(false)">
            <img class="mini-logo" src="brand/mobi-mark-white.svg" alt="" aria-hidden="true" />
            <app-mobi-logo class="full-logo" [showProduct]="false" style="--logo-size: 34px" />
          </a>
          <button type="button" class="close-mobile" (click)="mobileOpen.set(false)" aria-label="Close navigation"><app-icon name="x" [size]="20" /></button>
        </div>

        <div class="account" [title]="merchantName()">
          <span class="acc-avatar" aria-hidden="true">{{ initials(merchantName()) }}</span>
          <span class="acc-text">
            <span class="acc-name">{{ merchantName() }}</span>
            <span class="acc-id">{{ s.merchant?.id }}</span>
          </span>
        </div>

        <nav class="nav">
          <ul>
            @for (item of nav; track item.link) {
              <li>
                <a [routerLink]="item.link" routerLinkActive="active" [title]="item.label" (click)="mobileOpen.set(false)">
                  <app-icon [name]="item.icon" [size]="18" />
                  <span class="nav-label">{{ item.label }}</span>
                </a>
              </li>
            }
          </ul>
        </nav>

        <div class="user">
          <button type="button" class="user-card" (click)="menuOpen.set(!menuOpen())" [attr.aria-expanded]="menuOpen()" aria-haspopup="menu">
            <span class="avatar" aria-hidden="true">{{ initials(s.user.name) }}</span>
            <span class="user-text">
              <span class="user-name">{{ s.user.name }}</span>
              <span class="user-role">{{ s.role.name }}</span>
            </span>
            <app-icon name="more" [size]="18" class="more" />
          </button>
          @if (menuOpen()) {
            <div class="menu" role="menu">
              <div class="menu-head">
                <strong>{{ s.user.name }}</strong>
                <span>{{ s.user.email }}</span>
              </div>
              <a role="menuitem" routerLink="/account-security" (click)="menuOpen.set(false); mobileOpen.set(false)"><app-icon name="shield" [size]="16" />Account security</a>
              <button type="button" role="menuitem" (click)="logout()"><app-icon name="logout" [size]="16" />Sign out</button>
            </div>
          }
        </div>
      </aside>

      <div class="scrim" (click)="mobileOpen.set(false)" aria-hidden="true"></div>

      <div class="main-col">
        <header class="topbar">
          <button type="button" class="icon-btn hamburger" (click)="mobileOpen.set(true)" aria-label="Open navigation"><app-icon name="menu" [size]="20" /></button>
          @if (account.accounts().length > 1) {
            <label class="acct-switch">
              <span class="sr-only">Account</span>
              <app-icon name="store" [size]="16" />
              <select (change)="account.select($any($event.target).value || null)" aria-label="Business">
                <option value="" [selected]="!account.selected()">All businesses ({{ account.accounts().length }})</option>
                @for (r of account.regions(); track r.regionalId) {
                  <optgroup [label]="r.countryName + ' · ' + r.regionalId">
                    @if (r.businesses.length > 1) {<option [value]="r.regionalId" [selected]="r.regionalId === account.selected()">All {{ r.countryName }} businesses ({{ r.businesses.length }})</option>}
                    @for (a of r.businesses; track a.applicationId) {
                      <option [value]="a.applicationId" [selected]="a.applicationId === account.selected()">{{ a.accountName }}{{ a.mid ? ' · ' + a.mid : '' }}</option>
                    }
                  </optgroup>
                }
              </select>
            </label>
          } @else if (account.accounts().length === 1) {
            <span class="acct-one"><app-icon name="store" [size]="16" />{{ account.accounts()[0].countryName }} · {{ account.accounts()[0].accountName }} · {{ account.accounts()[0].regionalId }}</span>
          }
          <span class="spacer"></span>
        </header>
        <div class="content">
          @if (sandbox() !== null) {
            <div class="sandbox-banner" role="status">
              <app-icon name="info" [size]="18" />
              <div><strong>Sandbox mode.</strong> You’re not live yet{{ sandbox() }}. Build and test with your sandbox keys under <a routerLink="/api-keys">API keys</a>. Live data and production keys appear when Mobi takes a business live.</div>
            </div>
          }
          <app-passkey-nudge />
          <!-- Switching account re-opens the page so it loads that account's data. -->
          @for (k of [account.selected() ?? 'all']; track k) {
            <router-outlet />
          }
        </div>
      </div>
    }
  `,
})
export class MerchantShell {
  private readonly auth = inject(AuthService);
  private readonly el = inject(ElementRef<HTMLElement>);

  protected readonly session = this.auth.session;
  protected readonly nav = NAV;
  protected readonly menuOpen = signal(false);
  protected readonly mobileOpen = signal(false);
  private readonly self = inject(MerchantSelfApi);
  protected readonly account = inject(PortalAccountService);
  /** Null when live; otherwise the countries in onboarding (e.g. " (Malaysia: Merchant integration)"). */
  protected readonly sandbox = signal<string | null>(null);

  constructor() {
    void this.account.load();
    this.self.overview().then(
      (o) => this.sandbox.set(o.live ? null : o.countries.length ? ` (${o.countries.map((c) => `${c.name} · ${c.accountName}: ${c.label}`).join('; ')})` : ''),
      () => this.sandbox.set(null),
    );
  }

  protected readonly merchantName = computed(() => this.session()?.merchant?.name ?? this.session()?.account.name ?? '');

  protected initials(name: string) {
    return name
      .split(/\s+/)
      .filter((p) => /^[A-Za-z]/.test(p))
      .map((p) => p[0])
      .slice(0, 2)
      .join('')
      .toUpperCase();
  }

  protected onDocumentClick(e: MouseEvent) {
    if (!(this.el.nativeElement as HTMLElement).querySelector('.user')?.contains(e.target as Node)) this.menuOpen.set(false);
  }

  protected logout() {
    this.menuOpen.set(false);
    void this.auth.logout();
  }
}
