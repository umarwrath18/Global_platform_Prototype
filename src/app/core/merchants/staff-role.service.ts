import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthService } from '../auth/auth.service';
import { SecurityRole } from '../api/models';
import { StaffRole } from './merchant-models';

const ROLE_KEY = 'mobi.gp.demoActingRole';
const SECURITY_ROLE_KEY = 'mobi.gp.demoSecurityRole';

/** Tech Ops manages hosts (Host Management); like Security Admin, it has no merchant permissions. */
export type TechRole = 'techops';
export type ActingRole = StaffRole | SecurityRole | TechRole;

export const TECH_ROLE_LABEL: Record<TechRole, string> = { techops: 'Tech Ops' };

export const SECURITY_ROLE_LABEL: Record<SecurityRole, string> = {
  security: 'Security Admin (Tech)',
};

/** Who acts on the User security page: Customer Support and Tech Ops for merchant users, Security Admin for Mobi staff. */
export type UserSecurityRole = 'cs' | 'techops' | 'security';

/**
 * The team the signed-in user acts as. Each login has a fixed team (from the server) that the
 * backend enforces; only the prototype admin login may switch with "View as" (PROTOTYPE ONLY –
 * in production the team comes from the user's permissions and the switcher is removed).
 *
 * Merchant pages read `role()` (a merchant team). Security Admin is kept apart in `securityRole()`;
 * it grants no merchant permissions. `userSecurityRole()` says who may use the User security page.
 */
@Injectable({ providedIn: 'root' })
export class StaffRoleService {
  private readonly auth = inject(AuthService);
  private readonly state = signal<StaffRole>(this.read());
  private readonly securityState = signal<SecurityRole | TechRole | null>(this.readSecurity());
  /** The login's own team; null for merchant users or before sign-in. */
  readonly team = computed(() => this.auth.session()?.team ?? null);
  /** Only the prototype admin login may switch teams. */
  readonly canSwitch = computed(() => this.team() === 'admin');
  readonly role = computed<StaffRole>(() => {
    const t = this.team();
    // Customer Support took over Sales / Operations: an old 'sales' team works as Customer Support.
    if (t === 'sales') return 'cs';
    return t === 'risk' || t === 'cs' || t === 'finops' ? t : this.state();
  });
  readonly securityRole = computed<SecurityRole | null>(() => {
    const t = this.team();
    if (t === 'security') return t;
    const s = t === 'admin' || t === null ? this.securityState() : null;
    return s === 'security' ? s : null;
  });
  /** True when acting as Tech Ops (the Tech Ops login, or the prototype admin viewing as it). */
  readonly techOps = computed(() => {
    const t = this.team();
    return t === 'techops' || ((t === 'admin' || t === null) && this.securityState() === 'techops');
  });
  /** User security: Customer Support and Tech Ops recover and unblock merchant users; Security Admin, Mobi staff. Others: no access. */
  readonly userSecurityRole = computed<UserSecurityRole | null>(() => {
    if (this.securityRole()) return 'security';
    if (this.techOps()) return 'techops';
    const t = this.team();
    return (t === 'cs' || t === 'sales' || t === 'admin' || t === null) && this.role() === 'cs' ? 'cs' : null;
  });
  /** What the "View as" switcher (or the fixed team label) shows. */
  readonly acting = computed<ActingRole>(() => this.securityRole() ?? (this.techOps() ? 'techops' : this.role()));

  set(role: ActingRole) {
    if (!this.canSwitch()) return;
    if (role === 'security' || role === 'techops') {
      this.securityState.set(role);
    } else {
      this.securityState.set(null);
      this.state.set(role);
    }
    try {
      localStorage.setItem(ROLE_KEY, this.state());
      const s = this.securityState();
      if (s) localStorage.setItem(SECURITY_ROLE_KEY, s);
      else localStorage.removeItem(SECURITY_ROLE_KEY);
    } catch {
      // The role still applies for this page load.
    }
  }

  private read(): StaffRole {
    try {
      const v = localStorage.getItem(ROLE_KEY);
      return v === 'risk' || v === 'finops' ? v : 'cs';
    } catch {
      return 'cs';
    }
  }

  private readSecurity(): SecurityRole | TechRole | null {
    try {
      const v = localStorage.getItem(SECURITY_ROLE_KEY);
      return v === 'security' || v === 'techops' ? v : null;
    } catch {
      return null;
    }
  }
}
