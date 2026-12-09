/**
 * Mobi Error Taxonomy & Host Error Mapping (PRD "Mobi Error Taxonomy & Host Error Mapping").
 *
 * - Mobi Error Master: one standard definition per error scenario (code ME-####, never reused).
 * - Host Error Mapping: a host's own code or exact message → one Mobi error, optionally scoped by
 *   country, payment method and flow. The most specific active mapping wins.
 * - Classification, retriable eligibility and outcome certainty live on the Mobi error only; mappings
 *   inherit them, so the same scenario is classified the same way for every host.
 * - Retriable eligibility is metadata. Nothing in the platform retries or re-routes because of it.
 * - A host error with no mapping stays "Unmapped": its original code and (masked) message are kept and
 *   it is never given a default classification.
 */

export type ErrorClassification = 'technical' | 'non_technical';
export type RetriableEligibility = 'yes' | 'no' | 'conditional';
/** Final: the payment definitely did not go through. Unknown: it may have; check status with the host first. */
export type OutcomeCertainty = 'final' | 'unknown';
export type ErrorStatus = 'active' | 'inactive';
export type ErrorFlow = 'payin' | 'payout';
export type MatchType = 'code' | 'message';
export type UnmappedStatus = 'new' | 'under_review' | 'mapped' | 'ignored';

/** Errors Mobi raises itself (below minimum, no pricing, suspended, expired) are mapped under this host. */
export const MOBI_HOST_ID = 'MOBI';
export const MOBI_HOST_NAME = 'Mobi (raised by Mobi)';

export const CLASSIFICATION_LABEL: Record<ErrorClassification, string> = { technical: 'Technical', non_technical: 'Non-technical' };
export const RETRIABLE_LABEL: Record<RetriableEligibility, string> = { yes: 'Yes', no: 'No', conditional: 'Conditional' };
export const CERTAINTY_LABEL: Record<OutcomeCertainty, string> = { final: 'Final', unknown: 'Unknown' };
export const UNMAPPED_STATUS_LABEL: Record<UnmappedStatus, string> = { new: 'New', under_review: 'Under review', mapped: 'Mapped', ignored: 'Ignored' };
export const MATCH_LABEL: Record<MatchType, string> = { code: 'Host code', message: 'Exact host message' };

/** Groups that help Support explain a failure (internal only). */
export const ERROR_CATEGORIES = ['Funds', 'Card / account', 'Authentication', 'Validation', 'Business rule', 'Customer action', 'Host unavailable', 'Timeout', 'System'] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export interface MobiError {
  /** Standard Mobi error code, system-generated (ME-1001…) and never reused. Also the record's ID. */
  code: string;
  message: string;
  description: string;
  classification: ErrorClassification;
  retriable: RetriableEligibility;
  /** Required when retriable is Conditional: when another attempt may be appropriate. */
  retryConditions: string;
  certainty: OutcomeCertainty;
  category: ErrorCategory;
  /** What Support tells or asks the merchant (internal; customer-facing messages are out of scope). */
  supportAction: string;
  status: ErrorStatus;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedBy: string;
  updatedAt: number;
}

export interface HostErrorMapping {
  id: string;
  hostId: string;
  /** Null = every country / method / flow of the host. */
  country: string | null;
  methodCode: string | null;
  flow: ErrorFlow | null;
  matchType: MatchType;
  /** The host's code (required for a code match; kept for reference on a message match when the host sends one). */
  hostCode: string;
  /** The host's message as documented (masked). For a message match, the text that must match exactly. */
  hostMessage: string;
  mobiErrorCode: string;
  status: ErrorStatus;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedBy: string;
  updatedAt: number;
}

export interface MobiErrorView extends MobiError {
  activeMappings: number;
  mappings: number;
}

export interface MappingView extends HostErrorMapping {
  hostName: string;
  hostKnown: boolean;
  countryName: string | null;
  methodName: string | null;
  scopeLabel: string;
  mobiMessage: string;
  classification: ErrorClassification | null;
  retriable: RetriableEligibility | null;
  certainty: OutcomeCertainty | null;
  mobiStatus: ErrorStatus | null;
}

export interface UnmappedView {
  id: string;
  hostId: string | null;
  hostName: string;
  /** False when the transaction's provider isn't set up in Partners (no host record to map against). */
  hostKnown: boolean;
  country: string;
  countryName: string;
  methodCode: string;
  methodName: string;
  flow: ErrorFlow;
  hostCode: string;
  hostMessage: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  sample: { transactionId: string; flow: ErrorFlow };
  status: UnmappedStatus;
  note: string | null;
  statusBy: string | null;
  statusAt: number | null;
  /** The mapping that now resolves it (status Mapped). */
  mappingId: string | null;
}

export interface ErrorAuditEntry {
  id: string;
  at: number;
  actor: string;
  entity: 'mobi_error' | 'mapping' | 'unmapped';
  entityId: string;
  action: string;
  changes: { field: string; from: string; to: string }[];
  reason: string | null;
}

export interface ErrorTaxonomyResponse {
  errors: MobiErrorView[];
  mappings: MappingView[];
  unmapped: UnmappedView[];
  hosts: { id: string; name: string; countries: string[] }[];
  scopes: { country: string; countryName: string; methods: { code: string; name: string; flow: ErrorFlow }[] }[];
  summary: { errors: number; activeErrors: number; mappings: number; activeMappings: number; unmappedOpen: number };
  can: { manage: boolean; requestMapping: boolean };
  sampleData: true;
}

export interface MobiErrorInput {
  message: string;
  description: string;
  classification: ErrorClassification | '';
  retriable: RetriableEligibility | '';
  retryConditions: string;
  certainty: OutcomeCertainty | '';
  category: ErrorCategory | '';
  supportAction: string;
  status: ErrorStatus;
  reason: string;
}

export interface MappingInput {
  hostId: string;
  country: string;
  methodCode: string;
  flow: ErrorFlow | '';
  matchType: MatchType;
  hostCode: string;
  hostMessage: string;
  mobiErrorCode: string;
  status: ErrorStatus;
  reason: string;
}

/** One row of a bulk import (CSV): host code, scope, host code / message, Mobi error code. */
export interface ImportRowResult {
  row: number;
  input: Record<string, string>;
  result: 'ok' | 'error' | 'duplicate';
  messages: string[];
  mappingId?: string;
}

/** What a failed transaction resolved to (stored the first time, FR-13). */
export interface TxnErrorView {
  hostCode: string | null;
  hostMessage: string | null;
  hostName: string;
  raisedByMobi: boolean;
  mapped: boolean;
  mobiError: { code: string; message: string; description: string; classification: ErrorClassification; retriable: RetriableEligibility; retryConditions: string; certainty: OutcomeCertainty; category: string; supportAction: string } | null;
  mapping: { id: string; version: number; scopeLabel: string; matchType: MatchType } | null;
  resolvedAt: number;
  /** Set when today's mappings would give a different result than the one stored. */
  currentDiffers: { mobiErrorCode: string | null } | null;
  unmappedId: string | null;
  unmappedStatus: UnmappedStatus | null;
}

// ------------------------------------------------------------------ rules

/** Case and spacing don't matter for an exact message match; nothing else is fuzzy. */
export function normaliseMessage(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Masks what a host message must not show (NFR Security): runs of 6+ digits (account or card numbers,
 * phone numbers) keep the last 4, emails keep the domain, and a value after "name:" is hidden.
 */
export function maskHostText(s: string): string {
  return s
    .replace(/[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/gi, '•••@$1')
    .replace(/\b(?:\d[ -]?){6,}\d\b/g, (m) => `••••${m.replace(/\D/g, '').slice(-4)}`)
    .replace(/\b(name)\s*[:=]\s*[^,;|]+/gi, '$1: •••');
}

/** Specificity of a mapping's scope: host only (0) up to host + country + method + flow (3). */
export function specificity(m: Pick<HostErrorMapping, 'country' | 'methodCode' | 'flow'>): number {
  return (m.country ? 1 : 0) + (m.methodCode ? 1 : 0) + (m.flow ? 1 : 0);
}

export interface ResolveInput {
  hostId: string | null;
  country: string;
  methodCode: string;
  flow: ErrorFlow;
  hostCode: string | null;
  hostMessage: string | null;
}

/**
 * Finds the mapping for a host error. Only active mappings that point at an active Mobi error count.
 * A code match is tried first, then an exact (normalised) message match; within each, the most
 * specific scope wins. Returns null when nothing matches (the error is unmapped).
 */
export function resolveMapping(input: ResolveInput, mappings: HostErrorMapping[], errors: MobiError[]): HostErrorMapping | null {
  if (!input.hostId) return null;
  const activeErrors = new Set(errors.filter((e) => e.status === 'active').map((e) => e.code));
  const inScope = mappings.filter(
    (m) =>
      m.status === 'active' &&
      activeErrors.has(m.mobiErrorCode) &&
      m.hostId === input.hostId &&
      (!m.country || m.country === input.country) &&
      (!m.methodCode || m.methodCode === input.methodCode) &&
      (!m.flow || m.flow === input.flow),
  );
  const best = (list: HostErrorMapping[]) => list.sort((a, b) => specificity(b) - specificity(a))[0] ?? null;
  if (input.hostCode) {
    const byCode = best(inScope.filter((m) => m.matchType === 'code' && m.hostCode.trim().toUpperCase() === input.hostCode!.trim().toUpperCase()));
    if (byCode) return byCode;
  }
  if (input.hostMessage) {
    const msg = normaliseMessage(maskHostText(input.hostMessage));
    return best(inScope.filter((m) => m.matchType === 'message' && normaliseMessage(m.hostMessage) === msg));
  }
  return null;
}

/** Two mappings collide when they'd match the same error in the same scope. */
export function sameRule(a: Pick<HostErrorMapping, 'hostId' | 'country' | 'methodCode' | 'flow' | 'matchType' | 'hostCode' | 'hostMessage'>, b: typeof a): boolean {
  if (a.hostId !== b.hostId || (a.country ?? null) !== (b.country ?? null) || (a.methodCode ?? null) !== (b.methodCode ?? null) || (a.flow ?? null) !== (b.flow ?? null) || a.matchType !== b.matchType) return false;
  return a.matchType === 'code' ? a.hostCode.trim().toUpperCase() === b.hostCode.trim().toUpperCase() : normaliseMessage(a.hostMessage) === normaliseMessage(b.hostMessage);
}

export function scopeLabel(m: { country: string | null; countryName?: string | null; methodName?: string | null; flow: ErrorFlow | null }): string {
  const parts = [m.countryName ?? m.country, m.methodName, m.flow ? (m.flow === 'payin' ? 'Pay-in' : 'Payout') : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'All countries and methods';
}
