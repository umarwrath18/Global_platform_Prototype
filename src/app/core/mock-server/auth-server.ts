import {
  AccountSecurityView,
  AccountStatus,
  ApiErrorBody,
  ApiErrorCode,
  AuthenticatorEnrolment,
  BlockReason,
  CountryAccess,
  LoginState,
  LoginResponse,
  MfaStage,
  OtpRequestResponse,
  OtpVerifyResponse,
  RecoveryCaseView,
  ReplaceAuthenticatorStart,
  SecurityAuditView,
  SecurityNoticeView,
  SecurityOverview,
  SessionView,
  SignedInResponse,
  StepUpResponse,
  UserStatus,
  WorkspaceContext,
} from '../api/models';
import { checkPassword } from '../api/password-policy';
import type { PasskeyOptions, PasskeyView, SecurityAlertView } from '../api/models';
import { AssertionJson, AttestationJson, b64urlDecode, b64urlEncode, checkAuthData, checkClientData, COSE_ES256, COSE_RS256, decodePasskeyCode, verifyAssertionSignature, WebAuthnError } from './webauthn';
import { constantTimeEqual, DEFAULT_PBKDF2_ITERATIONS, hashPassword, randomOtp, randomToken, sha256Hex, verifyPassword } from './crypto';
import { BASE_CURRENCY, COUNTRY_CATALOGUE, DEMO_PASSWORD, ROLES, SEED_ACCOUNTS, SEED_USERS, SeedAccount, SeedUser, StaffTeam } from './seed';
import { generateTotpSecret, otpauthUri, SecretVault, secondsLeftInStep, TOTP, totpAt, verifyTotp } from './totp';

/**
 * Events shown in the security audit log, by category. Recovery (resets, unblocks) is kept apart
 * from routine sign-in and MFA activity (FR-08). Codes, secrets and passwords are never recorded.
 */
const SECURITY_EVENT_CATEGORY: Record<string, SecurityAuditView['category']> = {
  MFA_ROLLOUT_SESSIONS_REVOKED: 'signin',
  MFA_REGISTRATION_STARTED: 'signin',
  MFA_REGISTRATION_COMPLETED: 'signin',
  MFA_SETUP_CODE_FAILED: 'signin',
  MFA_VERIFIED: 'signin',
  MFA_CODE_FAILED: 'signin',
  MFA_CODE_REUSED: 'signin',
  LOGIN_FAILED: 'signin',
  LOGIN_LOCKED_TEMPORARILY: 'block',
  LOGIN_BLOCKED_LOCKED: 'block',
  MFA_BLOCKED: 'block',
  ACCOUNT_BLOCKED: 'block',
  LOGIN_BLOCKED_MFA: 'block',
  TECH_ALERT_RAISED: 'block',
  SESSIONS_INVALIDATED: 'block',
  AUTHENTICATOR_CHANGE_STARTED: 'device_change',
  AUTHENTICATOR_CHANGE_CODE_FAILED: 'device_change',
  AUTHENTICATOR_CHANGE_BLOCKED: 'device_change',
  AUTHENTICATOR_CHANGE_EXPIRED: 'device_change',
  AUTHENTICATOR_CHANGE_ABANDONED: 'device_change',
  AUTHENTICATOR_REPLACED: 'device_change',
  ADMIN_STEP_UP_VERIFIED: 'recovery',
  RECOVERY_VERIFICATION_RECORDED: 'recovery',
  RECOVERY_REJECTED: 'recovery',
  MFA_RESET: 'recovery',
  ACCOUNT_UNBLOCKED: 'recovery',
  // Records from before this release.
  MFA_BLOCK_WAIVED: 'recovery',
  MFA_RESET_REQUESTED: 'recovery',
  IDENTITY_VERIFIED: 'recovery',
  AUTHENTICATOR_REPLACEMENT_STARTED: 'device_change',
  PASSKEY_ADDED: 'passkey',
  PASSKEY_REMOVED: 'passkey',
  PASSKEY_FAILED: 'passkey',
  PASSKEY_LOCKED: 'passkey',
  PASSKEY_COUNTER_ANOMALY: 'passkey',
  NOTIFICATION_SENT: 'notification',
  NOTIFICATION_FAILED: 'notification',
};

/** Who may recover and unblock: Customer Support and Tech Ops for merchant users, Security Admin for Mobi staff. */
type AdminRole = 'cs' | 'techops' | 'security';
const ADMIN_ROLE_LABEL: Record<AdminRole, string> = { cs: 'Customer Support', techops: 'Tech Ops', security: 'Security Admin' };

// Simulated Mobi authentication backend. It runs in the browser for the prototype,
// but is written as the server would be: every rule is enforced here, never only in the UI.

export const AUTH_POLICY = {
  sessionIdleMs: 30 * 60_000,
  sessionAbsoluteMs: 12 * 60 * 60_000,
  /** PD-05: 5 wrong passwords within 15 minutes → locked for 15 minutes. */
  loginFreeAttempts: 5,
  loginWindowMs: 15 * 60_000,
  loginLockMs: 15 * 60_000,
  /** PD-05: a Security alert when one login ID sees 10 failed attempts within 30 minutes. */
  loginAlertAttempts: 10,
  loginAlertWindowMs: 30 * 60_000,
  /** PD-06: 5 failed passkey checks within 15 minutes → passkeys off for 15 minutes (password + code still work). */
  passkeyMaxFailures: 5,
  passkeyWindowMs: 15 * 60_000,
  passkeyLockMs: 15 * 60_000,
  /** PD-20: security audit records are kept at least 12 months. */
  auditRetentionMs: 400 * 86_400_000,
  otpTtlMs: 10 * 60_000,
  otpMaxAttempts: 5,
  otpResendCooldownMs: 60_000,
  otpMaxSendsPerHour: 5,
  resetTokenTtlMs: 10 * 60_000,
} as const;

/** Two-factor authentication rules (PRD: Merchant Portal MFA, Phase 1). */
export const MFA_POLICY = {
  /** FR-10: the 3rd consecutive wrong code blocks sign-in until an authorised team unblocks it. */
  maxConsecutiveFailures: 3,
  /** FR-09: authenticator change. 3 tries per code, a 15-minute wait after the 3rd failure, 5 minutes to verify the new one. */
  deviceChangeAttempts: 3,
  deviceChangeCooldownMs: 15 * 60_000,
  deviceChangeSetupMs: 5 * 60_000,
  /** How long the password-verified, second-factor-pending step stays valid. */
  challengeTtlMs: 5 * 60_000,
  /** Wrong codes allowed while confirming a NEW authenticator (setup / replacement) before starting again. */
  setupMaxAttempts: 5,
  /** How long an admin's "confirm it's you" check, or a started replacement, stays valid. */
  stepUpTtlMs: 5 * 60_000,
} as const;

/** 9: fixed teams per login, team logins added, Thailand / Philippines removed from GA-1001. */
/** First page after sign-in for teams whose work isn't on the Dashboard. */
const TEAM_LANDING: Partial<Record<string, string>> = { techops: '/partners', security: '/security/users' };

/**
 * 11: Customer Support took over Sales / Operations (the Sales login moves to Customer Support).
 * 12: Mobi Support removed (CS and Tech Ops recover merchant users); recovery cases; sign-in blocks.
 */
const DB_VERSION = 12;


interface AccountRec extends SeedAccount {
  /** GMID that created this account at go-live. Only on accounts created after this field existed. */
  merchantId?: string;
}
interface UserRec extends Omit<SeedUser, 'status'> {
  status: UserStatus;
  passwordHash: string;
  passwordChangedAt: number;
  /** Merchant Portal owner invitation: the user sets their own password with a one-time link. */
  invite?: InviteRec;
  /** PD-22: when the passkey suggestion was dismissed (never shown automatically again). */
  passkeyPromptDismissedAt?: number;
  /** The Merchant Portal login that owns the business's account (one login per business for now). */
  owner?: boolean;
}
interface InviteRec {
  tokenHash: string;
  expiresAt: number;
  sentAt: number;
  sentBy: string;
  sends: number;
  acceptedAt: number | null;
}

/** Merchant Portal access for a merchant, as Customer Support sees it. Never includes the link. */
export interface MerchantAccess {
  state: 'none' | 'invited' | 'expired' | 'active';
  loginId: string | null;
  name: string | null;
  email: string | null;
  accountId: string | null;
  sentAt: number | null;
  sentBy: string | null;
  sends: number;
  expiresAt: number | null;
  acceptedAt: number | null;
  mfaSetUp: boolean;
}

/** Invitation links work once, for 72 hours. */
export const INVITE_TTL_MS = 72 * 3600_000;
interface SessionRec {
  tokenHash: string;
  userId: string;
  createdAt: number;
  lastSeenAt: number;
  absoluteExpiresAt: number;
}
/** Remembers why a session was revoked so the client can explain the sign-out. */
interface RevokedSessionRec {
  tokenHash: string;
  reason: ApiErrorCode;
  at: number;
}
interface OtpRec {
  requestId: string;
  email: string;
  userId: string | null;
  codeHash: string | null;
  expiresAt: number;
  attempts: number;
  status: 'pending' | 'verified' | 'locked';
  lastSentAt: number;
}
interface ResetRec {
  tokenHash: string;
  userId: string;
  expiresAt: number;
  used: boolean;
}
interface ThrottleRec {
  /** Old field (before PD-05), kept so stored data still reads. */
  failures: number;
  lockedUntil: number;
  /** Wrong passwords inside the 15-minute window. */
  failedAt?: number[];
  /** A temporary lock was applied and no successful sign-in since: the next wrong password blocks (FR-10). */
  lockedOnce?: boolean;
  /** Every failed or refused attempt inside the 30-minute alert window. */
  attemptsAt?: number[];
  alertedAt?: number;
}
/**
 * A user's second factor. The secret is only ever stored encrypted. There are no recovery codes:
 * a user who loses their authenticator contacts Mobi Support for an admin-assisted reset (FR-04/FR-05).
 */
interface MfaRec {
  status: 'not_enrolled' | 'active';
  secretEnc: string | null;
  enrolledAt: number | null;
  lastUsedAt: number | null;
  /** Last accepted TOTP time step, so each code works only once. */
  lastStep: number;
  /** Consecutive failed second-factor checks. */
  failures: number;
  blockedAt: number | null;
  blockReason?: BlockReason | null;
  /** FR-09: failed checks of the current authenticator in this change attempt, and the wait after 3. */
  deviceChange?: { currentFailures: number; cooldownUntil: number };
  /** PD-06: recent failed passkey checks and the time passkeys are off until. */
  passkeyFailures?: number[];
  passkeyLockedUntil?: number;
}
/** Password verified, second factor pending. No session exists yet. */
interface ChallengeRec {
  tokenHash: string;
  userId: string;
  stage: MfaStage;
  expiresAt: number;
  /** New authenticator being registered during setup, encrypted. */
  pendingSecretEnc: string | null;
  setupAttempts: number;
}
/** A fresh second-factor check made while signed in: admin actions, or a started authenticator replacement. */
interface StepUpRec {
  tokenHash: string;
  userId: string;
  /** admin: User security actions · replace: authenticator replacement · pricing: settlement, USD fee and deactivation changes. */
  purpose: 'admin' | 'replace' | 'pricing';
  expiresAt: number;
  pendingSecretEnc: string | null;
  attempts: number;
}
interface ResetRequestRec {
  id: string;
  userId: string;
  status: 'open' | 'completed';
  reason: string;
  reference: string;
  requestedBy: string;
  requestedAt: number;
  completedBy: string | null;
  completedAt: number | null;
  verificationMethod: string | null;
}
interface AlertRec {
  id: string;
  at: number;
  /** Null when the login ID that was tried doesn't exist. */
  userId: string | null;
  accountId: string;
  type?: SecurityAlertView['type'];
  /** Login ID tried (for unknown IDs). */
  subject?: string;
  summary?: string;
  failedAttempts: number;
  status: 'open' | 'resolved';
  resolvedBy: string | null;
  resolvedAt: number | null;
  resolution: string | null;
  /** Email to the Tech team (simulated: recorded, not sent). Absent on alerts raised before it existed. */
  email?: { to: string; subject: string; status: 'simulated' };
}

/** One recovery or unblock action (FR-08 / FR-10), identified by its Recovery Request ID. */
interface RecoveryCaseRec {
  id: string;
  kind: 'mfa_reset' | 'unblock';
  userId: string;
  userType: 'merchant' | 'staff';
  ticket: string;
  verification: 'VERIFIED' | 'NOT_VERIFIED';
  verificationNote: string;
  reason: string;
  outcome: 'completed' | 'rejected';
  blockReason: BlockReason | null;
  by: string;
  at: number;
  notification: 'sent' | 'failed' | null;
}
/** A security email to a user, with its delivery outcome (FR-09.17 / FR-10.18). */
interface NoticeRec {
  id: string;
  userId: string;
  at: number;
  to: string;
  subject: string;
  body: string;
  delivery: 'sent' | 'failed';
  failureReason: string | null;
}

/** Security / Tech monitoring mailbox for security alerts. */
export const TECH_ALERT_MAILBOX = 'tech-alerts@mobi.xyz';

export interface AuditEvent {
  at: number;
  type: string;
  userId?: string;
  accountId?: string;
  detail?: string;
  /** Who performed an administrative action (name and acting role). */
  actor?: string;
  reason?: string;
}
interface Db {
  version: number;
  accounts: AccountRec[];
  users: UserRec[];
  sessions: SessionRec[];
  revokedSessions: RevokedSessionRec[];
  otps: OtpRec[];
  resets: ResetRec[];
  loginThrottle: Record<string, ThrottleRec>;
  otpSends: Record<string, number[]>;
  audit: AuditEvent[];
  mfa: Record<string, MfaRec>;
  challenges: ChallengeRec[];
  stepUps: StepUpRec[];
  /** Before version 12: Mobi Support's reset requests (kept only for old data). */
  resetRequests: ResetRequestRec[];
  alerts: AlertRec[];
  cases?: RecoveryCaseRec[];
  notices?: NoticeRec[];
  /** Absent in data saved before passkeys. */
  passkeys?: PasskeyRec[];
  webauthnChallenges?: WebAuthnChallengeRec[];
}

export interface ServerResponse<T = unknown> {
  status: number;
  body: T | ApiErrorBody | null;
}

export interface DemoEmail {
  to: string;
  subject: string;
  /** Invitation emails: a one-time link (shown in the prototype's email preview). */
  link?: string;
  linkLabel?: string;
  /** Shown as an SMS preview instead of an email. */
  channel?: 'email' | 'sms';
  /** One-time code emails (password recovery). */
  code?: string;
  expiresInMin?: number;
  /** Security notification emails (authenticator replaced, 2FA reset). */
  body?: string;
}

export interface AuthServerOptions {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  storageKey?: string;
  now?: () => number;
  pbkdf2Iterations?: number;
  /** Stand-in for the configured email service. */
  sendEmail: (email: DemoEmail) => void;
  /**
   * Each internal login works only as its team (`SeedUser.team`); only the prototype admin may
   * switch. The app turns this on; tests that switch teams with one login leave it off.
   */
  fixedTeams?: boolean;
  /** Looks up a merchant's legal name for merchant users' sessions. */
  merchantName?: (merchantId: string) => string | null;
  /** WebAuthn relying party: the site passkeys are bound to. Defaults to the page's origin. */
  webauthn?: () => { rpId: string; origin: string };
}

interface PasskeyRec {
  id: string;
  userId: string;
  name: string;
  /** SPKI public key (base64url). The private key never leaves the user's device. */
  publicKey: string;
  alg: number;
  signCount: number;
  transports: string[];
  createdAt: number;
  lastUsedAt: number | null;
}
interface WebAuthnChallengeRec {
  challenge: string;
  purpose: 'register' | 'login' | 'step_up';
  userId: string | null;
  expiresAt: number;
}
const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PASSKEYS = 10;

class HttpError {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody,
  ) {}
}

const fail = (status: number, code: ApiErrorCode, extra: Omit<ApiErrorBody, 'code'> = {}): never => {
  throw new HttpError(status, { code, ...extra });
};

const emptyMfa = (): MfaRec => ({
  status: 'not_enrolled',
  secretEnc: null,
  enrolledAt: null,
  lastUsedAt: null,
  lastStep: -1,
  failures: 0,
  blockedAt: null,
});

const normaliseLoginId = (v: unknown) => (typeof v === 'string' ? v.trim().toUpperCase() : '');
const normaliseEmail = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class AuthServer {
  private readonly storageKey: string;
  private readonly now: () => number;
  private readonly iterations: number;
  private seeded: Promise<void> | null = null;
  private dummyHash: Promise<string> | null = null;
  /** Encrypts authenticator secrets at rest; only this service can decrypt them. */
  private readonly vault: SecretVault;

  constructor(private readonly opts: AuthServerOptions) {
    this.storageKey = opts.storageKey ?? 'mobi.gp.mockdb';
    this.now = opts.now ?? Date.now;
    this.iterations = opts.pbkdf2Iterations ?? DEFAULT_PBKDF2_ITERATIONS;
    this.vault = new SecretVault(opts.storage, `${this.storageKey}.kms`);
  }

  // ---------------------------------------------------------------- routing

  async handle(method: string, path: string, body: any, token: string | null, roleHeader: string | null = null): Promise<ServerResponse> {
    await this.ensureSeeded();
    try {
      const route = `${method.toUpperCase()} ${path.split('?')[0]}`;
      const query = new URLSearchParams(path.split('?')[1] ?? '');
      const userAction = /^POST \/api\/security\/users\/([^/]+)\/(reset|unblock)$/.exec(route);
      if (userAction) {
        return { status: 200, body: await this.recover(token, roleHeader, decodeURIComponent(userAction[1]), userAction[2] === 'reset' ? 'mfa_reset' : 'unblock', body) };
      }
      switch (route) {
        case 'POST /api/auth/passkey/options':
          return { status: 200, body: await this.passkeyOptions(token, body) };
        case 'POST /api/auth/passkey/login':
          return { status: 200, body: await this.passkeyLogin(body) };
        case 'POST /api/account/security/passkeys':
          return { status: 201, body: await this.addPasskey(token, body) };
        case 'POST /api/account/security/passkey-prompt/dismiss':
          return { status: 204, body: await this.dismissPasskeyPrompt(token) };
        case 'POST /api/account/security/passkeys/remove':
          return { status: 200, body: await this.removePasskey(token, body) };
        case 'POST /api/auth/login':
          return { status: 200, body: await this.login(body) };
        case 'POST /api/auth/mfa/setup':
          return { status: 200, body: await this.setupStart(body) };
        case 'POST /api/auth/mfa/setup/verify':
          return { status: 200, body: await this.setupVerify(body) };
        case 'POST /api/auth/mfa/verify':
          return { status: 200, body: await this.verifyLoginCode(body) };
        case 'GET /api/account/security':
          return { status: 200, body: await this.accountSecurity(token) };
        case 'POST /api/account/security/authenticator/replace':
          return { status: 200, body: await this.replaceStart(token, body) };
        case 'POST /api/account/security/authenticator/replace/confirm':
          return { status: 204, body: await this.replaceConfirm(token, body) };
        case 'GET /api/security/overview':
          return { status: 200, body: await this.securityOverview(token, roleHeader) };
        case 'GET /api/security/audit':
          return { status: 200, body: await this.securityAudit(token, roleHeader) };
        case 'POST /api/security/step-up':
          return { status: 200, body: await this.adminStepUp(token, roleHeader, body) };
        case 'POST /api/auth/logout':
          return { status: 204, body: await this.logout(token) };
        case 'GET /api/auth/session':
          return { status: 200, body: await this.getSession(token, query.get('touch') !== 'false') };
        case 'GET /api/workspace/context':
          return { status: 200, body: await this.workspaceContext(token, query.get('country')) };
        case 'POST /api/auth/password/otp':
          return { status: 202, body: await this.requestOtp(body) };
        case 'POST /api/auth/password/otp/resend':
          return { status: 202, body: await this.resendOtp(body) };
        case 'POST /api/auth/password/otp/verify':
          return { status: 200, body: await this.verifyOtp(body) };
        case 'POST /api/auth/password/reset':
          return { status: 204, body: await this.resetPassword(body) };
        case 'GET /api/auth/invite':
          return { status: 200, body: await this.inviteInfo(query.get('token')) };
        case 'POST /api/auth/invite/accept':
          return { status: 200, body: await this.acceptInvite(body) };
        default:
          return fail(404, 'NOT_FOUND');
      }
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: e.body };
      throw e;
    }
  }

  // ----------------------------------------------------------------- login

  private async login(body: any): Promise<LoginResponse> {
    const loginId = normaliseLoginId(body?.loginId);
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!loginId || !password || loginId.length > 64 || password.length > 256) fail(400, 'VALIDATION_FAILED');

    const db = this.load();
    const user = db.users.find((u) => u.loginId.toUpperCase() === loginId);
    if (user?.demo === 'service-outage') fail(503, 'SERVICE_UNAVAILABLE');

    // Throttle is keyed on the submitted ID, whether or not it exists, so lockout and blocking
    // behave the same for unknown IDs and don't reveal which IDs are registered.
    const t: ThrottleRec = db.loginThrottle[loginId] ?? { failures: 0, lockedUntil: 0 };
    const now = this.now();
    t.attemptsAt = (t.attemptsAt ?? []).filter((x) => now - x < AUTH_POLICY.loginAlertWindowMs);
    if (t.lockedUntil > now) {
      t.attemptsAt.push(now);
      db.loginThrottle[loginId] = t;
      this.audit(db, 'LOGIN_BLOCKED_LOCKED', { userId: user?.id, accountId: user?.accountId });
      this.passwordAlert(db, t, loginId, user);
      this.save(db);
      fail(429, 'LOGIN_LOCKED', { retryAfterSec: Math.ceil((t.lockedUntil - now) / 1000) });
    }

    // Always run a hash comparison to keep response timing similar for unknown IDs.
    const ok = user
      ? await verifyPassword(password, user.passwordHash)
      : (await verifyPassword(password, await this.getDummyHash()), false);

    if (!ok) {
      t.attemptsAt.push(now);
      this.audit(db, 'LOGIN_FAILED', { userId: user?.id, accountId: user?.accountId, detail: user ? 'bad_password' : 'unknown_id' });
      // FR-10: a wrong password after a temporary lock blocks sign-in (PASSWORD_FAILURE).
      if (t.lockedOnce) {
        db.loginThrottle[loginId] = { failures: 0, lockedUntil: 0, attemptsAt: t.attemptsAt, alertedAt: t.alertedAt };
        if (user && !db.mfa[user.id].blockedAt) this.blockUser(db, user, 'PASSWORD_FAILURE', 'wrong password after a temporary lock');
        this.passwordAlert(db, db.loginThrottle[loginId], loginId, user);
        this.save(db);
        fail(423, 'MFA_BLOCKED', { blockReason: 'PASSWORD_FAILURE' });
      }
      t.failedAt = [...(t.failedAt ?? []).filter((x) => now - x < AUTH_POLICY.loginWindowMs), now];
      t.failures = t.failedAt.length;
      if (t.failedAt.length >= AUTH_POLICY.loginFreeAttempts) {
        t.lockedUntil = now + AUTH_POLICY.loginLockMs;
        t.lockedOnce = true;
        t.failedAt = [];
        this.audit(db, 'LOGIN_LOCKED_TEMPORARILY', { userId: user?.id, accountId: user?.accountId, detail: `${AUTH_POLICY.loginFreeAttempts} wrong passwords in 15 minutes; locked 15 minutes` });
      }
      db.loginThrottle[loginId] = t;
      this.passwordAlert(db, t, loginId, user);
      this.save(db);
      if (t.lockedUntil > now) fail(429, 'LOGIN_LOCKED', { retryAfterSec: Math.ceil((t.lockedUntil - now) / 1000) });
      const remaining = AUTH_POLICY.loginFreeAttempts - t.failedAt.length;
      fail(401, 'INVALID_CREDENTIALS', remaining <= 2 ? { attemptsRemaining: remaining } : {});
    }

    // Credentials are valid from here on, so account status can be disclosed safely.
    delete db.loginThrottle[loginId];
    const u = user!;
    const account = db.accounts.find((a) => a.id === u.accountId)!;
    const denial = this.statusDenial(account.status, u.status);
    if (denial) {
      this.audit(db, 'LOGIN_DENIED', { userId: u.id, accountId: account.id, detail: denial });
      this.save(db);
      fail(403, denial);
    }

    // Each app (Global Platform, Merchant Portal) only signs in its own kind of user.
    const userPortal = u.portal === 'merchant' ? 'merchant' : 'internal';
    if ((body?.portal === 'internal' || body?.portal === 'merchant') && body.portal !== userPortal) {
      this.audit(db, 'LOGIN_WRONG_PORTAL', { userId: u.id, accountId: account.id, detail: `${userPortal}_user_at_${body.portal}_portal` });
      this.save(db);
      fail(403, 'WRONG_PORTAL');
    }

    // FR-01/FR-03: a correct password never creates a session on its own.
    const mfa = db.mfa[u.id];
    if (mfa.blockedAt) {
      // FR-10.4: blocked even with the correct password.
      this.audit(db, 'LOGIN_BLOCKED_MFA', { userId: u.id, accountId: account.id, detail: mfa.blockReason ?? 'TOTP_FAILURE' });
      this.save(db);
      fail(423, 'MFA_BLOCKED', { blockReason: mfa.blockReason ?? 'TOTP_FAILURE' });
    }
    this.audit(db, 'LOGIN_PASSWORD_VERIFIED', { userId: u.id, accountId: account.id });
    return this.createChallenge(db, u, mfa.status === 'active' ? 'verify' : 'setup');
  }

  // ------------------------------------------------- second factor at sign-in

  private async createChallenge(db: Db, user: UserRec, stage: MfaStage): Promise<LoginResponse> {
    const token = randomToken();
    db.challenges = db.challenges.filter((c) => c.userId !== user.id && c.expiresAt > this.now());
    db.challenges.push({ tokenHash: await sha256Hex(token), userId: user.id, stage, expiresAt: this.now() + MFA_POLICY.challengeTtlMs, pendingSecretEnc: null, setupAttempts: 0 });
    this.save(db);
    return { challengeToken: token, stage, expiresInSec: MFA_POLICY.challengeTtlMs / 1000, user: { name: user.name, loginId: user.loginId } };
  }

  private async requireChallenge(db: Db, token: unknown, stages: MfaStage[]) {
    const hash = typeof token === 'string' && token ? await sha256Hex(token) : '';
    const rec = db.challenges.find((c) => c.tokenHash === hash);
    if (!rec || rec.expiresAt <= this.now()) {
      if (rec) {
        db.challenges = db.challenges.filter((c) => c !== rec);
        this.save(db);
      }
      fail(410, 'MFA_CHALLENGE_EXPIRED');
    }
    const r = rec!;
    if (!stages.includes(r.stage)) fail(409, 'MFA_STAGE_INVALID');
    const user = db.users.find((u) => u.id === r.userId)!;
    const account = db.accounts.find((a) => a.id === user.accountId)!;
    const denial = this.statusDenial(account.status, user.status);
    if (denial) {
      db.challenges = db.challenges.filter((c) => c !== r);
      this.save(db);
      fail(403, denial);
    }
    const mfa = db.mfa[user.id];
    if (mfa.blockedAt) fail(423, 'MFA_BLOCKED', { blockReason: mfa.blockReason ?? 'TOTP_FAILURE' });
    return { rec: r, user, account, mfa };
  }

  /** Starts (or re-shows) first-time registration of an authenticator. */
  private async setupStart(body: any): Promise<AuthenticatorEnrolment> {
    const db = this.load();
    const { rec, user, account } = await this.requireChallenge(db, body?.challengeToken, ['setup']);
    if (!rec.pendingSecretEnc) {
      rec.pendingSecretEnc = await this.vault.encrypt(generateTotpSecret());
      this.audit(db, 'MFA_REGISTRATION_STARTED', { userId: user.id, accountId: account.id });
      this.save(db);
    }
    return this.enrolment(await this.vault.decrypt(rec.pendingSecretEnc), user);
  }

  /**
   * FR-02: 2FA is activated only when a valid code from the new authenticator is verified here.
   * Activation completes sign-in: the session is created now.
   */
  private async setupVerify(body: any): Promise<SignedInResponse> {
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) fail(400, 'VALIDATION_FAILED');
    const db = this.load();
    const { rec, user, account, mfa } = await this.requireChallenge(db, body?.challengeToken, ['setup']);
    if (!rec.pendingSecretEnc) fail(409, 'MFA_STAGE_INVALID');
    const secret = await this.vault.decrypt(rec.pendingSecretEnc!);
    const { step } = await verifyTotp(secret, code, this.now(), -1);
    if (step === null) {
      rec.setupAttempts += 1;
      this.audit(db, 'MFA_SETUP_CODE_FAILED', { userId: user.id, accountId: account.id });
      if (rec.setupAttempts >= MFA_POLICY.setupMaxAttempts) {
        db.challenges = db.challenges.filter((c) => c !== rec);
        this.save(db);
        fail(429, 'MFA_SETUP_ATTEMPTS_EXCEEDED');
      }
      this.save(db);
      fail(400, 'MFA_CODE_INVALID', { attemptsRemaining: MFA_POLICY.setupMaxAttempts - rec.setupAttempts });
    }

    mfa.status = 'active';
    mfa.secretEnc = rec.pendingSecretEnc;
    mfa.enrolledAt = this.now();
    mfa.lastUsedAt = this.now();
    mfa.lastStep = step!;
    mfa.failures = 0;
    db.challenges = db.challenges.filter((c) => c !== rec);
    this.audit(db, 'MFA_REGISTRATION_COMPLETED', { userId: user.id, accountId: account.id });
    this.audit(db, 'LOGIN_SUCCESS', { userId: user.id, accountId: account.id, detail: 'after_2fa_setup' });
    return this.createSession(db, user);
  }

  /** FR-03: TOTP check at sign-in. */
  private async verifyLoginCode(body: any): Promise<SignedInResponse> {
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) fail(400, 'VALIDATION_FAILED');
    const db = this.load();
    const { rec, user, account } = await this.requireChallenge(db, body?.challengeToken, ['verify']);
    await this.checkCurrentCode(db, user, code, 'sign_in');
    db.challenges = db.challenges.filter((c) => c !== rec);
    this.audit(db, 'LOGIN_SUCCESS', { userId: user.id, accountId: account.id });
    return this.createSession(db, user);
  }

  /**
   * Verifies a code from the user's active authenticator. A wrong code counts towards the
   * block; a code that was already used is refused without counting (it is usually a double submit).
   */
  private async checkCurrentCode(db: Db, user: UserRec, code: string, context: 'sign_in' | 'step_up') {
    const mfa = db.mfa[user.id];
    if (mfa.status !== 'active' || !mfa.secretEnc) fail(409, 'MFA_REQUIRED');
    if (mfa.blockedAt) fail(423, 'MFA_BLOCKED', { blockReason: mfa.blockReason ?? 'TOTP_FAILURE' });
    const { step, replay } = await verifyTotp(await this.vault.decrypt(mfa.secretEnc!), code, this.now(), mfa.lastStep);
    if (step === null) {
      if (replay) {
        this.audit(db, 'MFA_CODE_REUSED', { userId: user.id, accountId: user.accountId, detail: context });
        this.save(db);
        fail(400, 'MFA_CODE_REUSED');
      }
      this.registerFailure(db, user, context);
    }
    mfa.lastStep = step!;
    mfa.lastUsedAt = this.now();
    mfa.failures = 0;
    this.audit(db, 'MFA_VERIFIED', { userId: user.id, accountId: user.accountId, detail: context });
  }

  /** Counts a failed sign-in or step-up code. The 3rd consecutive failure blocks sign-in (FR-10.1). */
  private registerFailure(db: Db, user: UserRec, context: string): never {
    const mfa = db.mfa[user.id];
    mfa.failures += 1;
    this.audit(db, 'MFA_CODE_FAILED', { userId: user.id, accountId: user.accountId, detail: `${context}; consecutive=${mfa.failures}` });
    if (mfa.failures >= MFA_POLICY.maxConsecutiveFailures) {
      this.blockUser(db, user, 'TOTP_FAILURE', `${mfa.failures} consecutive incorrect authenticator codes`);
      this.save(db);
      fail(423, 'MFA_BLOCKED', { blockReason: 'TOTP_FAILURE' });
    }
    this.save(db);
    return fail(400, 'MFA_CODE_INVALID', { attemptsRemaining: MFA_POLICY.maxConsecutiveFailures - mfa.failures });
  }

  /**
   * FR-10: blocks sign-in until Customer Support / Tech Ops (merchants) or Security Admin (staff) unblock it.
   * Every session ends, Security is alerted and the user is emailed. Password, authenticator and status are kept.
   */
  private blockUser(db: Db, user: UserRec, reason: BlockReason, why: string) {
    const mfa = db.mfa[user.id];
    mfa.blockedAt = this.now();
    mfa.blockReason = reason;
    db.challenges = db.challenges.filter((c) => c.userId !== user.id);
    db.stepUps = db.stepUps.filter((s) => s.userId !== user.id);
    const revoked = this.revokeSessions(db, (s) => s.userId === user.id, 'MFA_BLOCKED');
    const alert = this.raiseAlert(db, {
      userId: user.id,
      accountId: user.accountId,
      type: reason === 'TOTP_FAILURE' ? 'MFA_BLOCKED' : 'PASSWORD_BLOCKED',
      failedAttempts: reason === 'TOTP_FAILURE' ? mfa.failures : AUTH_POLICY.loginFreeAttempts + 1,
      subject: user.loginId,
      summary: reason === 'TOTP_FAILURE' ? `Sign-in blocked: ${why}.` : `Sign-in blocked: ${why}.`,
    });
    this.audit(db, 'ACCOUNT_BLOCKED', { userId: user.id, accountId: user.accountId, detail: `${reason}; ${why}; alert=${alert.id}` });
    if (revoked) this.audit(db, 'SESSIONS_INVALIDATED', { userId: user.id, accountId: user.accountId, detail: `${revoked} session(s) ended; account blocked` });
    const team = user.portal === 'merchant' ? 'MOBI Support' : 'the Mobi Security Admin team';
    this.notify(
      db,
      user,
      'Your Mobi account has been blocked',
      reason === 'TOTP_FAILURE'
        ? `Sign-in to ${user.loginId} was blocked after ${MFA_POLICY.maxConsecutiveFailures} unsuccessful authenticator verification attempts. Any open sessions were signed out. Contact ${team} to have the block removed. If these attempts weren't you, tell them.`
        : `Sign-in to ${user.loginId} was blocked after repeated incorrect passwords. Any open sessions were signed out. Contact ${team} to have the block removed. If these attempts weren't you, tell them.`,
    );
  }

  /** Records an alert for Security (in-app, plus an email to the monitoring mailbox, simulated). */
  private raiseAlert(db: Db, a: { userId: string | null; accountId: string; type: NonNullable<AlertRec['type']>; failedAttempts: number; subject: string; summary: string }): AlertRec {
    const label: Record<NonNullable<AlertRec['type']>, string> = {
      MFA_BLOCKED: 'Blocked after incorrect codes',
      PASSWORD_BLOCKED: 'Blocked after incorrect passwords',
      PASSWORD_FAILURES: 'Repeated incorrect passwords',
      PASSKEY_FAILURES: 'Repeated passkey failures',
      PASSKEY_COUNTER: 'Passkey counter went backwards',
    };
    const alert: AlertRec = {
      id: `ALR-${randomToken(4).toUpperCase()}`,
      at: this.now(),
      ...a,
      status: 'open',
      resolvedBy: null,
      resolvedAt: null,
      resolution: null,
      email: { to: TECH_ALERT_MAILBOX, subject: `[Mobi security] ${label[a.type]}: ${a.subject}`, status: 'simulated' },
    };
    db.alerts.unshift(alert);
    db.alerts = db.alerts.slice(0, 500);
    this.audit(db, 'TECH_ALERT_RAISED', { userId: a.userId ?? undefined, accountId: a.accountId || undefined, detail: `${alert.id}; ${a.type}` });
    return alert;
  }

  /** PD-05 / PD-21: 10 failed attempts on one login ID within 30 minutes alerts Security (at most every 30 minutes). */
  private passwordAlert(db: Db, t: ThrottleRec, loginId: string, user: UserRec | undefined) {
    const now = this.now();
    const n = (t.attemptsAt ?? []).length;
    if (n < AUTH_POLICY.loginAlertAttempts || (t.alertedAt && now - t.alertedAt < AUTH_POLICY.loginAlertWindowMs)) return;
    t.alertedAt = now;
    this.raiseAlert(db, {
      userId: user?.id ?? null,
      accountId: user?.accountId ?? '',
      type: 'PASSWORD_FAILURES',
      failedAttempts: n,
      subject: loginId,
      summary: `${n} failed sign-in attempts for ${loginId} in 30 minutes${user ? '' : ' (no login with this ID exists)'}.`,
    });
  }

  // ----------------------------------------------------------------- passkeys

  private rp() {
    return this.opts.webauthn?.() ?? { rpId: location.hostname, origin: location.origin };
  }

  /**
   * One second factor for step-up: a 6-digit authenticator code, or a passkey assertion sent as
   * "passkey:…" (see webauthn.ts). Wrong codes count towards the block; a passkey that doesn't verify
   * is refused (it can't be guessed, so it doesn't count).
   */
  private async checkSecondFactor(db: Db, user: UserRec, code: unknown, context: 'sign_in' | 'step_up') {
    const raw = typeof code === 'string' ? code.trim() : '';
    const assertion = decodePasskeyCode(raw);
    if (assertion) {
      if (db.mfa[user.id]?.blockedAt) fail(423, 'MFA_BLOCKED');
      await this.verifyPasskeyAssertion(db, assertion, 'step_up', user.id);
      this.audit(db, 'MFA_VERIFIED', { userId: user.id, accountId: user.accountId, detail: `${context}; passkey` });
      return;
    }
    if (!/^\d{6}$/.test(raw)) fail(400, 'VALIDATION_FAILED');
    await this.checkCurrentCode(db, user, raw, context);
  }

  /** Challenge (and, for registration or step-up, the user's credentials) for a passkey ceremony. */
  private async passkeyOptions(token: string | null, body: any): Promise<PasskeyOptions> {
    const purpose = body?.purpose === 'register' || body?.purpose === 'step_up' ? body.purpose : 'login';
    // Adding a sign-in method is sensitive: a fresh authenticator code or passkey (5-minute window).
    if (purpose === 'register') await this.stepUp(token, body?.code);
    const db = this.load();
    const { rpId } = this.rp();
    let user: UserRec | null = null;
    if (purpose !== 'login') {
      user = (await this.requireSession(db, token, false)).user;
      if (purpose === 'register') {
        if ((db.passkeys ?? []).filter((p) => p.userId === user!.id).length >= MAX_PASSKEYS) fail(409, 'VALIDATION_FAILED');
      }
    }
    const challenge = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const now = this.now();
    db.webauthnChallenges = [...(db.webauthnChallenges ?? []).filter((c) => c.expiresAt > now).slice(-50), { challenge, purpose, userId: user?.id ?? null, expiresAt: now + PASSKEY_CHALLENGE_TTL_MS }];
    this.save(db);
    const mine = user ? (db.passkeys ?? []).filter((p) => p.userId === user!.id).map((p) => p.id) : [];
    return {
      challenge,
      rpId,
      timeoutMs: PASSKEY_CHALLENGE_TTL_MS,
      credentialIds: mine,
      ...(purpose === 'register' && user ? { user: { id: b64urlEncode(new TextEncoder().encode(user.id)), name: user.loginId, displayName: user.name } } : {}),
    };
  }

  /** Uses up the challenge named in the client data, if it's ours, unexpired and for this purpose. */
  private takeChallenge(db: Db, clientDataB64: unknown, purpose: WebAuthnChallengeRec['purpose'], userId: string | null): WebAuthnChallengeRec {
    let challenge = '';
    try {
      challenge = JSON.parse(new TextDecoder().decode(b64urlDecode(String(clientDataB64)))).challenge ?? '';
    } catch {
      fail(400, 'PASSKEY_INVALID');
    }
    const rec = (db.webauthnChallenges ?? []).find((c) => c.challenge === challenge && c.purpose === purpose && (userId === null || c.userId === userId));
    db.webauthnChallenges = (db.webauthnChallenges ?? []).filter((c) => c !== rec);
    if (!rec || rec.expiresAt <= this.now()) {
      this.save(db);
      fail(410, 'PASSKEY_CHALLENGE_EXPIRED');
    }
    return rec!;
  }

  /** Verifies a sign-in or step-up assertion; returns the passkey (counter and last use updated). */
  private async verifyPasskeyAssertion(db: Db, a: AssertionJson, purpose: 'login' | 'step_up', userId: string | null): Promise<PasskeyRec> {
    if (!a || typeof a.id !== 'string' || typeof a.clientDataJSON !== 'string' || typeof a.authenticatorData !== 'string' || typeof a.signature !== 'string') fail(400, 'PASSKEY_INVALID');
    const rec = this.takeChallenge(db, a.clientDataJSON, purpose, userId);
    const pk = (db.passkeys ?? []).find((p) => p.id === a.id && (userId === null || p.userId === userId));
    if (!pk) {
      this.audit(db, 'PASSKEY_UNKNOWN', { userId: userId ?? undefined, detail: purpose });
      this.save(db);
      fail(401, 'PASSKEY_UNKNOWN');
    }
    const owner = db.users.find((u) => u.id === pk!.userId)!;
    const mfa = db.mfa[owner.id];
    const now = this.now();
    // PD-06: passkeys are off for 15 minutes after 5 failures; password + code still work.
    if ((mfa.passkeyLockedUntil ?? 0) > now) {
      this.audit(db, 'PASSKEY_FAILED', { userId: owner.id, accountId: owner.accountId, detail: `${purpose}; passkeys temporarily off` });
      this.save(db);
      fail(429, 'PASSKEY_LOCKED', { retryAfterSec: Math.ceil((mfa.passkeyLockedUntil! - now) / 1000) });
    }
    const { rpId, origin } = this.rp();
    try {
      checkClientData(a.clientDataJSON, 'webauthn.get', rec.challenge, origin);
      const { signCount, bytes } = await checkAuthData(a.authenticatorData, rpId);
      if (!(await verifyAssertionSignature(pk!.alg, pk!.publicKey, bytes, a.clientDataJSON, a.signature))) throw new WebAuthnError('signature');
      // PD-25: a counter that goes backwards may mean a cloned authenticator (synced passkeys report 0).
      // It's recorded as a risk signal for Security, not refused.
      if (signCount !== 0 && pk!.signCount !== 0 && signCount <= pk!.signCount) {
        this.audit(db, 'PASSKEY_COUNTER_ANOMALY', { userId: owner.id, accountId: owner.accountId, detail: `"${pk!.name}"; counter ${signCount} after ${pk!.signCount}` });
        this.raiseAlert(db, { userId: owner.id, accountId: owner.accountId, type: 'PASSKEY_COUNTER', failedAttempts: 0, subject: owner.loginId, summary: `Passkey "${pk!.name}" reported a counter that went backwards (${signCount} after ${pk!.signCount}). It may have been copied.` });
      } else {
        pk!.signCount = signCount;
      }
    } catch (e) {
      this.audit(db, 'PASSKEY_FAILED', { userId: owner.id, accountId: owner.accountId, detail: `${purpose}; ${(e as Error).message}` });
      mfa.passkeyFailures = [...(mfa.passkeyFailures ?? []).filter((x) => now - x < AUTH_POLICY.passkeyWindowMs), now];
      if (mfa.passkeyFailures.length >= AUTH_POLICY.passkeyMaxFailures) {
        mfa.passkeyLockedUntil = now + AUTH_POLICY.passkeyLockMs;
        mfa.passkeyFailures = [];
        this.audit(db, 'PASSKEY_LOCKED', { userId: owner.id, accountId: owner.accountId, detail: `${AUTH_POLICY.passkeyMaxFailures} failed passkey checks in 15 minutes; passkeys off for 15 minutes` });
        this.raiseAlert(db, { userId: owner.id, accountId: owner.accountId, type: 'PASSKEY_FAILURES', failedAttempts: AUTH_POLICY.passkeyMaxFailures, subject: owner.loginId, summary: `${AUTH_POLICY.passkeyMaxFailures} failed passkey checks in 15 minutes. Passkeys are off for 15 minutes; password and authenticator code still work.` });
      }
      this.save(db);
      fail(401, 'PASSKEY_INVALID');
    }
    mfa.passkeyFailures = [];
    pk!.lastUsedAt = now;
    return pk!;
  }

  /** Sign-in with a passkey: it counts as both factors (possession + biometric / PIN). */
  private async passkeyLogin(body: any): Promise<SignedInResponse> {
    const db = this.load();
    const pk = await this.verifyPasskeyAssertion(db, body?.credential, 'login', null);
    const user = db.users.find((u) => u.id === pk.userId)!;
    const account = db.accounts.find((a) => a.id === user.accountId)!;
    const denial = this.statusDenial(account.status, user.status);
    if (denial) {
      this.save(db);
      fail(403, denial);
    }
    const userPortal = user.portal === 'merchant' ? 'merchant' : 'internal';
    if ((body?.portal === 'internal' || body?.portal === 'merchant') && body.portal !== userPortal) {
      this.audit(db, 'LOGIN_WRONG_PORTAL', { userId: user.id, accountId: account.id, detail: `passkey; ${userPortal}_user_at_${body.portal}_portal` });
      this.save(db);
      fail(403, 'WRONG_PORTAL');
    }
    const blocked = db.mfa[user.id];
    if (blocked?.blockedAt) {
      this.audit(db, 'LOGIN_BLOCKED_MFA', { userId: user.id, accountId: account.id, detail: 'passkey' });
      this.save(db);
      fail(423, 'MFA_BLOCKED', { blockReason: blocked.blockReason ?? 'TOTP_FAILURE' });
    }
    delete db.loginThrottle[user.loginId.toUpperCase()];
    this.audit(db, 'LOGIN_SUCCESS', { userId: user.id, accountId: account.id, detail: `passkey "${pk.name}"` });
    return this.createSession(db, user);
  }

  /** Registers a passkey for the signed-in user (after a fresh authenticator code or passkey). */
  private async addPasskey(token: string | null, body: any): Promise<PasskeyView> {
    const db = this.load();
    const { user } = await this.requireSession(db, token, false);
    const c = body?.credential as AttestationJson;
    if (!c || typeof c.id !== 'string' || typeof c.clientDataJSON !== 'string' || typeof c.authenticatorData !== 'string' || typeof c.publicKey !== 'string' || ![COSE_ES256, COSE_RS256].includes(c.alg)) fail(400, 'PASSKEY_INVALID');
    const rec = this.takeChallenge(db, c.clientDataJSON, 'register', user.id);
    const { rpId, origin } = this.rp();
    let signCount = 0;
    try {
      checkClientData(c.clientDataJSON, 'webauthn.create', rec.challenge, origin);
      signCount = (await checkAuthData(c.authenticatorData, rpId)).signCount;
    } catch (e) {
      this.audit(db, 'PASSKEY_FAILED', { userId: user.id, accountId: user.accountId, detail: `register; ${(e as Error).message}` });
      this.save(db);
      fail(400, 'PASSKEY_INVALID');
    }
    if ((db.passkeys ?? []).some((p) => p.id === c.id)) fail(409, 'PASSKEY_DUPLICATE');
    const name = (typeof body?.name === 'string' ? body.name.trim() : '').slice(0, 60) || 'Passkey';
    const pk: PasskeyRec = { id: c.id, userId: user.id, name, publicKey: c.publicKey, alg: c.alg, signCount, transports: Array.isArray(c.transports) ? c.transports.slice(0, 6).map(String) : [], createdAt: this.now(), lastUsedAt: null };
    (db.passkeys ??= []).push(pk);
    this.audit(db, 'PASSKEY_ADDED', { userId: user.id, accountId: user.accountId, detail: name });
    this.notify(db, user, 'A passkey was added to your Mobi account', `A passkey (“${name}”) was added to your account. If this wasn't you, contact Mobi Support now.`);
    this.save(db);
    return { id: pk.id, name: pk.name, createdAt: pk.createdAt, lastUsedAt: null };
  }

  /** Removes one of the signed-in user's passkeys (fresh authenticator code or passkey). */
  private async removePasskey(token: string | null, body: any): Promise<{ removed: string }> {
    await this.stepUp(token, body?.code);
    const db = this.load();
    const { user } = await this.requireSession(db, token, false);
    const pk = (db.passkeys ?? []).find((p) => p.id === body?.id && p.userId === user.id);
    if (!pk) fail(404, 'NOT_FOUND');
    db.passkeys = db.passkeys!.filter((p) => p !== pk);
    this.audit(db, 'PASSKEY_REMOVED', { userId: user.id, accountId: user.accountId, detail: pk!.name });
    this.notify(db, user, 'A passkey was removed from your Mobi account', `The passkey “${pk!.name}” was removed. If this wasn't you, contact Mobi Support now.`);
    this.save(db);
    return { removed: pk!.id };
  }

  private async createSession(db: Db, user: UserRec): Promise<SignedInResponse> {
    const token = randomToken();
    const now = this.now();
    const session: SessionRec = { tokenHash: await sha256Hex(token), userId: user.id, createdAt: now, lastSeenAt: now, absoluteExpiresAt: now + AUTH_POLICY.sessionAbsoluteMs };
    db.sessions.push(session);
    this.save(db);
    return { token, session: this.sessionView(db, user, session) };
  }

  private enrolment(secret: string, user: UserRec): AuthenticatorEnrolment {
    return { secret, otpauthUri: otpauthUri(secret, user.loginId), issuer: TOTP.issuer, accountLabel: user.loginId };
  }

  /**
   * Sends a security email through the (simulated) email service and records the outcome
   * (FR-09.17, FR-10.18). A failed email is recorded, never retried automatically, and never
   * reverses the action that triggered it.
   */
  private notify(db: Db, user: UserRec, subject: string, body: string): 'sent' | 'failed' {
    let failure: string | null = null;
    if (user.demo === 'otp-delivery-failure') failure = 'Mail server rejected the message (simulated)';
    else {
      try {
        this.opts.sendEmail({ to: user.email, subject, body });
      } catch (e) {
        failure = (e as Error)?.message || 'Email service error';
      }
    }
    (db.notices ??= []).unshift({ id: `NTF-${randomToken(4).toUpperCase()}`, userId: user.id, at: this.now(), to: user.email, subject, body, delivery: failure ? 'failed' : 'sent', failureReason: failure });
    db.notices = db.notices.slice(0, 1000);
    this.audit(db, failure ? 'NOTIFICATION_FAILED' : 'NOTIFICATION_SENT', { userId: user.id, accountId: user.accountId, actor: 'System (email)', detail: failure ? `${subject}; ${failure}` : subject });
    return failure ? 'failed' : 'sent';
  }

  // ------------------------------------------------- account security (signed in)

  private async accountSecurity(token: string | null): Promise<AccountSecurityView> {
    const db = this.load();
    const { user } = await this.requireSession(db, token, true);
    const m = db.mfa[user.id];
    const cooldown = m.deviceChange?.cooldownUntil ?? 0;
    return {
      status: m.blockedAt ? 'blocked' : m.status,
      enrolledAt: m.enrolledAt,
      lastUsedAt: m.lastUsedAt,
      passkeys: (db.passkeys ?? []).filter((p) => p.userId === user.id).map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt })),
      deviceChangeBlockedUntil: cooldown > this.now() ? cooldown : null,
      notices: (db.notices ?? [])
        .filter((n) => n.userId === user.id)
        .slice(0, 10)
        .map((n) => ({ id: n.id, at: n.at, subject: n.subject, body: n.body, to: n.to, delivery: n.delivery, failureReason: n.failureReason })),
    };
  }

  /**
   * FR-09 step 1: verify the current authenticator (3 tries), then show a new one to register (valid 5 minutes).
   * These failures are separate from the sign-in block; the 3rd starts a 15-minute wait.
   */
  private async replaceStart(token: string | null, body: any): Promise<ReplaceAuthenticatorStart> {
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) fail(400, 'VALIDATION_FAILED');
    const db = this.load();
    const { user } = await this.requireSession(db, token, true);
    const mfa = db.mfa[user.id];
    if (mfa.status !== 'active' || !mfa.secretEnc) fail(409, 'MFA_REQUIRED');
    if (mfa.blockedAt) fail(423, 'MFA_BLOCKED', { blockReason: mfa.blockReason ?? 'TOTP_FAILURE' });
    const now = this.now();
    const dc = (mfa.deviceChange ??= { currentFailures: 0, cooldownUntil: 0 });
    if (dc.cooldownUntil > now) fail(429, 'DEVICE_CHANGE_COOLDOWN', { retryAfterSec: Math.ceil((dc.cooldownUntil - now) / 1000) });
    const previous = db.stepUps.find((s) => s.userId === user.id && s.purpose === 'replace');
    if (previous) {
      this.audit(db, previous.expiresAt <= now ? 'AUTHENTICATOR_CHANGE_EXPIRED' : 'AUTHENTICATOR_CHANGE_ABANDONED', { userId: user.id, accountId: user.accountId, detail: 'new authenticator was not verified' });
      db.stepUps = db.stepUps.filter((s) => s !== previous);
    }
    const { step, replay } = await verifyTotp(await this.vault.decrypt(mfa.secretEnc!), code, now, mfa.lastStep);
    if (step === null) {
      if (replay) {
        this.audit(db, 'MFA_CODE_REUSED', { userId: user.id, accountId: user.accountId, detail: 'authenticator change' });
        this.save(db);
        fail(400, 'MFA_CODE_REUSED');
      }
      dc.currentFailures += 1;
      this.deviceChangeFailure(db, user, 'current', dc.currentFailures);
    }
    mfa.lastStep = step!;
    mfa.lastUsedAt = now;
    mfa.failures = 0;
    dc.currentFailures = 0;
    const secret = generateTotpSecret();
    const replaceToken = randomToken();
    db.stepUps.push({ tokenHash: await sha256Hex(replaceToken), userId: user.id, purpose: 'replace', expiresAt: now + MFA_POLICY.deviceChangeSetupMs, pendingSecretEnc: await this.vault.encrypt(secret), attempts: 0 });
    this.audit(db, 'AUTHENTICATOR_CHANGE_STARTED', { userId: user.id, accountId: user.accountId, detail: 'current authenticator verified; new one valid 5 minutes' });
    this.save(db);
    return { replaceToken, expiresInSec: MFA_POLICY.deviceChangeSetupMs / 1000, ...this.enrolment(secret, user) };
  }

  /** FR-09: a wrong code at either stage. The 3rd ends the change and starts a 15-minute wait. Emails on each. */
  private deviceChangeFailure(db: Db, user: UserRec, stage: 'current' | 'new', failures: number): never {
    const mfa = db.mfa[user.id];
    const dc = (mfa.deviceChange ??= { currentFailures: 0, cooldownUntil: 0 });
    const label = stage === 'current' ? 'current' : 'new';
    this.audit(db, 'AUTHENTICATOR_CHANGE_CODE_FAILED', { userId: user.id, accountId: user.accountId, detail: `${label} authenticator; attempt ${failures} of ${MFA_POLICY.deviceChangeAttempts}` });
    if (failures >= MFA_POLICY.deviceChangeAttempts) {
      dc.cooldownUntil = this.now() + MFA_POLICY.deviceChangeCooldownMs;
      dc.currentFailures = 0;
      db.stepUps = db.stepUps.filter((s) => !(s.userId === user.id && s.purpose === 'replace'));
      this.audit(db, 'AUTHENTICATOR_CHANGE_BLOCKED', { userId: user.id, accountId: user.accountId, detail: `${label} authenticator; ${failures} incorrect codes; retry in 15 minutes` });
      this.notify(db, user, 'Authenticator change stopped on your Mobi account', `An authenticator change for ${user.loginId} was stopped after ${failures} incorrect codes from the ${label} authenticator. Your existing authenticator still works. You can try again in 15 minutes. If this wasn't you, contact Mobi Support.`);
      this.save(db);
      fail(429, 'DEVICE_CHANGE_COOLDOWN', { retryAfterSec: MFA_POLICY.deviceChangeCooldownMs / 1000, stage });
    }
    this.notify(db, user, 'Incorrect code during authenticator change', `An incorrect code from the ${label} authenticator was entered while changing the authenticator for ${user.loginId} (attempt ${failures} of ${MFA_POLICY.deviceChangeAttempts}). If this wasn't you, contact Mobi Support.`);
    this.save(db);
    return fail(400, 'MFA_CODE_INVALID', { attemptsRemaining: MFA_POLICY.deviceChangeAttempts - failures, stage });
  }

  /**
   * FR-09 step 2: the new authenticator must be verified before it replaces the old one.
   * Then every session (this one too) ends and the user signs in again with the new authenticator.
   */
  private async replaceConfirm(token: string | null, body: any): Promise<null> {
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) fail(400, 'VALIDATION_FAILED');
    const db = this.load();
    const { user } = await this.requireSession(db, token, true);
    const hash = typeof body?.replaceToken === 'string' && body.replaceToken ? await sha256Hex(body.replaceToken) : '';
    const rec = db.stepUps.find((s) => s.tokenHash === hash && s.userId === user.id && s.purpose === 'replace');
    if (!rec) fail(403, 'STEP_UP_REQUIRED');
    const r = rec!;
    if (r.expiresAt <= this.now()) {
      // FR-09.8: expired setup. No email for an expiry.
      db.stepUps = db.stepUps.filter((s) => s !== r);
      this.audit(db, 'AUTHENTICATOR_CHANGE_EXPIRED', { userId: user.id, accountId: user.accountId, detail: 'new authenticator not verified within 5 minutes' });
      this.save(db);
      fail(410, 'DEVICE_CHANGE_EXPIRED');
    }
    const { step } = await verifyTotp(await this.vault.decrypt(r.pendingSecretEnc!), code, this.now(), -1);
    if (step === null) {
      r.attempts += 1;
      this.deviceChangeFailure(db, user, 'new', r.attempts);
    }
    const mfa = db.mfa[user.id];
    mfa.secretEnc = r.pendingSecretEnc;
    mfa.enrolledAt = this.now();
    mfa.lastUsedAt = this.now();
    mfa.lastStep = step!;
    mfa.failures = 0;
    mfa.deviceChange = { currentFailures: 0, cooldownUntil: 0 };
    db.stepUps = db.stepUps.filter((s) => s.userId !== user.id);
    db.challenges = db.challenges.filter((c) => c.userId !== user.id);
    this.audit(db, 'AUTHENTICATOR_REPLACED', { userId: user.id, accountId: user.accountId, detail: 'new authenticator verified; previous one revoked' });
    const revoked = this.revokeSessions(db, (s) => s.userId === user.id, 'AUTHENTICATOR_CHANGED');
    this.audit(db, 'SESSIONS_INVALIDATED', { userId: user.id, accountId: user.accountId, detail: `${revoked} session(s) ended; authenticator changed` });
    this.notify(db, user, 'Your Mobi authenticator was changed', `A new authenticator app was registered for ${user.loginId}, and the previous one no longer works. All sessions were signed out. If this wasn't you, contact Mobi Support immediately.`);
    this.save(db);
    return null;
  }

  private async findStepUp(db: Db, userId: string, purpose: StepUpRec['purpose'], token: unknown): Promise<StepUpRec> {
    const hash = typeof token === 'string' && token ? await sha256Hex(token) : '';
    const rec = db.stepUps.find((s) => s.tokenHash === hash && s.userId === userId && s.purpose === purpose);
    if (!rec || rec.expiresAt <= this.now()) fail(403, 'STEP_UP_REQUIRED');
    return rec!;
  }

  // ------------------------------------------- security administration (staff)

  /**
   * PD-17: who may administer MFA. Customer Support and Tech Ops act on merchant users; Security Admin
   * acts on Mobi staff (and can view everything). With fixed teams a login acts only as its own team;
   * only the prototype admin chooses with "View as". Otherwise the screen's choice applies (tests).
   */
  private async requireStaff(db: Db, token: string | null, roleHeader: string | null, allowed: AdminRole[] = ['cs', 'techops', 'security']) {
    const { user } = await this.requireSession(db, token, true);
    // Merchant users never reach internal administration, whatever role header they send.
    if (user.portal === 'merchant') fail(403, 'ROLE_NOT_PERMITTED');
    const team = user.team ?? 'cs';
    const own: AdminRole | null = team === 'security' ? 'security' : team === 'techops' ? 'techops' : team === 'cs' || team === 'sales' ? 'cs' : null;
    const requested: AdminRole | null = roleHeader === 'cs' || roleHeader === 'techops' || roleHeader === 'security' ? roleHeader : null;
    const role = !this.opts.fixedTeams || team === 'admin' ? requested : own;
    if (!role || !allowed.includes(role)) fail(403, 'ROLE_NOT_PERMITTED');
    return { user, role: role!, actor: `${user.name} (${ADMIN_ROLE_LABEL[role!]})` };
  }

  /** Merchant users for Customer Support / Tech Ops; Mobi staff for Security Admin. */
  private canActOn(role: AdminRole, target: UserRec) {
    return role === 'security' ? target.portal !== 'merchant' : target.portal === 'merchant';
  }

  private targetUser(db: Db, staff: UserRec, role: AdminRole, userId: string): UserRec {
    const target = db.users.find((u) => u.id === userId);
    if (!target) fail(404, 'NOT_FOUND');
    // Nobody can reset or unblock their own sign-in.
    if (target!.id === staff.id) fail(403, 'ROLE_NOT_PERMITTED');
    if (!this.canActOn(role, target!)) fail(403, 'ROLE_NOT_PERMITTED');
    return target!;
  }

  private loginState(db: Db, u: UserRec): LoginState {
    const account = db.accounts.find((a) => a.id === u.accountId)!;
    if (this.statusDenial(account.status, u.status)) return 'SUSPENDED';
    if (db.mfa[u.id]?.blockedAt) return 'BLOCKED';
    if (u.invite && !u.invite.acceptedAt) return 'PENDING_ACTIVATION';
    return 'ACTIVE';
  }

  /** Users this role can see: Security Admin sees everyone; Customer Support and Tech Ops see merchant users. */
  private visibleUsers(db: Db, role: AdminRole) {
    return db.users.filter((u) => role === 'security' || u.portal === 'merchant');
  }

  private caseView(db: Db, c: RecoveryCaseRec): RecoveryCaseView {
    const u = db.users.find((x) => x.id === c.userId);
    return { ...c, userName: u?.name ?? c.userId, loginId: u?.loginId ?? '', email: u?.email ?? '' };
  }

  private async securityOverview(token: string | null, roleHeader: string | null): Promise<SecurityOverview> {
    const db = this.load();
    const { role } = await this.requireStaff(db, token, roleHeader);
    const visible = this.visibleUsers(db, role);
    const ids = new Set(visible.map((u) => u.id));
    const users = new Map(db.users.map((u) => [u.id, u]));
    return {
      // Admins see status only, never authenticator secrets (FR-07).
      users: visible.map((u) => {
        const m = db.mfa[u.id];
        const account = db.accounts.find((a) => a.id === u.accountId)!;
        return {
          userId: u.id,
          loginId: u.loginId,
          name: u.name,
          email: u.email,
          accountId: account.id,
          accountName: account.name,
          staffTeam: u.portal === 'merchant' ? null : (u.team ?? 'cs'),
          userStatus: u.status,
          accountStatus: account.status,
          mfaStatus: m.blockedAt ? 'blocked' : m.status,
          enrolledAt: m.enrolledAt,
          lastUsedAt: m.lastUsedAt,
          failedAttempts: m.failures,
          blockedAt: m.blockedAt,
          blockReason: m.blockedAt ? (m.blockReason ?? 'TOTP_FAILURE') : null,
          loginState: this.loginState(db, u),
          passkeys: (db.passkeys ?? []).filter((p) => p.userId === u.id).length,
          canAct: this.canActOn(role, u),
        };
      }),
      cases: (db.cases ?? []).filter((c) => ids.has(c.userId)).map((c) => this.caseView(db, c)),
      // Alerts on unknown login IDs go to Security Admin only.
      alerts: db.alerts
        .filter((a) => (a.userId ? ids.has(a.userId) : role === 'security'))
        .map((a) => {
          const u = a.userId ? users.get(a.userId) : undefined;
          return { ...a, type: a.type ?? 'MFA_BLOCKED', userName: u?.name ?? 'Unknown login ID', loginId: u?.loginId ?? a.subject ?? '', accountId: a.accountId ?? '' };
        }),
    };
  }

  private async securityAudit(token: string | null, roleHeader: string | null): Promise<SecurityAuditView[]> {
    const db = this.load();
    const { role } = await this.requireStaff(db, token, roleHeader);
    const ids = new Set(this.visibleUsers(db, role).map((u) => u.id));
    const users = new Map(db.users.map((u) => [u.id, u]));
    return db.audit
      .filter((e) => SECURITY_EVENT_CATEGORY[e.type] && (e.userId ? ids.has(e.userId) : role === 'security'))
      .reverse()
      .map((e) => ({
        at: e.at,
        category: SECURITY_EVENT_CATEGORY[e.type],
        type: e.type,
        actor: e.actor ?? null,
        userName: e.userId ? (users.get(e.userId)?.name ?? null) : null,
        loginId: e.userId ? (users.get(e.userId)?.loginId ?? null) : null,
        accountId: e.accountId ?? null,
        reason: e.reason ?? null,
        detail: e.detail ?? null,
      }));
  }

  /** FR-07 identity verification of the administrator: a fresh code from their own authenticator. */
  private async adminStepUp(token: string | null, roleHeader: string | null, body: any): Promise<StepUpResponse> {
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!code) fail(400, 'VALIDATION_FAILED');
    const db = this.load();
    const { user, actor } = await this.requireStaff(db, token, roleHeader);
    await this.checkSecondFactor(db, user, code, 'step_up');
    const stepUpToken = randomToken();
    db.stepUps = db.stepUps.filter((s) => !(s.userId === user.id && s.purpose === 'admin'));
    db.stepUps.push({ tokenHash: await sha256Hex(stepUpToken), userId: user.id, purpose: 'admin', expiresAt: this.now() + MFA_POLICY.stepUpTtlMs, pendingSecretEnc: null, attempts: 0 });
    this.audit(db, 'ADMIN_STEP_UP_VERIFIED', { userId: user.id, accountId: user.accountId, actor });
    this.save(db);
    return { stepUpToken, expiresInSec: MFA_POLICY.stepUpTtlMs / 1000 };
  }

  /**
   * FR-08 authenticator reset and FR-10 unblock. One person, end to end: they record whether the
   * user's registered email was verified and why. Each request gets a Recovery Request ID; when
   * the email is NOT verified the case is recorded as rejected and nothing changes.
   */
  private async recover(token: string | null, roleHeader: string | null, userId: string, kind: 'mfa_reset' | 'unblock', body: any): Promise<RecoveryCaseView> {
    const db = this.load();
    const { user: staff, role, actor } = await this.requireStaff(db, token, roleHeader);
    await this.findStepUp(db, staff.id, 'admin', body?.stepUpToken);
    const target = this.targetUser(db, staff, role, userId);
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const ticket = str(body?.ticket);
    const note = str(body?.verificationNote);
    const reason = str(body?.reason);
    const verification = body?.verification === 'VERIFIED' || body?.verification === 'NOT_VERIFIED' ? (body.verification as 'VERIFIED' | 'NOT_VERIFIED') : null;
    if (!ticket || ticket.length > 64 || !verification || note.length > 300 || !reason || reason.length > 500) fail(400, 'VALIDATION_FAILED');
    const account = db.accounts.find((a) => a.id === target.accountId)!;
    const mfa = db.mfa[target.id];
    if (kind === 'unblock') {
      // A suspended or disabled account can't be activated by unblocking (FR-10.17).
      if (this.statusDenial(account.status, target.status)) fail(409, 'ACCOUNT_SUSPENDED');
      if (!mfa.blockedAt) fail(409, 'NOT_BLOCKED');
    } else if (mfa.status !== 'active') {
      fail(409, 'NOT_ENROLLED');
    }

    db.cases ??= [];
    const rec: RecoveryCaseRec = {
      id: `REC-${String(db.cases.length + 1).padStart(4, '0')}`,
      kind,
      userId: target.id,
      userType: target.portal === 'merchant' ? 'merchant' : 'staff',
      ticket,
      verification: verification!,
      verificationNote: note,
      reason,
      outcome: verification === 'VERIFIED' ? 'completed' : 'rejected',
      blockReason: mfa.blockedAt ? (mfa.blockReason ?? 'TOTP_FAILURE') : null,
      by: actor,
      at: this.now(),
      notification: null,
    };
    db.cases.unshift(rec);
    const ids = { userId: target.id, accountId: target.accountId, actor };
    this.audit(db, 'RECOVERY_VERIFICATION_RECORDED', { ...ids, detail: `${rec.id}; ${kind === 'mfa_reset' ? 'authenticator reset' : 'unblock'}; email ${verification}; ticket ${ticket}${note ? `; ${note}` : ''}` });
    if (verification === 'NOT_VERIFIED') {
      this.audit(db, 'RECOVERY_REJECTED', { ...ids, reason, detail: `${rec.id}; registered email not verified; no change made` });
      this.save(db);
      return this.caseView(db, rec);
    }

    if (kind === 'mfa_reset') {
      // FR-08: the secret is revoked and MFA is not enrolled; password and account status are unchanged.
      // A block from incorrect codes ends with the reset (the user can't have codes now); a password block stays.
      const keepBlock = mfa.blockedAt && mfa.blockReason === 'PASSWORD_FAILURE';
      db.mfa[target.id] = { ...emptyMfa(), ...(keepBlock ? { blockedAt: mfa.blockedAt, blockReason: mfa.blockReason } : {}) };
      const passkeysRemoved = (db.passkeys ?? []).filter((p) => p.userId === target.id).length;
      db.passkeys = (db.passkeys ?? []).filter((p) => p.userId !== target.id);
      if (passkeysRemoved) this.audit(db, 'PASSKEY_REMOVED', { ...ids, detail: `authenticator reset; ${passkeysRemoved} passkey(s)` });
      db.challenges = db.challenges.filter((c) => c.userId !== target.id);
      db.stepUps = db.stepUps.filter((s) => s.userId !== target.id);
      const revoked = this.revokeSessions(db, (s) => s.userId === target.id, 'MFA_RESET');
      if (revoked) this.audit(db, 'SESSIONS_INVALIDATED', { ...ids, detail: `${revoked} session(s) ended; authenticator reset` });
      if (!keepBlock) this.resolveAlerts(db, target.id, actor, `Authenticator reset (${rec.id})`);
      this.audit(db, 'MFA_RESET', { ...ids, reason, detail: `${rec.id}; secret revoked; new authenticator required at next sign-in${keepBlock ? '; password block still in place' : ''}` });
      rec.notification = this.notify(db, target, 'Your Mobi authenticator was reset', `Mobi reset the authenticator for ${target.loginId} (request ${rec.id}). Your password hasn't changed. The next time you sign in you'll be asked to set up a new authenticator app. If you didn't ask for this, contact MOBI Support immediately.`);
    } else {
      // FR-10: BLOCKED → ACTIVE. Counters reset; password, authenticator and MFA settings unchanged. No session is created.
      mfa.blockedAt = null;
      mfa.blockReason = null;
      mfa.failures = 0;
      delete db.loginThrottle[target.loginId.toUpperCase()];
      this.resolveAlerts(db, target.id, actor, `Unblocked (${rec.id})`);
      this.audit(db, 'ACCOUNT_UNBLOCKED', { ...ids, reason, detail: `${rec.id}; was ${rec.blockReason}; counters reset` });
      rec.notification = this.notify(db, target, 'Your Mobi account has been unblocked', `Sign-in to ${target.loginId} has been unblocked (request ${rec.id}). You can sign in again with your password and authenticator. If you didn't ask for this, contact MOBI Support immediately.`);
    }
    this.save(db);
    return this.caseView(db, rec);
  }

  /** PD-22: the passkey suggestion is shown once; after it's dismissed it never appears on its own again. */
  private async dismissPasskeyPrompt(token: string | null): Promise<null> {
    const db = this.load();
    const { user } = await this.requireSession(db, token, false);
    const u = db.users.find((x) => x.id === user.id)!;
    u.passkeyPromptDismissedAt ??= this.now();
    this.save(db);
    return null;
  }

  private resolveAlerts(db: Db, userId: string, actor: string, resolution: string) {
    for (const a of db.alerts) {
      if (a.userId === userId && a.status === 'open') {
        a.status = 'resolved';
        a.resolvedBy = actor;
        a.resolvedAt = this.now();
        a.resolution = resolution;
      }
    }
  }

  private statusDenial(account: AccountStatus, user: UserStatus): ApiErrorCode | null {
    if (account === 'suspended') return 'ACCOUNT_SUSPENDED';
    if (account === 'inactive') return 'ACCOUNT_INACTIVE';
    if (user === 'disabled') return 'USER_DISABLED';
    return null;
  }

  private async logout(token: string | null): Promise<null> {
    const db = this.load();
    if (token) {
      const hash = await sha256Hex(token);
      const s = db.sessions.find((x) => x.tokenHash === hash);
      if (s) {
        db.sessions = db.sessions.filter((x) => x !== s);
        this.audit(db, 'LOGOUT', { userId: s.userId });
        this.save(db);
      }
    }
    return null;
  }

  // --------------------------------------------------------------- sessions

  /** Validates the bearer token on every protected request. */
  private async requireSession(db: Db, token: string | null, touch: boolean) {
    if (!token) fail(401, 'UNAUTHENTICATED');
    const hash = await sha256Hex(token!);
    const session = db.sessions.find((s) => s.tokenHash === hash);
    if (!session) fail(401, db.revokedSessions.find((r) => r.tokenHash === hash)?.reason ?? 'UNAUTHENTICATED');
    const s = session!;
    const now = this.now();
    if (now - s.lastSeenAt > AUTH_POLICY.sessionIdleMs || now > s.absoluteExpiresAt) {
      db.sessions = db.sessions.filter((x) => x !== s);
      this.audit(db, 'SESSION_EXPIRED', { userId: s.userId });
      this.save(db);
      fail(401, 'SESSION_EXPIRED');
    }
    const user = db.users.find((u) => u.id === s.userId)!;
    const account = db.accounts.find((a) => a.id === user.accountId)!;
    // Defence in depth: status is re-checked even though suspension already revokes sessions.
    const denial = this.statusDenial(account.status, user.status);
    if (denial) {
      db.sessions = db.sessions.filter((x) => x !== s);
      this.save(db);
      fail(401, denial);
    }
    if (touch) {
      s.lastSeenAt = now;
      this.save(db);
    }
    return { session: s, user, account };
  }

  private async getSession(token: string | null, touch: boolean): Promise<SessionView> {
    const db = this.load();
    const { session, user } = await this.requireSession(db, token, touch);
    return this.sessionView(db, user, session);
  }

  private sessionView(db: Db, user: UserRec, session: SessionRec): SessionView {
    const account = db.accounts.find((a) => a.id === user.accountId)!;
    const role = ROLES[user.roleId];
    return {
      user: { id: user.id, loginId: user.loginId, name: user.name, email: user.email },
      team: user.portal === 'merchant' ? null : (user.team ?? 'cs'),
      account: { id: account.id, name: account.name },
      role: { id: user.roleId, name: role.name },
      permissions: role.permissions,
      countries: this.countriesFor(account),
      baseCurrency: BASE_CURRENCY,
      // Each app has its own /dashboard (Global Platform or Merchant Portal). Teams without merchant or
      // transaction work start where their work is: Tech Ops on Partners, Security Admin on User security.
      landingPath: user.portal === 'merchant' ? '/dashboard' : (TEAM_LANDING[user.team ?? 'cs'] ?? '/dashboard'),
      portal: user.portal === 'merchant' ? 'merchant' : 'internal',
      merchant: user.portal === 'merchant' && user.merchantId ? { id: user.merchantId, name: this.opts.merchantName?.(user.merchantId) ?? account.name } : null,
      passkeys: (db.passkeys ?? []).filter((p) => p.userId === user.id).length,
      passkeyPrompt: !(db.passkeys ?? []).some((p) => p.userId === user.id) && !user.passkeyPromptDismissedAt,
      idleExpiresAt: session.lastSeenAt + AUTH_POLICY.sessionIdleMs,
      absoluteExpiresAt: session.absoluteExpiresAt,
    };
  }

  private countriesFor(account: AccountRec): CountryAccess[] {
    return account.countries.map((c) => ({ ...COUNTRY_CATALOGUE[c.code], status: c.status }));
  }

  private async workspaceContext(token: string | null, countryCode: string | null): Promise<WorkspaceContext> {
    const db = this.load();
    const { user, account } = await this.requireSession(db, token, true);
    if (user.portal === 'merchant') fail(403, 'ROLE_NOT_PERMITTED');
    if (!countryCode) return { scope: 'global', country: null, currency: BASE_CURRENCY };

    const country = this.countriesFor(account).find((c) => c.code === countryCode.toUpperCase());
    if (!country) {
      this.audit(db, 'ACCESS_DENIED_COUNTRY', { userId: user.id, accountId: account.id, detail: countryCode });
      this.save(db);
      fail(403, 'COUNTRY_NOT_AUTHORISED');
    }
    if (country!.status !== 'active') {
      this.audit(db, 'ACCESS_DENIED_COUNTRY', { userId: user.id, accountId: account.id, detail: `${country!.code}:${country!.status}` });
      this.save(db);
      fail(403, 'COUNTRY_NOT_ACTIVE', { countryStatus: country!.status });
    }
    return { scope: 'country', country: country!, currency: country!.currency };
  }

  // -------------------------------------------------------- password recovery

  private async requestOtp(body: any): Promise<OtpRequestResponse> {
    const email = normaliseEmail(body?.email);
    if (!EMAIL_RE.test(email) || email.length > 254) fail(400, 'VALIDATION_FAILED');

    const db = this.load();
    const now = this.now();
    const existing = db.otps.find((o) => o.email === email && o.status === 'pending' && o.expiresAt > now);
    if (existing && now - existing.lastSentAt < AUTH_POLICY.otpResendCooldownMs) {
      fail(429, 'OTP_COOLDOWN', { retryAfterSec: Math.ceil((existing.lastSentAt + AUTH_POLICY.otpResendCooldownMs - now) / 1000) });
    }
    this.checkSendLimit(db, email);

    // Supersede any earlier request for this email.
    db.otps = db.otps.filter((o) => o.email !== email);
    const user = db.users.find((u) => u.email.toLowerCase() === email) ?? null;
    const rec: OtpRec = {
      requestId: randomToken(16),
      email,
      userId: null,
      codeHash: null,
      expiresAt: now + AUTH_POLICY.otpTtlMs,
      attempts: 0,
      status: 'pending',
      lastSentAt: now,
    };
    db.otps.push(rec);
    await this.issueCode(db, rec, user);
    return { requestId: rec.requestId, expiresInSec: AUTH_POLICY.otpTtlMs / 1000, resendAvailableInSec: AUTH_POLICY.otpResendCooldownMs / 1000 };
  }

  private async resendOtp(body: any): Promise<OtpRequestResponse> {
    const db = this.load();
    const rec = db.otps.find((o) => o.requestId === body?.requestId);
    if (!rec) fail(410, 'OTP_EXPIRED');
    const r = rec!;
    if (r.status === 'verified') fail(409, 'OTP_USED');
    const now = this.now();
    if (now - r.lastSentAt < AUTH_POLICY.otpResendCooldownMs) {
      fail(429, 'OTP_COOLDOWN', { retryAfterSec: Math.ceil((r.lastSentAt + AUTH_POLICY.otpResendCooldownMs - now) / 1000) });
    }
    this.checkSendLimit(db, r.email);
    r.status = 'pending';
    r.attempts = 0;
    r.expiresAt = now + AUTH_POLICY.otpTtlMs;
    r.lastSentAt = now;
    const user = r.userId ? db.users.find((u) => u.id === r.userId)! : db.users.find((u) => u.email.toLowerCase() === r.email) ?? null;
    await this.issueCode(db, r, user);
    return { requestId: r.requestId, expiresInSec: AUTH_POLICY.otpTtlMs / 1000, resendAvailableInSec: AUTH_POLICY.otpResendCooldownMs / 1000 };
  }

  private checkSendLimit(db: Db, email: string) {
    const now = this.now();
    const recent = (db.otpSends[email] ?? []).filter((t) => now - t < 60 * 60_000);
    if (recent.length >= AUTH_POLICY.otpMaxSendsPerHour) {
      fail(429, 'OTP_SEND_LIMIT', { retryAfterSec: Math.ceil((recent[0] + 60 * 60_000 - now) / 1000) });
    }
    db.otpSends[email] = [...recent, now];
  }

  /** Generates and "emails" a fresh code. Unknown or blocked users get no code, but an identical response. */
  private async issueCode(db: Db, rec: OtpRec, user: UserRec | null) {
    const account = user ? db.accounts.find((a) => a.id === user.accountId)! : null;
    const eligible = user && account && !this.statusDenial(account.status, user.status);
    if (!eligible) {
      rec.userId = null;
      rec.codeHash = null;
      this.audit(db, 'OTP_REQUEST_NOT_SENT', { userId: user?.id, accountId: account?.id, detail: user ? 'not_eligible' : 'unknown_email' });
      this.save(db);
      return;
    }
    if (user!.demo === 'otp-delivery-failure') {
      this.audit(db, 'OTP_DELIVERY_FAILED', { userId: user!.id, accountId: account!.id });
      db.otps = db.otps.filter((o) => o !== rec);
      this.save(db);
      fail(502, 'OTP_DELIVERY_FAILED');
    }
    const code = randomOtp();
    rec.userId = user!.id;
    rec.codeHash = await sha256Hex(`${rec.requestId}:${code}`);
    this.audit(db, 'OTP_SENT', { userId: user!.id, accountId: account!.id });
    this.save(db);
    this.opts.sendEmail({ to: user!.email, subject: 'Your Mobi password reset code', code, expiresInMin: AUTH_POLICY.otpTtlMs / 60_000 });
  }

  private async verifyOtp(body: any): Promise<OtpVerifyResponse> {
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) fail(400, 'VALIDATION_FAILED');
    const db = this.load();
    const rec = db.otps.find((o) => o.requestId === body?.requestId);
    if (!rec) fail(410, 'OTP_EXPIRED');
    const r = rec!;
    const now = this.now();
    if (r.status === 'verified') fail(409, 'OTP_USED');
    if (r.status === 'locked') fail(429, 'OTP_ATTEMPTS_EXCEEDED');
    if (now > r.expiresAt) fail(410, 'OTP_EXPIRED');

    const matches = r.codeHash !== null && constantTimeEqual(await sha256Hex(`${r.requestId}:${code}`), r.codeHash);
    if (!matches) {
      r.attempts += 1;
      this.audit(db, 'OTP_VERIFY_FAILED', { userId: r.userId ?? undefined });
      if (r.attempts >= AUTH_POLICY.otpMaxAttempts) {
        r.status = 'locked';
        this.save(db);
        fail(429, 'OTP_ATTEMPTS_EXCEEDED');
      }
      this.save(db);
      fail(400, 'OTP_INVALID', { attemptsRemaining: AUTH_POLICY.otpMaxAttempts - r.attempts });
    }

    r.status = 'verified';
    const resetToken = randomToken();
    db.resets = db.resets.filter((x) => x.userId !== r.userId);
    db.resets.push({ tokenHash: await sha256Hex(resetToken), userId: r.userId!, expiresAt: now + AUTH_POLICY.resetTokenTtlMs, used: false });
    this.audit(db, 'OTP_VERIFIED', { userId: r.userId! });
    this.save(db);
    return { resetToken };
  }

  private async resetPassword(body: any): Promise<null> {
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';
    const confirm = typeof body?.confirmPassword === 'string' ? body.confirmPassword : '';
    const db = this.load();
    const hash = typeof body?.resetToken === 'string' ? await sha256Hex(body.resetToken) : '';
    const rec = db.resets.find((r) => r.tokenHash === hash);
    const now = this.now();
    if (!rec || rec.used || now > rec.expiresAt) fail(410, 'RESET_TOKEN_INVALID');
    const user = db.users.find((u) => u.id === rec!.userId)!;
    const account = db.accounts.find((a) => a.id === user.accountId)!;
    if (this.statusDenial(account.status, user.status)) fail(403, 'RESET_NOT_ALLOWED');
    if (newPassword !== confirm) fail(400, 'VALIDATION_FAILED');
    const violations = checkPassword(newPassword, { loginId: user.loginId, email: user.email });
    if (violations.length) fail(422, 'PASSWORD_POLICY', { violations });

    user.passwordHash = await hashPassword(newPassword, this.iterations);
    user.passwordChangedAt = now;
    rec!.used = true;
    const revoked = db.sessions.filter((s) => s.userId === user.id).length;
    db.sessions = db.sessions.filter((s) => s.userId !== user.id);
    delete db.loginThrottle[user.loginId.toUpperCase()];
    this.audit(db, 'PASSWORD_RESET', { userId: user.id, accountId: account.id, detail: `sessions_revoked=${revoked}` });
    this.save(db);
    return null;
  }

  // ------------------------------------------- Merchant Portal invitations

  /**
   * Invites the merchant's primary contact to the Merchant Portal (when Risk approves the first
   * country). Creates the Global Account and the owner login with no password; the email carries a
   * one-time link (72 hours) to set their own password. Mobi never creates or sends a password.
   * Safe to repeat: an existing owner login is returned as it is.
   */
  async inviteMerchantOwner(o: { merchantId: string; merchantName: string; name: string; email: string; by: string; accountId: string | null; reservedIds?: string[]; linkBase: string }): Promise<MerchantAccess> {
    await this.ensureSeeded();
    const db = this.load();
    let account = (o.accountId ? db.accounts.find((a) => a.id === o.accountId) : undefined) ?? db.accounts.find((a) => a.merchantId === o.merchantId);
    if (!account) {
      const taken = new Set([...db.accounts.map((a) => a.id), ...(o.reservedIds ?? [])]);
      let next = Math.max(5000, ...[...taken].map((id) => Number(id.replace(/\D/g, '')) || 0)) + 1;
      while (taken.has(`GA-${next}`)) next++;
      account = { id: `GA-${next}`, name: o.merchantName, status: 'active', countries: [], merchantId: o.merchantId };
      db.accounts.push(account);
      this.audit(db, 'ACCOUNT_CREATED', { accountId: account.id, detail: 'merchant_invited' });
    }
    // One login per business: an existing login (e.g. set up before invitations) becomes the owner.
    const existing = db.users.find((u) => u.portal === 'merchant' && u.merchantId === o.merchantId && u.status === 'active');
    if (existing) {
      existing.owner = true;
      this.save(db);
      return this.accessOf(db, o.merchantId);
    }
    const email = o.email.trim().toLowerCase();
    const loginId = db.users.some((u) => u.loginId.toUpperCase() === email.toUpperCase()) ? `${email.split('@')[0]}-${o.merchantId}`.slice(0, 64) : email.slice(0, 64);
    let n = db.users.length + 100;
    while (db.users.some((u) => u.id === `U-${n}`)) n++;
    const user: UserRec = {
      id: `U-${n}`, accountId: account.id, loginId, name: o.name || o.merchantName, email, roleId: 'role-merchant', status: 'active', portal: 'merchant', merchantId: o.merchantId,
      passwordHash: '', passwordChangedAt: 0, owner: true,
    };
    db.users.push(user);
    db.mfa[user.id] = emptyMfa();
    await this.sendInvite(db, user, o.merchantName, o.by, o.linkBase);
    this.save(db);
    return this.accessOf(db, o.merchantId);
  }

  /** Customer Support resends the invitation: a new link; the old one stops working. */
  async resendMerchantInvite(merchantId: string, merchantName: string, by: string, linkBase: string): Promise<MerchantAccess> {
    await this.ensureSeeded();
    const db = this.load();
    const user = db.users.find((u) => u.portal === 'merchant' && u.merchantId === merchantId && u.status === 'active' && u.invite);
    if (!user) fail(404, 'INVITE_INVALID');
    if (user!.invite!.acceptedAt) fail(409, 'INVITE_USED');
    await this.sendInvite(db, user!, merchantName, by, linkBase);
    this.save(db);
    return this.accessOf(db, merchantId);
  }

  /**
   * Customer Support moves the business's owner login to a new contact (e.g. the person left).
   * The old login is disabled and signed out; the new contact gets an invitation to set their own
   * password and authenticator. Nothing carries over from the old login.
   */
  async transferMerchantOwner(o: { merchantId: string; merchantName: string; name: string; email: string; by: string; linkBase: string }): Promise<MerchantAccess> {
    await this.ensureSeeded();
    const db = this.load();
    const email = o.email.trim().toLowerCase();
    const old = db.users.find((u) => u.portal === 'merchant' && u.merchantId === o.merchantId && u.status === 'active' && (u.owner || u.invite)) ?? db.users.find((u) => u.portal === 'merchant' && u.merchantId === o.merchantId && u.status === 'active');
    if (!old) fail(404, 'NOT_FOUND');
    if (old!.email.toLowerCase() === email) fail(400, 'VALIDATION_FAILED');
    old!.status = 'disabled';
    old!.owner = false;
    if (old!.invite && !old!.invite.acceptedAt) old!.invite.expiresAt = 0;
    this.revokeSessions(db, (s) => s.userId === old!.id, 'USER_DISABLED');
    this.audit(db, 'MERCHANT_OWNER_MOVED', { userId: old!.id, accountId: old!.accountId, detail: 'disabled' });
    const loginId = db.users.some((u) => u.loginId.toUpperCase() === email.toUpperCase()) ? `${email.split('@')[0]}-${o.merchantId}`.slice(0, 64) : email.slice(0, 64);
    let n = db.users.length + 100;
    while (db.users.some((u) => u.id === `U-${n}`)) n++;
    const user: UserRec = {
      id: `U-${n}`, accountId: old!.accountId, loginId, name: o.name.trim(), email, roleId: 'role-merchant', status: 'active', portal: 'merchant', merchantId: o.merchantId,
      passwordHash: '', passwordChangedAt: 0, owner: true,
    };
    db.users.push(user);
    db.mfa[user.id] = emptyMfa();
    await this.sendInvite(db, user, o.merchantName, o.by, o.linkBase);
    this.save(db);
    return this.accessOf(db, o.merchantId);
  }

  async merchantAccess(merchantId: string): Promise<MerchantAccess> {
    await this.ensureSeeded();
    return this.accessOf(this.load(), merchantId);
  }

  private accessOf(db: Db, merchantId: string): MerchantAccess {
    const user = db.users.find((u) => u.portal === 'merchant' && u.merchantId === merchantId && u.status === 'active' && (u.owner || u.invite)) ?? db.users.find((u) => u.portal === 'merchant' && u.merchantId === merchantId);
    if (!user) return { state: 'none', loginId: null, name: null, email: null, accountId: db.accounts.find((a) => a.merchantId === merchantId)?.id ?? null, sentAt: null, sentBy: null, sends: 0, expiresAt: null, acceptedAt: null, mfaSetUp: false };
    const inv = user.invite;
    const state: MerchantAccess['state'] = !inv || inv.acceptedAt ? 'active' : this.now() > inv.expiresAt ? 'expired' : 'invited';
    return {
      state, loginId: user.loginId, name: user.name, email: user.email, accountId: user.accountId, sentAt: inv?.sentAt ?? null, sentBy: inv?.sentBy ?? null, sends: inv?.sends ?? 0,
      expiresAt: inv && !inv.acceptedAt ? inv.expiresAt : null, acceptedAt: inv?.acceptedAt ?? null, mfaSetUp: db.mfa[user.id]?.status === 'active',
    };
  }

  private async sendInvite(db: Db, user: UserRec, merchantName: string, by: string, linkBase: string) {
    const token = randomToken();
    const now = this.now();
    user.invite = { tokenHash: await sha256Hex(token), expiresAt: now + INVITE_TTL_MS, sentAt: now, sentBy: by, sends: (user.invite?.sends ?? 0) + 1, acceptedAt: null };
    this.audit(db, 'MERCHANT_INVITE_SENT', { userId: user.id, accountId: user.accountId, detail: `sends=${user.invite.sends}` });
    this.opts.sendEmail({
      to: user.email,
      subject: `You're invited to the Mobi Merchant Portal: ${merchantName}`,
      body: `${by.split(' (')[0]} at Mobi invited you to manage ${merchantName} in the Mobi Merchant Portal. Your sign-in ID is ${user.loginId}. Set your own password with the link below. It works once and expires in 72 hours. Mobi will never send you a password.`,
      link: `${linkBase}/accept-invite?token=${token}`,
      linkLabel: 'Set your password',
      expiresInMin: 60,
    });
  }

  private async findInvite(db: Db, token: unknown): Promise<UserRec> {
    const hash = typeof token === 'string' && token ? await sha256Hex(token) : '';
    const user = hash ? db.users.find((u) => u.invite?.tokenHash === hash) : undefined;
    if (!user) fail(404, 'INVITE_INVALID');
    if (user!.invite!.acceptedAt) fail(409, 'INVITE_USED');
    if (this.now() > user!.invite!.expiresAt) fail(410, 'INVITE_EXPIRED');
    return user!;
  }

  private async inviteInfo(token: string | null) {
    const db = this.load();
    const user = await this.findInvite(db, token);
    const account = db.accounts.find((a) => a.id === user.accountId);
    return { name: user.name, loginId: user.loginId, email: user.email, merchantName: account?.name ?? '', expiresAt: user.invite!.expiresAt };
  }

  /** The invited person sets their own password; the link then stops working. 2FA is set up at first sign-in. */
  private async acceptInvite(body: any) {
    const db = this.load();
    const user = await this.findInvite(db, body?.token);
    const password = typeof body?.password === 'string' ? body.password : '';
    const confirm = typeof body?.confirmPassword === 'string' ? body.confirmPassword : '';
    if (!password || password !== confirm) fail(400, 'VALIDATION_FAILED');
    const violations = checkPassword(password, { loginId: user.loginId, email: user.email });
    if (violations.length) fail(422, 'PASSWORD_POLICY', { violations });
    user.passwordHash = await hashPassword(password, this.iterations);
    user.passwordChangedAt = this.now();
    user.invite!.acceptedAt = this.now();
    this.audit(db, 'MERCHANT_INVITE_ACCEPTED', { userId: user.id, accountId: user.accountId });
    this.save(db);
    return { loginId: user.loginId };
  }

  // ----------------------------------------- bridge for other simulated services

  /**
   * Validates a bearer token with the same session rules as the auth APIs (used by the other
   * simulated services). `portal` says which kind of user the calling service serves: internal
   * services refuse merchant users, and the merchant portal refuses internal users.
   */
  /**
   * Re-authentication for sensitive actions (pricing approvals): checks a current code from the
   * signed-in user's own authenticator, with the same replay protection and failure counting as
   * sign-in. Throws MFA_CODE_INVALID / MFA_CODE_REUSED / MFA_BLOCKED like the MFA APIs.
   */
  async verifyCode(token: string | null, code: unknown): Promise<void> {
    await this.ensureSeeded();
    const db = this.load();
    const { user } = await this.requireSession(db, token, false);
    try {
      await this.checkSecondFactor(db, user, code, 'step_up');
    } finally {
      this.save(db);
    }
  }

  /**
   * Re-authentication with a 5-minute window, bound to this session: settlement saves, USD fixed fee
   * submissions and payment-method deactivations. Inside the window no code is asked again.
   * Without a valid window: 403 MFA_CODE_REQUIRED when no code is sent, else the code is checked.
   */
  async stepUp(token: string | null, code: unknown): Promise<void> {
    await this.ensureSeeded();
    const db = this.load();
    const { user } = await this.requireSession(db, token, false);
    const hash = await sha256Hex(token!);
    const now = this.now();
    if (db.stepUps.some((s) => s.tokenHash === hash && s.userId === user.id && s.purpose === 'pricing' && s.expiresAt > now)) return;
    if (code === undefined || code === null || code === '') fail(403, 'MFA_CODE_REQUIRED');
    try {
      await this.checkSecondFactor(db, user, code, 'step_up');
      db.stepUps = db.stepUps.filter((s) => !(s.userId === user.id && s.purpose === 'pricing'));
      db.stepUps.push({ tokenHash: hash, userId: user.id, purpose: 'pricing', expiresAt: now + MFA_POLICY.stepUpTtlMs, pendingSecretEnc: null, attempts: 0 });
    } finally {
      this.save(db);
    }
  }

  async authenticate(
    token: string | null,
    portal: 'internal' | 'merchant' = 'internal',
  ): Promise<{ ok: true; caller: { userId: string; name: string; accountId: string; merchantId: string | null; team: StaffTeam | null; countries: string[]; readOnly: boolean } } | { ok: false; response: ServerResponse }> {
    await this.ensureSeeded();
    const db = this.load();
    try {
      const { user } = await this.requireSession(db, token, true);
      const userPortal = user.portal === 'merchant' ? 'merchant' : 'internal';
      if (userPortal !== portal || (portal === 'merchant' && !user.merchantId)) fail(403, 'ROLE_NOT_PERMITTED');
      const account = db.accounts.find((a) => a.id === user.accountId);
      return {
        ok: true,
        caller: {
          userId: user.id,
          name: user.name,
          accountId: user.accountId,
          merchantId: user.merchantId ?? null,
          team: user.portal === 'merchant' ? null : (user.team ?? 'cs'),
          // Countries the login can access (active on its account), and whether it is a read-only viewer.
          countries: (account?.countries ?? []).filter((c) => c.status === 'active').map((c) => c.code),
          readOnly: user.roleId === 'role-viewer',
        },
      };
    } catch (e) {
      if (e instanceof HttpError) return { ok: false, response: { status: e.status, body: e.body } };
      throw e;
    }
  }

  /**
   * Activates a country on a merchant's Global Account after go-live, creating the account
   * (with no users) if the merchant doesn't have one yet. Returns the Global Account ID.
   */
  /**
   * Safe to repeat for the same go-live: `merchantId` finds an account an earlier attempt created
   * before its merchant record was saved, and a country that is already active is left as it is
   * (no second audit event). A new account's ID is unique among existing accounts and never one of
   * `reservedIds`, so it can't collide with an ID merchant data still refers to.
   */
  async activateCountry(accountId: string | null, accountName: string, countryCode: string, opts: { merchantId?: string; reservedIds?: string[] } = {}): Promise<string> {
    await this.ensureSeeded();
    const db = this.load();
    const { merchantId } = opts;
    let account = accountId ? db.accounts.find((a) => a.id === accountId) : undefined;
    if (!account && merchantId) account = db.accounts.find((a) => a.merchantId === merchantId);
    if (!account) {
      const taken = new Set([...db.accounts.map((a) => a.id), ...(opts.reservedIds ?? [])]);
      let next = Math.max(5000, ...[...taken].map((id) => Number(id.replace(/\D/g, '')) || 0)) + 1;
      while (taken.has(`GA-${next}`)) next++;
      account = { id: `GA-${next}`, name: accountName, status: 'active', countries: [], ...(merchantId ? { merchantId } : {}) };
      db.accounts.push(account);
      this.audit(db, 'ACCOUNT_CREATED', { accountId: account.id, detail: 'merchant_go_live' });
    }
    const existing = account.countries.find((c) => c.code === countryCode);
    if (existing?.status === 'active') return account.id;
    if (existing) existing.status = 'active';
    else account.countries.push({ code: countryCode, status: 'active' });
    this.audit(db, 'ACCOUNT_COUNTRY_ACTIVATED', { accountId: account.id, detail: countryCode });
    this.save(db);
    return account.id;
  }

  // ------------------------------------------- admin hooks (prototype / QA only)

  async setAccountStatus(accountId: string, status: AccountStatus): Promise<string> {
    await this.ensureSeeded();
    const db = this.load();
    const account = db.accounts.find((a) => a.id === accountId);
    if (!account) return `No Global Account ${accountId}`;
    account.status = status;
    let revoked = 0;
    if (status !== 'active') {
      const userIds = new Set(db.users.filter((u) => u.accountId === accountId).map((u) => u.id));
      revoked = this.revokeSessions(db, (s) => userIds.has(s.userId), status === 'suspended' ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_INACTIVE');
    }
    this.audit(db, status === 'suspended' ? 'ACCOUNT_SUSPENDED' : `ACCOUNT_${status.toUpperCase()}`, { accountId, detail: `sessions_revoked=${revoked}` });
    this.save(db);
    return `${accountId} is now ${status}; ${revoked} session(s) revoked`;
  }

  async setUserStatus(loginId: string, status: UserStatus): Promise<string> {
    await this.ensureSeeded();
    const db = this.load();
    const user = db.users.find((u) => u.loginId.toUpperCase() === normaliseLoginId(loginId));
    if (!user) return `No user ${loginId}`;
    user.status = status;
    const revoked = status === 'disabled' ? this.revokeSessions(db, (s) => s.userId === user.id, 'USER_DISABLED') : 0;
    this.audit(db, status === 'disabled' ? 'USER_DISABLED' : 'USER_REACTIVATED', { userId: user.id, accountId: user.accountId });
    this.save(db);
    return `${user.loginId} is now ${status}; ${revoked} session(s) revoked`;
  }

  private revokeSessions(db: Db, match: (s: SessionRec) => boolean, reason: ApiErrorCode): number {
    const now = this.now();
    const revoked = db.sessions.filter(match);
    db.sessions = db.sessions.filter((s) => !match(s));
    db.revokedSessions = [
      ...db.revokedSessions.filter((r) => now - r.at < AUTH_POLICY.sessionAbsoluteMs),
      ...revoked.map((s) => ({ tokenHash: s.tokenHash, reason, at: now })),
    ];
    return revoked.length;
  }

  async expireSessions(): Promise<string> {
    await this.ensureSeeded();
    const db = this.load();
    db.sessions.forEach((s) => (s.lastSeenAt = this.now() - AUTH_POLICY.sessionIdleMs - 1));
    this.save(db);
    return `${db.sessions.length} session(s) marked idle-expired`;
  }

  async auditLog(): Promise<AuditEvent[]> {
    await this.ensureSeeded();
    return this.load().audit;
  }

  async resetAll(): Promise<void> {
    this.opts.storage.removeItem(this.storageKey);
    this.seeded = null;
    await this.ensureSeeded();
  }

  /**
   * PROTOTYPE ONLY — the "Demo authenticator" card. Returns the current code of the
   * authenticator that a sign-in challenge, signed-in session or started replacement is
   * waiting for, so the flow can be tested without a phone. A real backend never exposes this.
   */
  async demoAuthenticator(kind: 'challenge' | 'session' | 'replace', token: string): Promise<{ code: string; secondsLeft: number; label: string; isNew: boolean } | null> {
    await this.ensureSeeded();
    const db = this.load();
    const hash = await sha256Hex(token);
    const now = this.now();
    let userId: string | undefined;
    let secretEnc: string | null = null;
    let isNew = false;
    if (kind === 'challenge') {
      const c = db.challenges.find((x) => x.tokenHash === hash && x.expiresAt > now);
      if (!c) return null;
      userId = c.userId;
      isNew = c.stage === 'setup';
      secretEnc = isNew ? c.pendingSecretEnc : db.mfa[c.userId]?.secretEnc;
    } else if (kind === 'session') {
      userId = db.sessions.find((s) => s.tokenHash === hash)?.userId;
      secretEnc = userId ? db.mfa[userId]?.secretEnc : null;
    } else {
      const s = db.stepUps.find((x) => x.tokenHash === hash && x.purpose === 'replace' && x.expiresAt > now);
      userId = s?.userId;
      secretEnc = s?.pendingSecretEnc ?? null;
      isNew = true;
    }
    if (!userId || !secretEnc) return null;
    const user = db.users.find((u) => u.id === userId)!;
    return { code: await totpAt(await this.vault.decrypt(secretEnc), now), secondsLeft: secondsLeftInStep(now), label: user.loginId, isNew };
  }

  /** QA hook: forget a user's authenticator so the setup flow can be tested again. */
  async demoClearAuthenticator(loginId: string): Promise<string> {
    await this.ensureSeeded();
    const db = this.load();
    const user = db.users.find((u) => u.loginId.toUpperCase() === normaliseLoginId(loginId));
    if (!user) return `No user ${loginId}`;
    db.mfa[user.id] = emptyMfa();
    this.revokeSessions(db, (s) => s.userId === user.id, 'MFA_RESET');
    this.save(db);
    return `${user.loginId} has no authenticator now; they will be asked to set one up at next sign-in`;
  }

  // ---------------------------------------------------------------- storage

  private ensureSeeded(): Promise<void> {
    if (!this.seeded) {
      this.seeded = (async () => {
        const raw = this.opts.storage.getItem(this.storageKey);
        const existing = raw ? JSON.parse(raw) : null;
        if (existing?.version === DB_VERSION) return;
        if (existing?.version === 11) {
          this.upgradeTo12();
          return;
        }
        if (existing?.version === 4) {
          await this.migrateToMfa(existing);
          await this.addMissingSeedUsers();
          this.removeRecoveryCodes();
          this.applyTeamsAndCountries();
          this.upgradeTo12();
          return;
        }
        if (existing?.version === 5 || existing?.version === 6 || existing?.version === 7) {
          await this.addMissingSeedUsers();
          this.removeRecoveryCodes();
          this.applyTeamsAndCountries();
          this.upgradeTo12();
          return;
        }
        if (existing?.version === 10) {
          await this.addMissingSeedUsers();
          this.applyTeamsAndCountries();
          this.upgradeTo12();
          return;
        }
        if (existing?.version === 9) {
          // Batch 5A: the Tech Ops login (Host Management).
          await this.addMissingSeedUsers();
          this.applyTeamsAndCountries();
          this.upgradeTo12();
          return;
        }
        if (existing?.version === 8) {
          await this.addMissingSeedUsers();
          this.applyTeamsAndCountries();
          this.upgradeTo12();
          return;
        }
        const users: UserRec[] = [];
        for (const u of SEED_USERS) {
          users.push({ ...u, passwordHash: await hashPassword(DEMO_PASSWORD, this.iterations), passwordChangedAt: this.now() });
        }
        this.save({
          version: DB_VERSION,
          accounts: structuredClone(SEED_ACCOUNTS),
          users,
          sessions: [],
          revokedSessions: [],
          otps: [],
          resets: [],
          loginThrottle: {},
          otpSends: {},
          audit: [],
          mfa: await this.seedMfa(users),
          challenges: [],
          stepUps: [],
          resetRequests: [],
          alerts: [],
        });
      })();
    }
    return this.seeded;
  }

  /**
   * 12: Mobi Support is removed (Customer Support and Tech Ops recover merchant users), completed
   * reset requests become recovery cases, and existing blocks are marked as code failures.
   */
  private upgradeTo12() {
    const db = this.load();
    const gone = new Set(db.users.filter((u) => (u.team as string) === 'support').map((u) => u.id));
    db.users = db.users.filter((u) => !gone.has(u.id));
    for (const id of gone) delete db.mfa[id];
    db.sessions = db.sessions.filter((s) => !gone.has(s.userId));
    db.passkeys = (db.passkeys ?? []).filter((p) => !gone.has(p.userId));
    db.challenges = db.challenges.filter((c) => !gone.has(c.userId));
    db.stepUps = db.stepUps.filter((s) => !gone.has(s.userId));
    db.cases ??= [];
    const done = (db.resetRequests ?? []).filter((r) => r.status === 'completed' && !gone.has(r.userId));
    done.reverse().forEach((r, i) => {
      const u = db.users.find((x) => x.id === r.userId);
      db.cases!.unshift({
        id: `REC-${String(db.cases!.length + 1).padStart(4, '0')}`,
        kind: 'mfa_reset',
        userId: r.userId,
        userType: u?.portal === 'merchant' ? 'merchant' : 'staff',
        ticket: r.reference,
        verification: 'VERIFIED',
        verificationNote: r.verificationMethod ?? '',
        reason: r.reason,
        outcome: 'completed',
        blockReason: null,
        by: r.completedBy ?? r.requestedBy,
        at: r.completedAt ?? r.requestedAt,
        notification: 'sent',
      });
      void i;
    });
    db.resetRequests = [];
    for (const m of Object.values(db.mfa)) if (m.blockedAt && !m.blockReason) m.blockReason = 'TOTP_FAILURE';
    db.version = DB_VERSION;
    this.audit(db, 'SEED_USERS_ADDED', { detail: `Mobi Support removed (${gone.size} login(s)); ${done.length} reset request(s) moved to recovery cases` });
    this.save(db);
  }

  /** Demo users marked `mfaEnrolled` start with an authenticator; everyone else must set one up. */
  private async seedMfa(users: UserRec[]): Promise<Record<string, MfaRec>> {
    const out: Record<string, MfaRec> = {};
    for (const u of users) {
      const enrolled = SEED_USERS.find((s) => s.id === u.id)?.mfaEnrolled;
      out[u.id] = emptyMfa();
      if (enrolled) {
        const m = out[u.id];
        m.status = 'active';
        m.secretEnc = await this.vault.encrypt(generateTotpSecret());
        m.enrolledAt = this.now();
      }
    }
    return out;
  }

  /**
   * FR-09 rollout: keeps accounts, users and history, adds 2FA records, and ends every
   * existing session so all users must sign in again and complete 2FA.
   */
  private async migrateToMfa(old: Omit<Db, 'mfa' | 'challenges' | 'stepUps' | 'resetRequests' | 'alerts'>) {
    const db: Db = { ...old, version: DB_VERSION, mfa: await this.seedMfa(old.users), challenges: [], stepUps: [], resetRequests: [], alerts: [] };
    const revoked = this.revokeSessions(db, () => true, 'MFA_REQUIRED');
    this.audit(db, 'MFA_ROLLOUT_SESSIONS_REVOKED', { detail: `sessions_revoked=${revoked}` });
    this.save(db);
  }

  /** Adds demo accounts and users introduced by later builds (e.g. merchant portal users). Existing data is kept. */
  private async addMissingSeedUsers() {
    const db = this.load();
    for (const a of SEED_ACCOUNTS) {
      if (!db.accounts.some((x) => x.id === a.id)) db.accounts.push(structuredClone(a));
    }
    const added: UserRec[] = [];
    for (const u of SEED_USERS) {
      if (db.users.some((x) => x.id === u.id)) continue;
      added.push({ ...u, passwordHash: await hashPassword(DEMO_PASSWORD, this.iterations), passwordChangedAt: this.now() });
    }
    db.users.push(...added);
    Object.assign(db.mfa, await this.seedMfa(added));
    db.version = DB_VERSION;
    if (added.length) this.audit(db, 'SEED_USERS_ADDED', { detail: added.map((u) => u.loginId).join(',') });
    this.save(db);
  }

  /**
   * Teams are fixed per login (the seed decides), and only Malaysia, Indonesia and Vietnam remain
   * on GA-1001 (Thailand and the Philippines were Batch 1 sample data). Everything else is kept.
   */
  private applyTeamsAndCountries() {
    const db = this.load();
    for (const u of db.users) {
      const seed = SEED_USERS.find((s) => s.id === u.id);
      if (seed?.team) u.team = seed.team;
    }
    const ga = db.accounts.find((a) => a.id === 'GA-1001');
    if (ga) ga.countries = ga.countries.filter((c) => c.code !== 'TH' && c.code !== 'PH');
    db.version = DB_VERSION;
    this.audit(db, 'SEED_USERS_ADDED', { detail: 'teams assigned; GA-1001 countries limited to MY, ID, VN' });
    this.save(db);
  }

  /**
   * Recovery codes were removed (lost authenticator → contact Mobi Support). Deletes stored code
   * hashes and any sign-in step that was waiting on them. Everything else is kept.
   */
  private removeRecoveryCodes() {
    const db = this.load() as Db & { mfa: Record<string, MfaRec & { recovery?: unknown; recoveryGeneratedAt?: unknown }> };
    let removed = 0;
    for (const m of Object.values(db.mfa)) {
      if (Array.isArray(m.recovery) && m.recovery.length) removed++;
      delete m.recovery;
      delete m.recoveryGeneratedAt;
    }
    db.challenges = db.challenges.filter((c) => c.stage === 'verify' || c.stage === 'setup');
    this.audit(db, 'RECOVERY_CODES_REMOVED', { detail: `users=${removed}` });
    this.save(db);
  }

  private getDummyHash(): Promise<string> {
    return (this.dummyHash ??= hashPassword(randomToken(), this.iterations));
  }

  // Re-read on every request so changes made in another tab (e.g. a suspension) apply immediately.
  private load(): Db {
    return JSON.parse(this.opts.storage.getItem(this.storageKey)!);
  }

  /**
   * PD-20: audit records are kept for 12 months. The prototype stores them in the browser, so it
   * also caps the count to stay within storage limits; a real backend keeps every record.
   */
  private save(db: Db) {
    const cutoff = this.now() - AUTH_POLICY.auditRetentionMs;
    db.audit = db.audit.filter((e) => e.at >= cutoff).slice(-5000);
    this.opts.storage.setItem(this.storageKey, JSON.stringify(db));
  }

  private audit(db: Db, type: string, e: Omit<AuditEvent, 'at' | 'type'> = {}) {
    db.audit.push({ at: this.now(), type, ...e });
  }
}
