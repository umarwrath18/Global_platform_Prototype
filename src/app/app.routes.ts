import { inject } from '@angular/core';
import { Router, Routes } from '@angular/router';
import { authGuard, guestGuard, portalGuard, twoFactorGuard } from './core/auth/auth.guards';
import { unsavedChangesGuard } from './features/applications/unsaved-changes.guard';

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'login' },
  {
    path: 'login',
    canActivate: [guestGuard],
    title: 'Sign in · Mobi Global Platform',
    loadComponent: () => import('./features/auth/login').then((m) => m.Login),
  },
  {
    path: 'mfa',
    canActivate: [twoFactorGuard],
    title: 'MFA · Mobi Global Platform',
    loadComponent: () => import('./features/auth/two-factor').then((m) => m.TwoFactor),
  },
  {
    path: 'forgot-password',
    canActivate: [guestGuard],
    title: 'Reset password · Mobi Global Platform',
    loadComponent: () => import('./features/auth/forgot-password').then((m) => m.ForgotPassword),
  },
  {
    // Signed-in layout shared by the dashboard and Merchant Management (internal users only; merchant users use the separate Mobi Merchant Portal app).
    path: '',
    canActivate: [authGuard, portalGuard('internal')],
    canActivateChild: [authGuard, portalGuard('internal')],
    loadComponent: () => import('./shared/portal-shell').then((m) => m.PortalShell),
    children: [
      {
        path: 'dashboard',
        title: 'Dashboard · Mobi Global Platform',
        loadComponent: () => import('./features/dashboard/dashboard').then((m) => m.Dashboard),
      },
      {
        path: 'dashboard/:country',
        title: 'Dashboard · Mobi Global Platform',
        loadComponent: () => import('./features/dashboard/dashboard').then((m) => m.Dashboard),
      },
      {
        path: 'transactions',
        title: 'Transactions · Mobi Global Platform',
        loadComponent: () => import('./features/transactions/transactions-page').then((m) => m.TransactionsPage),
      },
      {
        path: 'merchants',
        title: 'Merchants · Mobi Global Platform',
        loadComponent: () => import('./features/merchants/merchant-list').then((m) => m.MerchantList),
      },
      {
        path: 'merchants/new',
        title: 'Add new merchant · Mobi Global Platform',
        loadComponent: () => import('./features/merchants/new-merchant').then((m) => m.NewMerchant),
      },
      {
        path: 'merchants/expand',
        title: 'Add country to existing merchant · Mobi Global Platform',
        loadComponent: () => import('./features/merchants/add-country').then((m) => m.AddCountry),
      },
      {
        path: 'merchants/:id',
        title: 'Merchant · Mobi Global Platform',
        loadComponent: () => import('./features/merchants/merchant-detail').then((m) => m.MerchantDetailPage),
      },
      {
        path: 'applications',
        title: 'Applications · Mobi Global Platform',
        loadComponent: () => import('./features/applications/application-list').then((m) => m.ApplicationList),
      },
      {
        path: 'applications/:id',
        title: 'Application · Mobi Global Platform',
        canDeactivate: [unsavedChangesGuard],
        loadComponent: () => import('./features/applications/application-page').then((m) => m.ApplicationPage),
      },
      {
        path: 'applications/:id/products',
        title: 'Products & pricing · Mobi Global Platform',
        canDeactivate: [unsavedChangesGuard],
        loadComponent: () => import('./features/products/products-page').then((m) => m.ProductsPage),
      },
      {
        path: 'approvals',
        title: 'Approvals · Mobi Global Platform',
        loadComponent: () => import('./features/approvals/approvals').then((m) => m.Approvals),
      },
      {
        path: 'block-list',
        title: 'Block list · Mobi Global Platform',
        loadComponent: () => import('./features/block-list/block-list').then((m) => m.BlockListPage),
      },
      {
        path: 'merchant-pricing',
        title: 'Merchant Pricing · Mobi Global Platform',
        loadComponent: () => import('./features/pricing/merchant-pricing').then((m) => m.MerchantPricing),
      },
      {
        path: 'merchant-pricing/sub-merchants',
        title: 'Sub-Merchant View · Mobi Global Platform',
        loadComponent: () => import('./features/pricing/sub-merchant-pricing').then((m) => m.SubMerchantPricing),
      },
      {
        path: 'merchant-pricing/history',
        title: 'MDR History · Mobi Global Platform',
        loadComponent: () => import('./features/pricing/mdr-history').then((m) => m.MdrHistory),
      },
      {
        path: 'merchant-pricing/:id',
        title: 'Merchant Pricing · Mobi Global Platform',
        loadComponent: () => import('./features/pricing/merchant-pricing-detail').then((m) => m.MerchantPricingDetail),
      },
      // Pricing approvals live in the one Approvals inbox; the audit log is a view of Merchant Pricing → History.
      { path: 'pricing-approvals', redirectTo: () => inject(Router).parseUrl('/approvals?type=pricing') },
      { path: 'pricing-audit', redirectTo: () => inject(Router).parseUrl('/merchant-pricing/history?view=audit') },
      {
        path: 'configuration/mcc',
        title: 'MCC catalogue · Mobi Global Platform',
        loadComponent: () => import('./features/configuration/mcc-catalogue').then((m) => m.MccCataloguePage),
      },
      {
        path: 'hosts',
        title: 'Hosts · Mobi Global Platform',
        loadComponent: () => import('./features/partners/partners-page').then((m) => m.PartnersPage),
      },
      {
        path: 'hosts/new',
        title: 'New host · Mobi Global Platform',
        loadComponent: () => import('./features/partners/new-partner').then((m) => m.NewPartner),
      },
      {
        path: 'hosts/pricing',
        title: 'Host Pricing · Mobi Global Platform',
        loadComponent: () => import('./features/partners/host-pricing-page').then((m) => m.HostPricingPage),
      },
      {
        path: 'hosts/:id/setup',
        title: 'Host setup · Mobi Global Platform',
        loadComponent: () => import('./features/partners/partner-setup').then((m) => m.PartnerSetup),
      },
      {
        path: 'hosts/:id',
        title: 'Host · Mobi Global Platform',
        loadComponent: () => import('./features/partners/partner-page').then((m) => m.PartnerPage),
      },
      // Partners was renamed Hosts (Pricing Engine v1.0).
      { path: 'partners', redirectTo: 'hosts' },
      { path: 'partners/new', redirectTo: 'hosts/new' },
      { path: 'partners/:id/setup', redirectTo: 'hosts/:id/setup' },
      { path: 'partners/:id', redirectTo: 'hosts/:id' },
      {
        path: 'agent-fees',
        title: 'Agent Fees · Mobi Global Platform',
        loadComponent: () => import('./features/agents/agent-fees-page').then((m) => m.AgentFeesPage),
      },
      {
        path: 'agent-fees/:id',
        title: 'Agent · Mobi Global Platform',
        loadComponent: () => import('./features/agents/agent-page').then((m) => m.AgentPage),
      },
      {
        path: 'routing',
        title: 'Routing · Mobi Global Platform',
        loadComponent: () => import('./features/routing/routing-page').then((m) => m.RoutingPage),
      },
      {
        path: 'error-codes',
        title: 'Error codes · Mobi Global Platform',
        loadComponent: () => import('./features/errors/error-codes-page').then((m) => m.ErrorCodesPage),
      },
      {
        path: 'account/security',
        title: 'Account security · Mobi Global Platform',
        loadComponent: () => import('./features/security/account-security').then((m) => m.AccountSecurity),
      },
      {
        path: 'security/users',
        title: 'User security · Mobi Global Platform',
        loadComponent: () => import('./features/security/user-security').then((m) => m.UserSecurity),
      },
      {
        path: 'notifications',
        title: 'Notifications · Mobi Global Platform',
        loadComponent: () => import('./features/notifications/notifications').then((m) => m.Notifications),
      },
    ],
  },
  { path: '**', redirectTo: 'login' },
];
