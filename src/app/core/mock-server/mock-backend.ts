import { HostServer } from './host-server';
import { AgentServer } from './agent-server';
import type { ApprovalItem } from '../merchants/change-requests';
import { countryName } from '../merchants/onboarding-config';
import { RoutingServer } from './routing-server';
import { ErrorServer } from './error-server';
import { HttpErrorResponse, HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { from, mergeMap, Observable, timer } from 'rxjs';
import { DemoInboxService } from '../../shared/demo-inbox.service';
import { APP_PORTAL } from '../app-portal';
import { AuthServer } from './auth-server';
import { CountryConfigServer } from './country-config-server';
import { MccCatalogueServer } from './mcc-catalogue-server';
import { MCC_STANDARD_LIST, MCC_STANDARD_NAME, MCC_STANDARD_VERSION } from '../merchants/mcc-standard';
import { MerchantPortalServer } from './merchant-portal-server';
import { MerchantServer } from './merchant-server';
import { TransactionServer } from './transaction-server';
import { isStrictValidation, setStrictValidation } from '../merchants/validation-mode';

/**
 * Hosts the simulated backend for the prototype and exposes QA hooks on
 * `window.mobiDemo`. Remove this provider and the interceptor when the real API is connected.
 */
@Injectable({ providedIn: 'root' })
export class MockBackend {
  private readonly inbox = inject(DemoInboxService);
  private readonly appPortal = inject(APP_PORTAL);

  /** Where the Merchant Portal is: this app when it is the portal, else /merchant on the same site (see scripts/vercel-build.mjs). */
  private portalBase() {
    return this.appPortal.portal === 'merchant' ? document.baseURI.replace(/\/$/, '') : `${location.origin}/merchant`;
  }

  readonly server: AuthServer = new AuthServer({
    fixedTeams: true,
    storage: localStorage,
    sendEmail: (email) => this.inbox.deliver(email),
    merchantName: (id: string): string | null => this.merchants.portalProfile(id)?.legalName ?? null,
  });

  readonly countryConfig = new CountryConfigServer({ storage: localStorage, auth: this.server });

  readonly mcc = new MccCatalogueServer({
    storage: localStorage,
    auth: this.server,
    defaultCatalogue: { source: { kind: 'standard', name: MCC_STANDARD_NAME, version: MCC_STANDARD_VERSION, loadedAt: 0 }, entries: MCC_STANDARD_LIST },
  });

  readonly merchants: MerchantServer = new MerchantServer({ storage: localStorage, auth: this.server, strictValidation: isStrictValidation, countryConfig: this.countryConfig, mcc: this.mcc, fixedTeams: true, extraApprovals: () => [...this.costApprovals(), ...this.agentApprovals()], balances: (gmid, f) => this.transactions.balances(gmid, f), portalLinkBase: () => this.portalBase(), sendMessage: (e) => this.inbox.deliver(e) });

  /** Transactions (sample records for live MIDs; see transaction-server.ts). Shared by both apps. */
  readonly hosts = new HostServer({ storage: localStorage, auth: this.server });
  /** Routing (5B + 5C): reads hosts from Host Management and live merchants from the merchant service. */
  readonly routing = new RoutingServer({ storage: localStorage, auth: this.server, hosts: () => this.hosts.snapshot(), merchants: () => this.merchants.transactionSources() });
  readonly transactions: TransactionServer = new TransactionServer({ storage: localStorage, auth: this.server, sources: () => this.merchants.transactionSources(), hosts: () => this.hosts.snapshot(), agents: () => this.agents.snapshot(), errors: { resolveTransaction: (t) => this.errors.resolveTransaction(t) } });
  /** Agent Fees (Pricing Engine Epic 3): sample agents; CS submits, FinOps approves. */
  readonly agents: AgentServer = new AgentServer({ storage: localStorage, auth: this.server, sources: () => this.merchants.transactionSources(), report: (f) => this.transactions.agentReport(f) });
  /** Error taxonomy: Mobi Error Master, host error mappings and the unmapped register (fed by failed transactions). */
  readonly errors: ErrorServer = new ErrorServer({ storage: localStorage, auth: this.server, hosts: () => this.hosts.snapshot(), failures: () => this.transactions.failures() });

  /** Merchant-facing portal (Dashboard, My Transactions; see merchant-portal-server.ts). */
  readonly merchantPortal = new MerchantPortalServer({ storage: localStorage, auth: this.server, profile: (id) => this.merchants.portalProfile(id), transactions: this.transactions });

  /** Host cost pricing in the shared Approvals inbox (FinOps decides on the host page). */
  private costApprovals(): ApprovalItem[] {
    return this.hosts.costApprovals().map((c) => ({
      kind: 'cost_pricing' as const, id: c.id, title: `${c.item === 'cashback' ? 'Host cashback' : 'Host pricing'} · ${countryName(c.country)}`, merchantId: c.hostId, merchantName: c.hostName, applicationId: null, country: c.country,
      summary: c.summary, requestedBy: c.requestedBy, requestedRole: c.requestedRole, requestedAt: c.requestedAt, status: c.status, approverTeam: 'finops' as const, decidedAt: c.decidedAt,
      link: ['/hosts', c.hostId], query: { tab: 'pricing' },
    }));
  }

  /** Agent fee requests in the shared Approvals inbox (FinOps decides on the Agent Fees page). */
  private agentApprovals(): ApprovalItem[] {
    return this.agents.approvals().map((r) => ({
      kind: 'agent_fee' as const, id: r.id, title: `Agent fees · ${r.agentName}`, merchantId: r.gmid, merchantName: r.merchantName, applicationId: r.applicationId, country: r.country,
      summary: `${r.flow === 'payin' ? 'Pay-in' : 'Payout'} · ${r.items.map((i) => i.methodName).join(', ')} · from ${r.startDate}`, requestedBy: r.createdBy.replace(/ \(Customer Support\)$/, ''), requestedRole: 'Customer Support', requestedAt: r.createdAt,
      status: r.status, approverTeam: 'finops' as const, decidedAt: r.decidedAt, link: ['/agent-fees', r.agentId], query: { request: r.id },
    }));
  }

  constructor() {
    (window as any).mobiDemo = {
      suspendAccount: (id: string) => this.server.setAccountStatus(id, 'suspended'),
      reactivateAccount: (id: string) => this.server.setAccountStatus(id, 'active'),
      disableUser: (loginId: string) => this.server.setUserStatus(loginId, 'disabled'),
      enableUser: (loginId: string) => this.server.setUserStatus(loginId, 'active'),
      expireSessions: () => this.server.expireSessions(),
      // 2FA: forget a user's authenticator so first-time setup can be tested again.
      clearAuthenticator: (loginId: string) => this.server.demoClearAuthenticator(loginId),
      audit: async () => console.table((await this.server.auditLog()).map((e) => ({ ...e, at: new Date(e.at).toISOString() }))),
      // Restores the auth, merchant and country configuration demo data.
      reset: async () => {
        await this.server.resetAll();
        await this.merchants.resetAll();
        await this.countryConfig.resetAll();
        this.merchantPortal.resetAll();
        this.transactions.resetAll();
        this.hosts.resetAll();
        this.routing.resetAll();
        this.errors.resetAll();
        this.agents.resetAll();
      },
      // Transactions: the audit log (views, exports, notes, flags), newest first.
      transactionAudit: () => console.table(this.transactions.auditLog().map((e) => ({ ...e, at: new Date(e.at).toISOString() }))),
      resetMerchants: () => this.merchants.resetAll(),
      // Merchant data upgrade (schema revision 3): status, flagged records, and a manual restore.
      merchantDataReport: () => this.merchants.dataReport(),
      restoreMerchantBackup: () => this.merchants.restoreBackup(),
      resetCountryConfig: () => this.countryConfig.resetAll(),
      // MCC catalogue: empty until loaded on purpose. The test fixture is labelled and is not approved data.
      loadMccTestFixture: () => this.mcc.loadTestFixture(),
      loadMccCatalogue: (entries: unknown, source: { name: string; version: string }) => this.mcc.load(entries, { kind: 'approved', ...source }),
      clearMccCatalogue: () => this.mcc.clear(),
      strictValidation: (on: boolean) => setStrictValidation(on),
    };
  }
}

const LATENCY_MS = 450;

export const mockBackendInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith('/api/')) return next(req);
  const backend = inject(MockBackend);

  return new Observable<HttpResponse<unknown>>((subscriber) => {
    if (!navigator.onLine) {
      subscriber.error(new HttpErrorResponse({ status: 0, statusText: 'Unknown Error', url: req.url }));
      return;
    }
    const token = req.headers.get('Authorization')?.replace(/^Bearer /, '') ?? null;
    const handle = AgentServer.handles(req.url)
      ? () => backend.agents.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'))
      : ErrorServer.handles(req.url)
      ? () => backend.errors.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'))
      : RoutingServer.handles(req.url)
      ? () => backend.routing.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'))
      : HostServer.handles(req.url)
      ? () => backend.hosts.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'))
      : MerchantServer.handlesSelf(req.url)
      ? () => backend.merchants.handleSelf(req.method, req.urlWithParams, req.body, token)
      : MerchantPortalServer.handles(req.url)
      ? () => backend.merchantPortal.handle(req.method, req.urlWithParams, token)
      : TransactionServer.handles(req.url)
      ? () => backend.transactions.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'))
      : MerchantServer.handles(req.url)
      ? () => backend.merchants.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'))
      : MccCatalogueServer.handles(req.url)
        ? () => backend.mcc.handle(req.method, req.urlWithParams, req.body, token)
        : CountryConfigServer.handles(req.url)
        ? () => backend.countryConfig.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'))
        : () => backend.server.handle(req.method, req.urlWithParams, req.body, token, req.headers.get('X-Demo-Role'));
    const sub = timer(LATENCY_MS)
      .pipe(mergeMap(() => from(handle())))
      .subscribe({
        next: (res) => {
          if (res.status < 400) {
            subscriber.next(new HttpResponse({ status: res.status, body: res.body, url: req.url }));
            subscriber.complete();
          } else {
            subscriber.error(new HttpErrorResponse({ status: res.status, error: res.body, url: req.url }));
          }
        },
        error: (e) => subscriber.error(new HttpErrorResponse({ status: 500, error: { code: 'SERVICE_UNAVAILABLE' }, url: req.url, statusText: String(e) })),
      });
    return () => sub.unsubscribe();
  });
};
