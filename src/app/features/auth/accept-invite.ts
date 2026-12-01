import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ClientError, toClientError } from '../../core/api/api-error';
import { PASSWORD_POLICY, PASSWORD_VIOLATION_TEXT, PasswordViolation, checkPassword } from '../../core/api/password-policy';
import { Icon } from '../../shared/icon';
import { AuthShell } from './auth-shell';

interface InviteInfo { name: string; loginId: string; email: string; merchantName: string; expiresAt: number }

/**
 * Merchant Portal invitation: the invited owner sets their own password (Mobi never creates or
 * sends one). The link works once and expires after 72 hours. The authenticator is set up at the
 * first sign-in, by the normal sign-in flow.
 */
@Component({
  selector: 'app-accept-invite',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AuthShell, ReactiveFormsModule, RouterLink, Icon],
  templateUrl: './accept-invite.html',
  styleUrl: './forgot-password.scss',
})
export class AcceptInvite {
  private readonly http = inject(HttpClient);
  private readonly token = inject(ActivatedRoute).snapshot.queryParamMap.get('token') ?? '';

  protected readonly step = signal<'loading' | 'form' | 'done' | 'dead'>('loading');
  protected readonly info = signal<InviteInfo | null>(null);
  protected readonly error = signal<ClientError | null>(null);
  protected readonly busy = signal(false);
  protected readonly submitted = signal(false);
  protected readonly showNew = signal(false);
  protected readonly showConfirm = signal(false);
  protected readonly policy = PASSWORD_POLICY;

  protected readonly form = new FormGroup({
    newPassword: new FormControl('', { nonNullable: true }),
    confirmPassword: new FormControl('', { nonNullable: true }),
  });
  private readonly pw = signal('');
  private readonly confirmValue = signal('');
  protected readonly serverViolations = signal<PasswordViolation[]>([]);
  protected readonly violations = computed(() => checkPassword(this.pw(), { loginId: this.info()?.loginId, email: this.info()?.email }));
  protected readonly policyChecks = computed(() => {
    const v = new Set([...this.violations(), ...this.serverViolations()]);
    const pw = this.pw();
    return [
      { label: `At least ${PASSWORD_POLICY.minLength} characters`, ok: pw.length > 0 && !v.has('too_short') && !v.has('too_long') },
      { label: 'Not a common or breached password', ok: pw.length > 0 && !v.has('common') && !v.has('repetitive') },
      { label: 'Doesn’t include your ID or email', ok: pw.length > 0 && !v.has('contains_identity') },
    ];
  });
  protected readonly mismatch = computed(() => this.confirmValue().length > 0 && this.confirmValue() !== this.pw());

  /** Why the link can't be used, phrased as what to do next. */
  protected readonly deadText = computed(() => {
    switch (this.error()?.code) {
      case 'INVITE_EXPIRED':
        return { title: 'This invitation has expired', text: 'Invitation links work for 72 hours. Ask your Mobi Customer Support contact to send a new one.' };
      case 'INVITE_USED':
        return { title: 'This invitation was already used', text: 'Your login is set up. Sign in with your email and the password you chose.' };
      case 'NETWORK_ERROR':
        return { title: 'You’re offline', text: 'Check your connection and open the link again.' };
      default:
        return { title: 'This link isn’t valid', text: 'Open the latest invitation email, or ask Mobi Customer Support to send a new one.' };
    }
  });

  constructor() {
    this.form.controls.newPassword.valueChanges.subscribe((v) => {
      this.pw.set(v);
      this.serverViolations.set([]);
    });
    this.form.controls.confirmPassword.valueChanges.subscribe((v) => this.confirmValue.set(v));
    void this.load();
  }

  protected violationText = (v: PasswordViolation) => PASSWORD_VIOLATION_TEXT[v];
  protected expiry(at: number) {
    return new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  private async load() {
    try {
      this.info.set(await firstValueFrom(this.http.get<InviteInfo>(`/api/auth/invite?token=${encodeURIComponent(this.token)}`)));
      this.step.set('form');
    } catch (e) {
      this.error.set(toClientError(e));
      this.step.set('dead');
    }
  }

  protected async accept() {
    this.submitted.set(true);
    const { newPassword, confirmPassword } = this.form.getRawValue();
    if (this.violations().length || !newPassword || newPassword !== confirmPassword || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      await firstValueFrom(this.http.post('/api/auth/invite/accept', { token: this.token, password: newPassword, confirmPassword }));
      this.step.set('done');
    } catch (e) {
      const err = toClientError(e);
      if (err.code === 'PASSWORD_POLICY' && 'violations' in err) this.serverViolations.set((err.violations ?? []) as PasswordViolation[]);
      else if (['INVITE_EXPIRED', 'INVITE_USED', 'INVITE_INVALID'].includes(err.code)) this.step.set('dead');
      this.error.set(err);
    } finally {
      this.busy.set(false);
    }
  }
}
