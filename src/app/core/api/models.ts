// Shared API contract between the portal and the (currently simulated) auth backend.
// When Mobi's real backend is connected, only the mock server is replaced; these
// shapes are what the UI depends on.

export type AccountStatus = 'active' | 'inactive' | 'suspended';
export type UserStatus = 'active' | 'disabled';
export type CountryStatus = 'active' | 'pending' | 'failed';

export interface CountryAccess {
  code: string;
  name: string;
  currency: string;
  status: CountryStatus;
}

export interface SessionView {
  user: { id: string; loginId: string; name: string; email: string };
  /** Internal users: the team this login works as (`admin` may switch). Null for merchant users. */
  team: 'sales' | 'risk' | 'cs' | 'finops' | 'security' | 'techops' | 'admin' | null;
  account: { id: string; name: string };
  role: { id: string; name: string };
  permissions: string[];
  countries: CountryAccess[];
  baseCurrency: string;
  landingPath: string;
  /** `merchant`: a merchant's own user (Merchant Portal only). `internal`: Global Platform staff view. */
  portal: 'internal' | 'merchant';
  /** The merchant a merchant user belongs to; null for internal users. */
  merchant: { id: string; name: string } | null;
  /** Passkeys registered by this user (0: none). */
  passkeys?: number;
  /** PD-22: suggest adding a passkey (once, after sign-in with MFA; never again once dismissed). */
  passkeyPrompt?: boolean;
  idleExpiresAt: number;
  absoluteExpiresAt: number;
}

export interface LoginRequest {
  loginId: string;
  password: string;
  /** The app signing in; a user of the other kind is refused with WRONG_PORTAL. */
  portal?: 'internal' | 'merchant';
}

/**
 * A password-only sign-in never creates a session. It returns a short-lived 2FA challenge:
 * - `verify`: the user has an authenticator and must enter a code.
 * - `setup`: the user has no authenticator yet and must register one (mandatory).
 * There are no recovery codes: a user who loses their authenticator contacts Mobi (Customer Support or Tech Ops for merchants, Security Admin for staff).
 */
export type MfaStage = 'verify' | 'setup';

export interface MfaChallenge {
  challengeToken: string;
  stage: MfaStage;
  expiresInSec: number;
  user: { name: string; loginId: string };
}

/** Response to a successful password check. */
export type LoginResponse = MfaChallenge;

/** Issued only after both factors are verified. */
export interface SignedInResponse {
  token: string;
  session: SessionView;
}

export interface AuthenticatorEnrolment {
  /** Base32 secret for manual entry. Shown during setup only, never again. */
  secret: string;
  otpauthUri: string;
  issuer: string;
  accountLabel: string;
}

export type MfaStatus = 'not_enrolled' | 'active' | 'blocked';

export interface AccountSecurityView {
  status: MfaStatus;
  enrolledAt: number | null;
  lastUsedAt: number | null;
  passkeys?: PasskeyView[];
  /** Set while a new authenticator change can't be started (15 minutes after 3 failed codes). */
  deviceChangeBlockedUntil?: number | null;
  /** Security emails sent to this user, newest first (also shown in the portal). */
  notices?: SecurityNoticeView[];
}

/** A security notification: sent by email to the user's own registered address and listed in the portal. */
export interface SecurityNoticeView {
  id: string;
  at: number;
  subject: string;
  body: string;
  to: string;
  delivery: 'sent' | 'failed';
  failureReason: string | null;
}

/** A passkey as the user sees it (the public key is never sent back). */
export interface PasskeyView {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** WebAuthn options from the server (all binary values base64url). */
export interface PasskeyOptions {
  challenge: string;
  rpId: string;
  timeoutMs: number;
  /** Credential IDs the user already has (excluded at registration, allowed at step-up). */
  credentialIds: string[];
  user?: { id: string; name: string; displayName: string };
}

export interface ReplaceAuthenticatorStart extends AuthenticatorEnrolment {
  replaceToken: string;
  /** The new setup must be verified within this time (5 minutes). */
  expiresInSec: number;
}

// ---- Security administration ----

/** Security Admin (Mobi staff recovery and unblocking). Customer Support and Tech Ops handle merchant users. */
export type SecurityRole = 'security';

/** Why sign-in is blocked: 3 wrong authenticator codes, or a wrong password after a temporary lock. */
export type BlockReason = 'TOTP_FAILURE' | 'PASSWORD_FAILURE';

/** Sign-in state of a login, as support teams see it. */
export type LoginState = 'PENDING_ACTIVATION' | 'ACTIVE' | 'BLOCKED' | 'SUSPENDED';

export interface SecurityUserRow {
  userId: string;
  loginId: string;
  name: string;
  email: string;
  accountId: string;
  accountName: string;
  /** Set for Mobi staff logins (internal Global Platform); null for merchant portal users. */
  staffTeam: string | null;
  userStatus: UserStatus;
  accountStatus: AccountStatus;
  mfaStatus: MfaStatus;
  enrolledAt: number | null;
  lastUsedAt: number | null;
  failedAttempts: number;
  blockedAt: number | null;
  blockReason: BlockReason | null;
  loginState: LoginState;
  passkeys: number;
  /** Whether the viewer's team may recover or unblock this login (merchants: CS and Tech Ops; staff: Security Admin). */
  canAct: boolean;
}

/** One recovery (authenticator reset) or unblock case, with its unique Recovery Request ID. */
export interface RecoveryCaseView {
  id: string;
  kind: 'mfa_reset' | 'unblock';
  userId: string;
  userName: string;
  loginId: string;
  email: string;
  userType: 'merchant' | 'staff';
  ticket: string;
  verification: 'VERIFIED' | 'NOT_VERIFIED';
  verificationNote: string;
  reason: string;
  /** completed: the reset or unblock was done · rejected: not verified, nothing changed. */
  outcome: 'completed' | 'rejected';
  blockReason: BlockReason | null;
  by: string;
  at: number;
  notification: 'sent' | 'failed' | null;
}

export interface SecurityAlertView {
  id: string;
  at: number;
  userId: string | null;
  userName: string;
  loginId: string;
  accountId: string;
  type: 'MFA_BLOCKED' | 'PASSWORD_BLOCKED' | 'PASSWORD_FAILURES' | 'PASSKEY_FAILURES' | 'PASSKEY_COUNTER';
  failedAttempts: number;
  /** Email sent to the Security / Tech monitoring mailbox (simulated in the prototype). */
  email?: { to: string; subject: string; status: 'simulated' };
  /** Plain-language summary of what happened. */
  summary?: string;
  status: 'open' | 'resolved';
  resolvedBy: string | null;
  resolvedAt: number | null;
  resolution: string | null;
}

export interface SecurityAuditView {
  at: number;
  /** recovery: resets and unblocks (kept apart from routine sign-in and MFA events). */
  category: 'recovery' | 'block' | 'device_change' | 'signin' | 'passkey' | 'notification';
  type: string;
  actor: string | null;
  userName: string | null;
  loginId: string | null;
  accountId: string | null;
  reason: string | null;
  detail: string | null;
}

export interface SecurityOverview {
  users: SecurityUserRow[];
  cases: RecoveryCaseView[];
  alerts: SecurityAlertView[];
}

export interface StepUpResponse {
  stepUpToken: string;
  expiresInSec: number;
}

export interface WorkspaceContext {
  scope: 'global' | 'country';
  country: CountryAccess | null;
  currency: string;
}

export interface OtpRequestResponse {
  requestId: string;
  expiresInSec: number;
  resendAvailableInSec: number;
}

export interface OtpVerifyResponse {
  resetToken: string;
}

export type ApiErrorCode =
  | 'PASSKEY_INVALID'
  | 'PASSKEY_UNKNOWN'
  | 'PASSKEY_CHALLENGE_EXPIRED'
  | 'PASSKEY_DUPLICATE'
  | 'INVITE_INVALID'
  | 'INVITE_EXPIRED'
  | 'INVITE_USED'
  | 'VALIDATION_FAILED'
  | 'MFA_CODE_REQUIRED'
  | 'INVALID_CREDENTIALS'
  | 'LOGIN_LOCKED'
  | 'ACCOUNT_SUSPENDED'
  | 'ACCOUNT_INACTIVE'
  | 'USER_DISABLED'
  | 'SERVICE_UNAVAILABLE'
  | 'UNAUTHENTICATED'
  | 'SESSION_EXPIRED'
  | 'COUNTRY_NOT_AUTHORISED'
  | 'COUNTRY_NOT_ACTIVE'
  | 'OTP_COOLDOWN'
  | 'OTP_SEND_LIMIT'
  | 'OTP_DELIVERY_FAILED'
  | 'OTP_INVALID'
  | 'OTP_EXPIRED'
  | 'OTP_USED'
  | 'OTP_ATTEMPTS_EXCEEDED'
  | 'RESET_TOKEN_INVALID'
  | 'RESET_NOT_ALLOWED'
  | 'PASSWORD_POLICY'
  | 'NOT_FOUND'
  | 'MFA_REQUIRED'
  | 'MFA_CHALLENGE_EXPIRED'
  | 'MFA_STAGE_INVALID'
  | 'MFA_CODE_INVALID'
  | 'MFA_CODE_REUSED'
  | 'MFA_BLOCKED'
  | 'MFA_RESET'
  | 'MFA_SETUP_ATTEMPTS_EXCEEDED'
  | 'STEP_UP_REQUIRED'
  | 'ROLE_NOT_PERMITTED'
  | 'NOT_BLOCKED'
  | 'NOT_ENROLLED'
  | 'PASSKEY_LOCKED'
  | 'DEVICE_CHANGE_COOLDOWN'
  | 'DEVICE_CHANGE_EXPIRED'
  | 'AUTHENTICATOR_CHANGED'
  | 'WRONG_PORTAL';

export interface ApiErrorBody {
  code: ApiErrorCode;
  retryAfterSec?: number;
  attemptsRemaining?: number;
  violations?: string[];
  countryStatus?: CountryStatus;
  blockReason?: BlockReason;
  /** Device change: which code failed (current authenticator or the new one). */
  stage?: 'current' | 'new';
}
