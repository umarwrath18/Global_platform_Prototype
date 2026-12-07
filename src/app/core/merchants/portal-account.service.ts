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
  /** The merchant's Regional ID for this country (groups its businesses there). */
  regionalId: string;
}

/** A country group in the switcher: its Regional ID and businesses. */
export interface PortalRegion {
  regionalId: string;
  country: string;
  countryName: string;
  businesses: PortalAccount[];
}

const KEY = 'mobi.portalAccount.';

/**
 * Merchant Portal switcher: all businesses, all of a country's businesses (its Regional ID), or one
 * business. The choice is remembered per user in this browser; every portal API call carries it.
 */
@Injectable({ providedIn: 'root' })
export class PortalAccountService {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);

  readonly accounts = signal<PortalAccount[]>([]);
  private readonly chosen = signal<string | null>(null);
  /** The selection: a business (application ID), a Regional ID, or null for all businesses. */
  readonly selected = computed(() => {
    const id = this.chosen();
    return id && (this.accounts().some((a) => a.applicationId === id) || this.accounts().some((a) => a.regionalId === id)) ? id : null;
  });
  /** The selected business, if one is selected. */
  readonly current = computed(() => this.accounts().find((a) => a.applicationId === this.selected()) ?? null);
  /** The selected country (Regional ID), if a whole country is selected. */
  readonly region = computed(() => this.accounts().find((a) => a.regionalId === this.selected())?.country ?? null);
  /** Businesses grouped by country (Regional ID). */
  readonly regions = computed<PortalRegion[]>(() => {
    const out: PortalRegion[] = [];
    for (const a of this.accounts()) {
      const g = out.find((r) => r.regionalId === a.regionalId) ?? (out.push({ regionalId: a.regionalId, country: a.country, countryName: a.countryName, businesses: [] }), out[out.length - 1]);
      g.businesses.push(a);
    }
    return out;
  });

  /** Whether a business (or a country) is within the current selection. */
  includes(applicationId: string | null, country: string | null) {
    const sel = this.selected();
    if (!sel) return true;
    if (this.region()) return country === this.region();
    return applicationId === sel;
  }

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
    if (!id) return {};
    return this.region() ? { region: this.region()! } : { account: id };
  }

  private storageKey() {
    return KEY + (this.auth.session()?.user.id ?? '');
  }
}
