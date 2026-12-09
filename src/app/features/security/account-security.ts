import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ClientError, toClientError } from '../../core/api/api-error';
import { AccountSecurityView, ReplaceAuthenticatorStart } from '../../core/api/models';
import { AuthService } from '../../core/auth/auth.service';
import { SecurityApi } from '../../core/auth/security-api.service';
import { AuthenticatorQr } from '../../shared/authenticator-qr';
import { DemoAuthenticatorService } from '../../shared/demo-authenticator';
import { Icon } from '../../shared/icon';
import { PasskeysPanel } from './passkeys-panel';
import { fmtDateTime, fmtRelative } from '../../shared/merchant-ui';

type ReplaceStep = 'idle' | 'current' | 'new' | 'expired' | 'unavailable';

/** A signed-in user's own two-factor settings: status, authenticator change (FR-09) and security emails. */
@Component({
  selector: 'app-account-security',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, AuthenticatorQr, PasskeysPanel],
  templateUrl: './account-security.html',
  styleUrl: './security.scss',
})
export class AccountSecurity {
  private readonly api = inject(SecurityApi);
  private readonly demo = inject(DemoAuthenticatorService);
  private readonly auth = inject(AuthService);
  protected readonly session = this.auth.session;
  protected readonly now = signal(Date.now());
  private newStepEndsAt = 0;
  /** Seconds left to verify the new authenticator (FR-09: 5 minutes). */
  protected readonly secondsLeft = computed(() => Math.max(0, Math.ceil((this.newStepEndsAt - this.now()) / 1000)));
  /** FR-09.10: 15-minute wait after 3 incorrect codes. */
  protected readonly cooldownLeft = computed(() => {
    const until = this.view()?.deviceChangeBlockedUntil ?? 0;
    const ms = until - this.now();
    return ms > 0 ? Math.max(1, Math.round(ms / 60_000)) : 0;
  });

  protected readonly view = signal<AccountSecurityView | null>(null);
  protected readonly loadError = signal(false);
  protected readonly toast = signal<string | null>(null);

  protected readonly replaceStep = signal<ReplaceStep>('idle');
  protected readonly replacement = signal<ReplaceAuthenticatorStart | null>(null);

  protected readonly code = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<ClientError | null>(null);

  protected readonly dateTime = fmtDateTime;
  protected readonly rel = fmtRelative;

  constructor() {
    this.demo.sessionWanted.set(true);
    const timer = setInterval(() => {
      this.now.set(Date.now());
      if (this.replaceStep() === 'new' && this.secondsLeft() === 0) this.expire();
    }, 1000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      this.demo.sessionWanted.set(false);
      this.demo.replacement.set(null);
    });
    void this.load();
  }

  protected async load() {
    this.loadError.set(false);
    try {
      this.view.set(await this.api.accountSecurity());
    } catch {
      this.loadError.set(true);
    }
  }

  protected async onPasskeys(message: string) {
    await this.load();
    this.toast.set(message);
    setTimeout(() => this.toast.set(null), 5000);
  }

  protected mmss(sec: number) {
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }

  protected errorText(): string | null {
    const e = this.error();
    if (!e) return null;
    const left = 'attemptsRemaining' in e ? e.attemptsRemaining : undefined;
    switch (e.code) {
      case 'MFA_CODE_INVALID':
        return left ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left before the change is stopped for 15 minutes.` : 'Incorrect code.';
      case 'MFA_CODE_REUSED':
        return 'Code already used. Wait for a new code.';
      case 'DEVICE_CHANGE_COOLDOWN':
        return 'Too many incorrect codes. Your current authenticator still works. Try again in 15 minutes.';
      case 'MFA_BLOCKED':
        return 'Your account is blocked. Contact MOBI Support.';
      case 'STEP_UP_REQUIRED':
        return 'Session timed out. Start again.';
      case 'VALIDATION_FAILED':
        return 'Enter the 6-digit code.';
      case 'NETWORK_ERROR':
        return 'You’re offline. Check your connection and try again.';
      default:
        return 'Something went wrong. Please try again.';
    }
  }

  protected onCode(value: string, el: HTMLInputElement) {
    const digits = value.replace(/\D/g, '').slice(0, 6);
    if (digits !== value) el.value = digits;
    this.code.set(digits);
    this.error.set(null);
  }

  private reset() {
    this.code.set('');
    this.error.set(null);
  }

  // ---- Replace authenticator ----

  protected startReplace() {
    this.reset();
    this.replaceStep.set('current');
  }

  protected cancelReplace() {
    this.reset();
    this.replacement.set(null);
    this.demo.replacement.set(null);
    this.replaceStep.set('idle');
  }

  private expire() {
    this.replacement.set(null);
    this.demo.replacement.set(null);
    this.reset();
    this.replaceStep.set('expired');
  }

  /** The 3rd incorrect code at either stage stops the change; the old authenticator keeps working. */
  private stopped(err: ClientError) {
    this.replacement.set(null);
    this.demo.replacement.set(null);
    this.replaceStep.set('idle');
    this.error.set(err);
    void this.load();
  }

  protected async verifyCurrentForReplace() {
    if (this.code().length !== 6 || this.busy()) return;
    this.busy.set(true);
    try {
      const r = await this.api.startReplacement(this.code());
      this.replacement.set(r);
      this.newStepEndsAt = Date.now() + r.expiresInSec * 1000;
      this.now.set(Date.now());
      this.demo.replacement.set({ kind: 'replace', token: r.replaceToken });
      this.reset();
      this.replaceStep.set('new');
      // Step 2 opens below step 1: bring the QR code into view.
      setTimeout(() => document.querySelector('.step-head')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
    } catch (e) {
      const err = toClientError(e);
      if (err.code === 'DEVICE_CHANGE_COOLDOWN') this.stopped(err);
      else this.error.set(err);
      this.code.set('');
    } finally {
      this.busy.set(false);
    }
  }

  protected async confirmNew() {
    const r = this.replacement();
    if (!r || this.code().length !== 6 || this.busy()) return;
    this.busy.set(true);
    try {
      await this.api.confirmReplacement(r.replaceToken, this.code());
      this.demo.replacement.set(null);
      // FR-09.12: every session, this one included, has ended. Sign in again with the new authenticator.
      this.auth.signOutAfterAuthenticatorChange();
    } catch (e) {
      const err = toClientError(e);
      if (err.code === 'DEVICE_CHANGE_EXPIRED' || err.code === 'STEP_UP_REQUIRED') this.expire();
      else if (err.code === 'DEVICE_CHANGE_COOLDOWN') this.stopped(err);
      else this.error.set(err);
      this.code.set('');
    } finally {
      this.busy.set(false);
    }
  }

  private flash(text: string) {
    this.toast.set(text);
    setTimeout(() => this.toast.set(null), 4000);
  }
}
