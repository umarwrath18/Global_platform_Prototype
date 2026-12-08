import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { filter, map } from 'rxjs';
import { APP_PORTAL } from '../core/app-portal';
import { AuthService } from '../core/auth/auth.service';
import { PasskeyService } from '../core/auth/passkey.service';
import { Icon } from './icon';

const KEY = 'mobi.passkeyNudge.';
/** "Remind me later" hides the suggestion for this long. */
const SNOOZE_MS = 7 * 24 * 3_600_000;

/**
 * "Sign in faster next time: add a passkey". Shown on the Dashboard only (not on every page), until a
 * passkey is added; "Remind me later" hides it for 7 days.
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
          <button type="button" class="btn" (click)="dismiss()">Remind me later</button>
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
    if (!s || !this.passkeys.supported || (s.passkeys ?? 0) > 0 || this.dismissed()) return false;
    if (!/\/(dashboard(\/[a-z]{2})?|partners|security\/users)$/i.test(this.url().split(/[?#]/)[0])) return false;
    try {
      const at = Number(localStorage.getItem(KEY + s.user.id) ?? 0);
      return !at || Date.now() - at > SNOOZE_MS;
    } catch {
      return false;
    }
  });

  protected dismiss() {
    const id = this.auth.session()?.user.id;
    try {
      if (id) localStorage.setItem(KEY + id, String(Date.now()));
    } catch {
      /* storage blocked: hide for this page only */
    }
    this.dismissed.set(true);
  }

  protected add() {
    this.dismiss();
    void this.router.navigate([this.portal === 'merchant' ? '/account-security' : '/account/security'], { queryParams: { add: 'passkey' } });
  }
}
