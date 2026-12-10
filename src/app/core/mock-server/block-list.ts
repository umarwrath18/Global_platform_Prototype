import { BLOCKED_APPLICATION_MESSAGE, BlockEntry, BlockEntryView, BlockListMatch, normBlockValue } from '../merchants/block-list';
import type { ApprovalItem } from '../merchants/change-requests';
import type { StaffRole } from '../merchants/merchant-models';
import { BLOCK_TYPE_LABEL, BlockEntryType, BlockPreview, maskLast4, Termination } from '../merchants/terminations';
import type { Caller, MerchantDb, MerchantRecord } from './merchant-server';
import { fail } from './server-errors';

// Block list (PRD TRM-13 to TRM-16). Entries are created on approval of a termination of the whole
// merchant, or of a sub-merchant that is a separate company (terminating one business creates
// none). New applications are checked against it: a company registration (SSM) number or bank
// account match refuses the application with a neutral message; a director / owner ID match sends
// it to Risk review. Entries can't be added by hand; removal needs a second person.

type Target = Pick<Termination, 'gmid' | 'scope' | 'country' | 'subMerchantId'>;

interface Candidate {
  type: BlockEntryType;
  value: string;
}

/** The numbers a termination puts on the block list (normalised, no duplicates). */
function candidates(db: MerchantDb, t: Target): Candidate[] {
  const out: Candidate[] = [];
  const add = (type: BlockEntryType, raw: unknown) => {
    const value = normBlockValue(typeof raw === 'string' ? raw : raw == null ? '' : String(raw));
    if (value.length >= 4 && !out.some((c) => c.type === type && c.value === value)) out.push({ type, value });
  };
  const subs = (db.entities ?? []).filter((e) => e.gmid === t.gmid && e.kind === 'sub');
  if (t.scope === 'merchant') {
    const m = db.merchants.find((x) => x.id === t.gmid);
    add('registration', m?.registrationNumber);
    for (const a of db.applications.filter((x) => x.merchantId === t.gmid)) {
      add('registration', a.data.business?.localRegistrationNumber);
      add('bank_account', a.data.bank?.['accountNumber']);
      for (const d of a.data.directors ?? []) add('person_id', d.idNumber);
    }
    for (const s of subs) if (s.legalEntity && s.status !== 'rejected') add('registration', s.legalEntity.registrationNumber);
  } else if (t.scope === 'sub_merchant') {
    const s = subs.find((e) => e.id === t.subMerchantId);
    if (s?.legalEntity) add('registration', s.legalEntity.registrationNumber);
  }
  return out;
}

/** Entries the termination will create, masked (for the impact summary). */
export function blockPreview(db: MerchantDb, t: Target): BlockPreview[] {
  return candidates(db, t)
    .filter((c) => !activeEntry(db, c.type, c.value))
    .map((c) => ({ type: c.type, masked: maskLast4(c.value) }));
}

const activeEntry = (db: MerchantDb, type: BlockEntryType, value: string) => (db.blockList ?? []).find((e) => e.type === type && e.value === value && e.status !== 'removed');

export function createBlockEntries(ctx: { db: MerchantDb; caller: Caller; now: number }, t: Termination, merchant: MerchantRecord): string[] {
  const { db, caller, now } = ctx;
  const ids: string[] = [];
  for (const c of candidates(db, t)) {
    if (activeEntry(db, c.type, c.value)) continue;
    db.seq.blockEntry = (db.seq.blockEntry ?? 0) + 1;
    const e: BlockEntry = {
      id: `BL-${String(db.seq.blockEntry).padStart(4, '0')}`,
      type: c.type,
      value: c.value,
      sourceGmid: merchant.id,
      sourceName: t.scope === 'sub_merchant' ? ((db.entities ?? []).find((x) => x.id === t.subMerchantId)?.legalEntity?.legalName ?? merchant.legalName) : merchant.legalName,
      terminationId: t.id,
      reasonType: t.type,
      createdAt: now,
      approvedBy: caller.name,
      status: 'active',
      removal: null,
    };
    (db.blockList ??= []).push(e);
    ids.push(e.id);
  }
  return ids;
}

export function toBlockView(e: BlockEntry): BlockEntryView {
  const { value, ...rest } = e;
  return { ...rest, masked: maskLast4(value) };
}

/** Block list page: search by value (full or last digits), filter by type. Risk and Customer Support. */
export function blockListView(db: MerchantDb, role: StaffRole, q: URLSearchParams): BlockEntryView[] {
  if (role !== 'risk' && role !== 'cs') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Risk and Customer Support can see the block list.' });
  const text = normBlockValue(q.get('q'));
  const type = q.get('type');
  return (db.blockList ?? [])
    .filter((e) => (!type || e.type === type) && (!text || e.value.includes(text) || e.sourceName.toUpperCase().includes(text) || e.sourceGmid.toUpperCase() === text))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toBlockView);
}

// ------------------------------------------------------------------ onboarding check

export interface ApplicantNumbers {
  registrations: (string | null | undefined)[];
  bankAccounts: (string | null | undefined)[];
  personIds: (string | null | undefined)[];
}

/**
 * Checks new application numbers. SSM number or bank account match → refused with the neutral
 * message (409 BLOCK_LIST_MATCH). Director / owner ID matches are returned for Risk review.
 * `exceptGmid`: entries from this merchant's own termination don't count against it.
 */
export function checkBlockList(db: MerchantDb, n: ApplicantNumbers, exceptGmid: string | null = null): BlockListMatch['matches'] {
  const live = (db.blockList ?? []).filter((e) => e.status !== 'removed' && e.sourceGmid !== exceptGmid);
  const hit = (type: BlockEntryType, raws: (string | null | undefined)[]) => {
    const values = new Set(raws.map(normBlockValue).filter((v) => v.length >= 4));
    return live.filter((e) => e.type === type && values.has(e.value));
  };
  if (hit('registration', n.registrations).length || hit('bank_account', n.bankAccounts).length) fail(409, 'BLOCK_LIST_MATCH', { message: BLOCKED_APPLICATION_MESSAGE });
  return hit('person_id', n.personIds).map((e) => ({ type: e.type, masked: maskLast4(e.value), sourceName: e.sourceName, entryId: e.id }));
}

// ------------------------------------------------------------------ removal (two people)

function findEntry(db: MerchantDb, id: string): BlockEntry {
  return (db.blockList ?? []).find((e) => e.id === id) ?? fail(404, 'NOT_FOUND', { message: 'Block list entry not found.' });
}

export function checkRemoval(db: MerchantDb, role: StaffRole, id: string, body: any) {
  if (role !== 'risk' && role !== 'cs') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Risk or Customer Support can remove a block list entry.' });
  const e = findEntry(db, id);
  if (e.status !== 'active') fail(409, 'INVALID_TRANSITION', { message: e.status === 'removed' ? 'This entry was already removed.' : 'A removal is already waiting for approval.' });
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 10 || reason.length > 500) fail(400, 'VALIDATION_FAILED', { message: 'Enter a reason of 10 to 500 characters.' });
  return { e, reason };
}

export function requestRemoval(db: MerchantDb, caller: Caller, role: StaffRole, now: number, id: string, body: any): BlockEntryView {
  const { e, reason } = checkRemoval(db, role, id, body);
  e.status = 'removal_pending';
  e.removal = { requestedBy: caller.name, requestedById: caller.userId, requestedAt: now, reason, decidedBy: null, decidedAt: null, decision: null, note: null };
  return toBlockView(e);
}

export function checkRemovalDecision(db: MerchantDb, caller: Caller, role: StaffRole, id: string, body: any) {
  if (role !== 'risk' && role !== 'cs') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Risk or Customer Support can approve a removal.' });
  const e = findEntry(db, id);
  if (e.status !== 'removal_pending' || !e.removal) fail(409, 'INVALID_TRANSITION', { message: 'No removal is waiting for approval.' });
  if (e.removal!.requestedById === caller.userId) fail(403, 'SAME_PERSON', { message: 'You submitted this. A different person must approve it.' });
  const decision = body?.decision;
  if (decision !== 'approve' && decision !== 'reject') fail(400, 'VALIDATION_FAILED', { message: 'Choose Approve or Reject.' });
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 500) : '';
  if (decision === 'reject' && note.length < 10) fail(400, 'VALIDATION_FAILED', { message: 'Enter a reason of 10 to 500 characters.' });
  return { e, decision: decision as 'approve' | 'reject', note };
}

export function decideRemoval(db: MerchantDb, caller: Caller, role: StaffRole, now: number, id: string, body: any): BlockEntryView {
  const { e, decision, note } = checkRemovalDecision(db, caller, role, id, body);
  e.removal = { ...e.removal!, decidedBy: caller.name, decidedAt: now, decision: decision === 'approve' ? 'approved' : 'rejected', note: note || null };
  // Removed entries stay in the list (history); they no longer block.
  e.status = decision === 'approve' ? 'removed' : 'active';
  return toBlockView(e);
}

export function blockApprovals(db: MerchantDb): ApprovalItem[] {
  return (db.blockList ?? [])
    .filter((e) => e.removal)
    .map((e) => ({
      kind: 'block_removal' as const,
      id: `${e.id}-removal`,
      title: 'Block list removal',
      merchantId: e.sourceGmid,
      merchantName: e.sourceName,
      applicationId: null,
      country: null,
      summary: `${BLOCK_TYPE_LABEL[e.type]} ${maskLast4(e.value)} · ${e.removal!.reason}`,
      requestedBy: e.removal!.requestedBy,
      requestedRole: 'risk',
      requestedAt: e.removal!.requestedAt,
      status: e.status === 'removal_pending' ? ('pending' as const) : e.removal!.decision === 'approved' ? ('approved' as const) : ('rejected' as const),
      approverTeam: 'risk' as StaffRole,
      approverTeams: ['risk', 'cs'] as StaffRole[],
      decidedAt: e.removal!.decidedAt,
      link: ['/block-list'],
      query: { entry: e.id },
    }));
}
