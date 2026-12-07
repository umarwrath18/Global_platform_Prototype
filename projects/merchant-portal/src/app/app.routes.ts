import { Routes } from '@angular/router';
import { authGuard, guestGuard, portalGuard, twoFactorGuard } from '@gp/core/auth/auth.guards';

/** Mobi Merchant Portal routes. Sign-in screens are shared with the Global Platform app. */
export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'login' },
  {
    path: 'login',
    canActivate: [guestGuard],
    title: 'Sign in · Mobi Merchant Portal',
    loadComponent: () => import('@gp/features/auth/login').then((m) => m.Login),
  },
  {
    path: 'mfa',
    canActivate: [twoFactorGuard],
    title: 'MFA · Mobi Merchant Portal',
    loadComponent: () => import('@gp/features/auth/two-factor').then((m) => m.TwoFactor),
  },
  {
    path: 'forgot-password',
    canActivate: [guestGuard],
    title: 'Reset password · Mobi Merchant Portal',
    loadComponent: () => import('@gp/features/auth/forgot-password').then((m) => m.ForgotPassword),
  },
  {
    path: 'accept-invite',
    title: 'Set up your login · Mobi Merchant Portal',
    loadComponent: () => import('@gp/features/auth/accept-invite').then((m) => m.AcceptInvite),
  },
  {
    path: 'key-share',
    title: 'Collect your API keys · Mobi Merchant Portal',
    loadComponent: () => import('./key-share').then((m) => m.KeyShare),
  },
  {
    path: '',
    canActivate: [authGuard, portalGuard('merchant')],
    canActivateChild: [authGuard, portalGuard('merchant')],
    loadComponent: () => import('./merchant-shell').then((m) => m.MerchantShell),
    children: [
      {
        path: 'dashboard',
        title: 'Dashboard · Mobi Merchant Portal',
        loadComponent: () => import('./dashboard').then((m) => m.MerchantDashboard),
      },
      {
        path: 'transactions',
        title: 'My Transactions · Mobi Merchant Portal',
        loadComponent: () => import('./transactions').then((m) => m.MerchantTransactions),
      },
      {
        path: 'pricing-settings',
        title: 'Pricing & settings · Mobi Merchant Portal',
        loadComponent: () => import('./pricing-settings').then((m) => m.MerchantPricingSettings),
      },
      {
        path: 'sub-merchants',
        title: 'Sub-merchants · Mobi Merchant Portal',
        loadComponent: () => import('./sub-merchants').then((m) => m.MerchantSubMerchants),
      },
      {
        path: 'api-keys',
        title: 'API keys & webhooks · Mobi Merchant Portal',
        loadComponent: () => import('./api-keys').then((m) => m.MerchantApiKeys),
      },
      {
        path: 'account-security',
        title: 'Account security · Mobi Merchant Portal',
        loadComponent: () => import('@gp/features/security/account-security').then((m) => m.AccountSecurity),
      },
    ],
  },
  { path: '**', redirectTo: 'login' },
];
