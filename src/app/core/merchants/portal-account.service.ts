import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../auth/auth.service';

export interface PortalAccount {
  applicationId: string;
  accountName: string;
  country: string;
  countryName: string;
  currency: string;
  mid: string | null;
}

const KEY = 'mobi.portalAccount.';

/**
 * Merchant Portal account switcher: "All accounts" or one merchant account (several per country are
 * possible). The choice is remembered per user in this browser; every portal API call carries it.
 */
@Injectable({ providedIn: 'root' })
export class PortalAccountService {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);

  readonly accounts = signal<PortalAccount[]>([]);
  private readonly chosen = signal<string | null>(null);
  /** The selected account, or null for all accounts. */
  readonly selected = computed(() => {
    const id = this.chosen();
    return id && this.accounts().some((a) => a.applicationId === id) ? id : null;
  });
  readonly current = computed(() => this.accounts().find((a) => a.applicationId === this.selected()) ?? null);

  async load() {
    try {
      this.accounts.set(await firstValueFrom(this.http.get<PortalAccount[]>('/api/merchant-portal/accounts')));
    } catch {
      this.accounts.set([]);
    }
    try {
      this.chosen.set(localStorage.getItem(this.storageKey()) || null);
    } catch {
      /* storage blocked: all accounts */
    }
  }

  select(id: string | null) {
    this.chosen.set(id);
    try {
      if (id) localStorage.setItem(this.storageKey(), id);
      else localStorage.removeItem(this.storageKey());
    } catch {
      /* not remembered */
    }
  }

  /** Query parameter for API calls. */
  params(): Record<string, string> {
    const id = this.selected();
    return id ? { account: id } : {};
  }

  private storageKey() {
    return KEY + (this.auth.session()?.user.id ?? '');
  }
}
