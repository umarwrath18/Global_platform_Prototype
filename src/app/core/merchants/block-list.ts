// Block list (PRD: Merchant Management, TRM-13 to TRM-16). Created only when the whole merchant, or
// a sub-merchant that is a separate company, is terminated. Entries: company registration (SSM)
// number, bank accounts and director / owner IDs. Values are stored without spaces or dashes, in
// upper case. Numbers are never shown in full: only their last 4 characters.

import type { BlockEntryType, TerminationType } from './terminations';

export interface BlockEntry {
  id: string;
  type: BlockEntryType;
  /** Normalised value (no spaces or dashes, upper case). Never sent to the browser. */
  value: string;
  sourceGmid: string;
  sourceName: string;
  terminationId: string;
  reasonType: TerminationType;
  createdAt: number;
  approvedBy: string;
  status: 'active' | 'removal_pending' | 'removed';
  removal: {
    requestedBy: string;
    requestedById: string;
    requestedAt: number;
    reason: string;
    decidedBy: string | null;
    decidedAt: number | null;
    decision: 'approved' | 'rejected' | null;
    note: string | null;
  } | null;
}

/** A block list entry as the Block list page shows it (masked). */
export interface BlockEntryView extends Omit<BlockEntry, 'value'> {
  masked: string;
}

/** Stored form: no spaces or dashes, upper case. */
export const normBlockValue = (v: string | null | undefined) => (v ?? '').replace(/[\s-]/g, '').toUpperCase();

/** What the applicant sees when an SSM number or bank account matches. */
export const BLOCKED_APPLICATION_MESSAGE = "We can't accept this application. Contact support@mobi.xyz.";

/** A director / owner ID match: the application goes to Risk review. */
export interface BlockListMatch {
  matches: { type: BlockEntryType; masked: string; sourceName: string; entryId: string }[];
  status: 'open' | 'continued';
  by: string | null;
  at: number | null;
  note: string | null;
}
