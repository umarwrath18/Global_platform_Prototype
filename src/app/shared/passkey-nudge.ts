import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { filter, map } from 'rxjs';
import { APP_PORTAL } from '../core/app-portal';
import { AuthService } from '../core/auth/auth.service';
import { PasskeyService } from '../core/auth/passkey.service';
import { SecurityApi } from '../core/auth/security-api.service';
import { Icon } from './icon';

/**
 * "Sign in faster next time: add a passkey". Shown on the landing page only, and only once (PD-22):
 * after "Not now" (or "Add a passkey") the server remembers and it never appears on its own again.
 * Passkeys can still be added any time from Account security.
 */
@Component({
  selector: 'app-passkey-nudge',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    @if (show()) {
      <div class="pn" role="region" aria-label="Passkey suggestion">
        <span class="pn-icon" aria-hidden="true"><app-icon name="key" [size]="18" /></span>
        <div class="pn-text"><strong>Sign in faster next time: add a passkey.</strong> Use Touch ID, Face ID, Windows Hello or your phone instead of a password and code.</div>
        <div class="pn-actions">
          <button type="button" class="btn" (click)="dismiss()">Not now</button>
          <button type="button" class="btn primary" (click)="add()">Add a passkey</button>
        </div>
      </div>
    }
  `,
  styles: `
    .pn { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 16px 24px 0; padding: 12px 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--mobi-blue-tint); font-size: 13px; line-height: 1.5; }
    .pn-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 9px; background: var(--surface); color: var(--mobi-blue); flex: none; }
    .pn-text { flex: 1; min-width: 220px; }
    .pn-actions { display: flex; gap: 8px; }
    @media (max-width: 600px) { .pn { margin: 12px 16px 0; } }
  `,
})
export class PasskeyNudge {
  private readonly auth = inject(AuthService);
  private readonly passkeys = inject(PasskeyService);
  private readonly api = inject(SecurityApi);
  private readonly router = inject(Router);
  private readonly portal = inject(APP_PORTAL).portal;
  private readonly dismissed = signal(false);
  private readonly url = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => this.router.url),
    ),
    { initialValue: this.router.url },
  );

  protected readonly show = computed(() => {
    const s = this.auth.session();
    if (!s || !this.passkeys.supported || (s.passkeys ?? 0) > 0 || s.passkeyPrompt === false || this.dismissed()) return false;
    return /\/(dashboard(\/[a-z]{2})?|partners|security\/users)$/i.test(this.url().split(/[?#]/)[0]);
  });

  protected dismiss() {
    this.dismissed.set(true);
    void this.api.dismissPasskeyPrompt().catch(() => undefined);
  }

  protected add() {
    this.dismiss();
    void this.router.navigate([this.portal === 'merchant' ? '/account-security' : '/account/security'], { queryParams: { add: 'passkey' } });
  }
}
