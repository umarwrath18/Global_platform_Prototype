import { Injectable, computed, signal } from '@angular/core';
import { SelfOverview } from '@gp/core/merchants/merchant-self-api.service';

/**
 * The merchant's closure state, loaded once by the shell from the overview. Terminated: the portal
 * is view-only until the final payment. Closed (after the final payment): access has ended.
 */
@Injectable({ providedIn: 'root' })
export class PortalClosure {
  readonly closure = signal<SelfOverview['closure'] | null>(null);
  readonly parts = signal<NonNullable<SelfOverview['closedParts']>>([]);
  /** Portal access has ended (403 ACCOUNT_CLOSED). */
  readonly ended = signal(false);
  /** The whole merchant is terminated: no changes, no new keys, no webhook changes. */
  readonly readOnly = computed(() => !!this.closure() || this.ended());
}
