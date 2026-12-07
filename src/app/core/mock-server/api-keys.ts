import { KeyEnvironment, KeySetStatus, KeySetView, RevealedSecrets } from '../merchants/api-keys';
import { accountName } from '../merchants/merchant-models';
import { countryName } from '../merchants/onboarding-config';
import { randomOtp, randomToken, sha256Hex } from './crypto';
import type { MerchantDb } from './merchant-server';
import { fail } from './server-errors';

// API key sets (simulated backend). Only public values and the last 4 characters of secrets are
// stored. A secret exists in memory only while it is returned once (collect, roll, secure share).

export interface KeySetRec {
  id: string;
  merchantId: string;
  environment: KeyEnvironment;
  country: string | null;
  /** Production keys belong to one merchant account (application). */
  applicationId?: string | null;
  accountName?: string | null;
  mid: string | null;
  publicKey: string;
  secretLast4: string | null;
  webhookLast4: string | null;
  status: KeySetStatus;
  createdAt: number;
  createdBy: string;
  revealedAt: number | null;
  revealedBy: string | null;
  revealedVia: 'portal' | 'secure_share' | null;
  expiresAt: number | null;
  replaces: string | null;
  replacedBy: string | null;
  revokedAt: number | null;
  revokedBy: string | null;
  share: ShareRec | null;
  events: { at: number; action: string; by: string }[];
}

interface ShareRec {
  tokenHash: string;
  codeHash: string;
  sentAt: number;
  sentBy: string;
  expiresAt: number;
  attempts: number;
  openedAt: number | null;
  to: string;
  phone: string;
}

export const SHARE_TTL_MS = 72 * 3600_000;
export const ROLL_OVERLAP_MS = 24 * 3600_000;
const SHARE_MAX_ATTEMPTS = 5;

const alnum = (n: number) => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map((b) => chars[b % chars.length]).join('');
};

function keysOf(db: MerchantDb): KeySetRec[] {
  return (db.apiKeys ??= []);
}

function newSet(db: MerchantDb, o: { merchantId: string; environment: KeyEnvironment; country: string | null; mid: string | null; by: string; now: number; replaces?: string | null; applicationId?: string | null; accountName?: string | null }): KeySetRec {
  const prefix = o.environment === 'sandbox' ? 'test' : 'live';
  const rec: KeySetRec = {
    id: `KS-${alnum(6).toUpperCase()}`,
    merchantId: o.merchantId,
    environment: o.environment,
    country: o.country,
    applicationId: o.applicationId ?? null,
    accountName: o.accountName ?? null,
    mid: o.mid,
    publicKey: `pk_${prefix}_${alnum(24)}`,
    secretLast4: null,
    webhookLast4: null,
    status: 'ready',
    createdAt: o.now,
    createdBy: o.by,
    revealedAt: null,
    revealedBy: null,
    revealedVia: null,
    expiresAt: null,
    replaces: o.replaces ?? null,
    replacedBy: null,
    revokedAt: null,
    revokedBy: null,
    share: null,
    events: [{ at: o.now, action: o.replaces ? `Issued to replace ${o.replaces}` : `${o.environment === 'sandbox' ? 'Sandbox' : 'Production'} keys issued`, by: o.by }],
  };
  keysOf(db).push(rec);
  return rec;
}

/**
 * Makes sure the merchant has a sandbox set (once invited) and one production set per live country.
 * Safe to repeat. Returns the sets it created.
 */
export function ensureKeySets(db: MerchantDb, merchantId: string, now: number, by = 'System'): KeySetRec[] {
  const created: KeySetRec[] = [];
  const mine = keysOf(db).filter((k) => k.merchantId === merchantId);
  if (!mine.some((k) => k.environment === 'sandbox')) created.push(newSet(db, { merchantId, environment: 'sandbox', country: null, mid: null, by, now }));
  for (const app of db.applications.filter((a) => a.merchantId === merchantId && a.status === 'operational')) {
    const mid = (db.mids ?? []).find((m) => m.applicationId === app.id)?.mid ?? null;
    // Older key sets were per country: they belong to the account whose MID they carry.
    for (const k of mine) if (k.environment === 'production' && !k.applicationId && k.country === app.country && (k.mid === mid || !k.mid)) Object.assign(k, { applicationId: app.id, accountName: accountName(app) });
    if (mine.some((k) => k.environment === 'production' && k.applicationId === app.id)) continue;
    created.push(newSet(db, { merchantId, environment: 'production', country: app.country, mid, by, now, applicationId: app.id, accountName: accountName(app) }));
  }
  return created;
}

/** Expired overlap: a rolled set stops working once its 24 hours are over. */
function settle(rec: KeySetRec, now: number) {
  if (rec.status === 'expiring' && rec.expiresAt !== null && rec.expiresAt <= now) {
    rec.status = 'revoked';
    rec.revokedAt = rec.expiresAt;
    rec.revokedBy = 'System (rolled)';
    rec.events.push({ at: rec.expiresAt, action: 'Old keys stopped working after the 24-hour overlap', by: 'System' });
  }
  if (rec.share && !rec.share.openedAt && rec.share.expiresAt <= now) rec.share = null;
}

export function keySetView(rec: KeySetRec): KeySetView {
  return {
    id: rec.id, environment: rec.environment, country: rec.country, applicationId: rec.applicationId ?? null, accountName: rec.accountName ?? null, countryName: rec.country ? countryName(rec.country) : null, mid: rec.mid, publicKey: rec.publicKey,
    secretLast4: rec.secretLast4, webhookLast4: rec.webhookLast4, status: rec.status, createdAt: rec.createdAt, createdBy: rec.createdBy,
    revealedAt: rec.revealedAt, revealedBy: rec.revealedBy, revealedVia: rec.revealedVia, expiresAt: rec.expiresAt, replacedBy: rec.replacedBy,
    revokedAt: rec.revokedAt, revokedBy: rec.revokedBy,
    share: rec.share ? { sentAt: rec.share.sentAt, sentBy: rec.share.sentBy, expiresAt: rec.share.expiresAt, openedAt: rec.share.openedAt, to: rec.share.to, phone: maskPhone(rec.share.phone) } : null,
    events: [...rec.events].reverse(),
  };
}

export function listKeySets(db: MerchantDb, merchantId: string, now: number): KeySetView[] {
  ensureKeySets(db, merchantId, now);
  const list = keysOf(db).filter((k) => k.merchantId === merchantId);
  list.forEach((k) => settle(k, now));
  const rank = (k: KeySetRec) => (k.environment === 'production' ? 0 : 1) * 10 + (k.status === 'revoked' ? 5 : 0);
  return list.sort((a, b) => rank(a) - rank(b) || (a.country ?? '').localeCompare(b.country ?? '') || b.createdAt - a.createdAt).map(keySetView);
}

export function findKeySet(db: MerchantDb, merchantId: string, id: string, now: number): KeySetRec {
  const rec = keysOf(db).find((k) => k.id === id && k.merchantId === merchantId) ?? fail(404, 'NOT_FOUND', { message: 'No such key set.' });
  settle(rec, now);
  return rec;
}

function mint(rec: KeySetRec): RevealedSecrets {
  const prefix = rec.environment === 'sandbox' ? 'test' : 'live';
  const secretKey = `sk_${prefix}_${alnum(32)}`;
  const webhookSecret = `whsec_${alnum(32)}`;
  rec.secretLast4 = secretKey.slice(-4);
  rec.webhookLast4 = webhookSecret.slice(-4);
  return { keySetId: rec.id, secretKey, webhookSecret };
}

/** The merchant collects a key set's secrets (once). */
export function collect(rec: KeySetRec, by: string, now: number, via: 'portal' | 'secure_share' = 'portal'): RevealedSecrets {
  if (rec.status !== 'ready') fail(409, 'KEY_ALREADY_COLLECTED', { message: rec.status === 'revoked' ? 'These keys were revoked.' : 'These keys were already collected. Secrets are shown only once; roll the keys to get new ones.' });
  const out = mint(rec);
  Object.assign(rec, { status: 'active', revealedAt: now, revealedBy: by, revealedVia: via });
  if (rec.share && via === 'portal') {
    rec.share = null;
    rec.events.push({ at: now, action: 'Secure share link cancelled (keys collected in the portal)', by: 'System' });
  }
  rec.events.push({ at: now, action: via === 'portal' ? 'Secret key and webhook secret collected in the Merchant Portal' : 'Secret key and webhook secret collected through the secure share link', by });
  return out;
}

/** Rolls a set: a new set (shown once) replaces it; the old one stops now or after 24 hours. */
export function roll(db: MerchantDb, rec: KeySetRec, by: string, now: number, overlap: boolean): { next: KeySetRec; secrets: RevealedSecrets } {
  if (rec.status !== 'active') fail(409, 'INVALID_TRANSITION', { message: rec.status === 'ready' ? 'Collect these keys first.' : 'Only active keys can be rolled.' });
  const next = newSet(db, { merchantId: rec.merchantId, environment: rec.environment, country: rec.country, mid: rec.mid, by, now, replaces: rec.id, applicationId: rec.applicationId, accountName: rec.accountName });
  const secrets = mint(next);
  Object.assign(next, { status: 'active', revealedAt: now, revealedBy: by, revealedVia: 'portal' });
  next.events.push({ at: now, action: 'Secret key and webhook secret collected in the Merchant Portal', by });
  rec.replacedBy = next.id;
  if (overlap) {
    rec.status = 'expiring';
    rec.expiresAt = now + ROLL_OVERLAP_MS;
    rec.events.push({ at: now, action: `Rolled to ${next.id}; old keys keep working for 24 hours`, by });
  } else {
    Object.assign(rec, { status: 'revoked', revokedAt: now, revokedBy: by });
    rec.events.push({ at: now, action: `Rolled to ${next.id}; old keys stopped working immediately`, by });
  }
  return { next, secrets };
}

export function revoke(rec: KeySetRec, by: string, now: number) {
  if (rec.status === 'revoked') fail(409, 'INVALID_TRANSITION', { message: 'These keys are already revoked.' });
  Object.assign(rec, { status: 'revoked', revokedAt: now, revokedBy: by, share: null });
  rec.events.push({ at: now, action: 'Revoked; requests with these keys are refused', by });
}

/** Customer Support fallback: a one-time link by email plus a code by SMS. CS never sees the keys. */
export async function startShare(rec: KeySetRec, o: { by: string; now: number; email: string; phone: string }): Promise<{ token: string; code: string }> {
  if (rec.status !== 'ready') fail(409, 'KEY_ALREADY_COLLECTED', { message: 'These keys were already collected. The merchant can roll them in the portal if needed.' });
  if (!o.phone) fail(422, 'VALIDATION_FAILED', { message: 'The primary contact has no mobile number for the SMS code.' });
  const token = randomToken();
  const code = randomOtp(6);
  rec.share = { tokenHash: await sha256Hex(token), codeHash: await sha256Hex(code), sentAt: o.now, sentBy: o.by, expiresAt: o.now + SHARE_TTL_MS, attempts: 0, openedAt: null, to: o.email, phone: o.phone };
  rec.events.push({ at: o.now, action: `Secure share link sent to ${o.email}; SMS code to ${maskPhone(o.phone)}`, by: o.by });
  return { token, code };
}

export async function findShare(db: MerchantDb, token: unknown, now: number): Promise<KeySetRec> {
  const hash = typeof token === 'string' && token ? await sha256Hex(token) : '';
  const rec = hash ? keysOf(db).find((k) => k.share?.tokenHash === hash) : undefined;
  if (!rec || !rec.share) fail(404, 'SHARE_INVALID', { message: 'This link isn’t valid.' });
  if (rec!.share!.openedAt) fail(409, 'SHARE_USED', { message: 'This link was already used.' });
  if (rec!.share!.expiresAt <= now) fail(410, 'SHARE_EXPIRED', { message: 'This link has expired.' });
  if (rec!.status !== 'ready') fail(409, 'SHARE_USED', { message: 'These keys were already collected.' });
  return rec!;
}

export async function openShare(rec: KeySetRec, code: unknown, now: number): Promise<RevealedSecrets> {
  const share = rec.share!;
  if (share.attempts >= SHARE_MAX_ATTEMPTS) fail(429, 'SHARE_LOCKED', { message: 'Too many wrong codes. Ask Mobi Customer Support for a new link.' });
  const ok = typeof code === 'string' && /^\d{6}$/.test(code.trim()) && (await sha256Hex(code.trim())) === share.codeHash;
  if (!ok) {
    share.attempts++;
    const left = SHARE_MAX_ATTEMPTS - share.attempts;
    rec.events.push({ at: now, action: 'Wrong SMS code entered on the secure share link', by: 'Merchant' });
    fail(left ? 401 : 429, left ? 'SHARE_CODE_INVALID' : 'SHARE_LOCKED', { message: left ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Too many wrong codes. Ask Mobi Customer Support for a new link.' });
  }
  share.openedAt = now;
  rec.events.push({ at: now, action: 'Secure share link opened', by: share.to });
  return collect(rec, share.to, now, 'secure_share');
}

export function shareInfo(rec: KeySetRec, merchantName: string) {
  return { merchantName, environment: rec.environment, countryName: rec.country ? countryName(rec.country) : null, mid: rec.mid, phone: maskPhone(rec.share!.phone), expiresAt: rec.share!.expiresAt };
}

export function maskPhone(p: string) {
  const d = p.replace(/\s/g, '');
  return d.length > 4 ? `${'•'.repeat(Math.max(0, d.length - 4 - (d.startsWith('+') ? 1 : 0)))}${d.slice(-4)}`.replace(/^/, d.startsWith('+') ? '+' : '') : d;
}
