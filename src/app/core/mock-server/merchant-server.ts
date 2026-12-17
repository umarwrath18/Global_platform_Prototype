import { recordDocumentAccess, stampUploads } from './documents';
import { companyOf, emptyApplicationData, ipnIssue, registeredInCountry, SECTION_ORDER, validateApplication, validateRegistrationNumber, isEmail, isPhone } from '../merchants/application-rules';
import {
  APPROVAL_PRIORITIES,
  WebhookSetting,
  IpnMethodView,
  ipnUrlFor,
  ApplicationData,
  ApplicationDetail,
  ApplicationStatus,
  ApplicationSummary,
  CountryApplication,
  CreateMerchantRequest,
  Director,
  DocumentRecord,
  FieldIssue,
  GlobalMerchant,
  GlobalMerchantStatus,
  HistoryEvent,
  connectionTypeLabel,
  MAX_SETTLEMENT_EMAILS,
  merchantCategoryLabel,
  MerchantDetail,
  MerchantLifecycleEvent,
  MerchantLifecycleStatus,
  MerchantSummary,
  NotificationEvent,
  PortalNotification,
  PrefillSource,
  Readiness,
  ReadinessAction,
  ReadinessStage,
  ReviewRequest,
  SectionKey,
  StaffRole,
} from '../merchants/merchant-models';
import { ONBOARDING_COUNTRIES, READINESS_CHECKLISTS, REGISTRATION_COUNTRIES } from '../merchants/onboarding-config';
import { chargeInEffect, chargeSummary, fmtDay, periodText, PricingAuditEvent, pricingInEffect, pricingSummary, PricingVersion, ProductConfig, SecondaryCharge, todayIso } from '../merchants/products';
import { cancelCharge, chargesOf, checkChargeDecision, decideCharge, setCharge } from './secondary-charges';
import type { MerchantSettingsView } from '../merchants/merchant-portal';
import { AccountContext, accountName as accountNameOf, APPLICATION_STATUS_LABEL, BUSINESS_NAME_MAX, BUSINESS_NAME_MIN, CLAIM_LAPSE_MS, MAX_BUSINESSES_PER_MERCHANT, normaliseBusinessName, READINESS_STATUSES, seesNotification } from '../merchants/merchant-models';
import type { DemoEmail, MerchantAccess } from './auth-server';
import { ApprovalItem, ChangeRequest, ChangeRequestRecord, describeChange, FieldChange, ProfileEvent } from '../merchants/change-requests';
import { EMPTY_MCC_CATALOGUE, MccAuditEvent, MccCatalogue, MccCatalogueEntry, MccChangeRequest, mccCountryCheck, mccIssue, mccLabel, MccRef } from '../merchants/mcc';
import { regionForCountry } from '../merchants/regions';
import { randomToken } from './crypto';
import { collect, ensureKeySets, findKeySet, findShare, KeySetRec, keySetView, listKeySets, openShare, revoke, roll, shareInfo, startShare } from './api-keys';
import { entityOfApplication, GoLiveIntent, goLiveBlocker, isRuleError, issueMid, MerchantEntity, parentEntityOf, RegionalMid, toMidView } from './merchant-identity';
import { MigrationFlag, migrationFlags, MigrationLogEntry, normaliseMerchantDb, SCHEMA_REVISION } from './merchant-migrations';
import { addDemoSubMerchants, buildMerchantSeed, buildSeedAdditions, SEED_ADDITION_MERCHANT_IDS } from './merchant-seed';
import { accountOfSub, createPortalSubMerchant, portalSubMerchantOptions, portalSubMerchants, resubmitPortalSubMerchant, startSubMerchantReview } from './sub-merchants';
import { assertConnectionChangeAllowed, createSubMerchant, goLiveSubMerchant, reviewSubMerchant, setSubMerchantCheck, SubMerchantContext, subMerchantsOf, subMerchantView, submitSubMerchant } from './sub-merchants';
import { approvalsFor, ChangeContext, decideChange, merchantRiskApproved, profileEvent, requestCountryChange, requestProfileChange, toChangeView, withdrawChange } from './change-requests';
import { cancelDeactivation, cancelPricing, checkDeactivation, checkDeactivationAction, checkDecision, deactivateMethod, reactivateMethod, decidePricing, DERIVED_CHECKLIST, mdrHistory, merchantPricingList, onboardingGaps, pricingApprovals, pricingAuditLog, subMerchantPricing, ProductContext, productState, productView, runPricingJob, saveProducts, setPricing, syncDerivedChecklist } from './product-pricing';
import { ApiError, fail } from './server-errors';
import { businessHold, checkReactivation, checkReactivationDecision, checkReview, checkSettlementDecision, checkSuspend, decideReactivation, decideSettlement, effectFor, legacyReactivate, legacySuspend, merchantUnderReview, requestReactivation, requestSettlementRelease, review as reviewSuspension, suspend, SuspensionContext, suspensionsOf, transactionBlocks } from './suspensions';
import type { Suspension } from '../merchants/suspensions';
import type { Termination } from '../merchants/terminations';
import type { BlockEntry } from '../merchants/block-list';
import { BalanceSource, checkFinalPayment, checkTerminate, checkTerminationDecision, decideTermination, impactOf, makeFinalPayment, readTarget, requestTermination, simulateDay90, TerminationContext, terminationApprovals, terminationBlocks, terminationEffect, terminationsOf, withdrawTermination } from './terminations';
import { blockApprovals, blockListView, checkBlockList, checkRemoval, checkRemovalDecision, decideRemoval, requestRemoval } from './block-list';
import { simulateVerification } from './verification';

// Simulated Merchant Management & Onboarding backend (Batch 2). Like the auth server it
// runs in the browser for the prototype, but enforces every rule itself: role permissions,
// status transitions, validation and duplicate checks are never left to the UI.

/**
 * 6: §3.1 catalog additions, payout products on live demo MIDs, payment-method deactivation.
 * 5: Merchant Pricing (demo sub-merchants with their own pricing).
 * 4: Product & Payment Config per the Pricing Engine document (catalog, pricing methods, versions).
 * 3: registration form per country (MY / ID / VN only; no pricing in the application).
 * Version 2 to 5 data is kept as a backup and replaced with the new demo data.
 */
const DB_VERSION = 6;
export const MERCHANT_DB_VERSION = DB_VERSION;

/** Fresh demo data in the current shape: the seed, the data upgrade, then the demo sub-merchants. */
function freshDemoDb(now: number): MerchantDb {
  const db = normaliseMerchantDb(buildMerchantSeed(now, DB_VERSION), now).db;
  addDemoSubMerchants(db, now);
  return db;
}
/** Versions replaced on load with fresh demo data, after a backup, because their records can't be converted. */
const REPLACED_VERSIONS = [2, 3, 4, 5];

export type MerchantRecord = Omit<GlobalMerchant, 'globalStatus' | 'lifecycleStatus'> & Partial<Pick<GlobalMerchant, 'lifecycleStatus' | 'lifecycleReason' | 'lifecycleUpdatedAt' | 'lifecycleUpdatedBy'>>;

export interface MerchantDb {
  /** Stays 2: newer fields are optional, so older builds keep loading (and never reseed) this data. */
  version: number;
  /** Highest data upgrade applied (absent = before entities and MIDs). See merchant-migrations.ts. */
  schemaRevision?: number;
  seq: { merchant: number; application: number; notification: number; entity?: number; mid?: number; mccRequest?: number; pricing?: number; pricingAudit?: number; changeRequest?: number; deactivation?: number; charge?: number; suspension?: number; termination?: number; blockEntry?: number };
  merchants: MerchantRecord[];
  applications: CountryApplication[];
  notifications: PortalNotification[];
  lifecycleEvents?: MerchantLifecycleEvent[];
  entities?: MerchantEntity[];
  mids?: RegionalMid[];
  goLiveIntents?: GoLiveIntent[];
  migrationLog?: MigrationLogEntry[];
  mccRequests?: MccChangeRequest[];
  mccEvents?: MccAuditEvent[];
  /** Product & Payment Config per application; absent until products are first saved. */
  productConfigs?: ProductConfig[];
  pricingVersions?: PricingVersion[];
  /** Subscription fees and promotions (PRD Features 3, 4), set separately from primary pricing. */
  secondaryCharges?: SecondaryCharge[];
  /** Keys of pricing alerts already sent (one per scope per day). */
  pricingAlerts?: string[];
  /** Append-only MDR audit log (Pricing Engine §7.10). */
  pricingAudit?: PricingAuditEvent[];
  /** Change requests after Risk approval (profile identity and country details). */
  changeRequests?: ChangeRequestRecord[];
  profileEvents?: ProfileEvent[];
  /** Suspensions (fraud, compliance, commercial) of merchants, countries and sub-merchants. */
  suspensions?: Suspension[];
  /** Terminations (two-person approval, 90-day hold, final payment). */
  terminations?: Termination[];
  /** Block list entries created by terminations. */
  blockList?: BlockEntry[];
  /** Demo merchants added to this data after its original seed (each is added at most once). */
  seedAdditions?: string[];
  /** API key sets (sandbox and production); secrets are never stored, only their last 4 characters. */
  apiKeys?: KeySetRec[];
}

export interface MerchantPortalProfile {
  id: string;
  legalName: string;
  /** One per live merchant account (several per country are possible). */
  countries: { code: string; applicationId: string; accountName: string; mid: string | null; currency: string; methods: { code: string; name: string }[] }[];
  /** Read-only "Pricing & settings" for the Merchant Portal. */
  settings: MerchantSettingsView;
  /** Under a fraud or compliance suspension: the portal is read only (no exports) and shows a neutral banner. */
  underReview: boolean;
  /** Terminated: portal is view-only; holding period end and held balance. Closed: access removed. */
  closure: { status: 'terminated' | 'closed'; holdEndsAt: number | null } | null;
}

/** A live MID, as the transaction service sees it (see transactionSources()). */
export interface TxnSource {
  gmid: string;
  merchantName: string;
  suspended: boolean;
  applicationId: string;
  country: string;
  countryName: string;
  currency: string;
  mid: string;
  midIssuedAt: number;
  /** Demo or migrated MIDs get the full sample history; a MID issued in a test gets transactions from its go-live. */
  midDemo: boolean;
  ipnCallbackUrl: string;
  /** Callback URL per payment method where it differs from ipnCallbackUrl. */
  ipnByMethod?: Record<string, string>;
  minTransactionValue: number | null;
  products: { methodCode: string; methodName: string; flow: 'payin' | 'payout' }[];
  settlement: Record<string, string>;
  versions: PricingVersion[];
  /** Subscription fees and promotions (only approved ones are ever in effect). */
  charges?: SecondaryCharge[];
  deactivations: NonNullable<ProductConfig['deactivations']>;
  subMerchants: { id: string; name: string; mid: string; issuedAt: number; demo: boolean }[];
  /** Suspension windows: new pay-ins / payouts in [from, to) fail at Mobi; settlementHeld while held now. */
  suspensionBlocks: { from: number; to: number | null; payins: boolean; payouts: boolean; subMerchantId: string; settlementHeld: boolean; kind?: 'suspended' | 'terminated' }[];
  /** The merchant (or this country) is terminated. */
  terminated?: boolean;
}

export interface MerchantDataReport {
  schemaRevision: number | null;
  backupKey: string;
  backupPresent: boolean;
  /** True when the last upgrade attempt could not be saved; go-live waits until it succeeds. */
  upgradePending: boolean;
  log: MigrationLogEntry[];
  flags: MigrationFlag[];
}

export interface Caller {
  userId: string;
  name: string;
  /** Internal users: the team this login works as; `admin` may switch (absent in older callers). */
  team?: StaffRole | 'security' | 'techops' | 'admin' | null;
}

export interface ServerReply {
  status: number;
  body: unknown;
}

/** The slice of the auth server this service depends on. */
export interface AuthBridge {
  /** Validates the bearer token with the same rules as the auth APIs. */
  authenticate(token: string | null): Promise<{ ok: true; caller: Caller } | { ok: false; response: ServerReply }>;
  /**
   * Marks the country active on the merchant's Global Account, creating the account if needed, and
   * returns its ID. Safe to repeat: `merchantId` finds an account created by an earlier attempt.
   * A new account never takes an ID in `reservedIds` (IDs merchant data already refers to).
   */
  activateCountry(accountId: string | null, accountName: string, country: string, opts?: { merchantId?: string; reservedIds?: string[] }): Promise<string>;
  /** Re-authentication: checks a current code from the signed-in user's own authenticator. Throws when wrong. */
  verifyCode?(token: string | null, code: unknown): Promise<void>;
  /** Merchant Portal invitations (see AuthServer.inviteMerchantOwner). */
  inviteMerchantOwner?(o: { merchantId: string; merchantName: string; name: string; email: string; by: string; accountId: string | null; reservedIds?: string[]; linkBase: string }): Promise<MerchantAccess>;
  resendMerchantInvite?(merchantId: string, merchantName: string, by: string, linkBase: string): Promise<MerchantAccess>;
  transferMerchantOwner?(o: { merchantId: string; merchantName: string; name: string; email: string; by: string; linkBase: string }): Promise<MerchantAccess>;
  merchantAccess?(merchantId: string): Promise<MerchantAccess>;
  /** Re-authentication that stays valid for 5 minutes in this session (403 MFA_CODE_REQUIRED without a code). */
  stepUp?(token: string | null, code: unknown): Promise<void>;
}

export interface MerchantServerOptions {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  storageKey?: string;
  now?: () => number;
  auth: AuthBridge;
  /** Unsettled and held money per currency from Transactions (SAMPLE data), for termination. */
  balances?: BalanceSource;
  /** When false (guided mode), missing input is recorded but never blocks a step. Default: strict. */
  strictValidation?: () => boolean;
  /** Country Configuration; when present its stored rules are loaded before every request. */
  countryConfig?: { sync(): void };
  /** MCC catalogue; without one (or while it is empty) MCC is optional everywhere. */
  mcc?: { catalogue(): MccCatalogue };
  /**
   * Each internal login works only as its team (from its user record); only the prototype admin
   * may switch with "View as". The app turns this on; tests that switch teams with one login leave it off.
   */
  fixedTeams?: boolean;
  /** Where invitation links point, e.g. https://app.example/merchant. */
  portalLinkBase?: () => string;
  /** Outgoing email and SMS (the prototype's on-screen preview). */
  sendMessage?: (m: DemoEmail) => void;
  /** A different person from the one who submitted the application must confirm go-live (maker-checker). Off by default for now. */
  goLiveFourEyes?: boolean;
  /** Approval items held by other services (host cost pricing), shown in the same inbox. */
  extraApprovals?: () => ApprovalItem[];
}

const STAFF_ROLES: StaffRole[] = ['risk', 'cs', 'finops'];
const EDITABLE: ApplicationStatus[] = ['draft', 'returned'];

/** Team mailboxes that receive workflow emails. FinOps has none: its notifications are in-app only. */
export const TEAM_MAILBOX: Record<Exclude<StaffRole, 'finops'>, string> = {
  sales: 'sales-ops@mobi.xyz',
  risk: 'risk-review@mobi.xyz',
  cs: 'cs-onboarding@mobi.xyz',
};

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const normReg = (s: string) => s.replace(/[^a-z0-9]/gi, '').toUpperCase();
const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(sdn|bhd|berhad|pt|tbk|jsc|co|ltd|limited|inc|corp|corporation|llc|pte|company)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

const normEmail = (s: string) => s.trim().toLowerCase();
/** Digits only, without the Malaysian country code or leading zero, so +60 12-345 6789 equals 012 345 6789. */
const normPhone = (s: string) => s.replace(/\D/g, '').replace(/^(60|0)/, '');

export function deriveGlobalStatus(apps: Pick<CountryApplication, 'status'>[]): GlobalMerchantStatus {
  if (apps.some((a) => a.status === 'operational')) return 'active';
  if (apps.length && apps.every((a) => a.status === 'rejected')) return 'no_active_applications';
  return 'onboarding';
}

export function newReadiness(): Readiness {
  const list = (stage: ReadinessStage) => READINESS_CHECKLISTS[stage].map((i) => ({ ...i, done: false, doneAt: null, doneBy: null }));
  return { configuration: list('configuration'), integration: list('integration'), go_live: list('go_live'), keySet: null };
}

export class MerchantServer {
  private readonly storageKey: string;
  private readonly now: () => number;
  /** Set when the data upgrade could not be saved; cleared when it succeeds. */
  private upgradePending = false;

  constructor(private readonly opts: MerchantServerOptions) {
    this.storageKey = opts.storageKey ?? 'mobi.gp.merchantdb';
    this.now = opts.now ?? Date.now;
  }

  private get strict() {
    return this.opts.strictValidation?.() ?? true;
  }

  static handles(path: string) {
    return /^\/api\/(merchants|applications|notifications|changes|approvals|sub-merchants|pricing|suspensions|terminations|block-list)(\/|\?|$)/.test(path);
  }

  async handle(method: string, path: string, body: any, token: string | null, roleHeader: string | null): Promise<ServerReply> {
    const auth = await this.opts.auth.authenticate(token);
    if (!auth.ok) return auth.response;
    const caller = auth.caller;
    // Customer Support took over Sales / Operations: an old 'sales' role acts as Customer Support.
    const asked = roleHeader === 'sales' ? 'cs' : roleHeader;
    const requested = STAFF_ROLES.includes(asked as StaffRole) ? (asked as StaffRole) : 'cs';
    // With fixed teams, a login works only as its own team; only the prototype admin may switch.
    // Tech Ops and Security Admin have no merchant permissions: they can read, never change.
    const rawTeam = (auth.caller as Caller).team ?? 'cs';
    const team = rawTeam === 'sales' ? 'cs' : rawTeam;
    if (this.opts.fixedTeams && (team === 'security' || team === 'techops') && method.toUpperCase() !== 'GET') {
      return { status: 403, body: { code: 'ROLE_NOT_PERMITTED', message: 'Tech Ops and Security Admin have no merchant permissions.' } };
    }
    const role: StaffRole = !this.opts.fixedTeams || team === 'admin' || team === 'security' || team === 'techops' ? requested : (team as StaffRole);
    this.opts.countryConfig?.sync();
    try {
      this.ensureSeeded();
      const [rawPath, rawQuery] = path.split('?');
      const query = new URLSearchParams(rawQuery ?? '');
      const seg = rawPath.split('/').filter(Boolean).slice(1); // drop "api"
      const m = method.toUpperCase();
      const [resource, id, sub, subId, action] = seg;

      // After termination nothing about the merchant (or a terminated country's business) can change.
      if (m !== 'GET' && id) this.requireNotTerminated(resource, id, sub);
      if (resource === 'merchants') {
        if (!id && m === 'GET') return ok(this.listMerchants());
        if (!id && m === 'POST') return ok(this.createMerchant(body, caller, role), 201);
        if (id && !sub && m === 'GET') return ok(this.merchantDetail(id));
        if (id && !sub && m === 'PATCH') return ok(this.updateMerchant(id, body, caller, role));
        if (id && sub === 'changes' && m === 'POST') return ok(this.changeAction(caller, role, (ctx) => requestProfileChange(ctx, id, body)), 201);
        if (id && sub === 'sub-merchants' && m === 'POST') return ok(this.subMerchantAction(caller, role, (ctx) => createSubMerchant(ctx, id, body)), 201);
        if (id && sub === 'lifecycle' && m === 'POST') return ok(this.updateMerchantLifecycle(id, body, caller, role));
        if (id && sub === 'suspensions' && !subId && m === 'POST') {
          // All checks first, then the MFA code, then the change.
          const input = this.suspensionAction(caller, role, (ctx) => checkSuspend(ctx, id, body), false);
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(this.suspensionAction(caller, role, (ctx) => suspend(ctx, id, input)), 201);
        }
        if (id && sub === 'terminations' && !subId && m === 'POST') {
          // All checks first, then the authenticator code, then the request.
          const input = this.terminationAction(caller, role, (ctx) => checkTerminate(ctx, id, body), false);
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(this.terminationAction(caller, role, (ctx) => requestTermination(ctx, id, input)), 201);
        }
        if (id && sub === 'termination-impact' && m === 'GET') {
          const target = { scope: query.get('scope'), country: query.get('country'), subMerchantId: query.get('subMerchantId') };
          return ok(this.terminationAction(caller, role, (ctx) => impactOf(ctx, readTarget(ctx.db, id, target)), false));
        }
        if (id && sub === 'applications' && m === 'POST') return ok(this.createApplication(id, body, caller, role), 201);
        if (id && sub === 'api-keys' && !subId && m === 'GET') return ok(this.withDb((db) => { this.findMerchant(db, id); return listKeySets(db, id, this.now()); }));
        if (id && sub === 'api-keys' && subId && action === 'share' && m === 'POST') {
          this.requireRole(role, 'cs');
          this.withDb((db) => { const k = findKeySet(db, id, subId, this.now()); if (k.status !== 'ready') fail(409, 'KEY_ALREADY_COLLECTED', { message: 'These keys were already collected. The merchant can roll them in the portal if needed.' }); });
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(await this.shareKeys(id, subId, caller));
        }
        if (id && sub === 'portal-access' && !subId && m === 'GET') return ok(await this.portalAccess(id));
        if (id && sub === 'portal-access' && subId === 'invite' && m === 'POST') return ok(await this.resendPortalInvite(id, caller, role));
        if (id && sub === 'portal-access' && subId === 'transfer' && m === 'POST') {
          const input = this.checkTransfer(id, body, role);
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(await this.transferPortalOwner(id, input, caller, role));
        }
        if (id && sub === 'mcc' && !subId && m === 'PUT') return ok(this.setMcc(id, body, caller, role));
        if (id && sub === 'mcc-requests' && !subId && m === 'POST') return ok(this.requestMccChange(id, body, caller, role), 201);
        if (id && sub === 'mcc-requests' && subId && action === 'decision' && m === 'POST') return ok(this.decideMccChange(id, subId, body, caller, role));
      }
      if (resource === 'applications') {
        if (id && m !== 'GET') this.checkVersion(id, sub, body, m, caller);
        if (id && sub === 'claim' && m === 'POST') return ok(this.claim(id, body, caller, role));
        if (id && sub === 'release' && m === 'POST') return ok(this.release(id, caller, role));
        if (!id && m === 'GET') return ok(this.listApplications(query));
        if (id && !sub && m === 'GET') return ok(this.applicationDetail(id));
        if (id && !sub && m === 'PUT') return ok(this.saveDraft(id, body, caller, role));
        if (id && sub === 'submit' && m === 'POST') return ok(this.submit(id, body, caller, role));
        if (id && sub === 'mcc' && m === 'PUT') return ok(this.setAccountMcc(id, body, caller, role));
        if (id && sub === 'review' && m === 'POST') return ok(await this.review(id, body, caller, role));
        if (id && sub === 'readiness' && m === 'POST') return ok(await this.readiness(id, body, caller, role));
        if (id && sub === 'ipn' && m === 'PUT') return ok(this.setIpn(id, body, caller, role));
        if (id && sub === 'block-list-match' && m === 'POST') return ok(this.continueBlockReview(id, body, caller, role));
        if (id && sub === 'changes' && m === 'POST') return ok(this.changeAction(caller, role, (ctx) => requestCountryChange(ctx, id, body)), 201);
        if (id && sub === 'documents' && subId && action === 'access' && m === 'POST') {
          const db = this.load();
          const history = recordDocumentAccess(db, id, subId, body, { name: caller.name, role }, this.now());
          this.save(db);
          return ok({ history });
        }
        if (id && sub === 'products' && m === 'GET') return ok(this.products(id, role));
        if (id && sub === 'products' && m === 'PUT') {
          // Settlement changes need a current MFA code (5-minute window).
          const db = this.load();
          if (this.settlementChanges(db, this.findApplication(db, id), body)) {
            const denied = await this.stepUp(token, body?.code);
            if (denied) return denied;
          }
          return ok(this.productAction(id, caller, role, (ctx) => ({ message: saveProducts(ctx, body) })));
        }
        if (id && sub === 'pricing' && !subId && m === 'POST') {
          // A USD fixed fee needs a current MFA code (5-minute window).
          if (body?.draft?.technique === 'fixed_fee' && body?.draft?.currency === 'USD') {
            const denied = await this.stepUp(token, body?.code);
            if (denied) return denied;
          }
          return ok(this.productAction(id, caller, role, (ctx) => ({ version: setPricing(ctx, body) })), 201);
        }
        if (id && sub === 'deactivations' && !subId && m === 'POST') {
          // All checks first, then the MFA code, then the change.
          const db = this.load();
          checkDeactivation(this.productContext(db, this.findApplication(db, id), caller, role), body);
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(this.productAction(id, caller, role, (ctx) => ({ deactivation: deactivateMethod(ctx, body) })), 201);
        }
        if (id && sub === 'deactivations' && subId && (action === 'cancel' || action === 'reactivate') && m === 'POST') {
          const db = this.load();
          checkDeactivationAction(this.productContext(db, this.findApplication(db, id), caller, role), subId, action);
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(this.productAction(id, caller, role, (ctx) => ({ deactivation: action === 'cancel' ? cancelDeactivation(ctx, subId) : reactivateMethod(ctx, subId) })));
        }
        if (id && sub === 'pricing' && subId && action === 'cancel' && m === 'POST') return ok(this.productAction(id, caller, role, (ctx) => ({ version: cancelPricing(ctx, subId, body) })));
        if (id && sub === 'charges' && !subId && m === 'POST') return ok(this.productAction(id, caller, role, (ctx) => ({ charge: setCharge(ctx, body) })), 201);
        if (id && sub === 'charges' && subId && action === 'cancel' && m === 'POST') return ok(this.productAction(id, caller, role, (ctx) => ({ charge: cancelCharge(ctx, subId, body) })));
        if (id && sub === 'charges' && subId && action === 'decision' && m === 'POST') {
          // Same order as pricing decisions: checks, then the approver's own MFA code, then the decision.
          const db = this.load();
          checkChargeDecision(this.productContext(db, this.findApplication(db, id), caller, role), subId, body);
          if (!this.opts.auth.verifyCode) fail(503, 'SERVICE_UNAVAILABLE', { message: 'Re-authentication is not available.' });
          try {
            await this.opts.auth.verifyCode!(token, body?.code);
          } catch (e: any) {
            if (e && typeof e.status === 'number' && e.body) return { status: e.status, body: e.body };
            throw e;
          }
          return ok(this.productAction(id, caller, role, (ctx) => ({ charge: decideCharge(ctx, subId, body) })));
        }
        if (id && sub === 'pricing' && subId && action === 'decision' && m === 'POST') {
          // Checks first, then re-authentication with the approver's own MFA code, then the decision.
          const db = this.load();
          checkDecision(this.productContext(db, this.findApplication(db, id), caller, role), subId, body);
          if (!this.opts.auth.verifyCode) fail(503, 'SERVICE_UNAVAILABLE', { message: 'Re-authentication is not available.' });
          try {
            await this.opts.auth.verifyCode!(token, body?.code);
          } catch (e: any) {
            // The auth server's own error (wrong, reused or blocked code): pass its reply through.
            if (e && typeof e.status === 'number' && e.body) return { status: e.status, body: e.body };
            throw e;
          }
          return ok(this.productAction(id, caller, role, (ctx) => ({ version: decidePricing(ctx, subId, body) })));
        }
      }
      if (resource === 'changes' && id?.startsWith('MCR-') && sub === 'decision' && m === 'POST') return ok(legacyChangeView(this.decideMccChange(this.legacyMerchantOf(id), id, body, caller, role)));
      if (resource === 'changes' && id?.startsWith('MCR-') && sub === 'withdraw' && m === 'POST') fail(409, 'INVALID_TRANSITION', { message: `${id} was made before profile changes were combined and can't be withdrawn. Ask Risk to reject it.` });
      if (resource === 'changes' && id && sub === 'decision' && m === 'POST') return ok(this.changeAction(caller, role, (ctx) => decideChange(ctx, id, body)));
      if (resource === 'changes' && id && sub === 'withdraw' && m === 'POST') return ok(this.changeAction(caller, role, (ctx) => withdrawChange(ctx, id)));
      if (resource === 'sub-merchants' && id && m === 'POST') {
        const actions: Record<string, (ctx: SubMerchantContext) => unknown> = {
          submit: (ctx) => submitSubMerchant(ctx, id),
          review: (ctx) => reviewSubMerchant(ctx, id, body),
          checks: (ctx) => setSubMerchantCheck(ctx, id, body),
          'go-live': (ctx) => goLiveSubMerchant(ctx, id),
          'review-start': (ctx) => startSubMerchantReview(ctx, id),
        };
        if (sub && actions[sub]) return ok(this.subMerchantAction(caller, role, actions[sub]));
        // The earlier one-step Suspend / Reactivate of a sub-merchant (now a commercial suspension).
        if (sub === 'lifecycle') return ok(this.legacySubLifecycle(id, body, caller, role));
      }
      if (resource === 'suspensions' && id && m === 'POST') {
        // Checks first, then the MFA code, then the change.
        const steps: Record<string, [(ctx: SuspensionContext) => unknown, (ctx: SuspensionContext) => unknown]> = {
          review: [(ctx) => checkReview(ctx, id, body), (ctx) => reviewSuspension(ctx, id, body)],
          reactivation: [(ctx) => checkReactivation(ctx, id, body), (ctx) => requestReactivation(ctx, id, body)],
          'reactivation/decision': [(ctx) => checkReactivationDecision(ctx, id, body), (ctx) => decideReactivation(ctx, id, body)],
          settlement: [(ctx) => checkSettlementDecision(ctx, id, body), (ctx) => decideSettlement(ctx, id, body)],
          'settlement/request': [() => null, (ctx) => requestSettlementRelease(ctx, id)],
        };
        const step = steps[[sub, subId].filter(Boolean).join('/')];
        if (step) {
          this.suspensionAction(caller, role, step[0], false);
          if (sub !== 'settlement' || subId !== 'request') {
            const denied = await this.stepUp(token, body?.code);
            if (denied) return denied;
          }
          return ok(this.suspensionAction(caller, role, step[1]));
        }
      }
      if (resource === 'terminations' && id && m === 'POST') {
        // Checks first, then the authenticator code, then the change. Withdraw and the simulated
        // day-90 move need no code.
        const steps: Record<string, [((ctx: TerminationContext) => unknown) | null, (ctx: TerminationContext) => unknown]> = {
          decision: [(ctx) => checkTerminationDecision(ctx, id, body), (ctx) => decideTermination(ctx, id, body)],
          'final-payment': [(ctx) => checkFinalPayment(ctx, id, body), (ctx) => makeFinalPayment(ctx, id, body)],
          withdraw: [null, (ctx) => withdrawTermination(ctx, id)],
          'simulate-day-90': [null, (ctx) => simulateDay90(ctx, id)],
        };
        const step = sub ? steps[sub] : undefined;
        if (step) {
          if (step[0]) {
            this.terminationAction(caller, role, step[0], false);
            const denied = await this.stepUp(token, body?.code);
            if (denied) return denied;
          }
          return ok(this.terminationAction(caller, role, step[1]));
        }
      }
      if (resource === 'block-list') {
        if (!id && m === 'GET') return ok(blockListView(this.load(), role, query));
        if (id && sub === 'removal' && !subId && m === 'POST') {
          checkRemoval(this.load(), role, id, body);
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(this.withDb((db) => requestRemoval(db, caller, role, this.now(), id, body)));
        }
        if (id && sub === 'removal' && subId === 'decision' && m === 'POST') {
          checkRemovalDecision(this.load(), caller, role, id, body);
          const denied = await this.stepUp(token, body?.code);
          if (denied) return denied;
          return ok(this.withDb((db) => decideRemoval(db, caller, role, this.now(), id, body)));
        }
      }
      if (resource === 'approvals' && !id && m === 'GET') {
        const db = this.load();
        return ok(approvalsFor(db, role, [...(this.opts.extraApprovals?.() ?? []), ...terminationApprovals(db, this.now()), ...blockApprovals(db)]));
      }
      if (resource === 'pricing' && !sub && m === 'GET') {
        const country = str(query.get('country'), 2).toUpperCase() || null;
        const corridor = country && ONBOARDING_COUNTRIES[country] ? country : null;
        if (id === 'approvals') return ok(pricingApprovals(this.load(), role, caller, this.now(), corridor));
        if (!corridor && (id === 'merchants' || id === 'sub-merchants' || id === 'history')) fail(422, 'COUNTRY_NOT_SUPPORTED', { message: 'Choose a corridor: Malaysia, Indonesia or Vietnam.' });
        if (id === 'merchants') return ok(merchantPricingList(this.load(), role, corridor!, this.now()));
        if (id === 'sub-merchants') return ok(subMerchantPricing(this.load(), corridor!, this.now()));
        if (id === 'history') return ok(mdrHistory(this.load(), corridor!, this.now()));
      }
      if (resource === 'pricing' && id === 'audit' && !sub && m === 'GET') return ok(pricingAuditLog(this.load()));
      if (resource === 'notifications') {
        if (!id && m === 'GET') return ok(this.load().notifications);
        if (id === 'read' && m === 'POST') return ok(this.markRead(body, role));
      }
      return fail(404, 'NOT_FOUND');
    } catch (e) {
      if (e instanceof ApiError) return { status: e.status, body: e.body };
      throw e;
    }
  }

  // -------------------------------------------------------------- merchants

  private listMerchants(): MerchantSummary[] {
    const db = this.load();
    return db.merchants
      .map((m) => {
        const apps = db.applications.filter((a) => a.merchantId === m.id).map((a) => this.summary(db, a, m));
        const lastUpdatedAt = Math.max(m.updatedAt, ...apps.map((a) => a.updatedAt));
        const subMerchantCount = (db.entities ?? []).filter((e) => e.gmid === m.id && e.kind === 'sub').length;
        return { ...this.withStatus(db, m), applications: apps, lastUpdatedAt, subMerchantCount };
      })
      .sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
  }

  private merchantDetail(id: string): MerchantDetail {
    const db = this.load();
    const m = this.findMerchant(db, id);
    return {
      merchant: this.withStatus(db, m),
      applications: db.applications.filter((a) => a.merchantId === m.id).sort((a, b) => a.createdAt - b.createdAt),
      lifecycleEvents: (db.lifecycleEvents ?? []).filter((e) => e.merchantId === id).sort((a, b) => b.at - a.at),
      mids: (db.mids ?? []).filter((x) => x.gmid === m.id).map(toMidView),
      mccEvents: (db.mccEvents ?? []).filter((e) => e.merchantId === m.id).sort((a, b) => b.at - a.at),
      mccRequest: (db.mccRequests ?? []).find((r) => r.merchantId === m.id && r.status === 'pending') ?? null,
      mccChangeNeedsRisk: this.riskApproved(db, m.id),
      // Older MCC-only requests show as profile changes, so Risk decides them in the same place.
      pendingChanges: [
        ...(db.changeRequests ?? []).filter((r) => r.merchantId === m.id && r.status === 'pending').map(toChangeView),
        ...(db.mccRequests ?? []).filter((r) => r.merchantId === m.id && r.status === 'pending').map(legacyChangeView),
      ],
      // One profile history: direct edits, profile change requests and the MCC history.
      profileEvents: [...(db.profileEvents ?? []).filter((e) => e.merchantId === m.id), ...(db.mccEvents ?? []).filter((e) => e.merchantId === m.id).map(mccHistoryAsProfile)].sort((a, b) => b.at - a.at),
      subMerchants: subMerchantsOf(db, m.id, this.now()),
      suspensions: suspensionsOf(db, m.id),
      terminations: terminationsOf({ db, balances: this.opts.balances ?? null, now: this.now() }, m.id),
      terminationEffects: {
        countries: Object.fromEntries(db.applications.filter((a) => a.merchantId === m.id && a.status === 'operational').map((a) => [a.country, terminationEffect(db, m.id, a.country, null)])),
        subMerchants: Object.fromEntries((db.entities ?? []).filter((e) => e.gmid === m.id && e.kind === 'sub').map((e) => [e.id, terminationEffect(db, m.id, e.country ?? null, e.id)])),
      },
      effects: {
        countries: Object.fromEntries(db.applications.filter((a) => a.merchantId === m.id && a.status === 'operational').map((a) => [a.country, effectFor(db, m.id, a.country, null)])),
        subMerchants: Object.fromEntries((db.entities ?? []).filter((e) => e.gmid === m.id && e.kind === 'sub' && e.country).map((e) => [e.id, effectFor(db, m.id, e.country!, e.id)])),
      },
    };
  }

  /** Runs a suspension step with a context; `save` false for checks that must not write. */
  private suspensionAction<T>(caller: Caller, role: StaffRole, run: (ctx: SuspensionContext) => T, save = true): T {
    if (save && this.upgradePending) fail(503, 'MIGRATION_PENDING', { message: 'Merchant data could not be upgraded yet. Nothing has changed; try again shortly.' });
    const db = this.load();
    const result = run({
      db,
      caller,
      role,
      now: this.now(),
      notify: (event, merchant, audience, title, body, extraTo = []) => {
        db.notifications.unshift({
          id: `NT-${db.seq.notification++}`, at: this.now(), event, title, body, applicationId: '', merchantId: merchant.id, audience,
          email: { to: [...audience.filter((a): a is Exclude<StaffRole, 'finops'> => a !== 'finops').map((a) => TEAM_MAILBOX[a]), ...(audience.includes('finops') ? ['finops@mobi.xyz'] : []), ...extraTo], subject: `[Mobi Global Platform] ${title}`, status: 'simulated' },
          readBy: [],
        });
        db.notifications = db.notifications.slice(0, 300);
      },
    });
    if (save) this.save(db);
    return result;
  }

  /** Runs a termination step with a context; `save` false for checks that must not write. One load, one save: all or nothing. */
  private terminationAction<T>(caller: Caller, role: StaffRole, run: (ctx: TerminationContext) => T, save = true): T {
    if (save && this.upgradePending) fail(503, 'MIGRATION_PENDING', { message: 'Merchant data could not be upgraded yet. Nothing has changed; try again shortly.' });
    const db = this.load();
    const result = run({
      db,
      caller,
      role,
      now: this.now(),
      balances: this.opts.balances ?? null,
      notify: (event, merchant, audience, title, body, extraTo = []) => {
        db.notifications.unshift({
          id: `NT-${db.seq.notification++}`, at: this.now(), event, title, body, applicationId: '', merchantId: merchant.id, audience,
          email: { to: [...audience.filter((a): a is Exclude<StaffRole, 'finops'> => a !== 'finops').map((a) => TEAM_MAILBOX[a]), ...(audience.includes('finops') ? ['finops@mobi.xyz'] : []), ...extraTo], subject: `[Mobi Global Platform] ${title}`, status: 'simulated' },
          readBy: [],
        });
        db.notifications = db.notifications.slice(0, 300);
      },
    });
    if (save) this.save(db);
    return result;
  }

  /** Risk: a director / owner ID matched the block list; Continue review (the Reject decision stays in Review). */
  private continueBlockReview(id: string, body: any, caller: Caller, role: StaffRole): CountryApplication {
    this.requireRole(role, 'risk');
    const db = this.load();
    const app = this.findApplication(db, id);
    if (!app.blockListMatch || app.blockListMatch.status !== 'open') fail(409, 'INVALID_TRANSITION', { message: 'There is no block list match to review.' });
    if (body?.decision !== 'continue') fail(400, 'VALIDATION_FAILED', { message: 'Choose Continue review, or reject the application in the Review panel.' });
    const note = str(body?.note, 500).trim();
    if (note.length < 10) fail(400, 'VALIDATION_FAILED', { message: 'Say why the review can continue (at least 10 characters).' });
    app.blockListMatch = { ...app.blockListMatch!, status: 'continued', by: caller.name, at: this.now(), note };
    this.event(app, caller, role, 'Block list match reviewed: continue review', null, null, note);
    this.save(db);
    return app;
  }

  /** The earlier one-step Suspend / Reactivate of a sub-merchant, kept for older screens and tests. */
  private legacySubLifecycle(id: string, body: any, caller: Caller, role: StaffRole) {
    const action = body?.action;
    const reason = str(body?.reason, 500).trim();
    if (action !== 'suspend' && action !== 'reactivate') fail(400, 'VALIDATION_FAILED', { message: 'Choose a valid lifecycle action.' });
    if (reason.length < 5) fail(400, 'VALIDATION_FAILED', { message: 'Enter a reason with at least 5 characters.' });
    if (action === 'suspend' && role !== 'cs' && role !== 'risk') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Customer Support or Risk can suspend a sub-merchant.' });
    if (action === 'reactivate' && role !== 'risk') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Risk can reactivate a suspended sub-merchant.' });
    return this.suspensionAction(caller, role, (ctx) => {
      const subEntity = (ctx.db.entities ?? []).find((e) => e.id === id && e.kind === 'sub');
      if (!subEntity) fail(404, 'NOT_FOUND', { message: 'Sub-merchant not found.' });
      if (subEntity!.status === 'rejected') fail(409, 'INVALID_TRANSITION', { message: 'A rejected sub-merchant cannot be suspended or reactivated.' });
      if (action === 'suspend') legacySuspend(ctx, subEntity!.gmid, reason, id);
      else if (!legacyReactivate(ctx, subEntity!.gmid, reason, id)) {
        if (subEntity!.lifecycleStatus !== 'suspended') fail(409, 'INVALID_TRANSITION', { message: 'Only a suspended sub-merchant can be reactivated.' });
        subEntity!.lifecycleStatus = 'active';
        subEntity!.lifecycleReason = null;
      }
      return subMerchantView(ctx.db, subEntity!, ctx.now);
    });
  }

  private createMerchant(body: any, caller: Caller, role: StaffRole): GlobalMerchant {
    this.requireRole(role, 'cs');
    const input = this.readMerchantInput(body);
    const db = this.load();

    // Block list: a terminated company can't come back with the same registration number.
    checkBlockList(db, { registrations: [input.registrationNumber], bankAccounts: [], personIds: [] });
    // Hard stop: the same registration number in the same country is the same organisation.
    const sameReg = input.registrationNumber ? db.merchants.find((x) => x.registrationCountry === input.registrationCountry && normReg(x.registrationNumber) === normReg(input.registrationNumber)) : undefined;
    if (sameReg) {
      fail(409, 'DUPLICATE_MERCHANT', { existingMerchantId: sameReg.id, message: `${sameReg.legalName} (${sameReg.id}) already uses this registration number.` });
    }
    // Soft stop: a similar name, or the same contact email or phone, may mean the same organisation.
    // Never blocks on its own: CS confirms with a reason, which is kept and shown to Risk.
    const matches: { kind: 'name' | 'email' | 'phone'; merchant: MerchantRecord }[] = [];
    const sameName = db.merchants.find((x) => normName(x.legalName) === normName(input.legalName));
    if (sameName) matches.push({ kind: 'name', merchant: sameName });
    const sameEmail = db.merchants.find((x) => normEmail(x.primaryContact.email) === normEmail(input.primaryContact.email));
    if (sameEmail) matches.push({ kind: 'email', merchant: sameEmail });
    const samePhone = normPhone(input.primaryContact.phone) ? db.merchants.find((x) => normPhone(x.primaryContact.phone) === normPhone(input.primaryContact.phone)) : undefined;
    if (samePhone) matches.push({ kind: 'phone', merchant: samePhone });
    const describeMatches = matches.map((x) => ({ kind: x.kind, merchantId: x.merchant.id, legalName: x.merchant.legalName, status: x.merchant.lifecycleStatus ?? 'active' }));
    const sentenceFor = (x: (typeof matches)[number]) =>
      `${{ name: 'Similar name', email: 'Same contact email', phone: 'Same contact phone' }[x.kind]}: ${x.merchant.legalName} (${x.merchant.id}).`;
    const duplicateReason = str(body?.duplicateReason, 300).trim();
    let override: MerchantRecord['duplicateOverride'] = null;
    if (matches.length) {
      if (body?.confirmNotDuplicate !== true) {
        fail(409, 'POSSIBLE_DUPLICATE', { existingMerchantId: matches[0].merchant.id, matches: describeMatches, message: matches.map(sentenceFor).join(' ') });
      }
      if (duplicateReason.length < 5) {
        fail(422, 'VALIDATION_FAILED', { matches: describeMatches, errors: [{ section: 'business', field: 'duplicateReason', message: 'Say why this is a different organisation (at least 5 characters). Risk will see it.' }] });
      }
      override = { reason: duplicateReason, by: caller.name, at: this.now(), matches: matches.map(sentenceFor) };
    }

    const now = this.now();
    const merchant: MerchantRecord = {
      id: `GM-${db.seq.merchant++}`,
      legalName: input.legalName,
      registrationCountry: input.registrationCountry,
      registrationNumber: input.registrationNumber,
      primaryContact: input.primaryContact,
      linkedAccountId: null,
      ...(override ? { duplicateOverride: override } : {}),
      createdAt: now,
      updatedAt: now,
      createdBy: caller.name,
      demo: false,
    };
    db.merchants.push(merchant);
    this.save(db);
    return this.withStatus(db, merchant);
  }

  /**
   * The earlier one-step Suspend / Reactivate (reason only), kept for older screens and tests. It now
   * records a commercial suspension of the whole merchant with no payment controls; the Suspend sheet
   * uses /suspensions with type, scope and controls.
   */
  private updateMerchantLifecycle(id: string, body: any, caller: Caller, role: StaffRole): GlobalMerchant {
    const action = body?.action;
    const reason = str(body?.reason, 500).trim();
    if (action !== 'suspend' && action !== 'reactivate') fail(400, 'VALIDATION_FAILED', { message: 'Choose a valid lifecycle action.' });
    if (reason.length < 5) fail(400, 'VALIDATION_FAILED', { message: 'Enter a reason with at least 5 characters.' });
    if (action === 'suspend' && role !== 'cs' && role !== 'risk') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Customer Support or Risk can suspend a merchant.' });
    if (action === 'reactivate' && role !== 'risk') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Risk can reactivate a suspended merchant.' });
    return this.suspensionAction(caller, role, (ctx) => {
      const merchant = this.findMerchant(ctx.db, id);
      if (action === 'suspend') {
        if ((merchant.lifecycleStatus ?? 'active') === 'suspended') fail(409, 'INVALID_TRANSITION', { message: 'This merchant is already suspended.' });
        legacySuspend(ctx, id, reason);
      } else if (!legacyReactivate(ctx, id, reason)) {
        // Suspended before suspension records existed: reactivate the lifecycle fields directly.
        if ((merchant.lifecycleStatus ?? 'active') !== 'suspended') fail(409, 'INVALID_TRANSITION', { message: 'Only a suspended merchant can be reactivated.' });
        merchant.lifecycleStatus = 'active';
        merchant.lifecycleReason = null;
        merchant.lifecycleUpdatedAt = ctx.now;
        merchant.lifecycleUpdatedBy = caller.name;
        (ctx.db.lifecycleEvents ??= []).unshift({ at: ctx.now, action: 'reactivated', by: caller.name, role, reason, fromStatus: 'suspended', toStatus: 'active', merchantId: id });
      }
      return this.withStatus(ctx.db, merchant);
    });
  }

  /**
   * Direct profile edits by Customer Support, always recorded. Contact details can change at any
   * time. Once Risk has approved the merchant, the legal identity changes only through a change
   * request that Risk approves.
   */
  private updateMerchant(id: string, body: any, caller: Caller, role: StaffRole): GlobalMerchant {
    this.requireRole(role, 'cs');
    const db = this.load();
    const m = this.findMerchant(db, id);
    const input = this.readMerchantInput({ ...m, ...body });
    const before = { legalName: m.legalName, registrationCountry: m.registrationCountry, registrationNumber: m.registrationNumber };
    const after = { legalName: input.legalName, registrationCountry: input.registrationCountry, registrationNumber: input.registrationNumber };
    const identity = describeChange('identity', before, after);
    if (identity.length && this.riskApproved(db, m.id)) {
      fail(409, 'CHANGE_REQUEST_REQUIRED', { message: `${m.legalName} has been approved by Risk, so its legal identity can only change through a request that Risk approves.` });
    }
    const clash = !input.registrationNumber ? undefined : db.merchants.find((x) => x.id !== m.id && x.registrationCountry === input.registrationCountry && normReg(x.registrationNumber) === normReg(input.registrationNumber));
    if (clash) fail(409, 'DUPLICATE_MERCHANT', { existingMerchantId: clash.id, message: `${clash.legalName} (${clash.id}) already uses this registration number.` });
    const contact: FieldChange[] = (['name', 'email', 'phone'] as const)
      .filter((k) => m.primaryContact[k] !== input.primaryContact[k])
      .map((k) => ({ field: `primaryContact.${k}`, label: { name: 'Main contact', email: 'Email', phone: 'Phone' }[k], from: m.primaryContact[k] || 'Not set', to: input.primaryContact[k] || 'Not set' }));
    if (!identity.length && !contact.length) return this.withStatus(db, m);
    const now = this.now();
    Object.assign(m, { ...after, primaryContact: input.primaryContact, updatedAt: now });
    if (identity.length) profileEvent(db, { at: now, merchantId: m.id, action: 'identity_updated', changes: identity, reason: null, by: caller.name, role, requestId: null, comment: null });
    if (contact.length) profileEvent(db, { at: now, merchantId: m.id, action: 'contact_updated', changes: contact, reason: null, by: caller.name, role, requestId: null, comment: null });
    this.save(db);
    return this.withStatus(db, m);
  }

  /** Runs a sub-merchant action and saves it with its history and notifications in one write. */
  private subMerchantAction<T>(caller: Caller, role: StaffRole | 'merchant', run: (ctx: SubMerchantContext) => T): T {
    if (this.upgradePending) fail(503, 'MIGRATION_PENDING', { message: 'Merchant data could not be upgraded yet. Nothing has changed; try again shortly.' });
    const db = this.load();
    const result = run({
      db,
      caller,
      role,
      now: this.now(),
      strict: this.strict,
      notify: (event, merchant, audience, title, body) => {
        db.notifications.unshift({
          id: `NT-${db.seq.notification++}`, at: this.now(), event, title, body, applicationId: '', merchantId: merchant.id, audience,
          email: { to: audience.filter((a): a is Exclude<StaffRole, 'finops'> => a !== 'finops').map((a) => TEAM_MAILBOX[a]), subject: `[Mobi Global Platform] ${title}`, status: 'simulated' },
          readBy: [],
        });
        db.notifications = db.notifications.slice(0, 300);
      },
    });
    this.save(db);
    return result;
  }

  /** Runs a change-request action and saves it with its history entries and notifications in one write. */
  private changeAction<T>(caller: Caller, role: StaffRole, run: (ctx: ChangeContext) => T): T {
    const db = this.load();
    const result = run({
      db,
      caller,
      role,
      now: this.now(),
      readData: (country, raw) => this.readData(country, raw),
      recordApp: (app, text, comment) => this.event(app, caller, role, text, null, null, comment),
      mcc: {
        check: (merchantId, code) => {
          const { entry, restricted } = this.readMccChoice(db, merchantId, code);
          return { mcc: { code: entry.code, description: entry.description }, restrictedIn: restricted };
        },
        assign: (merchant, code, requestId) => {
          const { entry, catalogue } = this.readMccChoice(db, merchant.id, code);
          merchant.mcc = { ...this.assignedMcc(entry, catalogue, this.now(), caller.name), viaRequest: requestId };
        },
        legacyPending: (merchantId) => (db.mccRequests ?? []).find((r) => r.merchantId === merchantId && r.status === 'pending')?.id ?? null,
      },
      notify: (event, merchant, app, audience, title, body) => {
        db.notifications.unshift({
          id: `NT-${db.seq.notification++}`, at: this.now(), event, title, body, applicationId: app?.id ?? '', merchantId: merchant.id, ...(app ? { country: app.country } : {}), audience,
          email: { to: audience.filter((a): a is Exclude<StaffRole, 'finops'> => a !== 'finops').map((a) => TEAM_MAILBOX[a]), subject: `[Mobi Global Platform] ${title}`, status: 'simulated' },
          readBy: [],
        });
        db.notifications = db.notifications.slice(0, 300);
      },
    });
    this.save(db);
    return result;
  }

  private readMerchantInput(body: any): CreateMerchantRequest {
    const errors: FieldIssue[] = [];
    const issue = (field: string, message: string) => errors.push({ section: 'business', field, message });
    const legalName = str(body?.legalName).trim();
    const registrationCountry = str(body?.registrationCountry, 2).toUpperCase();
    const registrationNumber = str(body?.registrationNumber, 40).trim();
    const c = body?.primaryContact ?? {};
    const primaryContact = { name: str(c.name, 120).trim(), email: str(c.email, 254).trim(), phone: str(c.phone, 30).trim() };

    if (!legalName) issue('legalName', 'Enter the registered legal name.');
    else if (legalName.length > 160) issue('legalName', 'Use 160 characters or fewer.');
    if (!REGISTRATION_COUNTRIES.some((x) => x.code === registrationCountry)) issue('registrationCountry', 'Select the country of registration.');
    else {
      const regError = validateRegistrationNumber(registrationCountry, registrationNumber);
      if (regError) issue('registrationNumber', regError);
    }
    if (!primaryContact.name) issue('primaryContact.name', 'Enter the primary contact name.');
    if (!isEmail(primaryContact.email)) issue('primaryContact.email', 'Enter a valid email address, e.g. name@company.com');
    if (!isPhone(primaryContact.phone)) issue('primaryContact.phone', 'Enter a valid phone number including the country code.');
    if (errors.length && this.strict) fail(422, 'VALIDATION_FAILED', { errors });
    // Guided mode: keep what was entered and fill only what a record can't exist without.
    return {
      legalName: legalName.slice(0, 160) || 'Untitled merchant',
      registrationCountry: REGISTRATION_COUNTRIES.some((x) => x.code === registrationCountry) ? registrationCountry : 'MY',
      registrationNumber,
      primaryContact,
    };
  }

  // ----------------------------------------------------------- applications

  private listApplications(query: URLSearchParams): ApplicationSummary[] {
    const db = this.load();
    const statuses = query.get('status')?.split(',').filter(Boolean) ?? [];
    return db.applications
      .filter((a) => !statuses.length || statuses.includes(a.status))
      .map((a) => this.summary(db, a, this.findMerchant(db, a.merchantId)))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private applicationDetail(id: string): ApplicationDetail {
    const db = this.load();
    const application = this.findApplication(db, id);
    const mid = (db.mids ?? []).find((x) => x.applicationId === application.id);
    const issue = mid ? undefined : migrationFlags(db).find((f) => f.recordId === application.id && f.reason !== 'NO_REGION' && f.reason !== 'ORPHAN_APPLICATION');
    return {
      application,
      merchant: this.withStatus(db, this.findMerchant(db, application.merchantId)),
      mid: mid ? toMidView(mid) : null,
      midIssue: application.status === 'operational' && !mid ? (issue?.detail ?? 'No live MID has been assigned.') : null,
      mccChangeNeedsRisk: this.riskApproved(db, application.merchantId),
      countryTerminated: terminationEffect(db, application.merchantId, application.country, null).terminated,
      productGaps: application.status === 'cs_configuration' ? onboardingGaps(db, application, this.now()) : null,
      ipnMethods: this.ipnMethods(db, application),
      changes: (db.changeRequests ?? []).filter((r) => r.applicationId === application.id).sort((a, b) => b.requestedAt - a.requestedAt).map(toChangeView),
      accountContext: this.accountContext(db, application),
    };
  }

  /** The merchant's other accounts, and other records sharing this account's bank account or company number (for Risk). */
  private accountContext(db: MerchantDb, app: CountryApplication): AccountContext {
    const merchant = this.findMerchant(db, app.merchantId);
    const live = db.applications.filter((a) => a.status !== 'rejected' && a.id !== app.id);
    const siblings = live
      .filter((a) => a.merchantId === app.merchantId)
      .map((a) => ({ id: a.id, name: accountNameOf(a), country: a.country, status: a.status, company: companyOf(merchant, a).legalName, mid: (db.mids ?? []).find((x) => x.applicationId === a.id)?.mid ?? null }));
    const duplicates: string[] = [];
    const norm = (v: unknown) => String(v ?? '').replace(/[\s-]/g, '').toLowerCase();
    const acct = norm(app.data.bank['accountNumber']);
    // "Company's “Business” (APP-…)", shortened when the business carries the company's own name.
    const label = (a: CountryApplication) => {
      const owner = a.merchantId === app.merchantId ? 'this merchant' : this.findMerchant(db, a.merchantId).legalName;
      const name = accountNameOf(a);
      return name === owner ? `${name} (${a.id})` : `${owner}'s “${name}” (${a.id})`;
    };
    // One line per kind of match, however many records share it.
    const sentence = (what: string, hits: CountryApplication[]) =>
      hits.length === 1 ? `The ${what} is also used by ${label(hits[0])}.` : `The ${what} is also used by ${hits.length} other businesses: ${hits.slice(0, -1).map(label).join(', ')} and ${label(hits[hits.length - 1])}.`;
    if (acct) {
      const hits = live.filter((x) => x.country === app.country && norm(x.data.bank['accountNumber']) === acct);
      if (hits.length) duplicates.push(sentence('settlement bank account', hits));
    }
    const reg = norm(app.account?.legalEntity ? app.account.legalEntity.registrationNumber : app.data.business.localRegistrationNumber);
    if (reg) {
      const hits = live.filter((a) => {
        if (a.country !== app.country || a.merchantId === app.merchantId) return false;
        const other = norm(a.account?.legalEntity ? a.account.legalEntity.registrationNumber : a.data.business.localRegistrationNumber || (registeredInCountry(this.findMerchant(db, a.merchantId), a.country) ? this.findMerchant(db, a.merchantId).registrationNumber : ''));
        return !!other && other === reg;
      });
      if (hits.length) duplicates.push(sentence('company registration number', hits));
    }
    // Same main contact (email or phone) as another Global Merchant: a linked-merchant signal, never a decision.
    const email = normEmail(merchant.primaryContact.email);
    const phone = normPhone(merchant.primaryContact.phone);
    for (const o of db.merchants) {
      if (o.id === merchant.id) continue;
      const shared = [email && normEmail(o.primaryContact.email) === email ? 'email' : '', phone && normPhone(o.primaryContact.phone) === phone ? 'phone' : ''].filter(Boolean);
      if (!shared.length) continue;
      const rejected = db.applications.some((a) => a.merchantId === o.id && a.status === 'rejected');
      const state = o.lifecycleStatus === 'terminated' ? ' This merchant was terminated.' : o.lifecycleStatus === 'suspended' ? ' This merchant is suspended.' : rejected ? ' This merchant has a rejected application.' : '';
      duplicates.push(`The main contact ${shared.join(' and ')} is also used by ${o.legalName} (${o.id}).${state}`);
    }
    if (merchant.duplicateOverride) duplicates.push(`Customer Support created this merchant after a possible-duplicate warning (${merchant.duplicateOverride.matches.join(' ')}) and said: “${merchant.duplicateOverride.reason}”.`);
    return { siblings, duplicates };
  }

  /**
   * The company a business is for, from its form: the merchant's (global profile) unless the
   * registered name, or (for a merchant registered in this country) the registration number,
   * differs. A different company gets its own full KYB in the same application.
   */
  private syncCompany(app: CountryApplication, merchant: MerchantRecord, caller: Caller, role: StaffRole) {
    const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
    const name = app.data.business.legalName?.trim() || merchant.legalName;
    const reg = app.data.business.localRegistrationNumber.trim();
    const sameName = norm(name) === norm(merchant.legalName);
    const sameReg = !registeredInCountry(merchant, app.country) || !reg || norm(reg) === norm(merchant.registrationNumber);
    const before = app.account?.legalEntity?.legalName ?? null;
    if (sameName && sameReg) {
      if (app.account?.legalEntity) app.account.legalEntity = null;
    } else {
      app.account = { name: app.account?.name ?? '', ...app.account, legalEntity: { legalName: name, registrationNumber: reg } };
    }
    const after = app.account?.legalEntity?.legalName ?? null;
    if (before !== after) {
      const carried = [app.data.directors?.length ? 'directors' : '', app.data.bank && Object.values(app.data.bank).some(Boolean) ? 'bank details' : '', app.data.documents?.length ? 'documents' : ''].filter(Boolean);
      app.companyChangeWarning = carried.length ? `The company changed. Check that the ${carried.join(', ')} already entered belong to ${after ?? merchant.legalName}. Nothing was cleared.` : null;
    }
    if (before !== after) this.event(app, caller, role, after ? `Different company: ${after} (full KYB)` : `Company set to ${merchant.legalName} (the merchant's)`, null, null);
  }

  /** A business's own MCC (draft or returned). The merchant's first business uses the merchant's MCC. */
  private setAccountMcc(id: string, body: any, caller: Caller, role: StaffRole): CountryApplication {
    this.requireRole(role, 'cs');
    const db = this.load();
    const app = this.findApplication(db, id);
    if (!app.account) fail(409, 'INVALID_TRANSITION', { message: "This is the merchant's main account: its MCC is the merchant's." });
    if (!EDITABLE.includes(app.status)) fail(409, 'INVALID_TRANSITION', { message: "The account's MCC can be changed while the application is a draft or returned." });
    const code = str(body?.code, 4);
    const entry = this.catalogue().entries.find((e) => e.code === code) ?? fail(422, 'VALIDATION_FAILED', { message: 'Choose an MCC from the list.' });
    const before = app.account!.mcc?.code ?? null;
    app.account!.mcc = { code: entry.code, description: entry.description };
    app.updatedAt = this.now();
    if (before !== entry.code) this.event(app, caller, role, `Account MCC set to ${entry.code} – ${entry.description}`, null, null);
    this.save(db);
    return app;
  }

  private createApplication(merchantId: string, body: any, caller: Caller, role: StaffRole): CountryApplication {
    this.requireRole(role, 'cs');
    const db = this.load();
    const merchant = this.findMerchant(db, merchantId);
    this.requireNotSuspended(merchant, 'start a new application');
    const country = str(body?.country, 2).toUpperCase();
    const cfg = ONBOARDING_COUNTRIES[country];
    if (!cfg) fail(422, 'COUNTRY_NOT_SUPPORTED', { message: 'Onboarding is not available for this country.' });
    if (cfg.onboardingEnabled === false) fail(422, 'COUNTRY_NOT_SUPPORTED', { message: `New applications for ${cfg.name} are paused for this country.` });
    // Several merchant accounts per country: each one is a full application with its own MID. The
    // first may be unnamed (the main account); every further one needs a unique account name.
    const accountName = str(body?.accountName, BUSINESS_NAME_MAX + 50).trim();
    const different = body?.company === 'different';
    let account: CountryApplication['account'] = null;
    if (accountName || different) {
      if (accountName.length < BUSINESS_NAME_MIN || accountName.length > BUSINESS_NAME_MAX) {
        fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'business', field: 'accountName', message: `Name the business, ${BUSINESS_NAME_MIN} to ${BUSINESS_NAME_MAX} characters, e.g. "Online store" or the brand.` }] });
      }
      let legalEntity: { legalName: string; registrationNumber: string } | null = null;
      if (different) {
        const legalName = str(body?.legalName, 160).trim();
        const registrationNumber = str(body?.registrationNumber, 40).trim();
        const errors = [
          ...(legalName.length < 2 ? [{ section: 'business' as const, field: 'legalName', message: 'Enter the registered company name.' }] : []),
          ...(registrationNumber.length < 3 ? [{ section: 'business' as const, field: 'registrationNumber', message: 'Enter the company registration number.' }] : []),
        ];
        if (errors.length) fail(422, 'VALIDATION_FAILED', { errors });
        legalEntity = { legalName, registrationNumber };
      }
      account = { name: accountName, legalEntity, mcc: merchant.mcc ? { code: merchant.mcc.code, description: merchant.mcc.description } : null };
    }
    const accountMcc = account?.mcc ?? merchant.mcc;
    if (accountMcc && mccCountryCheck(this.catalogue(), accountMcc.code, [country]).unavailable.length) {
      fail(422, 'MCC_NOT_AVAILABLE', { message: `MCC ${accountMcc.code} is not available in ${cfg.name}. ${account ? 'Choose another MCC for this account in the form.' : `It's ${merchant.legalName}'s MCC, so it can't apply there.`}` });
    }

    const liveBusinesses = db.applications.filter((a) => a.merchantId === merchantId && a.status !== 'rejected').length;
    if (liveBusinesses >= MAX_BUSINESSES_PER_MERCHANT) {
      fail(409, 'BUSINESS_LIMIT_REACHED', { message: `${merchant.legalName} already has ${liveBusinesses} businesses, the most one Global Merchant can have (${MAX_BUSINESSES_PER_MERCHANT}).` });
    }
    const existing = db.applications.filter((a) => a.merchantId === merchantId && a.country === country);
    const open = existing.filter((a) => a.status !== 'rejected');
    if (open.length && !account) {
      fail(409, 'APPLICATION_EXISTS', { existingApplicationId: open[0].id, message: `${merchant.legalName} already has an account in ${cfg.name} (${open[0].id}). To open another one, give it an account name.` });
    }
    const sameName = (a: CountryApplication) => normaliseBusinessName(accountNameOf(a)) === normaliseBusinessName(accountName || merchant.legalName);
    const clash = open.find(sameName);
    if (clash) fail(409, 'ACCOUNT_EXISTS', { existingApplicationId: clash.id, message: `${merchant.legalName} already has an account called “${accountNameOf(clash)}” in ${cfg.name}.` });
    const previous = existing.filter((a) => a.status === 'rejected' && sameName(a)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;

    const { data, prefill } = this.prefill(db, merchant, country, account);
    const now = this.now();
    const app: CountryApplication = {
      id: `APP-${new Date(now).getUTCFullYear()}-${String(db.seq.application++).padStart(4, '0')}`,
      merchantId,
      entityId: parentEntityOf(db.entities ?? [], merchantId)?.id,
      country,
      regionCode: regionForCountry(country) ?? undefined,
      currency: cfg.currency,
      status: 'draft',
      data,
      prefill,
      submittedProfile: null,
      corrections: null,
      verification: null,
      readiness: newReadiness(),
      previousApplicationId: previous?.id ?? null,
      ...(account ? { account } : {}),
      submissionCount: 0,
      createdAt: now,
      updatedAt: now,
      createdBy: caller.name,
      history: [],
      demo: false,
    };
    this.event(app, caller, role, `${previous ? `Application created (new attempt after rejected ${previous.id})` : 'Application created'}${account ? ` · business “${account.name}”${account.legalEntity ? ` for ${account.legalEntity.legalName}` : ''}` : ''}`, null, 'draft');
    db.applications.push(app);
    merchant.updatedAt = now;
    this.save(db);
    return app;
  }

  /** Copies reusable information so it is not collected twice. Bank details and documents are always country-specific. */
  private prefill(db: MerchantDb, profile: MerchantRecord, country: string, account: CountryApplication['account'] = null): { data: ApplicationData; prefill: PrefillSource[] } {
    const data = emptyApplicationData(country);
    const prefill: PrefillSource[] = [];
    const fromProfile = (field: string) => prefill.push({ field, from: 'global_profile' });
    // A different company: its own name and registration number, nothing from the group's company.
    const merchant = companyOf(profile, { account });

    data.business.tradingName = account?.name && !account.legalEntity ? account.name : merchant.legalName;
    if (!account?.legalEntity && !account?.name) fromProfile('business.tradingName');
    if (account?.legalEntity) data.business.localRegistrationNumber = account.legalEntity.registrationNumber;
    data.contact.email = merchant.primaryContact.email;
    data.contact.phone = merchant.primaryContact.phone;
    ['contact.email', 'contact.phone'].forEach(fromProfile);
    if (registeredInCountry(merchant, country)) {
      data.business.localRegistrationNumber = merchant.registrationNumber;
      fromProfile('business.localRegistrationNumber');
    }

    const source = db.applications
      .filter((a) => a.merchantId === profile.id && a.status !== 'rejected' && !account?.legalEntity)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (source) {
      const from = (field: string) => prefill.push({ field, from: 'application', applicationId: source.id, country: source.country });
      const sb = source.data.business;
      if (sb.incorporationDate) (data.business.incorporationDate = sb.incorporationDate), from('business.incorporationDate');
      if (sb.industry) (data.business.industry = sb.industry), from('business.industry');
      if (sb.website) (data.business.website = sb.website), from('business.website');
      const st = source.data.transaction;
      if (st?.merchantCategory) (data.transaction.merchantCategory = st.merchantCategory), from('transaction.merchantCategory');
      if (st?.connectionType) (data.transaction.connectionType = st.connectionType), from('transaction.connectionType');
      if (st?.ipnCallbackUrl) (data.transaction.ipnCallbackUrl = st.ipnCallbackUrl), from('transaction.ipnCallbackUrl');
      if (source.data.contact.settlementEmails?.some(Boolean)) (data.contact.settlementEmails = [...source.data.contact.settlementEmails]), from('contact.settlementEmails');
      if (ONBOARDING_COUNTRIES[country].directors.required && source.data.directors.length) {
        data.directors = source.data.directors.map((d) => ({ ...d, id: randomToken(6) }));
        from('directors');
      }
    }
    return { data, prefill };
  }

  private saveDraft(id: string, body: any, caller: Caller, role: StaffRole): CountryApplication {
    this.requireRole(role, 'cs');
    const db = this.load();
    const app = this.findApplication(db, id);
    if (!EDITABLE.includes(app.status)) fail(409, 'INVALID_TRANSITION', { message: 'This application can no longer be edited.' });
    const nextData = this.readData(app.country, body?.data);
    assertConnectionChangeAllowed(db, app, nextData.transaction.connectionType);
    app.data = this.withUploaders(app, nextData, caller, role);
    this.syncCompany(app, this.findMerchant(db, app.merchantId), caller, role);
    app.updatedAt = this.now();
    // Collapse repeated saves into one history entry per editing session.
    const last = app.history[app.history.length - 1];
    if (last?.action === 'Draft saved' && last.by === caller.name && app.updatedAt - last.at < 30 * 60_000) last.at = app.updatedAt;
    else this.event(app, caller, role, 'Draft saved', null, null);
    this.save(db);
    return app;
  }

  private submit(id: string, body: any, caller: Caller, role: StaffRole): CountryApplication {
    this.requireRole(role, 'cs');
    const db = this.load();
    const app = this.findApplication(db, id);
    const merchant = this.findMerchant(db, app.merchantId);
    if (!EDITABLE.includes(app.status)) fail(409, 'INVALID_TRANSITION', { message: 'Only draft or returned applications can be submitted.' });
    if (body?.data) {
      app.data = this.withUploaders(app, this.readData(app.country, body.data), caller, role);
      this.syncCompany(app, merchant, caller, role);
    }
    const company = companyOf(merchant, app);
    const errors = validateApplication(app.country, app.data, company);
    const mccProblem = mccIssue(this.catalogue(), app.country, app.account?.mcc ?? merchant.mcc);
    if (mccProblem) errors.push(mccProblem);
    if (errors.length && this.strict) {
      app.updatedAt = this.now();
      this.save(db);
      fail(422, 'APPLICATION_INCOMPLETE', { errors, message: `${errors.length} item${errors.length === 1 ? '' : 's'} must be completed before submission.` });
    }
    this.requireNotSuspended(merchant, 'submit an application', ['terminated', 'closed']);
    // Block list: SSM number or bank account → refused (neutral message); director / owner ID → Risk review.
    const personHits = checkBlockList(db, {
      registrations: [company.registrationNumber, app.data.business.localRegistrationNumber],
      bankAccounts: [app.data.bank?.['accountNumber']],
      personIds: (app.data.directors ?? []).map((d) => d.idNumber),
    });
    const resubmission = app.status === 'returned';
    const from = app.status;
    const now = this.now();
    app.status = 'pending_risk_review';
    app.blockListMatch = personHits.length ? { matches: personHits, status: 'open', by: null, at: null, note: null } : null;
    if (personHits.length) this.event(app, null, 'system', 'Block list match: director / owner ID – Risk review', null, null, personHits.map((h) => `${h.masked} (${h.sourceName})`).join(', '));
    app.submissionCount += 1;
    const mccNow = app.account?.mcc ?? merchant.mcc;
    app.submittedProfile = { legalName: company.legalName, registrationCountry: company.registrationCountry, registrationNumber: company.registrationNumber, mcc: mccNow ? { code: mccNow.code, description: mccNow.description } : null };
    app.verification = simulateVerification(company, app.data, now);
    app.rulesSnapshot = JSON.parse(JSON.stringify(ONBOARDING_COUNTRIES[app.country]));
    app.corrections = null;
    app.updatedAt = now;
    const note = [str(body?.comment, 1000).trim(), errors.length ? `Submitted with ${errors.length} incomplete item${errors.length === 1 ? '' : 's'}.` : ''].filter(Boolean).join(' ') || undefined;
    app.preparedBy = { userId: caller.userId, name: caller.name };
    this.event(app, caller, role, resubmission ? 'Resubmitted after correction' : 'Submitted for Risk review', from, app.status, note);
    this.event(app, null, 'system', 'Verification checks completed', null, null);
    const cname = ONBOARDING_COUNTRIES[app.country].name;
    this.notify(db, resubmission ? 'resubmitted' : 'submitted', app, merchant, ['risk', 'cs'], {
      title: `${resubmission ? 'Resubmitted' : 'Submitted'}: ${merchant.legalName} · ${cname}`,
      body: `${app.id} is waiting for Risk review${resubmission ? ' after correction' : ''}.`,
      to: [TEAM_MAILBOX.risk],
    });
    this.save(db);
    return app;
  }

  private async review(id: string, body: any, caller: Caller, role: StaffRole): Promise<CountryApplication> {
    this.requireRole(role, 'risk');
    const db = this.load();
    const app = this.findApplication(db, id);
    const merchant = this.findMerchant(db, app.merchantId);
    if (app.status !== 'pending_risk_review') fail(409, 'INVALID_TRANSITION', { message: 'Only applications pending Risk review can be decided.' });
    const heldBy = this.claimHeldByOther(app, caller);
    if (heldBy) fail(409, 'CLAIMED_BY_OTHER', { message: `${heldBy.by} is reviewing this application. Ask them to release it, or take it over first.` });
    const req: ReviewRequest = {
      decision: body?.decision,
      comment: str(body?.comment, 2000).trim(),
      sections: Array.isArray(body?.sections) ? body.sections.filter((s: unknown) => SECTION_ORDER.includes(s as SectionKey)) : [],
      evidenceReviewed: body?.evidenceReviewed === true,
    };
    const errors: FieldIssue[] = [];
    if (!['approve', 'return', 'reject'].includes(req.decision)) errors.push({ section: 'business', field: 'decision', message: 'Choose a decision.' });
    if (!req.evidenceReviewed) errors.push({ section: 'business', field: 'evidenceReviewed', message: 'Confirm you have reviewed the documents and verification evidence.' });
    if (req.decision !== 'approve' && req.comment.length < 10) {
      errors.push({ section: 'business', field: 'comment', message: req.decision === 'return' ? 'Explain what must be corrected (at least 10 characters).' : 'Give the reason for rejection (at least 10 characters).' });
    }
    if (req.decision === 'return' && !req.sections?.length) errors.push({ section: 'business', field: 'sections', message: 'Select at least one section to correct.' });
    if (errors.length && (this.strict || errors.some((e) => e.field === 'decision'))) fail(422, 'VALIDATION_FAILED', { errors });
    if (req.decision !== 'reject' && app.blockListMatch?.status === 'open') fail(409, 'BLOCK_LIST_REVIEW', { message: 'A director or owner ID matches the block list. Choose Continue review first, or reject the application.' });
    if (req.decision === 'return' && !req.sections?.length) {
      const open = [...new Set(validateApplication(app.country, app.data, companyOf(merchant, app)).map((e) => e.section))].filter((x): x is SectionKey => x !== 'pricing');
      req.sections = open.length ? open : ['documents'];
    }
    if (!req.comment && req.decision === 'return') req.comment = 'Please review and update the highlighted sections, then resubmit.';
    if (!req.comment && req.decision === 'reject') req.comment = 'The application does not meet our onboarding requirements.';

    const from = app.status;
    const cname = ONBOARDING_COUNTRIES[app.country].name;
    app.updatedAt = this.now();
    if (req.decision === 'approve') {
      app.claim = null;
      app.status = 'risk_approved';
      this.event(app, caller, role, 'Approved by Risk', from, app.status, req.comment || undefined);
      this.notify(db, 'approved', app, merchant, ['cs'], {
        title: `Risk approved: ${merchant.legalName} · ${cname}`,
        body: `${app.id} is approved. CS can now start country configuration. The merchant is not operational yet.`,
        to: [TEAM_MAILBOX.sales, TEAM_MAILBOX.cs],
      });
    } else if (req.decision === 'return') {
      app.claim = null;
      app.status = 'returned';
      app.corrections = { reason: req.comment, sections: req.sections! };
      this.event(app, caller, role, 'Returned for correction', from, app.status, req.comment, req.sections);
      this.notify(db, 'returned', app, merchant, ['cs'], {
        title: `Returned for correction: ${merchant.legalName} · ${cname}`,
        body: `Risk asked for corrections on ${app.id}: ${req.comment}`,
        to: [TEAM_MAILBOX.sales],
      });
    } else {
      app.claim = null;
      app.status = 'rejected';
      this.event(app, caller, role, 'Rejected by Risk', from, app.status, req.comment);
      this.notify(db, 'rejected', app, merchant, ['cs'], {
        title: `Rejected: ${merchant.legalName} · ${cname}`,
        body: `${app.id} was rejected. Reason: ${req.comment}`,
        to: [TEAM_MAILBOX.sales],
      });
    }
    const firstApproval = req.decision === 'approve' && !db.applications.some((a) => a.merchantId === merchant.id && a.id !== app.id && a.history.some((h) => h.toStatus === 'risk_approved'));
    this.save(db);
    if (firstApproval) return this.inviteToPortal(app.id, merchant.id, caller);
    return app;
  }

  // ---------------------------------------------------------- Merchant Portal access

  /**
   * Risk approved the merchant's first country: invite the primary contact to the Merchant Portal
   * (sandbox only until a country goes live). The Global Account is created now; go-live adds the
   * country to the same account.
   */
  private async inviteToPortal(appId: string, merchantId: string, caller: Caller): Promise<CountryApplication> {
    let db = this.load();
    const m = this.findMerchant(db, merchantId);
    if (!this.opts.auth.inviteMerchantOwner) return this.findApplication(db, appId);
    const reservedIds = db.merchants.map((x) => x.linkedAccountId).filter((x): x is string => !!x);
    const access = await this.opts.auth.inviteMerchantOwner({
      merchantId: m.id, merchantName: m.legalName, name: m.primaryContact.name, email: m.primaryContact.email, by: `${caller.name} (Risk approval)`,
      accountId: m.linkedAccountId ?? null, reservedIds, linkBase: this.opts.portalLinkBase?.() ?? '/merchant',
    });
    db = this.load();
    const merchant = this.findMerchant(db, merchantId);
    const app = this.findApplication(db, appId);
    merchant.linkedAccountId = access.accountId;
    for (const k of ensureKeySets(db, merchant.id, this.now(), 'System (portal invitation)')) this.event(app, null, 'system', `${k.environment === 'sandbox' ? 'Sandbox' : 'Production'} API keys ${k.id} issued`, null, null);
    if (access.state === 'invited') {
      this.event(app, null, 'system', `Merchant Portal invitation sent to ${access.email} (sandbox access until go-live; link expires in 72 hours)`, null, null);
      this.notify(db, 'portal_invited', app, merchant, ['cs'], {
        title: `Portal invitation sent: ${merchant.legalName}`,
        body: `${access.name} (${access.email}) was invited to the Merchant Portal as the owner login. The link expires in 72 hours; you can resend it from the merchant's page.`,
        to: [TEAM_MAILBOX.cs],
      });
    }
    this.save(db);
    return app;
  }

  private async portalAccess(id: string): Promise<MerchantAccess | null> {
    const db = this.load();
    this.findMerchant(db, id);
    return this.opts.auth.merchantAccess ? this.opts.auth.merchantAccess(id) : null;
  }

  /** Customer Support sends a new invitation link (or a first one for merchants approved earlier). */
  private async resendPortalInvite(id: string, caller: Caller, role: StaffRole): Promise<MerchantAccess> {
    this.requireRole(role, 'cs');
    const db = this.load();
    const m = this.findMerchant(db, id);
    if (!this.opts.auth.merchantAccess || !this.opts.auth.inviteMerchantOwner || !this.opts.auth.resendMerchantInvite) fail(503, 'SERVICE_UNAVAILABLE', { message: 'Invitations are not available.' });
    if (!this.riskApproved(db, m.id)) fail(409, 'INVALID_TRANSITION', { message: `${m.legalName} gets portal access when Risk approves its first country.` });
    // A suspended or terminated merchant gets no new invitation; the message doesn't say why (the reason stays internal).
    if ((m.lifecycleStatus ?? 'active') !== 'active') fail(409, 'MERCHANT_SUSPENDED', { message: `A portal invitation can't be sent for ${m.legalName} right now. It can be sent once the merchant is active again.` });
    const current = await this.opts.auth.merchantAccess!(m.id);
    const linkBase = this.opts.portalLinkBase?.() ?? '/merchant';
    const by = `${caller.name} (Customer Support)`;
    if (current.state === 'active') fail(409, 'INVALID_TRANSITION', { message: `${current.name} has already set up the portal login.` });
    const access =
      current.state === 'none'
        ? await this.opts.auth.inviteMerchantOwner!({ merchantId: m.id, merchantName: m.legalName, name: m.primaryContact.name, email: m.primaryContact.email, by, accountId: m.linkedAccountId ?? null, reservedIds: [], linkBase })
        : await this.opts.auth.resendMerchantInvite!(m.id, m.legalName, by, linkBase);
    const after = this.load();
    const merchant = this.findMerchant(after, id);
    merchant.linkedAccountId = access.accountId;
    const firstApp = after.applications.find((a) => a.merchantId === id && a.status !== 'rejected');
    if (firstApp) this.event(firstApp, caller, role, `Merchant Portal invitation ${current.state === 'none' ? 'sent' : 'resent'} to ${access.email} (link expires in 72 hours)`, null, null);
    this.save(after);
    return access;
  }

  /** Reads (and saves any backfilled key sets) in one write. */
  private withDb<T>(run: (db: MerchantDb) => T): T {
    const db = this.load();
    const out = run(db);
    this.save(db);
    return out;
  }

  /** Customer Support fallback: one-time link by email + code by SMS to the primary contact. CS never sees the keys. */
  private async shareKeys(merchantId: string, keySetId: string, caller: Caller) {
    const db = this.load();
    const m = this.findMerchant(db, merchantId);
    const k = findKeySet(db, merchantId, keySetId, this.now());
    const { token, code } = await startShare(k, { by: `${caller.name} (Customer Support)`, now: this.now(), email: m.primaryContact.email, phone: m.primaryContact.phone });
    this.save(db);
    const base = this.opts.portalLinkBase?.() ?? '/merchant';
    const what = `${k.environment === 'sandbox' ? 'sandbox' : 'production'} API keys${k.country ? ` for ${ONBOARDING_COUNTRIES[k.country]?.name ?? k.country}` : ''}`;
    this.opts.sendMessage?.({
      to: m.primaryContact.email,
      subject: `Collect your Mobi ${what}`,
      body: `Open the link and enter the code we sent by SMS to ${keySetView(k).share!.phone}. The keys are shown once. The link works once and expires in 72 hours. Mobi staff can’t see your keys.`,
      link: `${base}/key-share?token=${token}`,
      linkLabel: 'Collect keys',
      expiresInMin: 60,
    });
    this.opts.sendMessage?.({ to: m.primaryContact.phone, subject: 'Mobi: code to collect your API keys', code, expiresInMin: 60, channel: 'sms' });
    return keySetView(k);
  }

  // ------------------------------------------------- Merchant Portal self-service

  static handlesSelf(path: string) {
    return /^\/api\/(merchant-self|key-share)(\/|\?|$)/.test(path);
  }

  /** Merchant Portal: API keys, sub-merchants and onboarding status (merchant logins only). */
  async handleSelf(method: string, path: string, body: any, token: string | null): Promise<ServerReply> {
    const [rawPath, rawQuery] = path.split('?');
    const seg = rawPath.split('/').filter(Boolean).slice(1);
    const m = method.toUpperCase();
    try {
      this.ensureSeeded();
      // Public: the secure share link (no sign-in; the SMS code is the second factor).
      if (seg[0] === 'key-share') {
        const q = new URLSearchParams(rawQuery ?? '');
        const db = this.load();
        if (m === 'GET' && !seg[1]) {
          const k = await findShare(db, q.get('token'), this.now());
          return ok(shareInfo(k, this.findMerchant(db, k.merchantId).legalName));
        }
        if (m === 'POST' && seg[1] === 'open') {
          const k = await findShare(db, body?.token, this.now());
          try {
            const out = await openShare(k, body?.code, this.now());
            return ok(out);
          } finally {
            this.save(db);
          }
        }
        return fail(404, 'NOT_FOUND');
      }
      if (!this.opts.auth.authenticate) return fail(503, 'SERVICE_UNAVAILABLE');
      const auth = await (this.opts.auth.authenticate as (t: string | null, p?: 'internal' | 'merchant') => ReturnType<AuthBridge['authenticate']>)(token, 'merchant');
      if (!auth.ok) return auth.response;
      const caller = auth.caller as Caller & { merchantId?: string | null };
      const gmid = caller.merchantId ?? fail(403, 'ROLE_NOT_PERMITTED', { message: 'This login has no merchant.' });
      const [res, id, act] = seg.slice(1);
      // Termination: the portal is view-only; once Closed, access is removed.
      const lifecycle = this.findMerchant(this.load(), gmid).lifecycleStatus ?? 'active';
      if (lifecycle === 'closed') fail(403, 'ACCOUNT_CLOSED', { message: 'Your Mobi account is closed. Portal access has ended. Contact support@mobi.xyz if you have questions.' });
      if (lifecycle === 'terminated' && m !== 'GET') fail(409, 'MERCHANT_TERMINATED', { message: 'Your Mobi account has been closed. The portal is view-only.' });
      const code = async () => {
        if (body?.code === undefined || body?.code === null || body?.code === '') fail(403, 'MFA_CODE_REQUIRED', { message: 'Enter a code from your authenticator app.' });
        if (!this.opts.auth.verifyCode) fail(503, 'SERVICE_UNAVAILABLE');
        await this.opts.auth.verifyCode!(token, body.code);
      };
      if (res === 'overview' && m === 'GET') return ok(this.selfOverview(gmid));
      if (res === 'api-keys' && !id && m === 'GET') return ok(this.withDb((db) => listKeySets(db, gmid, this.now())));
      if (res === 'api-keys' && id && m === 'POST' && ['collect', 'roll', 'revoke'].includes(act)) {
        this.withDb((db) => findKeySet(db, gmid, id, this.now()));
        await code();
        const db = this.load();
        const k = findKeySet(db, gmid, id, this.now());
        if (act !== 'collect' && k.applicationId) {
          const owner = db.applications.find((x) => x.id === k.applicationId);
          if (owner) this.requireNotOnHold(db, owner);
        }
        const by = caller.name;
        let out: unknown;
        if (act === 'collect') out = collect(k, by, this.now());
        else if (act === 'roll') {
          const r = roll(db, k, by, this.now(), body?.overlap === true);
          out = r.secrets;
        } else {
          revoke(k, by, this.now());
          out = keySetView(k);
        }
        this.save(db);
        if (act !== 'collect') {
          const merchant = this.findMerchant(db, gmid);
          this.opts.sendMessage?.({ to: merchant.primaryContact.email, subject: act === 'roll' ? `Mobi API keys rolled (${k.id})` : `Mobi API keys revoked (${k.id})`, body: `${by} ${act === 'roll' ? 'rolled' : 'revoked'} ${k.environment} API keys ${k.id} in the Merchant Portal. If this wasn’t you, contact Mobi Customer Support now.` });
        }
        return ok(out);
      }
      if (res === 'webhooks' && !id && m === 'GET') return ok(this.webhookSettings(gmid));
      if (res === 'webhooks' && id && !act && m === 'PUT') {
        // Where payment notifications go is sensitive: a fresh authenticator code or passkey.
        this.selfApplication(gmid, id);
        // Sandbox is for testing and needs no code; where production notifications go is sensitive.
        const sandbox = body?.environment === 'sandbox';
        if (!sandbox) await code();
        return ok(this.setWebhookUrl(gmid, id, body?.url, caller, body?.method, sandbox ? 'sandbox' : 'production'));
      }
      if (res === 'webhooks' && id && act === 'pending-test' && m === 'POST') return ok(this.pendingWebhook(gmid, id, 'test', caller));
      if (res === 'webhooks' && id && act === 'pending-decline' && m === 'POST') return ok(this.pendingWebhook(gmid, id, 'decline', caller));
      if (res === 'webhooks' && id && act === 'pending-confirm' && m === 'POST') {
        this.selfApplication(gmid, id);
        await code();
        return ok(this.pendingWebhook(gmid, id, 'confirm', caller));
      }
      if (res === 'webhooks' && id && act === 'test' && m === 'POST') return ok(this.testWebhook(gmid, id, caller, body?.method, body?.environment === 'sandbox' ? 'sandbox' : 'production'));
      if (res === 'sub-merchants' && !id && m === 'GET') {
        const db = this.load();
        return ok({ items: portalSubMerchants(db, gmid, this.now()), options: portalSubMerchantOptions(db, gmid) });
      }
      if (res === 'sub-merchants' && !id && m === 'POST') return ok(this.subMerchantAction(caller, 'merchant', (ctx) => createPortalSubMerchant(ctx, gmid, body)), 201);
      if (res === 'sub-merchants' && id && act === 'resubmit' && m === 'POST') return ok(this.subMerchantAction(caller, 'merchant', (ctx) => resubmitPortalSubMerchant(ctx, gmid, id, body)));
      return fail(404, 'NOT_FOUND');
    } catch (e) {
      if (e instanceof ApiError) return { status: e.status, body: e.body };
      if (e && typeof (e as any).status === 'number' && (e as any).body) return { status: (e as any).status, body: (e as any).body };
      throw e;
    }
  }

  /** The merchant's application, if it's at a stage where the callback URL can be set. */
  private selfApplication(gmid: string, appId: string, db = this.load()) {
    const app = db.applications.find((a) => a.id === appId && a.merchantId === gmid) ?? fail(404, 'NOT_FOUND', { message: 'No such country.' });
    if (!MerchantServer.IPN_STATUSES.includes(app.status)) fail(409, 'INVALID_TRANSITION', { message: 'You can set the callback URL once Mobi has approved this country.' });
    return app;
  }

  /** A business on hold (suspended, paused or under review) can be viewed by the merchant but not changed. */
  private requireNotOnHold(db: MerchantDb, app: CountryApplication) {
    const hold = app.status === 'operational' ? businessHold(db, app.merchantId, app.country) : null;
    if (hold) fail(409, 'BUSINESS_ON_HOLD', { message: `${hold.title}. You can view it, but you can't change it right now. Contact support@mobi.xyz.` });
  }

  /** The merchant tests, confirms or declines a callback URL CS proposed. Only a passing test can be confirmed. */
  private pendingWebhook(gmid: string, appId: string, act: 'test' | 'confirm' | 'decline', caller: Caller): WebhookSetting {
    const db = this.load();
    const app = this.selfApplication(gmid, appId, db);
    this.requireNotOnHold(db, app);
    const p = app.ipnChange ?? fail(409, 'INVALID_TRANSITION', { message: 'There is no callback URL change waiting.' });
    if (act === 'decline') {
      app.ipnChange = null;
      this.event(app, caller, 'merchant', 'Proposed callback URL declined; the current URL stays live', null, null, p.url);
    } else if (act === 'test') {
      let host = '';
      try {
        host = new URL(p.url).hostname;
      } catch {
        host = '';
      }
      const ok = !!host && !host.endsWith('.invalid');
      p.test = { at: this.now(), by: caller.name, url: p.url, ok, detail: ok ? 'Delivered test event: HTTP 200 (simulated)' : `Couldn't connect to ${host || p.url} (simulated)` };
      this.event(app, caller, 'merchant', ok ? 'Test notification delivered to the proposed callback URL' : 'Test notification to the proposed callback URL failed', null, null, p.test.detail);
    } else {
      if (!p.test?.ok || p.test.url !== p.url) fail(409, 'TEST_REQUIRED', { message: 'Test the new callback URL first. It goes live only after a successful test.' });
      this.applyIpn(db, app, p.url, caller, 'merchant');
      app.webhookTest = p.test;
      app.ipnChange = null;
    }
    app.updatedAt = this.now();
    this.save(db);
    return this.webhookView(app, db);
  }

  private webhookView(app: CountryApplication, db: MerchantDb): WebhookSetting {
    return { applicationId: app.id, accountName: accountNameOf(app), country: app.country, countryName: ONBOARDING_COUNTRIES[app.country]?.name ?? app.country, live: app.status === 'operational', hold: app.status === 'operational' ? businessHold(db, app.merchantId, app.country) : null, url: app.data.transaction.ipnCallbackUrl, lastTest: app.webhookTest ?? null, pendingChange: app.ipnChange ? { url: app.ipnChange.url, requestedBy: app.ipnChange.requestedBy, at: app.ipnChange.at, tested: !!app.ipnChange.test?.ok } : null, sandboxUrl: app.data.transaction.ipnCallbackUrlSandbox ?? '', sandboxLastTest: app.webhookTestSandbox ?? null, methods: this.ipnMethods(db, app) };
  }

  /** The business's switched-on payment methods (pay-in and payout) and where each one's notifications go. */
  private ipnMethods(db: MerchantDb, app: CountryApplication): IpnMethodView[] {
    const state = productState(db, app);
    const t = app.data.transaction;
    const seen = new Set<string>();
    return state.config.products
      .filter((p) => p.enabled && !seen.has(p.methodCode) && seen.add(p.methodCode))
      .map((p) => {
        const own = t.ipnByMethod?.[p.methodCode] || null;
        const base = state.methods.find((m) => m.code === p.methodCode)?.name ?? p.methodCode;
        return { code: p.methodCode, name: p.flow === 'payout' ? `${base} (payout)` : base, url: own, effectiveUrl: ipnUrlFor(t, p.methodCode), lastTest: own ? (app.webhookTests?.[p.methodCode] ?? null) : null };
      });
  }

  /** Merchant Portal → API keys → Webhooks: the callback URL per approved country. */
  private webhookSettings(gmid: string): WebhookSetting[] {
    const db = this.load();
    return db.applications.filter((a) => a.merchantId === gmid && MerchantServer.IPN_STATUSES.includes(a.status)).map((a) => this.webhookView(a, db));
  }

  private setWebhookUrl(gmid: string, appId: string, url: unknown, caller: Caller, method?: unknown, environment: 'production' | 'sandbox' = 'production'): WebhookSetting {
    const db = this.load();
    const app = this.selfApplication(gmid, appId, db);
    this.requireNotOnHold(db, app);
    const change = this.applyIpn(db, app, url, caller, 'merchant', method, environment);
    if (change) {
      const m = this.findMerchant(db, gmid);
      const where = `${ONBOARDING_COUNTRIES[app.country]?.name ?? app.country}${change.methodName ? `, ${change.methodName}` : ''}${environment === 'sandbox' ? ' (sandbox)' : ''}`;
      this.opts.sendMessage?.({ to: m.primaryContact.email, subject: `Mobi callback URL changed (${where})`, body: `${caller.name} changed where Mobi sends payment notifications for ${where} to ${change.to}. If this wasn't you, contact Mobi Customer Support now.` });
    }
    this.save(db);
    return this.webhookView(app, db);
  }

  /** SIMULATED test to the sandbox callback URL (same rules as production tests). */
  private testSandboxWebhook(db: MerchantDb, app: CountryApplication, caller: Caller): WebhookSetting {
    const url = app.data.transaction.ipnCallbackUrlSandbox;
    if (!url) fail(409, 'IPN_REQUIRED', { message: 'Set the sandbox callback URL first.' });
    let host = '';
    try {
      host = new URL(url!).hostname;
    } catch {
      host = '';
    }
    const ok = !!host && !host.endsWith('.invalid');
    const eventId = `EVT-TEST-${randomToken(3).toUpperCase()}`;
    app.webhookTestSandbox = { at: this.now(), by: caller.name, url: url!, ok, detail: ok ? `Delivered test event ${eventId}: HTTP 200 (simulated, sandbox)` : `Couldn't connect to ${host || url} (simulated, sandbox)` };
    this.event(app, caller, 'merchant', ok ? 'Test notification delivered to the sandbox callback URL' : 'Test notification to the sandbox callback URL failed', null, null, app.webhookTestSandbox.detail);
    this.save(db);
    return this.webhookView(app, db);
  }

  /**
   * SIMULATED test notification: no request leaves this prototype. It succeeds for any https URL,
   * except hosts under the reserved ".invalid" domain, which show a connection failure.
   */
  private testWebhook(gmid: string, appId: string, caller: Caller, method?: unknown, environment: 'production' | 'sandbox' = 'production'): WebhookSetting {
    const db = this.load();
    const app = this.selfApplication(gmid, appId, db);
    this.requireNotOnHold(db, app);
    if (environment === 'sandbox') return this.testSandboxWebhook(db, app, caller);
    // A method with its own URL is tested on that URL; otherwise the default is tested.
    const own = typeof method === 'string' && method ? this.ipnMethods(db, app).find((x) => x.code === method) : null;
    if (typeof method === 'string' && method && !own) fail(422, 'VALIDATION_FAILED', { message: 'Choose a payment method that is switched on for this business.' });
    if (own && !own.url) fail(409, 'IPN_REQUIRED', { message: `${own.name} uses the default callback URL. Test the default instead.` });
    const url = own?.url ?? app.data.transaction.ipnCallbackUrl;
    if (!url) fail(409, 'IPN_REQUIRED', { message: 'Set the callback URL first.' });
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      host = '';
    }
    const ok = !!host && !host.endsWith('.invalid');
    const eventId = `EVT-TEST-${randomToken(3).toUpperCase()}`;
    const result = { at: this.now(), by: caller.name, url, ok, detail: ok ? `Delivered test event ${eventId}: HTTP 200 (simulated)` : `Couldn't connect to ${host || url} (simulated)` };
    if (own) app.webhookTests = { ...(app.webhookTests ?? {}), [own.code]: result };
    else app.webhookTest = result;
    const label = own ? `the ${own.name} callback URL` : 'the callback URL';
    this.event(app, caller, 'merchant', ok ? `Test notification delivered to ${label}` : `Test notification to ${label} failed`, null, null, result.detail);
    this.save(db);
    return this.webhookView(app, db);
  }

  /** Where the merchant is: sandbox until the first country goes live. */
  private selfOverview(gmid: string) {
    const db = this.load();
    const merchant = this.findMerchant(db, gmid);
    // Only businesses Risk has approved: drafts, returned and pending ones are internal until then.
    const apps = db.applications.filter((a) => a.merchantId === gmid && READINESS_STATUSES.includes(a.status));
    const t = (db.terminations ?? []).find((x) => x.gmid === gmid && x.scope === 'merchant' && x.status === 'terminated');
    // Businesses and sub-merchants closed on their own (the merchant itself is still open).
    const closedParts = (db.terminations ?? [])
      .filter((x) => x.gmid === gmid && x.scope !== 'merchant' && (x.status === 'terminated' || x.status === 'closed'))
      .map((x) => ({ scope: x.scope, name: x.scope === 'country' ? (ONBOARDING_COUNTRIES[x.country ?? '']?.name ?? x.country ?? '') : ((db.entities ?? []).find((e) => e.id === x.subMerchantId)?.displayName ?? ''), holdEndsAt: x.holdEndsAt, closed: x.status === 'closed' }));
    return {
      merchant: { id: merchant.id, name: merchant.legalName },
      closure: t ? { holdEndsAt: t.holdEndsAt } : null,
      closedParts,
      live: apps.some((a) => a.status === 'operational'),
      // Direct Merchant connections don't use sub-merchants: the portal hides that section.
      subMerchantsEnabled: apps.some((a) => a.data.transaction.connectionType !== 'direct'),
      countries: apps.map((a) => ({ code: a.country, applicationId: a.id, accountName: accountNameOf(a), name: ONBOARDING_COUNTRIES[a.country]?.name ?? a.country, status: a.status, label: APPLICATION_STATUS_LABEL[a.status], live: a.status === 'operational', hold: a.status === 'operational' ? businessHold(db, gmid, a.country) : null })),
    };
  }

  private checkTransfer(id: string, body: any, role: StaffRole) {
    this.requireRole(role, 'cs');
    const m = this.findMerchant(this.load(), id);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    const errors: FieldIssue[] = [];
    if (name.length < 2) errors.push({ section: 'contact', field: 'name', message: 'Enter the new contact’s full name.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push({ section: 'contact', field: 'email', message: 'Enter a valid email address.' });
    if (reason.length < 10) errors.push({ section: 'contact', field: 'reason', message: 'Say why the login is moving (at least 10 characters).' });
    if (errors.length) fail(422, 'VALIDATION_FAILED', { errors });
    if (!this.opts.auth.transferMerchantOwner) fail(503, 'SERVICE_UNAVAILABLE', { message: 'Login transfer is not available.' });
    return { name, email, reason, merchantName: m.legalName };
  }

  /** Customer Support moves the owner login to a new contact (authenticator code required). */
  private async transferPortalOwner(id: string, input: { name: string; email: string; reason: string; merchantName: string }, caller: Caller, role: StaffRole): Promise<MerchantAccess> {
    const access = await this.opts.auth.transferMerchantOwner!({ merchantId: id, merchantName: input.merchantName, name: input.name, email: input.email, by: `${caller.name} (Customer Support)`, linkBase: this.opts.portalLinkBase?.() ?? '/merchant' });
    const db = this.load();
    const app = db.applications.find((a) => a.merchantId === id && a.status !== 'rejected');
    if (app) this.event(app, caller, role, `Merchant Portal login moved to ${input.name} (${input.email}); the previous login was disabled`, null, null, input.reason);
    this.save(db);
    return access;
  }

  private async readiness(id: string, body: ReadinessAction, caller: Caller, role: StaffRole): Promise<CountryApplication> {
    this.requireRole(role, 'cs');
    if (body?.action === 'confirm_go_live') return this.confirmGoLive(id, caller, role);
    const db = this.load();
    const app = this.findApplication(db, id);
    const merchant = this.findMerchant(db, app.merchantId);
    const cname = ONBOARDING_COUNTRIES[app.country].name;
    const r = app.readiness;
    const move = (from: ApplicationStatus, to: ApplicationStatus, label: string) => {
      if (app.status !== from) fail(409, 'INVALID_TRANSITION', { message: 'This step is not available at the current stage.' });
      app.status = to;
      this.event(app, caller, role, label, from, to);
    };
    const requireDone = (stage: ReadinessStage) => {
      const open = r[stage].filter((i) => !i.done);
      if (open.length && this.strict) fail(409, 'CHECKLIST_INCOMPLETE', { message: `Complete: ${open.map((i) => i.label).join('; ')}.` });
      // Guided mode: moving on completes whatever is still open, and the history says so.
      for (const item of open) {
        Object.assign(item, { done: true, doneAt: this.now(), doneBy: caller.name });
        this.event(app, caller, role, `Completed: ${item.label}`, null, null);
      }
    };
    const now = this.now();

    switch (body?.action) {
      case 'start_configuration':
        move('risk_approved', 'cs_configuration', 'Product & Payment Config started');
        break;
      case 'set_item': {
        const stageStatus: Record<ReadinessStage, ApplicationStatus> = { configuration: 'cs_configuration', integration: 'integration', go_live: 'go_live_verification' };
        if (!(body.stage in stageStatus) || app.status !== stageStatus[body.stage]) fail(409, 'INVALID_TRANSITION', { message: 'This checklist is not open at the current stage.' });
        if (body.stage === 'configuration' && DERIVED_CHECKLIST.includes(body.key)) {
          fail(409, 'INVALID_TRANSITION', { message: 'This item is set automatically from Product & Payment Config.' });
        }
        const item = r[body.stage].find((i) => i.key === body.key);
        if (!item) fail(404, 'NOT_FOUND');
        item!.done = body.done === true;
        item!.doneAt = item!.done ? now : null;
        item!.doneBy = item!.done ? caller.name : null;
        this.event(app, caller, role, `${item!.done ? 'Completed' : 'Reopened'}: ${item!.label}`, null, null);
        break;
      }
      case 'confirm_onboarding':
      case 'generate_keys': {
        // "Confirm onboarding" (§8.8): products, pricing and settlement must be complete, in guided
        // mode too. The merchant integrates with sandbox keys; production keys come at go-live.
        if (app.status === 'cs_configuration') {
          const gaps = onboardingGaps(db, app, now);
          if (gaps.length) {
            fail(409, 'PRODUCT_CONFIG_INCOMPLETE', {
              message: gaps.map((g) => g.message).join(' '),
              errors: gaps.map((g) => ({ section: 'pricing', field: `products.${g.issue}`, message: g.message })),
            });
          }
          syncDerivedChecklist(this.productContext(db, app, caller, role));
        }
        requireDone('configuration');
        move('cs_configuration', 'keys_generated', 'Onboarding confirmed; merchant integrates with sandbox keys');
        r.keySet ??= { reference: `KS-${randomToken(3).toUpperCase()}`, generatedAt: now, environment: 'sandbox', simulated: true };
        this.notify(db, 'configuration_ready', app, merchant, ['cs'], {
          title: `Configuration ready: ${merchant.legalName} · ${cname}`,
          body: `Product & Payment Config is complete for ${app.id}. The merchant can integrate with sandbox keys from the Merchant Portal; production keys are issued at go-live.`,
          to: [merchant.primaryContact.email, TEAM_MAILBOX.cs],
        });
        break;
      }
      case 'start_integration':
        move('keys_generated', 'integration', 'Merchant integration started');
        break;
      case 'confirm_first_transaction': {
        if (app.status !== 'operational' || app.firstTransaction?.status !== 'awaiting') fail(409, 'INVALID_TRANSITION', { message: 'This business is not waiting for a first live transaction.' });
        app.firstTransaction = { status: 'confirmed', at: this.now(), by: caller.name };
        this.event(app, caller, role, 'First live transaction confirmed', null, null);
        break;
      }
      case 'step_back': {
        // Before go-live only. After go-live use suspension. Sandbox keys stay; integration and go-live checks reopen.
        if (!['keys_generated', 'integration', 'go_live_verification'].includes(app.status)) {
          fail(409, 'INVALID_TRANSITION', { message: 'You can step back to Product & Payment Config after onboarding is confirmed and before go-live.' });
        }
        const reason = str((body as { reason?: unknown }).reason, 500).trim();
        if (reason.length < 5) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'business', field: 'reason', message: 'Say why (at least 5 characters). It is kept in the history.' }] });
        const from = app.status;
        for (const stage of ['integration', 'go_live'] as const) for (const item of r[stage]) Object.assign(item, { done: false, doneAt: null, doneBy: null });
        app.status = 'cs_configuration';
        this.event(app, caller, role, 'Stepped back to Product & Payment Config; integration and go-live checks reopened', from, 'cs_configuration', reason);
        break;
      }
      case 'set_ipn':
        if (this.proposeIpn(db, app, body, caller, role)) break;
        this.applyIpn(db, app, body.url, caller, role, (body as { method?: string }).method, (body as { environment?: string }).environment === 'sandbox' ? 'sandbox' : 'production');
        break;
      case 'request_go_live':
        requireDone('integration');
        move('integration', 'go_live_verification', 'Integration complete; go-live verification started');
        break;
      default:
        fail(400, 'VALIDATION_FAILED', { message: 'Unknown readiness action.' });
    }
    app.updatedAt = now;
    this.save(db);
    return app;
  }

  /** Statuses where the IPN callback URL can be changed directly: readiness and after go-live. */
  private static readonly IPN_STATUSES: ApplicationStatus[] = ['cs_configuration', 'keys_generated', 'integration', 'go_live_verification', 'operational'];

  /**
   * The IPN callback URL is a technical setting: Customer Support changes it directly,
   * during readiness and after go-live, and every change is recorded. No Risk approval.
   */
  /**
   * A live business with a production callback URL: staff propose the new one, the current URL
   * stays live, and the merchant tests and confirms. Returns true when it was handled this way.
   */
  private proposeIpn(db: MerchantDb, app: CountryApplication, body: any, caller: Caller, role: StaffRole): boolean {
    const production = body?.environment !== 'sandbox' && !(typeof body?.method === 'string' && body.method);
    if (!(production && app.status === 'operational' && app.data.transaction.ipnCallbackUrl)) return false;
    const url = str(body?.url, 600).trim();
    const problem = ipnIssue(url);
    if (problem) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'transaction', field: 'transaction.ipnCallbackUrl', message: problem }], message: problem });
    if (url === app.data.transaction.ipnCallbackUrl) fail(422, 'VALIDATION_FAILED', { message: 'That is already the live callback URL.' });
    app.ipnChange = { url, requestedBy: caller.name, at: this.now(), test: null };
    app.updatedAt = this.now();
    this.event(app, caller, role, 'Callback URL change proposed; the current URL stays live until the merchant confirms', null, null, url);
    return true;
  }

  private setIpn(id: string, body: any, caller: Caller, role: StaffRole): CountryApplication {
    if (role !== 'cs') fail(403, 'ROLE_NOT_PERMITTED', { message: 'Only Customer Support can change the IPN callback URL.' });
    const db = this.load();
    const app = this.findApplication(db, id);
    if (this.proposeIpn(db, app, body, caller, role)) {
      this.save(db);
      return app;
    }
    this.applyIpn(db, app, body?.url, caller, role, body?.method, body?.environment === 'sandbox' ? 'sandbox' : 'production');
    this.save(db);
    return app;
  }

  /**
   * Sets the default IPN callback URL (no method), or one payment method's own URL. For a method,
   * an empty URL (or the default's URL) means "same as the default". A changed URL needs a new test.
   * Returns what changed, or null when nothing did.
   */
  private applyIpn(db: MerchantDb, app: CountryApplication, raw: unknown, caller: Caller, role: StaffRole | 'merchant', rawMethod?: unknown, environment: 'production' | 'sandbox' = 'production'): { to: string; methodName: string | null } | null {
    if (!MerchantServer.IPN_STATUSES.includes(app.status)) fail(409, 'INVALID_TRANSITION', { message: 'The IPN callback URL can be changed once Risk has approved the application and setup has started.' });
    const url = str(raw, 600).trim();
    const t = app.data.transaction;
    if (environment === 'sandbox') {
      // The sandbox callback URL is separate from production: optional, no per-method URLs, never needed for go-live.
      const problem = url ? ipnIssue(url) : null;
      if (problem) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'transaction', field: 'transaction.ipnCallbackUrlSandbox', message: problem }], message: problem });
      const before = t.ipnCallbackUrlSandbox ?? '';
      if (url === before) return null;
      if (url) t.ipnCallbackUrlSandbox = url;
      else delete t.ipnCallbackUrlSandbox;
      app.webhookTestSandbox = null;
      app.updatedAt = this.now();
      this.event(app, caller, role, url ? `Sandbox callback URL ${before ? 'changed' : 'set'}` : 'Sandbox callback URL removed', null, null, `${before ? `${before} → ` : ''}${url || 'not set'}`);
      return { to: url || '(not set)', methodName: null };
    }
    const methodCode = typeof rawMethod === 'string' ? rawMethod.trim() : '';
    if (methodCode) {
      const method = this.ipnMethods(db, app).find((x) => x.code === methodCode) ?? fail(422, 'VALIDATION_FAILED', { message: 'Choose a payment method that is switched on for this business.' });
      const field = `transaction.ipnByMethod.${methodCode}`;
      const problem = url ? ipnIssue(url) : null;
      if (problem) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'transaction', field, message: problem }], message: problem });
      const next = url && url !== t.ipnCallbackUrl ? url : null;
      const before = t.ipnByMethod?.[methodCode] ?? null;
      if (next === before) return null;
      const map = { ...(t.ipnByMethod ?? {}) };
      if (next) map[methodCode] = next;
      else delete map[methodCode];
      if (Object.keys(map).length) t.ipnByMethod = map;
      else delete t.ipnByMethod;
      if (app.webhookTests?.[methodCode]) {
        const tests = { ...app.webhookTests };
        delete tests[methodCode];
        app.webhookTests = tests;
      }
      app.updatedAt = this.now();
      const fallback = t.ipnCallbackUrl || '(default not set yet)';
      this.event(app, caller, role, next ? `IPN callback URL for ${method.name} ${before ? 'changed' : 'set'}` : `IPN callback URL for ${method.name} now uses the default`, null, null, next ? `${before ? `${before} → ` : ''}${next}` : `${before} → default ${fallback}`);
      return { to: next ?? fallback, methodName: method.name };
    }
    const problem = url ? ipnIssue(url) : 'Enter the IPN callback URL.';
    if (problem) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'transaction', field: 'transaction.ipnCallbackUrl', message: problem }], message: problem });
    const before = t.ipnCallbackUrl;
    if (url === before) return null;
    t.ipnCallbackUrl = url;
    app.webhookTest = null; // a new URL needs a new test
    // A method whose own URL now equals the default simply uses the default.
    if (t.ipnByMethod) {
      const map = Object.fromEntries(Object.entries(t.ipnByMethod).filter(([, v]) => v !== url));
      if (Object.keys(map).length) t.ipnByMethod = map;
      else delete t.ipnByMethod;
    }
    app.updatedAt = this.now();
    this.event(app, caller, role, before ? 'IPN callback URL changed' : 'IPN callback URL set', null, null, `${before ? `${before} → ` : ''}${url}`);
    return { to: url, methodName: null };
  }

  /**
   * Go-live, safe to retry. All checks run before anything is written. The go-live is then recorded
   * as started, the Global Account is activated (idempotent: found again by GMID if an earlier
   * attempt created it), and one save marks the application operational, issues the live MID and
   * clears the record. If that save fails, a retry finishes the same go-live with no second account
   * or MID. Repeating a completed go-live returns the existing result and writes nothing.
   */
  private async confirmGoLive(id: string, caller: Caller, role: StaffRole): Promise<CountryApplication> {
    let db = this.load();
    let app = this.findApplication(db, id);
    if (app.status === 'operational') return app;
    if (app.status !== 'go_live_verification') fail(409, 'INVALID_TRANSITION', { message: 'Go-live can only be confirmed after verification.' });
    const merchant = this.findMerchant(db, app.merchantId);
    this.requireNotSuspended(merchant, 'go live');
    this.requireSecondPerson(app, caller);
    if (this.upgradePending || (db.schemaRevision ?? 0) < SCHEMA_REVISION) {
      fail(503, 'MIGRATION_PENDING', { message: 'Merchant data could not be upgraded yet, so go-live is paused. Nothing has changed; try again shortly.' });
    }
    if (!app.data.transaction?.ipnCallbackUrl) fail(409, 'IPN_REQUIRED', { message: 'Set the IPN callback URL before go-live.' });
    const entityId = this.goLiveChecks(db, app).entityId;
    const open = app.readiness.go_live.filter((i) => !i.done);
    if (open.length && this.strict) fail(409, 'CHECKLIST_INCOMPLETE', { message: `Complete: ${open.map((i) => i.label).join('; ')}.` });

    const now = this.now();
    // Guided mode: going live completes whatever is still open, and the history says so.
    for (const item of open) {
      Object.assign(item, { done: true, doneAt: now, doneBy: caller.name });
      this.event(app, caller, role, `Completed: ${item.label}`, null, null);
    }
    db.goLiveIntents ??= [];
    if (!db.goLiveIntents.some((i) => i.applicationId === app.id)) db.goLiveIntents.push({ applicationId: app.id, startedAt: now, by: caller.name });
    app.updatedAt = now;
    this.save(db);

    // Every Global Account ID the merchant data refers to, so a new account can't reuse one even if
    // the auth data no longer has it (e.g. the two stores were reset separately).
    const reservedIds = db.merchants.map((x) => x.linkedAccountId).filter((x): x is string => !!x);
    const accountId = await this.opts.auth.activateCountry(merchant.linkedAccountId, merchant.legalName, app.country, { merchantId: merchant.id, reservedIds });

    // Re-read: another request may have changed or completed this go-live in the meantime.
    db = this.load();
    app = this.findApplication(db, id);
    if (app.status === 'operational') return app;
    if (app.status !== 'go_live_verification') fail(409, 'INVALID_TRANSITION', { message: 'Go-live can only be confirmed after verification.' });
    const m = this.findMerchant(db, app.merchantId);
    this.requireNotSuspended(m, 'go live');
    const regionCode = this.goLiveChecks(db, app).regionCode;
    const cname = ONBOARDING_COUNTRIES[app.country].name;
    const issued = issueMid(db, { entityId, gmid: m.id, regionCode, country: app.country, source: 'go_live', issuedAt: now, issuedBy: caller.name, applicationId: app.id, demo: app.demo });
    if (isRuleError(issued)) fail(409, issued.code, { message: issued.message });
    const mid = issued as RegionalMid;

    // A new account was created if the link changes: none before, or one the auth data no longer has.
    const created = m.linkedAccountId !== accountId;
    m.linkedAccountId = accountId;
    m.updatedAt = now;
    app.status = 'operational';
    app.firstTransaction = { status: 'awaiting' };
    this.event(app, caller, role, 'Go-live verified; country is operational', 'go_live_verification', 'operational');
    this.event(app, null, 'system', `${cname} activated on Global Account ${accountId}${created ? ' (account created)' : ''}`, null, null);
    this.event(app, null, 'system', `Live MID ${mid.mid} issued for ${cname}`, null, null);
    for (const k of ensureKeySets(db, m.id, now, 'System (go-live)')) {
      if (k.environment === 'production') this.event(app, null, 'system', `Production API keys ${k.id} issued for ${cname}; the merchant collects them in the Merchant Portal`, null, null);
    }
    this.notify(db, 'go_live', app, m, ['cs', 'risk'], {
      title: `Live: ${m.legalName} · ${cname}`,
      body: `${app.id} passed go-live verification. ${cname} is now operational for ${m.id} with live MID ${mid.mid}.`,
      to: [m.primaryContact.email, TEAM_MAILBOX.sales, TEAM_MAILBOX.cs],
    });
    db.goLiveIntents = (db.goLiveIntents ?? []).filter((i) => i.applicationId !== app.id);
    app.updatedAt = now;
    this.save(db);
    return app;
  }

  /** Entity, parent/suspension gate, region and one-MID-per-region checks for a go-live. Writes nothing. */
  private goLiveChecks(db: MerchantDb, app: CountryApplication): { entityId: string; regionCode: string } {
    const entities = db.entities ?? [];
    const entity = entityOfApplication(entities, app) ?? fail(409, 'INVALID_TRANSITION', { message: 'This application has no merchant entity, so it cannot go live. It has been flagged for review.' });
    const blocked = goLiveBlocker({ merchants: db.merchants, entities, applications: db.applications }, entity.id, app.country);
    if (blocked) fail(409, blocked.code, { message: blocked.message });
    const regionCode = app.regionCode ?? regionForCountry(app.country) ?? fail(422, 'COUNTRY_NOT_SUPPORTED', { message: 'No region is configured for this country, so no live MID can be issued.' });
    // One MID per merchant account. Two unnamed (main) accounts in one region would be a data error.
    const held = (db.mids ?? []).find((x) => x.applicationId === app.id) ?? (app.account ? undefined : (db.mids ?? []).find((x) => x.entityId === entity.id && x.regionCode === regionCode && !db.applications.find((y) => y.id === x.applicationId)?.account));
    if (held) fail(409, 'MID_CONFLICT', { message: held.applicationId === app.id ? `This account already has live MID ${held.mid}.` : `This merchant entity already has live MID ${held.mid} in this region.` });
    return { entityId: entity.id, regionCode };
  }

  // ------------------------------------------------------------------- MCC

  /**
   * Sets the parent merchant's MCC directly. Only before Risk has approved the merchant; after that
   * a change needs a change request that Risk approves. Every change is recorded.
   */
  private setMcc(id: string, body: any, caller: Caller, role: StaffRole): GlobalMerchant {
    this.requireRole(role, 'cs');
    const db = this.load();
    const m = this.findMerchant(db, id);
    if (this.riskApproved(db, m.id)) {
      fail(409, 'MCC_CHANGE_REQUIRED', { message: `${m.legalName} has been approved by Risk, so its MCC can only change through a change request that Risk approves.` });
    }
    const { entry, catalogue, restricted } = this.readMccChoice(db, m.id, body?.code);
    if (m.mcc?.code === entry.code) return this.withStatus(db, m);
    const now = this.now();
    const previous = mccRef(m.mcc);
    m.mcc = this.assignedMcc(entry, catalogue, now, caller.name);
    m.updatedAt = now;
    this.mccEvent(db, {
      at: now, merchantId: m.id, outcome: 'set_before_approval', previous, next: mccRef(entry), reason: str(body?.reason, 500).trim() || 'Set before Risk approval',
      requestId: null, requestedBy: caller.name, requestedRole: role, requestedAt: now, decidedBy: null, decidedRole: null, decidedAt: null, comment: null, restrictedIn: restricted,
    });
    this.save(db);
    return this.withStatus(db, m);
  }

  /** Asks Risk to change an approved merchant's MCC. The MCC stays as it is until Risk approves. */
  private requestMccChange(id: string, body: any, caller: Caller, role: StaffRole): MccChangeRequest {
    this.requireRole(role, 'cs');
    const db = this.load();
    const m = this.findMerchant(db, id);
    if (!this.riskApproved(db, m.id)) {
      fail(409, 'INVALID_TRANSITION', { message: `${m.legalName} hasn't been approved by Risk yet, so its MCC can be set directly in its application.` });
    }
    const pending = (db.mccRequests ?? []).find((r) => r.merchantId === m.id && r.status === 'pending');
    if (pending) fail(409, 'MCC_CHANGE_PENDING', { message: `MCC change ${pending.id} is waiting for a Risk decision. Wait for that decision first.` });
    const profile = (db.changeRequests ?? []).find((r) => r.merchantId === m.id && r.scope === 'merchant_profile' && r.status === 'pending');
    if (profile) fail(409, 'CHANGE_PENDING', { message: `The profile already has a change waiting for Risk (${profile.id}). Wait for that decision first.` });
    const reason = str(body?.reason, 500).trim();
    if (reason.length < 10) fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'business', field: 'reason', message: 'Explain why the MCC should change (at least 10 characters).' }] });
    const { entry, restricted } = this.readMccChoice(db, m.id, body?.code);
    if (m.mcc?.code === entry.code) fail(422, 'VALIDATION_FAILED', { message: `${entry.code} is already this merchant's MCC.` });

    const now = this.now();
    db.seq.mccRequest ??= 1;
    const request: MccChangeRequest = {
      id: `MCR-${String(db.seq.mccRequest++).padStart(4, '0')}`,
      merchantId: m.id, previous: mccRef(m.mcc), proposed: mccRef(entry)!, reason, restrictedIn: restricted,
      requestedBy: caller.name, requestedRole: role, requestedAt: now,
      status: 'pending', decidedBy: null, decidedRole: null, decidedAt: null, decisionComment: null,
    };
    db.mccRequests ??= [];
    db.mccRequests.push(request);
    this.mccEvent(db, this.requestEvent(request, 'change_requested', now));
    this.notifyMerchant(db, 'mcc_change_requested', m, ['risk'], {
      title: `MCC change to review: ${m.legalName}`,
      body: `${caller.name} asked to change the MCC from ${mccText(request.previous)} to ${mccText(request.proposed)}${restricted.length ? ` (restricted in ${restricted.join(', ')})` : ''}. Reason: ${reason}`,
      to: [TEAM_MAILBOX.risk],
    });
    this.save(db);
    return request;
  }

  /** Risk approves (the MCC changes now) or rejects (nothing changes) a pending MCC change request. */
  private decideMccChange(id: string, requestId: string, body: any, caller: Caller, role: StaffRole): MccChangeRequest {
    this.requireRole(role, 'risk');
    const db = this.load();
    const m = this.findMerchant(db, id);
    const request = (db.mccRequests ?? []).find((r) => r.id === requestId && r.merchantId === m.id) ?? fail(404, 'NOT_FOUND', { message: `No MCC change request ${requestId}.` });
    if (request.status !== 'pending') fail(409, 'INVALID_TRANSITION', { message: `MCC change ${request.id} has already been ${request.status}.` });
    const decision = body?.decision;
    if (decision !== 'approve' && decision !== 'reject') fail(400, 'VALIDATION_FAILED', { message: 'Choose approve or reject.' });
    const comment = str(body?.comment, 1000).trim();
    if (decision === 'reject' && comment.length < 10) {
      fail(422, 'VALIDATION_FAILED', { errors: [{ section: 'business', field: 'comment', message: 'Give the reason for rejecting (at least 10 characters).' }] });
    }

    const now = this.now();
    if (decision === 'approve') {
      // The catalogue or the merchant's countries may have changed since the request was made.
      const { entry, catalogue, restricted } = this.readMccChoice(db, m.id, request.proposed.code);
      m.mcc = this.assignedMcc(entry, catalogue, now, caller.name);
      m.updatedAt = now;
      request.restrictedIn = restricted;
    }
    Object.assign(request, { status: decision === 'approve' ? 'approved' : 'rejected', decidedBy: caller.name, decidedRole: role, decidedAt: now, decisionComment: comment || null });
    this.mccEvent(db, this.requestEvent(request, decision === 'approve' ? 'change_approved' : 'change_rejected', now));
    this.notifyMerchant(db, 'mcc_change_decided', m, ['cs'], {
      title: `MCC change ${decision === 'approve' ? 'approved' : 'rejected'}: ${m.legalName}`,
      body: decision === 'approve'
        ? `Risk approved the MCC change to ${mccText(request.proposed)}.${comment ? ` ${comment}` : ''}`
        : `Risk rejected the MCC change to ${mccText(request.proposed)}. The MCC stays ${mccText(request.previous)}. ${comment}`,
      to: [TEAM_MAILBOX.sales],
    });
    this.save(db);
    return request;
  }

  private catalogue(): MccCatalogue {
    return this.opts.mcc?.catalogue() ?? EMPTY_MCC_CATALOGUE;
  }

  private legacyMerchantOf(requestId: string): string {
    return (this.load().mccRequests ?? []).find((r) => r.id === requestId)?.merchantId ?? fail(404, 'NOT_FOUND', { message: `No change request ${requestId}.` });
  }

  /** Risk has approved at least one of the merchant's applications (MCC changes then need Risk). */
  private riskApproved(db: MerchantDb, merchantId: string): boolean {
    return merchantRiskApproved(db, merchantId);
  }

  /** A catalogue MCC that is available in every country the merchant has an open or live application in. */
  private readMccChoice(db: MerchantDb, merchantId: string, rawCode: unknown): { entry: MccCatalogueEntry; catalogue: MccCatalogue; restricted: string[] } {
    const catalogue = this.catalogue();
    if (!catalogue.source || !catalogue.entries.length) fail(422, 'MCC_NOT_AVAILABLE', { message: 'No MCC catalogue has been loaded yet, so an MCC cannot be assigned.' });
    const code = str(rawCode, 8).trim();
    const entry = catalogue.entries.find((e) => e.code === code) ?? fail(422, 'MCC_NOT_AVAILABLE', { message: `MCC ${code || '(blank)'} is not in the catalogue.` });
    const countries = db.applications.filter((a) => a.merchantId === merchantId && a.status !== 'rejected').map((a) => a.country);
    const { unavailable, restricted } = mccCountryCheck(catalogue, entry.code, countries);
    if (unavailable.length) {
      fail(422, 'MCC_NOT_AVAILABLE', { message: `MCC ${entry.code} is not available in ${unavailable.map((c) => ONBOARDING_COUNTRIES[c]?.name ?? c).join(', ')}.` });
    }
    return { entry, catalogue, restricted };
  }

  private assignedMcc(entry: MccCatalogueEntry, catalogue: MccCatalogue, at: number, by: string) {
    return { code: entry.code, description: entry.description, catalogueVersion: catalogue.source!.version, catalogueKind: catalogue.source!.kind, setAt: at, setBy: by };
  }

  private requestEvent(r: MccChangeRequest, outcome: MccAuditEvent['outcome'], at: number): MccAuditEvent {
    return {
      at, merchantId: r.merchantId, outcome, previous: r.previous, next: r.proposed, reason: r.reason, requestId: r.id,
      requestedBy: r.requestedBy, requestedRole: r.requestedRole, requestedAt: r.requestedAt,
      decidedBy: r.decidedBy, decidedRole: r.decidedRole, decidedAt: r.decidedAt, comment: r.decisionComment, restrictedIn: r.restrictedIn,
    };
  }

  private mccEvent(db: MerchantDb, e: MccAuditEvent) {
    db.mccEvents ??= [];
    db.mccEvents.unshift(e);
    db.mccEvents = db.mccEvents.slice(0, 1000);
  }

  // ---------------------------------------------------------- notifications

  private markRead(body: any, role: StaffRole): { updated: number } {
    const db = this.load();
    const ids: string[] | null = Array.isArray(body?.ids) ? body.ids : null;
    let updated = 0;
    for (const n of db.notifications) {
      if ((!ids || ids.includes(n.id)) && seesNotification(n.audience, role) && !n.readBy.includes(role)) {
        n.readBy.push(role);
        updated++;
      }
    }
    this.save(db);
    return { updated };
  }

  private notify(
    db: MerchantDb,
    event: NotificationEvent,
    app: CountryApplication,
    merchant: MerchantRecord,
    audience: StaffRole[],
    msg: { title: string; body: string; to: string[] },
  ) {
    db.notifications.unshift({
      id: `NT-${db.seq.notification++}`,
      at: this.now(),
      event,
      title: msg.title,
      body: msg.body,
      applicationId: app.id,
      merchantId: merchant.id,
      country: app.country,
      audience,
      email: { to: msg.to, subject: `[Mobi Global Platform] ${msg.title}`, status: 'simulated' },
      readBy: [],
    });
    db.notifications = db.notifications.slice(0, 300);
  }

  // ------------------------------------------------- Product & Payment Config

  private products(id: string, role: StaffRole) {
    const db = this.load();
    return productView(db, this.findApplication(db, id), role, this.now());
  }

  /** Runs a product, settlement or pricing change and saves it with its history entries in one write. */
  private productAction<T extends object>(id: string, caller: Caller, role: StaffRole, run: (ctx: ProductContext) => T) {
    const db = this.load();
    const app = this.findApplication(db, id);
    const result = run(this.productContext(db, app, caller, role));
    app.updatedAt = this.now();
    this.save(db);
    return { ...result, view: productView(db, app, role, this.now()) };
  }

  /**
   * Re-authentication with the 5-minute window (settlement, USD fees, deactivations). Returns the auth
   * server's reply when no valid code was given (403 MFA_CODE_REQUIRED, wrong or blocked code), else null.
   */
  private async stepUp(token: string | null, code: unknown): Promise<ServerReply | null> {
    if (!this.opts.auth.stepUp) fail(503, 'SERVICE_UNAVAILABLE', { message: 'Re-authentication is not available.' });
    try {
      await this.opts.auth.stepUp!(token, code);
      return null;
    } catch (e: any) {
      if (e && typeof e.status === 'number' && e.body) return { status: e.status, body: e.body };
      throw e;
    }
  }

  /** True when a products save would change a settlement cycle of a product that stays on. */
  private settlementChanges(db: MerchantDb, app: CountryApplication, body: any): boolean {
    const current = productState(db, app).config.settlement;
    const next: Record<string, unknown> = body?.settlement && typeof body.settlement === 'object' ? body.settlement : {};
    const on = new Set((Array.isArray(body?.products) ? body.products : []).filter((p: any) => p?.enabled === true).map((p: any) => p.methodCode));
    return [...new Set([...Object.keys(current), ...Object.keys(next)])].some((c) => on.has(c) && (current[c] ?? null) !== ((next[c] as string) || null));
  }

  private productContext(db: MerchantDb, app: CountryApplication, caller: Caller, role: StaffRole): ProductContext {
    const merchant = this.findMerchant(db, app.merchantId);
    return {
      db,
      app,
      caller,
      role,
      now: this.now(),
      record: (text, opts) => this.event(app, opts?.system ? null : caller, opts?.system ? 'system' : role, text, null, null, opts?.comment),
      notify: (event, audience, title, body, email) => {
        db.notifications.unshift({ id: `NT-${db.seq.notification++}`, at: this.now(), event, title, body, applicationId: app.id, merchantId: merchant.id, country: app.country, audience, ...(email ? { email: { ...email, status: 'simulated' as const } } : {}), readBy: [] });
        db.notifications = db.notifications.slice(0, 300);
      },
    };
  }

  /** A notification about the merchant as a whole (no application); it links to the merchant. */
  private notifyMerchant(db: MerchantDb, event: NotificationEvent, merchant: MerchantRecord, audience: StaffRole[], msg: { title: string; body: string; to: string[] }) {
    db.notifications.unshift({
      id: `NT-${db.seq.notification++}`,
      at: this.now(),
      event,
      title: msg.title,
      body: msg.body,
      applicationId: '',
      merchantId: merchant.id,
      audience,
      email: { to: msg.to, subject: `[Mobi Global Platform] ${msg.title}`, status: 'simulated' },
      readBy: [],
    });
    db.notifications = db.notifications.slice(0, 300);
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Four eyes on go-live: the Customer Support person who prepared and submitted the application
   * can't also confirm its go-live. (On in the app; tests that use one login turn it on explicitly.)
   */
  private requireSecondPerson(app: CountryApplication, caller: Caller) {
    if (!this.opts.goLiveFourEyes) return;
    const submitted = [...app.history].reverse().find((h) => h.action === 'Submitted for Risk review' || h.action === 'Resubmitted after correction');
    const preparer = app.preparedBy ?? (submitted ? { userId: null, name: submitted.by } : null);
    if (preparer && (preparer.userId === caller.userId || (!preparer.userId && preparer.name === caller.name))) {
      fail(403, 'SAME_PERSON', { message: `${preparer.name} prepared and submitted this application, so a different Customer Support colleague must confirm go-live.` });
    }
  }

  /** Changes are allowed while Live or Suspended, never after termination (PRD CHG-11). */
  private requireNotTerminated(resource: string, id: string, sub: string | undefined) {
    // Reads the stored data as it is (no upgrade or save): a read-only check must not use up the
    // request's one chance to write, and data from before termination existed has nothing to block.
    const raw = this.opts.storage.getItem(this.storageKey);
    if (!raw) return;
    const db = JSON.parse(raw) as MerchantDb;
    db.terminations ??= [];
    let gmid: string | null = null;
    let country: string | null = null;
    if (resource === 'merchants' && sub !== 'terminations') gmid = id;
    else if (resource === 'applications' && sub !== 'documents') {
      const app = db.applications.find((a) => a.id === id);
      if (app) [gmid, country] = [app.merchantId, app.country];
    }
    if (!gmid) return;
    const merchant = db.merchants.find((x) => x.id === gmid);
    if (!merchant) return;
    const status = merchant.lifecycleStatus ?? 'active';
    if (status === 'terminated' || status === 'closed' || (country && terminationEffect(db, gmid, country, null).terminated)) {
      fail(409, 'MERCHANT_TERMINATED', { message: `${merchant.legalName}${country && status !== 'terminated' && status !== 'closed' ? ` in ${ONBOARDING_COUNTRIES[country]?.name ?? country}` : ''} is terminated. No details can be changed after termination.` });
    }
  }

  private requireRole(role: StaffRole, needed: StaffRole) {
    if (role !== needed) fail(403, 'ROLE_NOT_PERMITTED', { message: `Only ${needed === 'risk' ? 'Risk' : needed === 'finops' ? 'FinOps' : 'Customer Support'} can do this.` });
  }

  /**
   * Suspension blocks new merchant-level activity (new country applications) and go-live until Risk
   * reactivates the merchant. Existing applications continue their controlled review: drafts can be
   * edited and submitted, Risk can approve, return or reject, and CS can work through readiness.
   */
  private requireNotSuspended(merchant: MerchantRecord, action: string, only?: ('suspended' | 'terminated' | 'closed')[]) {
    const status = merchant.lifecycleStatus ?? 'active';
    if (only && !only.includes(status as 'suspended')) return;
    if (status === 'terminated' || status === 'closed') fail(409, 'MERCHANT_TERMINATED', { message: `${merchant.legalName} is terminated, so it can't ${action}.` });
    if (status === 'suspended') fail(409, 'MERCHANT_SUSPENDED', { message: `${merchant.legalName} is suspended, so it can't ${action}. Risk must reactivate the merchant first.` });
  }

  private findMerchant(db: MerchantDb, id: string): MerchantRecord {
    return db.merchants.find((m) => m.id === id) ?? fail(404, 'NOT_FOUND', { message: `No Global Merchant ${id}.` });
  }

  /**
   * Optimistic-lock check for the high-impact actions (submit, Risk decision, go-live, callback URL).
   * A client that sends `expectedVersion` (the application's updatedAt it last loaded) is refused if
   * the application changed since. Callers that send none are not checked.
   */
  private checkVersion(id: string, sub: string | undefined, body: any, method: string, caller: Caller) {
    const expected = body?.expectedVersion;
    if (typeof expected !== 'number') return;
    // Draft saves and submit: refused only when someone ELSE changed the application since this screen
    // loaded. The user's own other actions (uploads, MCC, pre-fill) don't count as a conflict.
    if (sub === 'submit' || (!sub && method === 'PUT')) {
      const app = this.findApplication(this.load(), id);
      const other = app.history.find((h) => h.at > expected && h.by !== caller.name && h.by !== 'System');
      if (other) fail(409, 'STALE_VERSION', { message: `${other.by} changed this application since you opened it. Reload to see their changes before you ${sub === 'submit' ? 'submit' : 'save'}.` });
      return;
    }
    const guarded = sub === 'review' || sub === 'ipn' || (sub === 'readiness' && ['request_go_live', 'confirm_go_live', 'set_ipn'].includes(body?.action));
    if (!guarded) return;
    const app = this.findApplication(this.load(), id);
    if (app.updatedAt !== expected) fail(409, 'STALE_VERSION', { message: `${id} was changed by someone else since you opened it. Reload to see the latest, then try again.` });
  }

  private claimHeldByOther(app: CountryApplication, caller: Caller) {
    const c = app.claim;
    return c && c.userId !== caller.userId && this.now() - c.at < CLAIM_LAPSE_MS ? c : null;
  }

  /** Risk takes an application so two reviewers don't work on it at once. `takeOver` replaces a live claim. */
  private claim(id: string, body: any, caller: Caller, role: StaffRole): CountryApplication {
    this.requireRole(role, 'risk');
    const db = this.load();
    const app = this.findApplication(db, id);
    if (app.status !== 'pending_risk_review') fail(409, 'INVALID_TRANSITION', { message: 'Only applications pending Risk review can be claimed.' });
    const other = this.claimHeldByOther(app, caller);
    if (other && body?.takeOver !== true) fail(409, 'CLAIMED_BY_OTHER', { message: `${other.by} is reviewing this application.` });
    app.claim = { by: caller.name, userId: caller.userId, at: this.now() };
    this.event(app, caller, role, other ? `Review taken over from ${other.by}` : 'Review claimed', null, null);
    this.save(db);
    return app;
  }

  private release(id: string, caller: Caller, role: StaffRole): CountryApplication {
    this.requireRole(role, 'risk');
    const db = this.load();
    const app = this.findApplication(db, id);
    const other = this.claimHeldByOther(app, caller);
    if (other) fail(409, 'CLAIMED_BY_OTHER', { message: `${other.by} is reviewing this application.` });
    if (app.claim) this.event(app, caller, role, 'Review released', null, null);
    app.claim = null;
    this.save(db);
    return app;
  }

  private findApplication(db: MerchantDb, id: string): CountryApplication {
    return db.applications.find((a) => a.id === id) ?? fail(404, 'NOT_FOUND', { message: `No application ${id}.` });
  }

  private withStatus(db: MerchantDb, m: MerchantRecord): GlobalMerchant {
    return { ...m, lifecycleStatus: m.lifecycleStatus ?? 'active', lifecycleReason: m.lifecycleReason ?? null, lifecycleUpdatedAt: m.lifecycleUpdatedAt ?? null, lifecycleUpdatedBy: m.lifecycleUpdatedBy ?? null, globalStatus: deriveGlobalStatus(db.applications.filter((a) => a.merchantId === m.id)), suspensionSummary: this.suspensionSummary(db, m.id) };
  }

  /** Live businesses and how many of them are suspended (staff view). */
  private suspensionSummary(db: MerchantDb, gmid: string): NonNullable<GlobalMerchant['suspensionSummary']> {
    const live = db.applications.filter((a) => a.merchantId === gmid && a.status === 'operational');
    const suspended = live.filter((a) => effectFor(db, gmid, a.country, null).suspended).length;
    return { live: live.length, suspended, state: !suspended ? 'none' : suspended === live.length ? 'all' : 'partial' };
  }

  private summary(db: MerchantDb, a: CountryApplication, m: MerchantRecord): ApplicationSummary {
    const mid = (db.mids ?? []).find((x) => x.applicationId === a.id);
    return { id: a.id, merchantId: a.merchantId, merchantName: m.legalName, accountName: accountNameOf(a), country: a.country, currency: a.currency, status: a.status, priority: a.data.business.approvalPriority ?? 'medium', submissionCount: a.submissionCount, createdAt: a.createdAt, updatedAt: a.updatedAt, liveMid: mid ? { mid: mid.mid, source: mid.source } : null };
  }

  /** Who uploaded each file: kept for known files, the caller for new ones. */
  private withUploaders(app: CountryApplication, data: ApplicationData, caller: Caller, role: StaffRole): ApplicationData {
    return { ...data, documents: stampUploads(app.data.documents, data.documents, caller.name, role) };
  }

  private event(app: CountryApplication, caller: Caller | null, role: StaffRole | 'system' | 'merchant', action: string, from: ApplicationStatus | null, to: ApplicationStatus | null, comment?: string, sections?: SectionKey[]) {
    const e: HistoryEvent = { at: this.now(), action, by: caller?.name ?? 'System', role, fromStatus: from, toStatus: to };
    if (comment) e.comment = comment;
    if (sections?.length) e.sections = sections;
    app.history.push(e);
  }

  /** Accepts only the known shape for the country, so stray fields can't be stored. */
  private readData(country: string, raw: any): ApplicationData {
    const cfg = ONBOARDING_COUNTRIES[country];
    const base = emptyApplicationData(country);
    const b = raw?.business ?? {};
    const c = raw?.contact ?? {};
    const t = raw?.transaction ?? {};
    base.business = {
      approvalPriority: APPROVAL_PRIORITIES.includes(b.approvalPriority) ? b.approvalPriority : 'medium',
      tradingName: str(b.tradingName, 160),
      ...(typeof b.legalName === 'string' && b.legalName.trim() ? { legalName: str(b.legalName, 160).trim() } : {}),
      localRegistrationNumber: str(b.localRegistrationNumber, 40).trim(),
      incorporationDate: str(b.incorporationDate, 10).trim(),
      businessType: str(b.businessType, 80),
      taxId: str(b.taxId, 40).trim(),
      secondaryTaxId: cfg.secondaryTaxId ? str(b.secondaryTaxId, 40).trim() : '',
      website: str(b.website, 200).trim(),
      industry: str(b.industry, 80),
      address: str(b.address, 400),
    };
    const settlementEmails = (Array.isArray(c.settlementEmails) ? c.settlementEmails : []).slice(0, MAX_SETTLEMENT_EMAILS).map((e: unknown) => str(e, 254).trim());
    base.contact = {
      phone: str(c.phone, 30).trim(),
      email: str(c.email, 254).trim(),
      currentAddress: c.sameAsRegistered === true ? '' : str(c.currentAddress, 400),
      sameAsRegistered: c.sameAsRegistered === true,
      settlementEmails: settlementEmails.length ? settlementEmails : [''],
    };
    for (const f of cfg.bankFields) base.bank[f.key] = str(raw?.bank?.[f.key], 120).trim();
    base.transaction = {
      dailyLimit: num(t.dailyLimit),
      minTransactionValue: num(t.minTransactionValue),
      merchantCategory: merchantCategoryLabel(t.merchantCategory) ? t.merchantCategory : '',
      connectionType: connectionTypeLabel(t.connectionType) ? t.connectionType : '',
      ipnCallbackUrl: str(t.ipnCallbackUrl, 500).trim(),
      sendReceipts: t.sendReceipts === true,
    };
    if (str(t.ipnCallbackUrlSandbox, 500).trim()) base.transaction.ipnCallbackUrlSandbox = str(t.ipnCallbackUrlSandbox, 500).trim();
    const byMethod = Object.entries(t.ipnByMethod && typeof t.ipnByMethod === 'object' ? (t.ipnByMethod as Record<string, unknown>) : {})
      .map(([k, v]) => [k, str(v, 500).trim()] as const)
      .filter(([k, v]) => /^[a-z0-9_]{1,40}$/.test(k) && !!v);
    if (byMethod.length) base.transaction.ipnByMethod = Object.fromEntries(byMethod.slice(0, 50));
    base.directors = (Array.isArray(raw?.directors) ? raw.directors : []).slice(0, 20).map(
      (d: any): Director => ({
        id: str(d?.id, 20) || randomToken(6),
        name: str(d?.name, 120),
        contactNumber: str(d?.contactNumber, 30).trim(),
        nationality: str(d?.nationality, 60),
        profileUrl: str(d?.profileUrl, 200).trim(),
        idNumber: str(d?.idNumber, 40),
      }),
    );
    // One file per document type: a later file replaces an earlier one.
    const docTypes = new Set(cfg.documents.map((d) => d.type));
    const docs = new Map<string, DocumentRecord>();
    for (const d of (Array.isArray(raw?.documents) ? raw.documents : []).slice(0, 40)) {
      if (!docTypes.has(d?.type)) continue;
      docs.set(d.type, { id: str(d.id, 20) || randomToken(6), type: d.type, fileName: str(d.fileName, 160), sizeKb: num(d.sizeKb) ?? 0, uploadedAt: num(d.uploadedAt) ?? this.now(), sample: d.sample !== false });
    }
    base.documents = [...docs.values()];
    const x = raw?.extraction;
    if (x && typeof x === 'object' && (x.source === 'mobi_form' || x.source === 'ssm_profile')) {
      base.extraction = {
        source: x.source,
        fileName: str(x.fileName, 160),
        simulated: x.simulated === true,
        extractedAt: num(x.extractedAt) ?? this.now(),
        by: str(x.by, 120),
        fields: (Array.isArray(x.fields) ? x.fields : []).slice(0, 80).map((f: any) => ({ field: str(f?.field, 60), label: str(f?.label, 120), value: str(f?.value, 400) })).filter((f: { field: string }) => f.field),
        warnings: (Array.isArray(x.warnings) ? x.warnings : []).slice(0, 10).map((w: unknown) => str(w, 300)),
      };
    }
    return base;
  }

  // ------------------------------------------------- merchant portal (read only)

  /**
   * What the merchant-facing portal may show for one merchant: its live (operational) countries
   * and the Pay-in payment methods switched on for each. Used by the merchant portal service;
   * returns null for an unknown merchant.
   */
  portalProfile(merchantId: string): MerchantPortalProfile | null {
    this.ensureSeeded();
    const db = this.load();
    const merchant = db.merchants.find((m) => m.id === merchantId);
    if (!merchant) return null;
    const countries = db.applications
      .filter((a) => a.merchantId === merchantId && a.status === 'operational')
      .map((app) => {
        const state = productState(db, app);
        const enabled = new Set(state.config.products.filter((p) => p.enabled && p.flow === 'payin').map((p) => p.methodCode));
        return {
          code: app.country,
          applicationId: app.id,
          accountName: accountNameOf(app),
          mid: (db.mids ?? []).find((m) => m.applicationId === app.id)?.mid ?? null,
          currency: ONBOARDING_COUNTRIES[app.country].currency,
          methods: state.methods.filter((m) => enabled.has(m.code)).map((m) => ({ code: m.code, name: m.name })),
        };
      });
    const today = todayIso(this.now());
    const settings: MerchantSettingsView = {
      merchant: { id: merchant.id, name: merchant.legalName },
      countries: db.applications
        .filter((a) => a.merchantId === merchantId && a.status === 'operational')
        .map((app) => {
          const state = productState(db, app);
          const cfg = ONBOARDING_COUNTRIES[app.country];
          const t = app.data.transaction;
          return {
            applicationId: app.id,
            accountName: accountNameOf(app),
            country: app.country,
            countryName: cfg.name,
            currency: cfg.currency,
            mid: (db.mids ?? []).find((m) => m.applicationId === app.id)?.mid ?? null,
            ipnCallbackUrl: t.ipnCallbackUrl,
            ipnOverrides: this.ipnMethods(db, app).filter((x) => x.url).map((x) => ({ method: x.name, url: x.url! })),
            dailyLimit: t.dailyLimit,
            minTransactionValue: t.minTransactionValue,
            sendReceipts: t.sendReceipts,
            products: state.config.products
              .filter((p) => p.enabled)
              .map((p) => {
                const v = pricingInEffect(state.versions, p.methodCode, today, p.flow);
                const next = state.versions
                  .filter((x) => x.methodCode === p.methodCode && x.flow === p.flow && !x.subMerchantId && x.status === 'scheduled' && x.startDate > today)
                  .sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
                return {
                  name: state.methods.find((m) => m.code === p.methodCode)?.name ?? p.methodCode,
                  flow: p.flow,
                  settlement: p.flow === 'payin' ? (state.config.settlement[p.methodCode] ?? null) : null,
                  pricing: v ? pricingSummary(v) : null,
                  effective: v ? periodText(v) : null,
                  extras: [chargeInEffect(chargesOf(db, app.id), 'subscription', p.methodCode, p.flow, today, null), chargeInEffect(chargesOf(db, app.id), 'promotion', p.methodCode, p.flow, today, null)].filter((c): c is SecondaryCharge => !!c).map(chargeSummary).join(' · ') || null,
                  upcoming: next ? `${pricingSummary(next)} from ${fmtDay(next.startDate)}` : null,
                };
              }),
          };
        }),
    };
    const t = (db.terminations ?? []).find((x) => x.gmid === merchant.id && x.scope === 'merchant' && (x.status === 'terminated' || x.status === 'closed'));
    return { id: merchant.id, legalName: merchant.legalName, countries, settings, underReview: merchantUnderReview(db, merchant.id), closure: t ? { status: t.status as 'terminated' | 'closed', holdEndsAt: t.holdEndsAt } : null };
  }

  // ------------------------------------------------ transactions (read only)

  /**
   * Live MIDs with what the transaction service needs to know about them: merchant, sub-merchants,
   * products switched on, pricing versions, settlement and transaction settings. Read by the
   * sample transaction data (transaction-data.ts); the real gateway keeps its own copy.
   */
  transactionSources(): TxnSource[] {
    this.ensureSeeded();
    const db = this.load();
    const out: TxnSource[] = [];
    for (const app of db.applications.filter((a) => a.status === 'operational')) {
      const merchant = db.merchants.find((m) => m.id === app.merchantId);
      const mid = (db.mids ?? []).find((m) => m.applicationId === app.id);
      const cfg = ONBOARDING_COUNTRIES[app.country];
      if (!merchant || !mid || !cfg) continue;
      const state = productState(db, app);
      const subMerchants = (db.entities ?? [])
        .filter((e) => e.gmid === merchant.id && e.kind === 'sub' && e.country === app.country && e.status === 'live' && accountOfSub(db, e)?.id === app.id)
        .map((e) => ({ e, mid: (db.mids ?? []).find((m) => m.entityId === e.id) }))
        .filter((x) => !!x.mid)
        .map(({ e, mid: sm }) => ({ id: e.id, name: e.displayName || e.legalEntity?.legalName || e.id, mid: sm!.mid, issuedAt: sm!.issuedAt, demo: sm!.demo || sm!.source === 'migrated' }));
      out.push({
        gmid: merchant.id,
        merchantName: merchant.legalName,
        suspended: (merchant.lifecycleStatus ?? 'active') === 'suspended',
        applicationId: app.id,
        country: app.country,
        countryName: cfg.name,
        currency: cfg.currency,
        mid: mid.mid,
        midIssuedAt: mid.issuedAt,
        midDemo: mid.demo || mid.source === 'migrated',
        ipnCallbackUrl: app.data.transaction.ipnCallbackUrl,
        ipnByMethod: { ...(app.data.transaction.ipnByMethod ?? {}) },
        minTransactionValue: app.data.transaction.minTransactionValue,
        products: state.config.products
          .filter((p) => p.enabled)
          .map((p) => ({ methodCode: p.methodCode, methodName: state.methods.find((m) => m.code === p.methodCode)?.name ?? p.methodCode, flow: p.flow })),
        settlement: { ...state.config.settlement },
        versions: state.versions,
        charges: chargesOf(db, app.id),
        deactivations: state.config.deactivations ?? [],
        subMerchants,
        suspensionBlocks: [...transactionBlocks(db, merchant.id, app.country), ...terminationBlocks(db, merchant.id, app.country)],
        terminated: terminationEffect(db, merchant.id, app.country, null).terminated,
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- storage

  /** Explicit demo reset only (mobiDemo.reset / resetMerchants). Never called automatically. */
  async resetAll() {
    this.opts.storage.removeItem(this.storageKey);
    this.ensureSeeded();
  }

  /** Copy of the data as it was before the first upgrade to schema revision 3. Written once, never overwritten. */
  get backupKey() {
    return `${this.storageKey}.backup.r2`;
  }

  /** Prototype/QA: upgrade status, history and records that couldn't be upgraded safely. Writes nothing beyond a normal load. */
  dataReport(): MerchantDataReport {
    this.ensureSeeded();
    const db = this.load();
    return {
      schemaRevision: db.schemaRevision ?? null,
      backupKey: this.backupKey,
      backupPresent: this.opts.storage.getItem(this.backupKey) !== null,
      upgradePending: this.upgradePending,
      log: db.migrationLog ?? [],
      flags: migrationFlags(db),
    };
  }

  /** Prototype/QA, run by hand only: puts the pre-upgrade backup back, keeping a copy of the data it replaces. */
  restoreBackup(): string {
    const backup = this.opts.storage.getItem(this.backupKey);
    if (backup === null) return 'There is no pre-upgrade backup to restore.';
    const current = this.opts.storage.getItem(this.storageKey);
    const copyKey = `${this.storageKey}.backup.pre-restore.${this.now()}`;
    if (current !== null) this.opts.storage.setItem(copyKey, current);
    this.opts.storage.setItem(this.storageKey, backup);
    return `Restored the pre-upgrade backup. The data it replaced is kept under ${copyKey}. This build upgrades it again on the next request; an older build uses it as it is.`;
  }

  /**
   * Seeds a browser that has no merchant data. Version 2 data (the earlier registration form) is
   * backed up and replaced with the new demo data, once. Unreadable data or data from any other
   * version is left in place (and backed up) and requests fail clearly.
   */
  private ensureSeeded() {
    const raw = this.opts.storage.getItem(this.storageKey);
    if (raw === null) {
      const now = this.now();
      this.save(freshDemoDb(now));
      return;
    }
    let version: unknown;
    try {
      version = JSON.parse(raw)?.version;
    } catch {
      fail(500, 'DATA_UNREADABLE', { message: 'Stored merchant data could not be read. It has been left unchanged.' });
    }
    if (typeof version === 'number' && REPLACED_VERSIONS.includes(version)) {
      const key = `${this.storageKey}.backup.v${version}`;
      if (this.opts.storage.getItem(key) === null) this.opts.storage.setItem(key, raw);
      const now = this.now();
      this.save(freshDemoDb(now));
      return;
    }
    if (version !== DB_VERSION) {
      const key = `${this.storageKey}.backup.v${String(version)}`;
      try {
        if (this.opts.storage.getItem(key) === null) this.opts.storage.setItem(key, raw);
      } catch {
        // Backing up is best effort here; the data itself is not touched either way.
      }
      fail(503, 'DATA_VERSION_UNSUPPORTED', {
        message: `Stored merchant data is from an unsupported version (${String(version)}). It has been kept unchanged. Run mobiDemo.resetMerchants() to start again with demo data.`,
      });
    }
  }

  // Re-read on every request so changes made in another tab apply immediately. Each read also
  // applies the data upgrade (merchant-migrations.ts); it is saved only after a backup exists.
  private load(): MerchantDb {
    let raw = this.opts.storage.getItem(this.storageKey)!;
    let stored = JSON.parse(raw) as MerchantDb;
    if (this.addSeedAdditions(stored)) {
      raw = JSON.stringify(stored);
      this.opts.storage.setItem(this.storageKey, raw);
      stored = JSON.parse(raw) as MerchantDb;
    }
    const { db, changed } = normaliseMerchantDb(stored, this.now());
    let current = db;
    if (!changed) this.upgradePending = false;
    else if (!this.persistUpgrade(stored, raw, db)) current = stored;
    current.lifecycleEvents ??= [];
    for (const merchant of current.merchants) merchant.lifecycleStatus ??= 'active';
    // The daily pricing status job, simulated on every load (scheduled → active, active → expired).
    runPricingJob(current, this.now());
    return current;
  }

  /**
   * Adds demo merchants introduced after this data was seeded (e.g. Nusantara Home Retail), once.
   * Existing records are never changed. A merchant is skipped if any of its IDs is already in use.
   */
  private addSeedAdditions(db: MerchantDb): boolean {
    const done = new Set(db.seedAdditions ?? []);
    const pending = SEED_ADDITION_MERCHANT_IDS.filter((id) => !done.has(id));
    if (!pending.length) return false;
    const extra = buildSeedAdditions(this.now());
    for (const id of pending) {
      // An application added to a merchant that's already there (e.g. a second account).
      if (id.startsWith('APP-')) {
        const app = extra.applications.find((a) => a.id === id);
        if (app && db.merchants.some((m) => m.id === app.merchantId) && !db.applications.some((x) => x.id === id)) {
          db.applications.push(app);
          const p = extra.products.find((x) => x && x.config.applicationId === id);
          if (p) {
            (db.productConfigs ??= []).push(p.config);
            (db.pricingVersions ??= []).push(...p.versions);
          }
        }
        done.add(id);
        continue;
      }
      const merchant = extra.merchants.find((m) => m.id === id)!;
      const apps = extra.applications.filter((a) => a.merchantId === id);
      const clash = db.merchants.some((m) => m.id === id) || apps.some((a) => db.applications.some((x) => x.id === a.id));
      if (!clash) {
        db.merchants.push(merchant);
        db.applications.push(...apps);
        const products = extra.products.filter((p) => p && apps.some((a) => a.id === p.config.applicationId));
        (db.productConfigs ??= []).push(...products.map((p) => p!.config));
        (db.pricingVersions ??= []).push(...products.flatMap((p) => p!.versions));
      }
      done.add(id);
    }
    db.seedAdditions = [...done];
    return true;
  }

  /**
   * Saves upgraded data in one write, after backing up the original the first time. If the backup
   * or the write fails, nothing is changed: the data is served as it was and the upgrade is
   * retried on the next request (go-live waits for it).
   */
  private persistUpgrade(stored: MerchantDb, raw: string, db: MerchantDb): boolean {
    try {
      if ((stored.schemaRevision ?? 2) < SCHEMA_REVISION && this.opts.storage.getItem(this.backupKey) === null) {
        this.opts.storage.setItem(this.backupKey, raw);
      }
      // Another tab may have written in the meantime; its data is upgraded on the next read instead.
      if (this.opts.storage.getItem(this.storageKey) !== raw) throw new Error('changed');
      this.opts.storage.setItem(this.storageKey, JSON.stringify(db));
      this.upgradePending = false;
      return true;
    } catch {
      this.upgradePending = true;
      return false;
    }
  }

  private save(db: MerchantDb) {
    this.opts.storage.setItem(this.storageKey, JSON.stringify(db));
  }
}

const ok = (body: unknown, status = 200): ServerReply => ({ status, body });
/** An older MCC-only request shown as a profile change. */
function legacyChangeView(r: MccChangeRequest): ChangeRequest {
  return {
    id: r.id, scope: 'merchant_profile', section: 'identity', merchantId: r.merchantId, applicationId: null, country: null,
    changes: [{ field: 'mcc', label: 'MCC', from: mccLabel(r.previous), to: mccLabel(r.proposed) }], reason: r.reason,
    requestedBy: r.requestedBy, requestedRole: r.requestedRole as StaffRole, requestedAt: r.requestedAt, status: r.status,
    decidedBy: r.decidedBy, decidedRole: r.decidedRole as StaffRole | null, decidedAt: r.decidedAt, decisionComment: r.decisionComment,
    ...(r.restrictedIn.length ? { restrictedIn: r.restrictedIn } : {}),
  };
}

/** An MCC history entry in the profile history's shape. */
function mccHistoryAsProfile(e: MccAuditEvent): ProfileEvent {
  const action = e.outcome === 'set_before_approval' ? 'mcc_set' : e.outcome;
  const decided = e.outcome === 'change_approved' || e.outcome === 'change_rejected';
  return {
    at: e.at, merchantId: e.merchantId, action, changes: [{ field: 'mcc', label: 'MCC', from: mccLabel(e.previous), to: mccLabel(e.next) }], reason: e.reason,
    by: (decided ? e.decidedBy : e.requestedBy) ?? e.requestedBy, role: ((decided ? e.decidedRole : e.requestedRole) ?? e.requestedRole) as StaffRole,
    requestId: e.requestId, comment: e.comment, ...(e.restrictedIn.length ? { restrictedIn: e.restrictedIn } : {}),
  };
}

const mccRef = (m: MccRef | null | undefined): MccRef | null => (m ? { code: m.code, description: m.description } : null);
const mccText = (m: MccRef | null) => (m ? `${m.code} (${m.description})` : 'none');
