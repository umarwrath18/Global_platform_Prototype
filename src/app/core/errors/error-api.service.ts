import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { StaffRoleService } from '../merchants/staff-role.service';
import { ErrorAuditEntry, ErrorTaxonomyResponse, ImportRowResult, MappingInput, MappingView, MobiErrorInput, MobiErrorView, UnmappedView } from './error-taxonomy';

export { toHostError as toErrorApiError } from '../hosts/host-api.service';

/** Error taxonomy API (simulated backend in the prototype). Tech Ops changes; everyone else views. */
@Injectable({ providedIn: 'root' })
export class ErrorTaxonomyApi {
  private readonly http = inject(HttpClient);
  private readonly roles = inject(StaffRoleService);

  private get headers() {
    return new HttpHeaders({ 'X-Demo-Role': this.roles.acting() });
  }

  overview() {
    return firstValueFrom(this.http.get<ErrorTaxonomyResponse>('/api/errors', { headers: this.headers }));
  }

  audit(entity: ErrorAuditEntry['entity'], id: string) {
    return firstValueFrom(this.http.get<ErrorAuditEntry[]>('/api/errors/audit', { params: { entity, id }, headers: this.headers }));
  }

  saveError(code: string | null, input: MobiErrorInput) {
    return firstValueFrom(code ? this.http.put<MobiErrorView>(`/api/errors/mobi/${encodeURIComponent(code)}`, input, { headers: this.headers }) : this.http.post<MobiErrorView>('/api/errors/mobi', input, { headers: this.headers }));
  }

  saveMapping(id: string | null, input: MappingInput) {
    return firstValueFrom(id ? this.http.put<MappingView>(`/api/errors/mappings/${encodeURIComponent(id)}`, input, { headers: this.headers }) : this.http.post<MappingView>('/api/errors/mappings', input, { headers: this.headers }));
  }

  importMappings(rows: Record<string, string>[], commit: boolean, reason = '') {
    return firstValueFrom(this.http.post<{ rows: ImportRowResult[]; saved: number; committed: boolean }>('/api/errors/mappings/import', { rows, commit, reason }, { headers: this.headers }));
  }

  requestMapping(id: string, note: string) {
    return firstValueFrom(this.http.post<UnmappedView>(`/api/errors/unmapped/${encodeURIComponent(id)}/request`, { note }, { headers: this.headers }));
  }

  ignore(id: string, reason: string) {
    return firstValueFrom(this.http.post<UnmappedView>(`/api/errors/unmapped/${encodeURIComponent(id)}/ignore`, { reason }, { headers: this.headers }));
  }

  reopen(id: string, reason: string) {
    return firstValueFrom(this.http.post<UnmappedView>(`/api/errors/unmapped/${encodeURIComponent(id)}/reopen`, { reason }, { headers: this.headers }));
  }
}

/** Minimal CSV parser (quotes, commas and line breaks inside quotes). First row = headers. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === '\t') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const clean = rows.filter((r) => r.some((c) => c.trim()));
  if (clean.length < 2) return [];
  const head = clean[0].map((h) => h.trim().toLowerCase());
  return clean.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

export const IMPORT_COLUMNS = ['host', 'country', 'method', 'flow', 'match', 'host_error_code', 'host_error_message', 'mobi_error_code'];
export const IMPORT_TEMPLATE = `${IMPORT_COLUMNS.join(',')}
PBB,MY,cards,payin,code,61,Exceeds withdrawal limit,ME-1019
CIMBCOLLECT,,,,code,PRV-96,Provider system error,ME-1008
LINKQU,ID,bank_transfer_payout,payout,message,,Saldo tidak mencukupi untuk transfer,ME-1019`;
