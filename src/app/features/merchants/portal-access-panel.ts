import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, viewChild } from '@angular/core';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import { GlobalMerchant } from '../../core/merchants/merchant-models';
import { StaffRoleService } from '../../core/merchants/staff-role.service';
import type { MerchantAccess } from '../../core/mock-server/auth-server';
import { KEY_STATUS_LABEL, KeySetView } from '../../core/merchants/api-keys';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { Icon } from '../../shared/icon';
import { fmtDateTime } from '../../shared/merchant-ui';

const STATE: Record<MerchantAccess['state'], { label: string; tone: string }> = {
  none: { label: 'Not invited', tone: '' },
  invited: { label: 'Invitation sent', tone: 'info' },
  expired: { label: 'Invitation expired', tone: 'warning' },
  active: { label: 'Active', tone: 'success' },
};

/**
 * Merchant Portal access (one owner login per business for now). The invitation goes out when Risk
 * approves the first country; Customer Support can resend it or move the login to a new contact.
 * Mobi never sees or sends the merchant's password.
 */
@Component({
  selector: 'app-portal-access-panel',
  host: { class: 'panel-host' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, CodePrompt],
  template: `
    <section class="panel-card" aria-labelledby="pa-title">
      <div class="panel-head">
        <div>
          <h2 id="pa-title">Merchant Portal access</h2>
          <p>One owner login per business. The owner sets their own password and authenticator; Mobi never sees or sends a password or secret key.</p>
        </div>
        @if (a(); as x) {
          @if (isCs() && x.state !== 'active' && approved()) {
            <button type="button" class="btn" (click)="send()" [disabled]="!!busy()">
              @if (busy() === 'send') {<span class="spinner" aria-hidden="true"></span>}
              {{ x.state === 'none' ? 'Send invitation' : 'Resend invitation' }}
            </button>
          }
        }
      </div>

      <div class="pa-body">
      @if (a(); as x) {
        <dl class="kv">
          <div><dt>Status</dt><dd><span [class]="'status ' + state[x.state].tone">{{ state[x.state].label }}</span></dd></div>
          @if (x.state !== 'none') {
            <div><dt>Owner</dt><dd>{{ x.name }}<span class="pa-sub">{{ x.email }}</span></dd></div>
            <div><dt>Login ID</dt><dd>{{ x.loginId }}</dd></div>
            <div><dt>Authenticator</dt><dd>{{ x.mfaSetUp ? 'Set up' : x.state === 'active' ? 'Set up at first sign-in' : 'After the password is set' }}</dd></div>
          }
          @if (x.sentAt) {
            <div><dt>Last invitation</dt><dd>{{ dateTime(x.sentAt) }}<span class="pa-sub">{{ x.sentBy }}{{ x.sends > 1 ? ' · sent ' + x.sends + ' times' : '' }}</span></dd></div>
          }
          @if (x.state === 'invited' && x.expiresAt) {
            <div><dt>Link expires</dt><dd>{{ dateTime(x.expiresAt) }}</dd></div>
          }
          @if (x.acceptedAt) {
            <div><dt>Password set</dt><dd>{{ dateTime(x.acceptedAt) }}</dd></div>
          }
          <div><dt>Data shown</dt><dd>{{ live() ? 'Live and sandbox' : 'Sandbox only until go-live' }}</dd></div>
        </dl>
        @if (x.state === 'none') {
          <p class="pa-note">{{ approved() ? 'No invitation yet. Customer Support can send one now.' : 'The invitation goes to the primary contact when Risk approves the first country.' }}</p>
        }
        @if (isCs() && x.state !== 'none' && !moving()) {
          <button type="button" class="link-button pa-move" (click)="startMove()">Move login to a new contact</button>
        }
      }

      @if (keys().length) {
        <h3 class="pa-h">API keys</h3>
        <p class="f-hint">The merchant collects secrets in the portal; Mobi never sees them. Use “Share securely” only if they can’t sign in: it emails a one-time link and texts a code to the primary contact.</p>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th scope="col">Key set</th><th scope="col">Status</th><th scope="col">Secret</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
            <tbody>
              @for (k of keys(); track k.id) {
                <tr>
                  <td>{{ k.environment === 'sandbox' ? 'Sandbox' : 'Production · ' + k.countryName }}<div class="sub-line">{{ k.id }}{{ k.mid ? ' · MID ' + k.mid : '' }}</div></td>
                  <td><span [class]="'status ' + keyTone[k.status]">{{ keyLabel[k.status] }}</span>
                    @if (k.share; as sh) {<div class="sub-line">Secure link {{ sh.openedAt ? 'opened ' + dateTime(sh.openedAt) : 'sent ' + dateTime(sh.sentAt) + ' · SMS ' + sh.phone }}</div>}
                    @if (k.revealedAt) {<div class="sub-line">Collected {{ dateTime(k.revealedAt) }}</div>}
                  </td>
                  <td>{{ k.secretLast4 ? '••••' + k.secretLast4 : '—' }}</td>
                  <td>@if (isCs() && k.status === 'ready') {<button type="button" class="btn" (click)="startShare(k)" [disabled]="!!busy()">{{ k.share ? 'Send new link' : 'Share securely' }}</button>}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        @if (sharing(); as k) {
          <app-code-prompt title="Confirm it's you" [message]="'Enter a code from your authenticator app to send a secure link for ' + k.id + ' to the primary contact.'" confirmLabel="Send secure link" [busy]="busy() === 'share'" [error]="codeError()" (confirmed)="share($event)" (cancelled)="sharing.set(null)" />
        }
      }

      @if (moving()) {
        <div class="pa-move-form">
          <h3>Move login to a new contact</h3>
          <p class="f-hint">The current login ({{ a()?.email }}) is disabled and signed out straight away. The new contact gets an invitation to set their own password and authenticator.</p>
          <div class="f-grid">
            <div class="f-field"><label for="pa-name">Full name <span class="req">*</span></label><input id="pa-name" class="f-input" autocomplete="off" [value]="name()" (input)="name.set($any($event.target).value)" [class.invalid]="issue('name')" />@if (issue('name'); as m) {<p class="f-error">{{ m }}</p>}</div>
            <div class="f-field"><label for="pa-email">Email <span class="req">*</span></label><input id="pa-email" type="email" class="f-input" autocomplete="off" [value]="email()" (input)="email.set($any($event.target).value)" [class.invalid]="issue('email')" />@if (issue('email'); as m) {<p class="f-error">{{ m }}</p>}</div>
            <div class="f-field full"><label for="pa-reason">Reason <span class="req">*</span></label><input id="pa-reason" class="f-input" placeholder="e.g. Finance director left; request from the CEO by email, case 4821" [value]="reason()" (input)="reason.set($any($event.target).value)" [class.invalid]="issue('reason')" />@if (issue('reason'); as m) {<p class="f-error">{{ m }}</p>}</div>
          </div>
          @if (codeAsk()) {
            <app-code-prompt title="Confirm it's you" message="Enter a code from your authenticator app to move the login." confirmLabel="Move login" tone="danger" [busy]="busy() === 'move'" [error]="codeError()" (confirmed)="move($event)" (cancelled)="codeAsk.set(false)" />
          } @else {
            <div class="pa-actions">
              <button type="button" class="btn" (click)="moving.set(false)" [disabled]="!!busy()">Cancel</button>
              <button type="button" class="btn danger" (click)="move()" [disabled]="!!busy()">@if (busy() === 'move') {<span class="spinner" aria-hidden="true"></span>}Move login</button>
            </div>
          }
        </div>
      }

      @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
      </div>
    </section>
  `,
  styles: `
    .pa-body { padding: 4px 20px 20px; }
    .pa-sub { display: block; font-size: 12px; font-weight: 400; color: var(--text-muted); }
    .pa-note { margin: 14px 0 0; font-size: 13px; color: var(--text-muted); }
    .pa-move { margin-top: 14px; }
    .pa-h { margin: 20px 0 4px; font-size: 14px; }
    .sub-line { font-size: 12px; color: var(--text-muted); }
    .pa-move-form { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border); }
    .pa-move-form h3 { margin: 0 0 4px; font-size: 14px; }
    .pa-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
    .alert { margin-top: 12px; }
  `,
})
export class PortalAccessPanel {
  private readonly api = inject(MerchantApi);
  private readonly roles = inject(StaffRoleService);
  readonly merchant = input.required<GlobalMerchant>();
  /** Risk has approved at least one country (the invitation's trigger). */
  readonly approved = input(false);
  /** At least one country is live (production data and keys). */
  readonly live = input(false);
  readonly changed = output<string>();

  protected readonly state = STATE;
  protected readonly dateTime = fmtDateTime;
  protected readonly a = signal<MerchantAccess | null>(null);
  protected readonly busy = signal<'send' | 'move' | 'share' | null>(null);
  protected readonly keys = signal<KeySetView[]>([]);
  protected readonly keyLabel = KEY_STATUS_LABEL;
  protected readonly keyTone: Record<string, string> = { ready: 'info', active: 'success', expiring: 'warning', revoked: 'danger' };
  protected readonly sharing = signal<KeySetView | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly isCs = computed(() => this.roles.role() === 'cs');
  protected readonly moving = signal(false);
  protected readonly name = signal('');
  protected readonly email = signal('');
  protected readonly reason = signal('');
  protected readonly issues = signal<{ field: string; message: string }[]>([]);
  protected readonly codeAsk = signal(false);
  protected readonly codeError = signal<string | null>(null);
  private readonly prompt = viewChild(CodePrompt);

  constructor() {
    effect(() => {
      const id = this.merchant().id;
      this.approved();
      void this.load(id);
    });
  }

  private async load(id: string) {
    try {
      this.a.set(await this.api.portalAccess(id));
    } catch {
      this.a.set(null);
    }
    try {
      this.keys.set(await this.api.apiKeys(id));
    } catch {
      this.keys.set([]);
    }
  }

  protected startShare(k: KeySetView) {
    this.error.set(null);
    this.codeError.set(null);
    this.moving.set(false);
    this.sharing.set(k);
  }

  protected async share(code: string) {
    const k = this.sharing();
    if (!k) return;
    this.busy.set('share');
    this.codeError.set(null);
    try {
      await this.api.shareKeys(this.merchant().id, k.id, code);
      this.sharing.set(null);
      this.keys.set(await this.api.apiKeys(this.merchant().id));
      this.changed.emit(`Secure link sent for ${k.id}. The merchant needs the SMS code to open it.`);
    } catch (e) {
      const err = toMerchantError(e) as { code?: string; message?: string; attemptsRemaining?: number };
      const mfa = codeProblem(err.code, err.attemptsRemaining);
      if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.sharing.set(null);
        this.error.set(err.message ?? "We couldn't send the secure link.");
      }
    } finally {
      this.busy.set(null);
    }
  }

  protected issue(f: string) {
    return this.issues().find((i) => i.field === f)?.message ?? null;
  }

  protected async send() {
    this.busy.set('send');
    this.error.set(null);
    try {
      const x = await this.api.sendPortalInvite(this.merchant().id);
      this.a.set(x);
      this.changed.emit(`Invitation sent to ${x.email}`);
    } catch (e) {
      this.error.set(toMerchantError(e).message ?? "We couldn't send the invitation.");
    } finally {
      this.busy.set(null);
    }
  }

  protected startMove() {
    this.name.set('');
    this.email.set('');
    this.reason.set('');
    this.issues.set([]);
    this.error.set(null);
    this.codeAsk.set(false);
    this.moving.set(true);
  }

  protected async move(code?: string) {
    this.busy.set('move');
    this.error.set(null);
    this.codeError.set(null);
    this.issues.set([]);
    try {
      const x = await this.api.transferPortalLogin(this.merchant().id, { name: this.name().trim(), email: this.email().trim(), reason: this.reason().trim(), ...(code ? { code } : {}) });
      this.a.set(x);
      this.moving.set(false);
      this.codeAsk.set(false);
      this.changed.emit(`Login moved to ${x.name}. Invitation sent to ${x.email}`);
    } catch (e) {
      const err = toMerchantError(e) as { code?: string; message?: string; attemptsRemaining?: number; errors?: { field: string; message: string }[] };
      const mfa = this.codeAsk() ? codeProblem(err.code, err.attemptsRemaining) : null;
      if (err.code === 'MFA_CODE_REQUIRED') this.codeAsk.set(true);
      else if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.codeAsk.set(false);
        if (err.errors?.length) this.issues.set(err.errors);
        else this.error.set(err.message ?? "We couldn't move the login.");
      }
    } finally {
      this.busy.set(null);
    }
  }
}
