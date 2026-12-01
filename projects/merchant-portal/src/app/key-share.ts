import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { RevealedSecrets } from '@gp/core/merchants/api-keys';
import { MerchantSelfApi } from '@gp/core/merchants/merchant-self-api.service';
import { AuthShell } from '@gp/features/auth/auth-shell';
import { Icon } from '@gp/shared/icon';
import { fmtDateTime } from '@gp/shared/merchant-ui';
import { SecretReveal } from './secret-reveal';

/**
 * Secure share (Customer Support fallback): a one-time link from email plus a 6-digit code sent by
 * SMS. The keys are shown once; the link then stops working. Mobi staff never see the keys.
 */
@Component({
  selector: 'app-key-share',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AuthShell, Icon, RouterLink, SecretReveal],
  styleUrl: '../../../../src/app/features/auth/forgot-password.scss',
  template: `
    <app-auth-shell>
      @if (secrets(); as s) {
        <h1 class="screen-title">Your API keys</h1>
        <p class="screen-lead">Public key and Merchant ID are always visible in the Merchant Portal. The secrets below are shown only now.</p>
        <app-secret-reveal [secrets]="s" (done)="finished.set(true); secrets.set(null)" />
      } @else if (finished()) {
        <div class="icon-tile success"><app-icon name="check-circle" [size]="24" /></div>
        <h1 class="screen-title">Done</h1>
        <p class="screen-lead">This link no longer works. Manage your keys (roll or revoke) in the Merchant Portal under API keys.</p>
        <a class="btn-primary" routerLink="/login">Go to sign in <app-icon name="arrow-right" /></a>
      } @else if (dead()) {
        <div class="icon-tile"><app-icon name="alert-circle" [size]="22" /></div>
        <h1 class="screen-title">This link can’t be used</h1>
        <p class="screen-lead">{{ dead() }} Ask your Mobi Customer Support contact for a new link, or collect your keys in the Merchant Portal.</p>
        <a class="btn-primary" routerLink="/login">Go to sign in <app-icon name="arrow-right" /></a>
      } @else if (info(); as i) {
        <div class="icon-tile"><app-icon name="key" [size]="22" /></div>
        <h1 class="screen-title">Collect your API keys</h1>
        <p class="screen-lead">{{ i.merchantName }} · {{ i.environment === 'sandbox' ? 'Sandbox' : 'Production' }}{{ i.countryName ? ' · ' + i.countryName : '' }}{{ i.mid ? ' · MID ' + i.mid : '' }}</p>
        <p class="screen-lead">Enter the 6-digit code we sent by SMS to {{ i.phone }}. The link expires {{ dateTime(i.expiresAt) }}.</p>
        @if (error(); as e) {<div class="alert danger" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
        <form (submit)="$event.preventDefault(); open()" novalidate>
          <div class="field">
            <label class="field-label" for="sms">SMS code</label>
            <input id="sms" class="input" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" [value]="code()" (input)="code.set($any($event.target).value.replace(/\\D/g, '').slice(0, 6))" />
          </div>
          <button type="submit" class="btn-primary" [disabled]="busy() || !ready()">
            @if (busy()) {<span class="spinner" aria-hidden="true"></span>}
            Show my keys
          </button>
        </form>
      } @else {
        <p class="screen-lead">Checking your link…</p>
      }
    </app-auth-shell>
  `,
})
export class KeyShare {
  private readonly api = inject(MerchantSelfApi);
  private readonly token = inject(ActivatedRoute).snapshot.queryParamMap.get('token') ?? '';
  protected readonly dateTime = fmtDateTime;
  protected readonly info = signal<Awaited<ReturnType<MerchantSelfApi['shareInfo']>> | null>(null);
  protected readonly dead = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly code = signal('');
  protected readonly busy = signal(false);
  protected readonly secrets = signal<RevealedSecrets | null>(null);
  protected readonly finished = signal(false);
  protected readonly ready = computed(() => /^\d{6}$/.test(this.code()));

  constructor() {
    this.api.shareInfo(this.token).then(
      (i) => this.info.set(i),
      (e) => this.dead.set(e?.error?.message ?? 'This link isn’t valid.'),
    );
  }

  protected async open() {
    if (!this.ready() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      this.secrets.set(await this.api.openShare(this.token, this.code()));
    } catch (e: any) {
      const b = e?.error ?? {};
      if (b.code === 'SHARE_CODE_INVALID') this.error.set(b.message);
      else this.dead.set(b.message ?? 'This link isn’t valid.');
    } finally {
      this.busy.set(false);
    }
  }
}
