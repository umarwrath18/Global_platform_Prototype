import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { KeySetView, RevealedSecrets } from './api-keys';
import { ApplicationStatus, WebhookSetting } from './merchant-models';
import type { BusinessHold } from './suspensions';
import { PortalSubMerchantOptions, PortalSubMerchantRequest, SubMerchantView } from './sub-merchants';

export interface SelfOverview {
  merchant: { id: string; name: string };
  /** False until the first country goes live: the portal is sandbox only. */
  live: boolean;
  /** False when every business is a Direct Merchant: no Sub-merchants section. */
  subMerchantsEnabled?: boolean;
  countries: { code: string; applicationId: string; accountName: string; name: string; status: ApplicationStatus; label: string; live: boolean; hold: BusinessHold | null }[];
  /** The merchant is terminated: the portal is view-only until the final payment after the holding period. */
  closure?: { holdEndsAt: number | null } | null;
  /** Businesses or sub-merchants closed on their own. */
  closedParts?: { scope: 'country' | 'sub_merchant' | 'merchant'; name: string; holdEndsAt: number | null; closed: boolean }[];
}

/** Merchant Portal self-service: API keys, sub-merchants, onboarding status. The merchant comes from the session. */
@Injectable({ providedIn: 'root' })
export class MerchantSelfApi {
  private readonly http = inject(HttpClient);

  overview() {
    return firstValueFrom(this.http.get<SelfOverview>('/api/merchant-self/overview'));
  }

  keys() {
    return firstValueFrom(this.http.get<KeySetView[]>('/api/merchant-self/api-keys'));
  }

  collect(id: string, code?: string) {
    return firstValueFrom(this.http.post<RevealedSecrets>(`/api/merchant-self/api-keys/${encodeURIComponent(id)}/collect`, code ? { code } : {}));
  }

  roll(id: string, overlap: boolean, code?: string) {
    return firstValueFrom(this.http.post<RevealedSecrets>(`/api/merchant-self/api-keys/${encodeURIComponent(id)}/roll`, { overlap, ...(code ? { code } : {}) }));
  }

  revoke(id: string, code?: string) {
    return firstValueFrom(this.http.post<KeySetView>(`/api/merchant-self/api-keys/${encodeURIComponent(id)}/revoke`, code ? { code } : {}));
  }

  webhooks() {
    return firstValueFrom(this.http.get<WebhookSetting[]>('/api/merchant-self/webhooks'));
  }

  /** Default callback URL, or one payment method's own URL (empty = use the default). */
  setWebhookUrl(applicationId: string, url: string, code?: string, method?: string, environment?: 'sandbox') {
    return firstValueFrom(this.http.put<WebhookSetting>(`/api/merchant-self/webhooks/${encodeURIComponent(applicationId)}`, { url, ...(method ? { method } : {}), ...(environment ? { environment } : {}), ...(code ? { code } : {}) }));
  }

  testWebhook(applicationId: string, method?: string, environment?: 'sandbox') {
    return firstValueFrom(this.http.post<WebhookSetting>(`/api/merchant-self/webhooks/${encodeURIComponent(applicationId)}/test`, { ...(method ? { method } : {}), ...(environment ? { environment } : {}) }));
  }

  /** Customer Support proposed a new production callback URL: test it, confirm it (needs a code) or decline it. */
  pendingWebhook(applicationId: string, act: 'test' | 'confirm' | 'decline', code?: string) {
    return firstValueFrom(this.http.post<WebhookSetting>(`/api/merchant-self/webhooks/${encodeURIComponent(applicationId)}/pending-${act}`, code ? { code } : {}));
  }

  subMerchants() {
    return firstValueFrom(this.http.get<{ items: SubMerchantView[]; options: PortalSubMerchantOptions }>('/api/merchant-self/sub-merchants'));
  }

  createSubMerchant(req: PortalSubMerchantRequest) {
    return firstValueFrom(this.http.post<SubMerchantView>('/api/merchant-self/sub-merchants', req));
  }

  resubmitSubMerchant(id: string, req: PortalSubMerchantRequest) {
    return firstValueFrom(this.http.post<SubMerchantView>(`/api/merchant-self/sub-merchants/${encodeURIComponent(id)}/resubmit`, req));
  }

  /** Secure share link (no sign-in). */
  shareInfo(token: string) {
    return firstValueFrom(this.http.get<{ merchantName: string; environment: 'sandbox' | 'production'; countryName: string | null; mid: string | null; phone: string; expiresAt: number }>(`/api/key-share?token=${encodeURIComponent(token)}`));
  }

  openShare(token: string, code: string) {
    return firstValueFrom(this.http.post<RevealedSecrets>('/api/key-share/open', { token, code }));
  }
}
