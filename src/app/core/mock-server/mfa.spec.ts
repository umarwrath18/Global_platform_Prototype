import { beforeEach, describe, expect, it } from 'vitest';
import { AuthServer, DemoEmail, MFA_POLICY } from './auth-server';
import { DEMO_PASSWORD } from './seed';
import { signIn } from './testing/sign-in';
import { base32Encode, hotp, totpAt, TOTP } from './totp';

class MemoryStorage {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
  removeItem = (k: string) => void this.data.delete(k);
}

describe('TOTP (RFC 6238 test vectors, SHA-1)', () => {
  // RFC 6238 Appendix B secret "12345678901234567890"; 6-digit codes are the last 6 digits of the 8-digit vectors.
  const secret = base32Encode(new TextEncoder().encode('12345678901234567890'));
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('time %i → %s', async (t, code) => {
    expect(await totpAt(secret, t * 1000)).toBe(code);
  });
  it('matches HOTP for the time step', async () => {
    expect(await hotp(secret, Math.floor(59 / TOTP.periodSec))).toBe('287082');
  });
});

describe('Two-factor authentication', () => {
  let now: number;
  let emails: DemoEmail[];
  let storage: MemoryStorage;
  let server: AuthServer;

  const call = (method: string, path: string, body: unknown = null, token: string | null = null, role: string | null = null) => server.handle(method, path, body, token, role);
  const login = (loginId: string, password = DEMO_PASSWORD) => call('POST', '/api/auth/login', { loginId, password });
  const advance = (ms: number) => (now += ms);
  const nextStep = () => advance(TOTP.periodSec * 1000);

  /** Signs in up to the challenge and returns its token. */
  async function challenge(loginId: string) {
    const res = await login(loginId);
    expect(res.status).toBe(200);
    return (res.body as any).challengeToken as string;
  }
  const demoCode = async (kind: 'challenge' | 'session' | 'replace', token: string) => (await server.demoAuthenticator(kind, token))!.code;
  const wrong = (code: string) => String((Number(code) + 500_000) % 1_000_000).padStart(6, '0');

  /** First-time setup for a user without 2FA; returns the secret and the new session. */
  async function enrol(loginId: string) {
    const token = await challenge(loginId);
    const enrol = (await call('POST', '/api/auth/mfa/setup', { challengeToken: token })).body as any;
    const done = await call('POST', '/api/auth/mfa/setup/verify', { challengeToken: token, code: await totpAt(enrol.secret, now) });
    return { secret: enrol.secret as string, session: (done.body as any).token as string };
  }

  beforeEach(() => {
    now = Date.UTC(2026, 10, 5, 9, 0, 0);
    emails = [];
    storage = new MemoryStorage();
    server = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: (e) => emails.push(e) });
  });

  describe('FR-01 / FR-02 mandatory setup', () => {
    it('routes a user without an authenticator to setup, with a QR URI and manual key', async () => {
      const token = await challenge('123');
      const res = await call('POST', '/api/auth/mfa/setup', { challengeToken: token });
      expect(res.status).toBe(200);
      const e = res.body as any;
      expect(e.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(e.otpauthUri).toBe(`otpauth://totp/Mobi%20Global%20Platform%3A123?secret=${e.secret}&issuer=Mobi+Global+Platform&algorithm=SHA1&digits=6&period=30`);
    });

    it('does not activate 2FA or grant access with an invalid code', async () => {
      const token = await challenge('123');
      const e = (await call('POST', '/api/auth/mfa/setup', { challengeToken: token })).body as any;
      const bad = await call('POST', '/api/auth/mfa/setup/verify', { challengeToken: token, code: wrong(await totpAt(e.secret, now)) });
      expect(bad).toEqual({ status: 400, body: { code: 'MFA_CODE_INVALID', attemptsRemaining: MFA_POLICY.setupMaxAttempts - 1 } });
      // Still not enrolled on the next sign-in.
      expect(((await login('123')).body as any).stage).toBe('setup');
    });

    it('cannot be skipped: entering a sign-in code is refused during setup', async () => {
      const token = await challenge('123');
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code: '123456' })).body).toEqual({ code: 'MFA_STAGE_INVALID' });
    });

    it('activates on a valid code and signs the user in, with no recovery codes', async () => {
      const token = await challenge('123');
      const e = (await call('POST', '/api/auth/mfa/setup', { challengeToken: token })).body as any;
      const done = await call('POST', '/api/auth/mfa/setup/verify', { challengeToken: token, code: await totpAt(e.secret, now) });
      expect(done.status).toBe(200);
      expect(done.body).not.toHaveProperty('recoveryCodes');
      expect((await call('GET', '/api/auth/session', null, (done.body as any).token)).status).toBe(200);
      // Next sign-in asks for a code instead.
      expect(((await login('123')).body as any).stage).toBe('verify');
    });

    it('abandons setup after too many wrong codes', async () => {
      const token = await challenge('123');
      await call('POST', '/api/auth/mfa/setup', { challengeToken: token });
      for (let i = 1; i < MFA_POLICY.setupMaxAttempts; i++) await call('POST', '/api/auth/mfa/setup/verify', { challengeToken: token, code: '000000' });
      expect((await call('POST', '/api/auth/mfa/setup/verify', { challengeToken: token, code: '000000' })).body).toEqual({ code: 'MFA_SETUP_ATTEMPTS_EXCEEDED' });
      expect((await call('POST', '/api/auth/mfa/setup', { challengeToken: token })).body).toEqual({ code: 'MFA_CHALLENGE_EXPIRED' });
    });

    it('stores the secret encrypted', async () => {
      const { secret } = await enrol('123');
      const raw = [...storage.data.values()].join('\n');
      expect(raw).not.toContain(secret);
    });
  });

  describe('FR-03 sign-in verification', () => {
    it('requires a valid code after the password; password alone gives no session', async () => {
      const token = await challenge('TANJUNG-ADMIN');
      expect(await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code: wrong(await demoCode('challenge', token)) })).toEqual({ status: 400, body: { code: 'MFA_CODE_INVALID', attemptsRemaining: 2 } });
      const ok = await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code: await demoCode('challenge', token) });
      expect(ok.status).toBe(200);
      expect((ok.body as any).session.user.loginId).toBe('TANJUNG-ADMIN');
    });

    it('accepts ±30 s of clock drift but not more', async () => {
      const { secret } = await enrol('123');
      nextStep();
      nextStep();
      const token = await challenge('123');
      const earlier = await totpAt(secret, now - 30_000);
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code: earlier })).status).toBe(200);
      nextStep();
      nextStep();
      const t2 = await challenge('123');
      const tooOld = await totpAt(secret, now - 60_000);
      expect(((await call('POST', '/api/auth/mfa/verify', { challengeToken: t2, code: tooOld })).body as any).code).toBe('MFA_CODE_INVALID');
    });

    it('accepts each code only once', async () => {
      const { secret } = await enrol('123');
      nextStep();
      const code = await totpAt(secret, now);
      const a = await challenge('123');
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: a, code })).status).toBe(200);
      const b = await challenge('123');
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: b, code })).body).toEqual({ code: 'MFA_CODE_REUSED' });
    });

    it('expires the second step after 5 minutes', async () => {
      const token = await challenge('TANJUNG-ADMIN');
      const code = await demoCode('challenge', token);
      advance(MFA_POLICY.challengeTtlMs + 1);
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code })).body).toEqual({ code: 'MFA_CHALLENGE_EXPIRED' });
    });

    it('FR-10: the 3rd consecutive wrong code blocks sign-in, alerts Security, emails the user and stays blocked until unblocked', async () => {
      let token = await challenge('TANJUNG-ADMIN');
      for (let i = 2; i >= 1; i--) {
        expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code: '000000' })).body).toEqual({ code: 'MFA_CODE_INVALID', attemptsRemaining: i });
      }
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code: '000000' })).body).toEqual({ code: 'MFA_BLOCKED', blockReason: 'TOTP_FAILURE' });
      expect(emails.at(-1)).toMatchObject({ to: 'aisyah@tanjungtrading.example', subject: 'Your Mobi account has been blocked' });
      // Correct password still can't continue, even much later.
      advance(24 * 60 * 60_000);
      expect((await login('TANJUNG-ADMIN')).body).toEqual({ code: 'MFA_BLOCKED', blockReason: 'TOTP_FAILURE' });
      // Other users on the same Global Account are unaffected.
      expect(((await login('TANJUNG-VIEWER')).body as any).stage).toBe('verify');

      const admin = await signIn(server, 'TANJUNG-VIEWER');
      nextStep();
      const step = ((await call('POST', '/api/security/step-up', { code: await demoCode('session', admin) }, admin, 'security')).body as any).stepUpToken;
      const overview = (await call('GET', '/api/security/overview', null, admin, 'security')).body as any;
      expect(overview.alerts).toHaveLength(1);
      expect(overview.alerts[0]).toMatchObject({ type: 'MFA_BLOCKED', status: 'open', loginId: 'TANJUNG-ADMIN', failedAttempts: 3, email: { to: 'tech-alerts@mobi.xyz', status: 'simulated' } });
      expect(overview.users.find((u: any) => u.loginId === 'TANJUNG-ADMIN')).toMatchObject({ loginState: 'BLOCKED', blockReason: 'TOTP_FAILURE' });
      const body = { stepUpToken: step, ticket: 'SEC-12', verification: 'VERIFIED', verificationNote: 'Replied from registered email', reason: 'User confirmed typo on new phone' };
      expect((await call('POST', '/api/security/users/U-2/unblock', { ...body, reason: '' }, admin, 'security')).body).toEqual({ code: 'VALIDATION_FAILED' });
      expect((await call('POST', '/api/security/users/U-2/unblock', { ...body, verification: 'maybe' }, admin, 'security')).body).toEqual({ code: 'VALIDATION_FAILED' });
      const res = await call('POST', '/api/security/users/U-2/unblock', body, admin, 'security');
      expect(res).toMatchObject({ status: 200, body: { id: 'REC-0001', kind: 'unblock', outcome: 'completed', blockReason: 'TOTP_FAILURE', notification: 'sent', by: 'Budi Santoso (Security Admin)' } });
      expect(emails.at(-1)).toMatchObject({ to: 'aisyah@tanjungtrading.example', subject: 'Your Mobi account has been unblocked' });
      // No session is created by unblocking: the user signs in themselves.
      expect((await call('POST', '/api/security/users/U-2/unblock', body, admin, 'security')).body).toEqual({ code: 'NOT_BLOCKED' });

      token = await challenge('TANJUNG-ADMIN');
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: token, code: await demoCode('challenge', token) })).status).toBe(200);
      const after = (await call('GET', '/api/security/overview', null, admin, 'security')).body as any;
      expect(after.alerts[0]).toMatchObject({ status: 'resolved', resolution: 'Unblocked (REC-0001)' });
    });

    it('a successful code resets the consecutive-failure count', async () => {
      await enrol('123');
      for (let round = 0; round < 2; round++) {
        nextStep();
        const t = await challenge('123');
        for (let i = 0; i < 2; i++) await call('POST', '/api/auth/mfa/verify', { challengeToken: t, code: '000000' });
        expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: t, code: await demoCode('challenge', t) })).status).toBe(200);
      }
    });
  });

  describe('FR-04 no recovery codes: lost device goes through Mobi Support', () => {
    it('has no recovery-code sign-in or regeneration', async () => {
      const { session } = await enrol('123');
      nextStep();
      const t = await challenge('123');
      expect((await call('POST', '/api/auth/mfa/recovery', { challengeToken: t, code: 'AAAA-BBBB-CCCC' })).status).toBe(404);
      expect((await call('POST', '/api/account/security/recovery-codes', { code: await demoCode('session', session) }, session)).status).toBe(404);
      expect((await call('GET', '/api/account/security', null, session)).body).not.toHaveProperty('recoveryCodesRemaining');
    });

    it('removes recovery codes stored by the previous build, keeping everything else', async () => {
      await server.resetAll();
      const key = 'mobi.gp.mockdb';
      const db = JSON.parse(storage.getItem(key)!);
      db.version = 7;
      db.mfa['U-2'].recovery = [{ hash: 'abc', usedAt: null }];
      db.mfa['U-2'].recoveryGeneratedAt = now;
      db.challenges.push({ tokenHash: 'x', userId: 'U-2', stage: 'rebind', expiresAt: now + 60_000, pendingSecretEnc: null, setupAttempts: 0 });
      storage.setItem(key, JSON.stringify(db));
      const upgraded = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => undefined });
      expect(((await upgraded.handle('POST', '/api/auth/login', { loginId: 'TANJUNG-ADMIN', password: DEMO_PASSWORD }, null)).body as any).stage).toBe('verify');
      const after = JSON.parse(storage.getItem(key)!);
      expect(after.version).toBe(12);
      expect(after.mfa['U-2']).not.toHaveProperty('recovery');
      expect(after.mfa['U-2'].status).toBe('active');
      expect(after.challenges.some((c: any) => c.stage === 'rebind')).toBe(false);
    });
  });

  describe('FR-09 authenticator change', () => {
    it('verifies the current authenticator, then the new one, then ends every session', async () => {
      const { secret: oldSecret, session } = await enrol('123');
      nextStep();
      expect((await call('POST', '/api/account/security/authenticator/replace', { code: '000000' }, session)).body).toEqual({ code: 'MFA_CODE_INVALID', attemptsRemaining: 2, stage: 'current' });
      expect(emails.at(-1)).toMatchObject({ subject: 'Incorrect code during authenticator change' });
      const start = (await call('POST', '/api/account/security/authenticator/replace', { code: await totpAt(oldSecret, now) }, session)).body as any;
      expect(start.secret).not.toBe(oldSecret);
      expect(start.expiresInSec).toBe(300);
      // A wrong code for the new authenticator leaves the old one active.
      expect((await call('POST', '/api/account/security/authenticator/replace/confirm', { replaceToken: start.replaceToken, code: wrong(await totpAt(start.secret, now)) }, session)).body).toEqual({ code: 'MFA_CODE_INVALID', attemptsRemaining: 2, stage: 'new' });
      expect((await call('POST', '/api/account/security/authenticator/replace/confirm', { replaceToken: start.replaceToken, code: await totpAt(start.secret, now) }, session)).status).toBe(204);
      expect(emails.at(-1)).toMatchObject({ to: 'sarah.lim@tanjungtrading.example', subject: 'Your Mobi authenticator was changed' });
      // FR-09.12: this session ends too.
      expect((await call('GET', '/api/auth/session', null, session)).body).toEqual({ code: 'AUTHENTICATOR_CHANGED' });

      nextStep();
      const t = await challenge('123');
      expect(((await call('POST', '/api/auth/mfa/verify', { challengeToken: t, code: await totpAt(oldSecret, now) })).body as any).code).toBe('MFA_CODE_INVALID');
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: t, code: await totpAt(start.secret, now) })).status).toBe(200);
    });

    it('3 wrong current codes stop the change for 15 minutes, without blocking sign-in', async () => {
      const { secret, session } = await enrol('123');
      for (let i = 0; i < 2; i++) await call('POST', '/api/account/security/authenticator/replace', { code: '000000' }, session);
      expect(await call('POST', '/api/account/security/authenticator/replace', { code: '000000' }, session)).toEqual({ status: 429, body: { code: 'DEVICE_CHANGE_COOLDOWN', retryAfterSec: 900, stage: 'current' } });
      expect(emails.at(-1)).toMatchObject({ subject: 'Authenticator change stopped on your Mobi account' });
      nextStep();
      expect((await call('POST', '/api/account/security/authenticator/replace', { code: await totpAt(secret, now) }, session)).body).toMatchObject({ code: 'DEVICE_CHANGE_COOLDOWN' });
      expect(((await call('GET', '/api/account/security', null, session)).body as any).deviceChangeBlockedUntil).toBeGreaterThan(now);
      // Sign-in is separate and still works.
      expect((await call('GET', '/api/auth/session', null, session)).status).toBe(200);
      const t = await challenge('123');
      expect((await call('POST', '/api/auth/mfa/verify', { challengeToken: t, code: await totpAt(secret, now) })).status).toBe(200);
      advance(MFA_POLICY.deviceChangeCooldownMs);
      nextStep();
      expect((await call('POST', '/api/account/security/authenticator/replace', { code: await totpAt(secret, now) }, session)).status).toBe(200);
    });

    it('3 wrong new codes also stop the change; the new authenticator expires after 5 minutes with no email', async () => {
      const { secret, session } = await enrol('123');
      nextStep();
      let start = (await call('POST', '/api/account/security/authenticator/replace', { code: await totpAt(secret, now) }, session)).body as any;
      for (let i = 0; i < 2; i++) await call('POST', '/api/account/security/authenticator/replace/confirm', { replaceToken: start.replaceToken, code: '000000' }, session);
      expect((await call('POST', '/api/account/security/authenticator/replace/confirm', { replaceToken: start.replaceToken, code: '000000' }, session)).body).toEqual({ code: 'DEVICE_CHANGE_COOLDOWN', retryAfterSec: 900, stage: 'new' });
      advance(MFA_POLICY.deviceChangeCooldownMs);
      nextStep();
      start = (await call('POST', '/api/account/security/authenticator/replace', { code: await totpAt(secret, now) }, session)).body as any;
      const sent = emails.length;
      advance(MFA_POLICY.deviceChangeSetupMs + 1);
      expect((await call('POST', '/api/account/security/authenticator/replace/confirm', { replaceToken: start.replaceToken, code: await totpAt(start.secret, now) }, session)).body).toEqual({ code: 'DEVICE_CHANGE_EXPIRED' });
      expect(emails.length).toBe(sent);
    });

    it('records a failed email without undoing the change', async () => {
      const { secret, session } = await enrol('123');
      server = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => { throw new Error('SMTP 554 rejected'); } });
      nextStep();
      const start = (await call('POST', '/api/account/security/authenticator/replace', { code: await totpAt(secret, now) }, session)).body as any;
      expect((await call('POST', '/api/account/security/authenticator/replace/confirm', { replaceToken: start.replaceToken, code: await totpAt(start.secret, now) }, session)).status).toBe(204);
      const db = JSON.parse(storage.getItem('mobi.gp.mockdb')!);
      expect(db.notices[0]).toMatchObject({ subject: 'Your Mobi authenticator was changed', delivery: 'failed', failureReason: 'SMTP 554 rejected' });
      expect(db.audit.some((e: any) => e.type === 'NOTIFICATION_FAILED')).toBe(true);
      expect(db.audit.some((e: any) => e.type === 'AUTHENTICATOR_REPLACED')).toBe(true);
    });
  });

  describe('FR-05 / FR-07 admin reset', () => {
    async function staff(loginId = 'TANJUNG-VIEWER') {
      const token = await signIn(server, loginId);
      return token;
    }
    async function stepUp(token: string, role: string) {
      // A code is accepted once, so wait for the next one after signing in.
      nextStep();
      return ((await call('POST', '/api/security/step-up', { code: await demoCode('session', token) }, token, role)).body as any).stepUpToken as string;
    }

    it('PD-17: CS and Tech Ops act on merchant users; Security Admin on staff', async () => {
      const t = await staff();
      expect((await call('GET', '/api/security/overview', null, t, null)).body).toEqual({ code: 'ROLE_NOT_PERMITTED' });
      expect((await call('GET', '/api/security/overview', null, t, 'sales')).body).toEqual({ code: 'ROLE_NOT_PERMITTED' });
      expect((await call('GET', '/api/security/overview', null, t, 'support')).body).toEqual({ code: 'ROLE_NOT_PERMITTED' });
      expect((await call('GET', '/api/security/overview', null, null, 'security')).status).toBe(401);
      const cs = (await call('GET', '/api/security/overview', null, t, 'cs')).body as any;
      expect(cs.users.every((u: any) => u.staffTeam === null)).toBe(true);
      const step = await stepUp(t, 'cs');
      const body = { stepUpToken: step, ticket: 'CS-1', verification: 'VERIFIED', verificationNote: '', reason: 'Lost phone' };
      // CS can't act on staff; Security Admin can't act on merchants.
      expect((await call('POST', '/api/security/users/U-2/reset', body, t, 'cs')).body).toEqual({ code: 'ROLE_NOT_PERMITTED' });
      const sStep = await stepUp(t, 'security');
      expect((await call('POST', '/api/security/users/U-12/reset', { ...body, stepUpToken: sStep }, t, 'security')).body).toEqual({ code: 'ROLE_NOT_PERMITTED' });
    });

    it('requires the admin to confirm their own identity first', async () => {
      const t = await staff();
      const body = { ticket: 'CS-1', verification: 'VERIFIED', verificationNote: '', reason: 'Lost phone' };
      expect((await call('POST', '/api/security/users/U-12/reset', body, t, 'techops')).body).toEqual({ code: 'STEP_UP_REQUIRED' });
      const step = await stepUp(t, 'techops');
      advance(MFA_POLICY.stepUpTtlMs + 1);
      expect((await call('POST', '/api/security/users/U-12/reset', { ...body, stepUpToken: step }, t, 'techops')).body).toEqual({ code: 'STEP_UP_REQUIRED' });
    });

    it('never shows authenticator secrets to admins', async () => {
      const { secret } = await enrol('123');
      const t = await staff();
      const raw = JSON.stringify((await call('GET', '/api/security/overview', null, t, 'security')).body) + JSON.stringify((await call('GET', '/api/security/audit', null, t, 'security')).body);
      expect(raw).not.toContain(secret);
      expect(raw).not.toMatch(/secret/i);
    });

    it('FR-08: Tech Ops resets a merchant user end to end; NOT_VERIFIED changes nothing', async () => {
      const user = await signIn(server, 'NUSANTARA-MERCHANT');
      const ops = await staff('TANJUNG-VIEWER');
      const step = await stepUp(ops, 'techops');
      const body = { stepUpToken: step, ticket: 'CS-48213', verification: 'NOT_VERIFIED', verificationNote: 'No reply to verification email', reason: 'User says they lost their phone' };
      const rejected = await call('POST', '/api/security/users/U-12/reset', body, ops, 'techops');
      expect(rejected).toMatchObject({ status: 200, body: { id: 'REC-0001', outcome: 'rejected', verification: 'NOT_VERIFIED', notification: null } });
      expect((await call('GET', '/api/auth/session', null, user)).status).toBe(200);

      const done = await call('POST', '/api/security/users/U-12/reset', { ...body, verification: 'VERIFIED', verificationNote: 'Confirmed by reply' }, ops, 'techops');
      expect(done).toMatchObject({ status: 200, body: { id: 'REC-0002', kind: 'mfa_reset', outcome: 'completed', userType: 'merchant', notification: 'sent', by: 'Budi Santoso (Tech Ops)' } });

      // The user's sessions end, they must set up a new authenticator (password unchanged), and they're told by email.
      expect((await call('GET', '/api/auth/session', null, user)).body).toEqual({ code: 'MFA_RESET' });
      expect(((await login('NUSANTARA-MERCHANT')).body as any).stage).toBe('setup');
      expect(emails.at(-1)).toMatchObject({ to: 'siti@nusantarahome.example', subject: 'Your Mobi authenticator was reset' });
      expect((await call('POST', '/api/security/users/U-12/reset', body, ops, 'techops')).body).toEqual({ code: 'NOT_ENROLLED' });

      const audit = (await call('GET', '/api/security/audit', null, ops, 'techops')).body as any[];
      expect(audit.find((e) => e.type === 'MFA_RESET')).toMatchObject({ category: 'recovery', actor: 'Budi Santoso (Tech Ops)', loginId: 'NUSANTARA-MERCHANT', reason: 'User says they lost their phone' });
      expect(audit.find((e) => e.type === 'RECOVERY_REJECTED').detail).toContain('REC-0001');
      // Staff events are out of Tech Ops' view.
      expect(audit.every((e) => !e.loginId || e.loginId === 'NUSANTARA-MERCHANT' || e.loginId.endsWith('MERCHANT'))).toBe(true);
      const cases = ((await call('GET', '/api/security/overview', null, ops, 'cs')).body as any).cases;
      expect(cases.map((c: any) => c.id)).toEqual(['REC-0002', 'REC-0001']);
    });

    it('unblock can’t reactivate a suspended account', async () => {
      const t = await staff();
      const step = await stepUp(t, 'security');
      const db = JSON.parse(storage.getItem('mobi.gp.mockdb')!);
      const u = db.users.find((x: any) => x.loginId === 'TANJUNG-RAVI');
      db.mfa[u.id].blockedAt = now;
      storage.setItem('mobi.gp.mockdb', JSON.stringify(db));
      expect((await call('POST', `/api/security/users/${u.id}/unblock`, { stepUpToken: step, ticket: 'X', verification: 'VERIFIED', verificationNote: '', reason: 'x' }, t, 'security')).body).toEqual({ code: 'ACCOUNT_SUSPENDED' });
    });

    it('nobody can act on their own account', async () => {
      const t = await staff();
      const step = await stepUp(t, 'security');
      expect((await call('POST', '/api/security/users/U-3/reset', { stepUpToken: step, ticket: 'X', verification: 'VERIFIED', verificationNote: '', reason: 'self' }, t, 'security')).body).toEqual({ code: 'ROLE_NOT_PERMITTED' });
    });

    it('too many wrong codes while signed in blocks the user and ends their sessions', async () => {
      const t = await staff();
      for (let i = 0; i < 2; i++) await call('POST', '/api/security/step-up', { code: '000000' }, t, 'security');
      expect((await call('POST', '/api/security/step-up', { code: '000000' }, t, 'security')).body).toEqual({ code: 'MFA_BLOCKED', blockReason: 'TOTP_FAILURE' });
      expect((await call('GET', '/api/auth/session', null, t)).body).toEqual({ code: 'MFA_BLOCKED' });
    });
  });

  describe('FR-09 rollout of existing sessions', () => {
    it('keeps data but ends every existing session when upgrading from the pre-2FA store', async () => {
      const key = 'mobi.gp.mockdb';
      // Simulate a pre-2FA (version 4) store with a live session.
      await server.resetAll();
      const db = JSON.parse(storage.getItem(key)!);
      const { mfa, challenges, stepUps, resetRequests, alerts, ...v4 } = db;
      void mfa, challenges, stepUps, resetRequests, alerts;
      v4.version = 4;
      v4.sessions = [{ tokenHash: 'abc', userId: 'U-1', createdAt: now, lastSeenAt: now, absoluteExpiresAt: now + 3_600_000 }];
      storage.setItem(key, JSON.stringify(v4));

      const upgraded = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => undefined });
      expect(((await upgraded.handle('POST', '/api/auth/login', { loginId: '123', password: DEMO_PASSWORD }, null)).body as any).stage).toBe('setup');
      const after = JSON.parse(storage.getItem(key)!);
      expect(after.version).toBe(12);
      expect(after.sessions).toEqual([]);
      expect(after.revokedSessions.at(-1)).toMatchObject({ tokenHash: 'abc', reason: 'MFA_REQUIRED' });
      expect(after.users).toHaveLength(v4.users.length);
    });

    it('12: removes the Mobi Support login and turns completed reset requests into recovery cases', async () => {
      const key = 'mobi.gp.mockdb';
      await server.resetAll();
      const db = JSON.parse(storage.getItem(key)!);
      db.version = 11;
      db.users.push({ ...db.users[0], id: 'U-15', loginId: 'MOBI-SUPPORT', team: 'support' });
      db.mfa['U-15'] = db.mfa['U-1'];
      db.resetRequests = [{ id: 'RST-0001', userId: 'U-2', status: 'completed', reason: 'Lost phone', reference: 'CS-1', requestedBy: 'Budi (Mobi Support)', requestedAt: now, completedBy: 'Sarah (Security Admin)', completedAt: now, verificationMethod: 'Video call' }];
      db.mfa['U-3'].blockedAt = now;
      storage.setItem(key, JSON.stringify(db));
      const upgraded = new AuthServer({ storage, now: () => now, pbkdf2Iterations: 1000, sendEmail: () => undefined });
      expect((await upgraded.handle('POST', '/api/auth/login', { loginId: 'MOBI-SUPPORT', password: DEMO_PASSWORD }, null)).status).toBe(401);
      const after = JSON.parse(storage.getItem(key)!);
      expect(after.version).toBe(12);
      expect(after.users.some((u: any) => u.id === 'U-15')).toBe(false);
      expect(after.resetRequests).toEqual([]);
      expect(after.cases).toEqual([expect.objectContaining({ id: 'REC-0001', kind: 'mfa_reset', userId: 'U-2', ticket: 'CS-1', verification: 'VERIFIED', outcome: 'completed' })]);
      expect(after.mfa['U-3'].blockReason).toBe('TOTP_FAILURE');
    });
  });
});
