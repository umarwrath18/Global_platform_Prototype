import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  AccountSecurityView,
  RecoveryCaseView,
  ReplaceAuthenticatorStart,
  SecurityAuditView,
  SecurityOverview,
  StepUpResponse,
} from '../api/models';
import { StaffRoleService } from '../merchants/staff-role.service';

/** Account security (any signed-in user) and MFA administration (Customer Support / Tech Ops for merchants, Security Admin for staff). */
@Injectable({ providedIn: 'root' })
export class SecurityApi {
  private readonly http = inject(HttpClient);
  private readonly roles = inject(StaffRoleService);

  // ---- My account ----

  accountSecurity() {
    return firstValueFrom(this.http.get<AccountSecurityView>('/api/account/security'));
  }

  startReplacement(code: string) {
    return firstValueFrom(this.http.post<ReplaceAuthenticatorStart>('/api/account/security/authenticator/replace', { code }));
  }

  confirmReplacement(replaceToken: string, code: string) {
    return firstValueFrom(this.http.post<void>('/api/account/security/authenticator/replace/confirm', { replaceToken, code }));
  }

  // ---- Administration ----

  /** Prototype-only acting role; see StaffRoleService. */
  private headers() {
    return new HttpHeaders({ 'X-Demo-Role': this.roles.userSecurityRole() ?? 'none' });
  }

  overview() {
    return firstValueFrom(this.http.get<SecurityOverview>('/api/security/overview', { headers: this.headers() }));
  }

  audit() {
    return firstValueFrom(this.http.get<SecurityAuditView[]>('/api/security/audit', { headers: this.headers() }));
  }

  stepUp(code: string) {
    return firstValueFrom(this.http.post<StepUpResponse>('/api/security/step-up', { code }, { headers: this.headers() }));
  }

  /** FR-08: reset a user's authenticator (records the email verification; nothing changes if NOT_VERIFIED). */
  resetAuthenticator(userId: string, body: RecoveryInput) {
    return firstValueFrom(this.http.post<RecoveryCaseView>(`/api/security/users/${encodeURIComponent(userId)}/reset`, body, { headers: this.headers() }));
  }

  /** FR-10: unblock sign-in (records the email verification; nothing changes if NOT_VERIFIED). */
  unblock(userId: string, body: RecoveryInput) {
    return firstValueFrom(this.http.post<RecoveryCaseView>(`/api/security/users/${encodeURIComponent(userId)}/unblock`, body, { headers: this.headers() }));
  }

  /** PD-22: the passkey suggestion is never shown again automatically. */
  dismissPasskeyPrompt() {
    return firstValueFrom(this.http.post<void>('/api/account/security/passkey-prompt/dismiss', {}));
  }
}

export interface RecoveryInput {
  ticket: string;
  verification: 'VERIFIED' | 'NOT_VERIFIED';
  verificationNote: string;
  reason: string;
  stepUpToken: string;
}
