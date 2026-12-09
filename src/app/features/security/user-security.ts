import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { ClientError, toClientError } from '../../core/api/api-error';
import { BlockReason, LoginState, RecoveryCaseView, SecurityAlertView, SecurityAuditView, SecurityOverview, SecurityUserRow } from '../../core/api/models';
import { AuthService } from '../../core/auth/auth.service';
import { SecurityApi } from '../../core/auth/security-api.service';
import { StaffRoleService, UserSecurityRole } from '../../core/merchants/staff-role.service';
import { DemoAuthenticatorService } from '../../shared/demo-authenticator';
import { Icon } from '../../shared/icon';
import { SideSheet } from '../../shared/side-sheet';
import { fmtDateTime, fmtRelative } from '../../shared/merchant-ui';

type Tab = 'users' | 'cases' | 'alerts' | 'audit';
type ActionKind = 'reset' | 'unblock';
type Population = 'staff' | 'merchant';
type Verification = 'VERIFIED' | 'NOT_VERIFIED';

interface Action {
  kind: ActionKind;
  user: SecurityUserRow;
}

const LOGIN_STATE: Record<LoginState, { label: string; tone: string }> = {
  PENDING_ACTIVATION: { label: 'Pending activation', tone: 'warning' },
  ACTIVE: { label: 'Active', tone: 'success' },
  BLOCKED: { label: 'Blocked', tone: 'danger' },
  SUSPENDED: { label: 'Suspended', tone: 'neutral' },
};

const BLOCK_REASON: Record<BlockReason, string> = {
  TOTP_FAILURE: '3 incorrect authenticator codes',
  PASSWORD_FAILURE: 'Incorrect password after a temporary lock',
};

const ALERT_LABEL: Record<SecurityAlertView['type'], string> = {
  MFA_BLOCKED: 'Blocked: incorrect codes',
  PASSWORD_BLOCKED: 'Blocked: incorrect passwords',
  PASSWORD_FAILURES: 'Repeated incorrect passwords',
  PASSKEY_FAILURES: 'Repeated passkey failures',
  PASSKEY_COUNTER: 'Passkey may be copied',
};

const CATEGORY_LABEL: Record<SecurityAuditView['category'], string> = {
  recovery: 'Recovery & unblock',
  block: 'Blocks & locks',
  device_change: 'Authenticator change',
  signin: 'Sign-in & codes',
  passkey: 'Passkeys',
  notification: 'Emails',
};

const EVENT_LABEL: Record<string, string> = {
  MFA_ROLLOUT_SESSIONS_REVOKED: 'Rollout: all sessions ended',
  MFA_REGISTRATION_STARTED: 'Authenticator setup started',
  MFA_REGISTRATION_COMPLETED: 'Authenticator set up',
  MFA_SETUP_CODE_FAILED: 'Setup code incorrect',
  MFA_VERIFIED: 'Code verified',
  MFA_CODE_FAILED: 'Code incorrect',
  MFA_CODE_REUSED: 'Code reused (refused)',
  LOGIN_FAILED: 'Incorrect password',
  LOGIN_LOCKED_TEMPORARILY: 'Locked for 15 minutes',
  LOGIN_BLOCKED_LOCKED: 'Sign-in tried while locked',
  MFA_BLOCKED: 'Sign-in blocked',
  ACCOUNT_BLOCKED: 'Sign-in blocked',
  LOGIN_BLOCKED_MFA: 'Sign-in refused (blocked)',
  TECH_ALERT_RAISED: 'Security alert raised',
  SESSIONS_INVALIDATED: 'Sessions ended',
  AUTHENTICATOR_CHANGE_STARTED: 'Authenticator change started',
  AUTHENTICATOR_CHANGE_CODE_FAILED: 'Authenticator change: code incorrect',
  AUTHENTICATOR_CHANGE_BLOCKED: 'Authenticator change stopped (15 min wait)',
  AUTHENTICATOR_CHANGE_EXPIRED: 'Authenticator change expired',
  AUTHENTICATOR_CHANGE_ABANDONED: 'Authenticator change abandoned',
  AUTHENTICATOR_REPLACEMENT_STARTED: 'Authenticator change started',
  AUTHENTICATOR_REPLACED: 'Authenticator changed',
  ADMIN_STEP_UP_VERIFIED: 'Admin confirmed identity',
  RECOVERY_VERIFICATION_RECORDED: 'Email verification recorded',
  RECOVERY_REJECTED: 'Request rejected (not verified)',
  MFA_RESET: 'Authenticator reset',
  ACCOUNT_UNBLOCKED: 'Sign-in unblocked',
  MFA_BLOCK_WAIVED: 'Block waived (old)',
  MFA_RESET_REQUESTED: 'Reset requested (old)',
  IDENTITY_VERIFIED: 'Identity verified (old)',
  PASSKEY_ADDED: 'Passkey added',
  PASSKEY_REMOVED: 'Passkey removed',
  PASSKEY_FAILED: 'Passkey check failed',
  PASSKEY_LOCKED: 'Passkeys off for 15 minutes',
  PASSKEY_COUNTER_ANOMALY: 'Passkey counter went backwards',
  NOTIFICATION_SENT: 'Email sent',
  NOTIFICATION_FAILED: 'Email failed',
};

const ROLE_NAME: Record<UserSecurityRole, string> = { cs: 'Customer Support', techops: 'Tech Ops', security: 'Security Admin' };

/**
 * User security (FR-08, FR-10, PD-17). Customer Support and Tech Ops unblock sign-in and reset
 * authenticators for merchant users; Security Admin does the same for Mobi staff. One person handles a
 * request end to end, recording whether the user's registered email was verified.
 */
@Component({
  selector: 'app-user-security',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet],
  templateUrl: './user-security.html',
  styleUrl: './security.scss',
})
export class UserSecurity {
  private readonly api = inject(SecurityApi);
  private readonly demo = inject(DemoAuthenticatorService);
  protected readonly roles = inject(StaffRoleService);
  protected readonly session = inject(AuthService).session;

  protected readonly tab = signal<Tab>('users');
  protected readonly data = signal<SecurityOverview | null>(null);
  protected readonly auditRows = signal<SecurityAuditView[]>([]);
  protected readonly loading = signal(true);
  protected readonly loadError = signal<ClientError | null>(null);
  protected readonly query = signal('');
  protected readonly blockedOnly = signal(false);
  protected readonly population = signal<Population>('staff');
  protected readonly category = signal<SecurityAuditView['category'] | ''>('');
  protected readonly toast = signal<{ text: string; warn: boolean } | null>(null);

  protected readonly action = signal<Action | null>(null);
  protected readonly stepUpToken = signal<string | null>(null);
  private stepUpExpiresAt = 0;
  protected readonly needsStepUp = signal(true);
  protected readonly code = signal('');
  protected readonly verification = signal<Verification | null>(null);
  protected readonly verificationNote = signal('');
  protected readonly ticket = signal('');
  protected readonly reason = signal('');
  protected readonly busy = signal(false);
  protected readonly actionError = signal<ClientError | null>(null);

  protected readonly loginStates = LOGIN_STATE;
  protected readonly blockReasons = BLOCK_REASON;
  protected readonly alertLabel = ALERT_LABEL;
  protected readonly categoryLabel = CATEGORY_LABEL;
  protected readonly categories = Object.keys(CATEGORY_LABEL) as SecurityAuditView['category'][];
  protected readonly eventLabel = (t: string) => EVENT_LABEL[t] ?? t;
  protected readonly dateTime = fmtDateTime;
  protected readonly rel = fmtRelative;
  protected teamLabel(team: string) {
    return ({ cs: 'Customer Support', risk: 'Risk', finops: 'FinOps', security: 'Security Admin', techops: 'Tech Ops', admin: 'Prototype admin', sales: 'Customer Support' } as Record<string, string>)[team] ?? team;
  }

  protected readonly role = this.roles.userSecurityRole;
  protected readonly roleName = computed(() => (this.role() ? ROLE_NAME[this.role()!] : ''));
  protected readonly openAlerts = computed(() => this.data()?.alerts.filter((a) => a.status === 'open').length ?? 0);
  /** Rows in the selected population (Security Admin can switch between staff and merchant users). */
  private readonly inPopulation = computed(() => {
    const list = this.data()?.users ?? [];
    if (this.role() !== 'security') return list;
    return list.filter((u) => (this.population() === 'staff' ? !!u.staffTeam : !u.staffTeam));
  });
  protected readonly blockedCount = computed(() => this.inPopulation().filter((u) => u.loginState === 'BLOCKED').length);
  protected readonly users = computed(() => {
    const q = this.query().trim().toLowerCase();
    let list = this.inPopulation();
    if (this.blockedOnly()) list = list.filter((u) => u.loginState === 'BLOCKED');
    if (q) list = list.filter((u) => [u.name, u.loginId, u.email, u.accountId, u.accountName].join(' ').toLowerCase().includes(q));
    // Blocked users first: they are the ones waiting for help.
    return [...list].sort((a, b) => Number(b.loginState === 'BLOCKED') - Number(a.loginState === 'BLOCKED'));
  });
  protected readonly audit = computed(() => (this.category() ? this.auditRows().filter((e) => e.category === this.category()) : this.auditRows()));

  constructor() {
    this.demo.sessionWanted.set(true);
    inject(DestroyRef).onDestroy(() => this.demo.sessionWanted.set(false));
    // Reload whenever the acting role changes; the server decides what each role may see.
    effect(() => {
      this.role();
      // A different role is a different hat: confirm identity again before acting.
      this.stepUpToken.set(null);
      this.stepUpExpiresAt = 0;
      void this.load();
    });
  }

  protected async load() {
    if (!this.role()) {
      this.loading.set(false);
      return;
    }
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const [overview, audit] = await Promise.all([this.api.overview(), this.api.audit()]);
      this.data.set(overview);
      this.auditRows.set(audit);
    } catch (e) {
      this.loadError.set(toClientError(e));
    } finally {
      this.loading.set(false);
    }
  }

  protected isSelf(u: SecurityUserRow) {
    return u.userId === this.session()?.user.id;
  }

  protected userById(userId: string | null) {
    return userId ? (this.data()?.users.find((u) => u.userId === userId) ?? null) : null;
  }

  protected canUnblock(u: SecurityUserRow) {
    return u.canAct && !this.isSelf(u) && u.loginState === 'BLOCKED';
  }

  protected canReset(u: SecurityUserRow) {
    return u.canAct && !this.isSelf(u) && u.enrolledAt !== null && u.loginState !== 'PENDING_ACTIVATION';
  }

  protected caseKind(c: RecoveryCaseView) {
    return c.kind === 'mfa_reset' ? 'Authenticator reset' : 'Unblock';
  }

  // ---------------------------------------------------------------- actions

  protected open(kind: ActionKind, user: SecurityUserRow) {
    this.action.set({ kind, user });
    this.code.set('');
    this.verification.set(null);
    this.verificationNote.set('');
    this.ticket.set('');
    this.reason.set('');
    this.actionError.set(null);
    this.needsStepUp.set(!this.stepUpToken() || Date.now() > this.stepUpExpiresAt - 15_000);
  }

  protected close() {
    if (!this.busy()) this.action.set(null);
  }

  protected onCode(value: string, el: HTMLInputElement) {
    const digits = value.replace(/\D/g, '').slice(0, 6);
    if (digits !== value) el.value = digits;
    this.code.set(digits);
    this.actionError.set(null);
  }

  protected async confirmIdentity() {
    if (this.code().length !== 6 || this.busy()) return;
    this.busy.set(true);
    this.actionError.set(null);
    try {
      const res = await this.api.stepUp(this.code());
      this.stepUpToken.set(res.stepUpToken);
      this.stepUpExpiresAt = Date.now() + res.expiresInSec * 1000;
      this.needsStepUp.set(false);
    } catch (e) {
      this.actionError.set(toClientError(e));
    } finally {
      this.code.set('');
      this.busy.set(false);
    }
  }

  protected canSubmit(): boolean {
    return !!this.action() && !this.busy() && !!this.verification() && !!this.ticket().trim() && !!this.reason().trim();
  }

  protected submitLabel(a: Action) {
    if (this.verification() === 'NOT_VERIFIED') return 'Record as not verified';
    return a.kind === 'reset' ? 'Reset authenticator' : 'Unblock sign-in';
  }

  protected async submit() {
    const a = this.action();
    const token = this.stepUpToken();
    if (!a || !token || !this.canSubmit()) return;
    this.busy.set(true);
    this.actionError.set(null);
    const body = { ticket: this.ticket().trim(), verification: this.verification()!, verificationNote: this.verificationNote().trim(), reason: this.reason().trim(), stepUpToken: token };
    try {
      const c = a.kind === 'reset' ? await this.api.resetAuthenticator(a.user.userId, body) : await this.api.unblock(a.user.userId, body);
      if (c.outcome === 'rejected') {
        this.flash(`${c.id} recorded as not verified. Nothing changed for ${a.user.name}.`, true);
      } else {
        const done = c.kind === 'mfa_reset' ? `Authenticator reset for ${a.user.name}. They'll set up a new one at next sign-in.` : `${a.user.name} is unblocked and can sign in again.`;
        const mail = c.notification === 'failed' ? ` The email to ${c.email} couldn't be sent, so tell them another way.` : ` We emailed ${c.email}.`;
        this.flash(`${c.id}: ${done}${mail}`, c.notification === 'failed');
      }
      this.action.set(null);
      await this.load();
    } catch (e) {
      const err = toClientError(e);
      if (err.code === 'STEP_UP_REQUIRED') {
        this.stepUpToken.set(null);
        this.needsStepUp.set(true);
      }
      this.actionError.set(err);
    } finally {
      this.busy.set(false);
    }
  }

  protected actionErrorText(): string | null {
    const e = this.actionError();
    if (!e) return null;
    const left = 'attemptsRemaining' in e ? e.attemptsRemaining : undefined;
    switch (e.code) {
      case 'MFA_CODE_INVALID':
        return `That code is incorrect or has expired.${left ? ` ${left} attempt${left === 1 ? '' : 's'} left before your own sign-in is blocked.` : ''}`;
      case 'MFA_CODE_REUSED':
        return 'That code was already used. Wait for the next code, then enter it.';
      case 'MFA_BLOCKED':
        return 'Your own sign-in is now blocked after 3 incorrect codes. Ask a colleague to unblock you.';
      case 'STEP_UP_REQUIRED':
        return 'Your identity confirmation expired. Enter a new code to continue.';
      case 'NOT_BLOCKED':
        return 'This user isn’t blocked any more. Refresh to see the latest status.';
      case 'NOT_ENROLLED':
        return 'This user has no authenticator to reset. They’ll set one up when they next sign in.';
      case 'ACCOUNT_SUSPENDED':
        return 'This account is suspended or disabled. Unblocking can’t reactivate it; that’s a separate account decision.';
      case 'ROLE_NOT_PERMITTED':
        return 'Your team can’t act on this user, and nobody can act on their own account.';
      case 'VALIDATION_FAILED':
        return 'Complete all required fields.';
      case 'NETWORK_ERROR':
        return 'You appear to be offline. Check your connection and try again.';
      default:
        return 'Something went wrong. Please try again.';
    }
  }

  private flash(text: string, warn = false) {
    this.toast.set({ text, warn });
    setTimeout(() => this.toast.set(null), 8000);
  }
}
