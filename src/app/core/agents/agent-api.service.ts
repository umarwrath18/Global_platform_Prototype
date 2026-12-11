import { HttpClient, HttpErrorResponse, HttpHeaders, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { StaffRoleService } from '../merchants/staff-role.service';
import { AgentAuditEvent, AgentDetailResponse, AgentFeeDraft, AgentFeeRequest, AgentFlow, AgentHistoryRow, AgentListResponse, AgentReport } from './agent-fees';

export interface AgentApiError {
  code: string;
  message: string | null;
  errors: { field: string; message: string }[];
  attemptsRemaining?: number;
}

export function toAgentError(e: unknown): AgentApiError {
  if (e instanceof HttpErrorResponse) {
    const b = (e.error ?? {}) as Partial<AgentApiError>;
    if (e.status === 0) return { code: 'NETWORK_ERROR', message: 'You appear to be offline. Check your connection and try again.', errors: [] };
    return { code: b.code ?? 'SERVICE_UNAVAILABLE', message: b.message ?? null, errors: b.errors ?? [], attemptsRemaining: b.attemptsRemaining };
  }
  return { code: 'SERVICE_UNAVAILABLE', message: null, errors: [] };
}

export interface AgentSubmission {
  gmid: string;
  applicationId: string;
  flow: AgentFlow;
  startDate: string;
  endDate: string | null;
  items: { draft: AgentFeeDraft; editOf: string | null }[];
}

export interface AgentReportQuery {
  agent?: string;
  merchant?: string;
  country?: string;
  flow?: string;
  from: string;
  to: string;
  feeOnly?: boolean;
}

/** Agent Fees API (simulated backend in the prototype). */
@Injectable({ providedIn: 'root' })
export class AgentApi {
  private readonly http = inject(HttpClient);
  private readonly roles = inject(StaffRoleService);

  private get headers() {
    // Prototype-only acting role (Customer Support submits, FinOps approves); see StaffRoleService.
    return new HttpHeaders({ 'X-Demo-Role': this.roles.acting() });
  }

  list() {
    return firstValueFrom(this.http.get<AgentListResponse>('/api/agent-fees', { headers: this.headers }));
  }

  agent(id: string) {
    return firstValueFrom(this.http.get<AgentDetailResponse>(`/api/agent-fees/agents/${encodeURIComponent(id)}`, { headers: this.headers }));
  }

  submit(agentId: string, body: AgentSubmission) {
    return firstValueFrom(this.http.post<AgentFeeRequest>(`/api/agent-fees/agents/${encodeURIComponent(agentId)}/requests`, body, { headers: this.headers }));
  }

  requests(status?: string) {
    const params = status ? new HttpParams().set('status', status) : undefined;
    return firstValueFrom(this.http.get<AgentFeeRequest[]>('/api/agent-fees/requests', { headers: this.headers, params }));
  }

  /** FinOps decides with its own current authenticator code (the code is never stored). */
  decide(requestId: string, decision: 'approve' | 'reject', reason: string, code: string) {
    return firstValueFrom(this.http.post<AgentFeeRequest>(`/api/agent-fees/requests/${encodeURIComponent(requestId)}/decision`, { decision, reason, code }, { headers: this.headers }));
  }

  cancel(requestId: string) {
    return firstValueFrom(this.http.post<AgentFeeRequest>(`/api/agent-fees/requests/${encodeURIComponent(requestId)}/cancel`, {}, { headers: this.headers }));
  }

  history() {
    return firstValueFrom(this.http.get<AgentHistoryRow[]>('/api/agent-fees/history', { headers: this.headers }));
  }

  audit() {
    return firstValueFrom(this.http.get<AgentAuditEvent[]>('/api/agent-fees/audit', { headers: this.headers }));
  }

  report(q: AgentReportQuery) {
    let params = new HttpParams().set('from', q.from).set('to', q.to);
    for (const k of ['agent', 'merchant', 'country', 'flow'] as const) if (q[k]) params = params.set(k, q[k]!);
    if (q.feeOnly) params = params.set('feeOnly', '1');
    return firstValueFrom(this.http.get<AgentReport>('/api/agent-fees/report', { headers: this.headers, params }));
  }
}
