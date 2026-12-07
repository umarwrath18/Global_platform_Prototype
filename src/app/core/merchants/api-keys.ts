// API keys (simulated). Sandbox keys when the merchant is invited to the portal; production keys
// per country at go-live. The merchant collects the secret key and webhook signing secret in the
// Merchant Portal: each is shown ONCE, after a fresh authenticator code, and only the last 4
// characters are kept afterwards. Mobi staff never see a secret. "Share securely" (one-time link
// plus an SMS code) is a Customer Support fallback for a key set that hasn't been collected yet.
// These keys are generated in the browser for the demo and are not valid for any real API.

export type KeyEnvironment = 'sandbox' | 'production';
/** ready: issued, waiting to be collected · active: collected · expiring: rolled, still valid until expiresAt · revoked. */
export type KeySetStatus = 'ready' | 'active' | 'expiring' | 'revoked';

export const KEY_STATUS_LABEL: Record<KeySetStatus, string> = {
  ready: 'Ready to collect',
  active: 'Active',
  expiring: 'Expiring',
  revoked: 'Revoked',
};

export interface KeySetEvent {
  at: number;
  action: string;
  by: string;
}

export interface KeySetView {
  id: string;
  environment: KeyEnvironment;
  /** Null for sandbox (one set for all countries). */
  country: string | null;
  countryName: string | null;
  /** Production keys: the merchant account they belong to. */
  applicationId: string | null;
  accountName: string | null;
  mid: string | null;
  publicKey: string;
  /** Last 4 characters only, once collected. */
  secretLast4: string | null;
  webhookLast4: string | null;
  status: KeySetStatus;
  createdAt: number;
  createdBy: string;
  revealedAt: number | null;
  revealedBy: string | null;
  revealedVia: 'portal' | 'secure_share' | null;
  /** Rolled sets: still valid until this time. */
  expiresAt: number | null;
  replacedBy: string | null;
  revokedAt: number | null;
  revokedBy: string | null;
  /** A secure share link is open (Customer Support fallback). */
  share: { sentAt: number; sentBy: string; expiresAt: number; openedAt: number | null; to: string; phone: string } | null;
  events: KeySetEvent[];
}

/** Returned exactly once: after collecting or rolling. */
export interface RevealedSecrets {
  keySetId: string;
  secretKey: string;
  webhookSecret: string;
}
