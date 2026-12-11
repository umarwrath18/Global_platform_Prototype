import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { StaffRoleService } from '../merchants/staff-role.service';
import { AvailabilityStatus, CostVersion, HostActivity, HostDetailResponse, HostDraftInput, HostFieldError, HostListResponse, SecretKind } from './hosts';
import type { PricingDraft } from '../merchants/products';
import type { CashbackDraft, HostAuditEvent, HostCashback, HostHistoryRow, HostPricingOverview, TierBasis } from './host-pricing';

export interface HostApiError {
  code: string;
  message: string | null;
  errors: HostFieldError[];
  attemptsRemaining?: number;
}

/** Turns an HTTP error into the host API's error shape (code, message, field errors). */
export function toHostError(e: unknown): HostApiError {
  if (e instanceof HttpErrorResponse) {
    const b = (e.error ?? {}) as Partial<HostApiError>;
    if (e.status === 0) return { code: 'NETWORK_ERROR', message: 'You appear to be offline. Check your connection and try again.', errors: [] };
    return { code: b.code ?? 'SERVICE_UNAVAILABLE', message: b.message ?? null, errors: b.errors ?? [], attemptsRemaining: b.attemptsRemaining };
  }
  return { code: 'SERVICE_UNAVAILABLE', message: null, errors: [] };
}

/** Host Management API (simulated backend in the prototype). */
@Injectable({ providedIn: 'root' })
export class HostApi {
  private readonly http = inject(HttpClient);
  private readonly roles = inject(StaffRoleService);

  private get headers() {
    // Prototype-only acting role (Tech Ops manages hosts); see StaffRoleService.
    return new HttpHeaders({ 'X-Demo-Role': this.roles.acting() });
  }

  list() {
    return firstValueFrom(this.http.get<HostListResponse>('/api/hosts', { headers: this.headers }));
  }

  activity(hostId?: string) {
    return firstValueFrom(this.http.get<HostActivity[]>('/api/hosts/activity', { headers: this.headers, params: hostId ? { host: hostId } : {} }));
  }

  detail(id: string) {
    return firstValueFrom(this.http.get<HostDetailResponse>(`/api/hosts/${encodeURIComponent(id)}`, { headers: this.headers }));
  }

  create(input: HostDraftInput) {
    return firstValueFrom(this.http.post<HostDetailResponse>('/api/hosts', input, { headers: this.headers }));
  }

  update(id: string, input: HostDraftInput) {
    return firstValueFrom(this.http.put<HostDetailResponse>(`/api/hosts/${encodeURIComponent(id)}`, input, { headers: this.headers }));
  }

  addCapability(id: string, body: { countryCode: string; paymentMethodCode: string; availabilityStatus: AvailabilityStatus }) {
    return firstValueFrom(this.http.post<HostDetailResponse>(`/api/hosts/${encodeURIComponent(id)}/capabilities`, body, { headers: this.headers }));
  }

  setAvailability(id: string, capabilityId: string, availabilityStatus: AvailabilityStatus) {
    return firstValueFrom(this.http.put<HostDetailResponse>(`/api/hosts/${encodeURIComponent(id)}/capabilities/${encodeURIComponent(capabilityId)}`, { availabilityStatus }, { headers: this.headers }));
  }

  /** Write-only: the value goes to the server once and is never returned. */
  setSecret(id: string, kind: SecretKind, value: string, code?: string) {
    return firstValueFrom(this.http.post<HostDetailResponse>(`/api/hosts/${encodeURIComponent(id)}/secrets`, { kind, value, ...(code ? { code } : {}) }, { headers: this.headers }));
  }

  /** Customer Support submits host pricing; `enabled: false` ends the pricing it edits from the draft's start date. */
  setCost(id: string, country: string, draft: PricingDraft, editOf: string | null, extra: { tierBasis?: TierBasis | null; enabled?: boolean } = {}) {
    return firstValueFrom(this.http.post<CostVersion>(`/api/hosts/${encodeURIComponent(id)}/cost-pricing`, { country, draft, editOf, ...extra }, { headers: this.headers }));
  }

  /** FinOps decides with its own current authenticator code; the comment is optional to approve, required to reject. */
  decideCost(id: string, versionId: string, decision: 'approve' | 'reject', reason: string, code: string) {
    return firstValueFrom(this.http.post<CostVersion>(`/api/hosts/${encodeURIComponent(id)}/cost-pricing/${encodeURIComponent(versionId)}/decision`, { decision, reason, code }, { headers: this.headers }));
  }

  cancelCost(id: string, versionId: string) {
    return firstValueFrom(this.http.post<CostVersion>(`/api/hosts/${encodeURIComponent(id)}/cost-pricing/${encodeURIComponent(versionId)}/cancel`, {}, { headers: this.headers }));
  }

  setCashback(id: string, draft: CashbackDraft, editOf: string | null) {
    return firstValueFrom(this.http.post<HostCashback>(`/api/hosts/${encodeURIComponent(id)}/cashbacks`, { draft, editOf }, { headers: this.headers }));
  }

  decideCashback(id: string, cashbackId: string, decision: 'approve' | 'reject', reason: string, code: string) {
    return firstValueFrom(this.http.post<HostCashback>(`/api/hosts/${encodeURIComponent(id)}/cashbacks/${encodeURIComponent(cashbackId)}/decision`, { decision, reason, code }, { headers: this.headers }));
  }

  cancelCashback(id: string, cashbackId: string) {
    return firstValueFrom(this.http.post<HostCashback>(`/api/hosts/${encodeURIComponent(id)}/cashbacks/${encodeURIComponent(cashbackId)}/cancel`, {}, { headers: this.headers }));
  }

  /** Host Pricing tab: every host's pricing and cashback by payment method. */
  pricingOverview() {
    return firstValueFrom(this.http.get<HostPricingOverview>('/api/hosts/pricing', { headers: this.headers }));
  }

  pricingHistory() {
    return firstValueFrom(this.http.get<HostHistoryRow[]>('/api/hosts/pricing/history', { headers: this.headers }));
  }

  pricingAudit() {
    return firstValueFrom(this.http.get<HostAuditEvent[]>('/api/hosts/pricing/audit', { headers: this.headers }));
  }

  changeStatus(id: string, body: { action: 'enable' | 'disable' | 'maintenance'; reason?: string; until?: number | null; confirm?: boolean; code?: string }) {
    return firstValueFrom(this.http.post<HostDetailResponse>(`/api/hosts/${encodeURIComponent(id)}/status`, body, { headers: this.headers }));
  }
}
