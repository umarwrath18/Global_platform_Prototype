import { ChangeDetectionStrategy, Component, computed, inject, signal, viewChild } from '@angular/core';
import { KEY_STATUS_LABEL, KeySetStatus, KeySetView, RevealedSecrets } from '@gp/core/merchants/api-keys';
import { MerchantSelfApi } from '@gp/core/merchants/merchant-self-api.service';
import { PortalAccountService } from '@gp/core/merchants/portal-account.service';
import { CodePrompt, codeProblem } from '@gp/shared/code-prompt';
import { Icon } from '@gp/shared/icon';
import { fmtDateTime } from '@gp/shared/merchant-ui';
import { SideSheet } from '@gp/shared/side-sheet';
import { SecretReveal } from './secret-reveal';
import { WebhooksPanel } from './webhooks-panel';
import { PortalClosure } from './portal-closure';

const TONE: Record<KeySetStatus, string> = { ready: 'info', active: 'success', expiring: 'warning', revoked: 'danger' };
type Mode = 'collect' | 'roll' | 'revoke';

/**
 * Developers → API keys. Sandbox keys from the portal invitation; production keys per business at
 * go-live. Secrets are shown once after a fresh authenticator code; afterwards only the last 4.
 */
@Component({
  selector: 'app-merchant-api-keys',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet, CodePrompt, SecretReveal, WebhooksPanel],
  styleUrl: './merchant-portal.scss',
  template: `
    <main class="page">
      <div class="portal-head">
        <div>
          <h1>API keys &amp; webhooks</h1>
          <p class="sub">Use sandbox keys to build and test. Production keys are issued for each business when it goes live. Secrets are shown once; Mobi never sends them by email.</p>
        </div>
        <span class="sample-tag" title="Keys are generated in this prototype and don't work with any real API.">Simulated keys</span>
      </div>

      @if (error()) {
        <div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ error() }} <button type="button" class="link-button" (click)="load()">Try again</button></div></div>
      }
      @if (toast(); as t) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}

      @for (group of groups(); track group.title) {
        <section class="panel-card" [attr.aria-label]="group.title">
          <div class="panel-head"><div><h2>{{ group.title }}</h2><p>{{ group.sub }}</p></div></div>
          @if (!group.items.length) {
            <p class="empty-line pad">{{ group.empty }}</p>
          } @else {
            <div class="table-wrap">
              <table class="data-table ak-table">
                <thead><tr><th scope="col">Business</th><th scope="col">Public key</th><th scope="col">Secrets</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  @for (k of group.items; track k.id) {
                    <tr>
                      <td><strong class="ak-biz">{{ k.accountName ?? (k.environment === 'sandbox' ? 'All businesses' : k.countryName) }}</strong><div class="sub-line">{{ k.accountName && k.countryName ? k.countryName + ' · ' : '' }}{{ k.id }}{{ k.mid ? ' · MID ' + k.mid : '' }}</div></td>
                      <td><code class="ak-code">{{ k.publicKey }}</code></td>
                      <td class="ak-secrets">
                        <div><span class="muted ak-lbl">Secret key</span>@if (k.secretLast4) {<code class="ak-code">••••{{ k.secretLast4 }}</code>} @else {<span class="muted">not collected</span>}</div>
                        <div><span class="muted ak-lbl">Webhook</span>@if (k.webhookLast4) {<code class="ak-code">••••{{ k.webhookLast4 }}</code>} @else {<span class="muted">not collected</span>}</div>
                      </td>
                      <td>
                        <span [class]="'status ' + tone[k.status]">{{ statusLabel[k.status] }}</span>
                        @if (k.status === 'expiring' && k.expiresAt) {<div class="sub-line">Stops {{ dateTime(k.expiresAt) }}</div>}
                        @if (k.revealedAt) {<div class="sub-line">Collected {{ dateTime(k.revealedAt) }}{{ k.revealedVia === 'secure_share' ? ' (secure link)' : '' }}</div>}
                        @if (k.share && !k.share.openedAt) {<div class="sub-line">Secure link sent {{ dateTime(k.share.sentAt) }}</div>}
                      </td>
                      <td><div class="ak-actions">
                        @if (closure.readOnly()) {<span class="muted">View-only</span>} @else {
                        @if (k.status === 'ready') {<button type="button" class="btn primary" (click)="open('collect', k)"><app-icon name="key" [size]="14" />Collect keys</button>}
                        @if (k.status === 'active') {<button type="button" class="btn" (click)="open('roll', k)"><app-icon name="rotate" [size]="14" />Roll</button>}
                        @if (k.status !== 'revoked') {<button type="button" class="btn danger-outline" (click)="open('revoke', k)">Revoke</button>}
                        }
                      </div></td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </section>
      }

      <app-webhooks-panel />

      <section class="panel-card">
        <div class="panel-head"><div><h2>Good practice</h2></div></div>
        <ul class="ak-tips">
          <li>Keep secret keys on your server only (never in a website or app), ideally in a secrets manager.</li>
          <li>Verify every webhook with the signing secret before trusting it.</li>
          <li>Roll keys when someone with access leaves, or if a key may have leaked. Choose a 24-hour overlap to switch without downtime.</li>
          <li>Each collect, roll and revoke asks for a fresh authenticator code and is recorded.</li>
        </ul>
      </section>
    </main>

    @if (sheet(); as s) {
      <app-side-sheet [label]="sheetTitle()" (dismiss)="close()">
        <header class="sheet-head">
          <div class="sheet-titles">
            <p class="sheet-eyebrow">{{ s.key.environment === 'sandbox' ? 'Sandbox' : 'Production' }} · {{ s.key.accountName ?? s.key.countryName ?? 'All businesses' }}</p>
            <h2 class="sheet-title">{{ sheetTitle() }}</h2>
            <p class="sheet-sub">{{ s.key.id }}{{ s.key.mid ? ' · MID ' + s.key.mid : '' }}</p>
          </div>
          <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
        </header>
        <div class="sheet-body">
          @if (secrets(); as sec) {
            <app-secret-reveal [secrets]="sec" (done)="close(true)" />
          } @else {
            @switch (s.mode) {
              @case ('collect') {
                <p>Your secret key and webhook signing secret are shown <strong>once</strong>. Have a secure place ready (e.g. your secrets manager) before you continue.</p>
              }
              @case ('roll') {
                <p>New keys replace {{ s.key.id }} and are shown once. What should happen to the current keys?</p>
                <div class="ak-choice" role="radiogroup" aria-label="Old keys">
                  <label><input type="radio" name="ov" [checked]="overlap()" (change)="overlap.set(true)" /> <span><strong>Keep working for 24 hours</strong><br />Switch your servers without downtime.</span></label>
                  <label><input type="radio" name="ov" [checked]="!overlap()" (change)="overlap.set(false)" /> <span><strong>Stop immediately</strong><br />Use this if a key may have leaked.</span></label>
                </div>
              }
              @case ('revoke') {
                <div class="alert danger compact"><app-icon name="alert-circle" /><div>Requests with {{ s.key.id }} will be refused straight away. This can’t be undone.{{ s.key.environment === 'production' ? ' Live payments using these keys will fail until you switch to new keys.' : '' }}</div></div>
                @if (s.key.environment === 'production') {<p class="f-hint">To get new production keys after revoking, contact Mobi Customer Support.</p>}
              }
            }
            @if (sheetError(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
          }
        </div>
        @if (!secrets()) {
          <app-code-prompt title="Confirm it's you" [message]="'Enter a code from your authenticator app to ' + verb() + '.'" [confirmLabel]="sheetTitle()" [tone]="s.mode === 'collect' ? 'primary' : 'danger'" [busy]="busy()" [error]="codeError()" (confirmed)="run($event)" (cancelled)="close()" />
        }
      </app-side-sheet>
    }
  `,
  styles: `
    .ak-code { font-size: 12px; white-space: normal; word-break: break-all; }
    .ak-table td:nth-child(2) { max-width: 200px; white-space: normal; }
    .ak-lbl { display: inline-block; min-width: 72px; margin-right: 6px; }
    .ak-secrets { font-size: 12px; white-space: nowrap; }
    .ak-biz { font-weight: 600; }
    .ak-actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
    .ak-tips { margin: 0; padding: 4px 20px 18px 38px; font-size: 13px; line-height: 1.6; color: var(--text-muted); }
    .ak-choice { display: grid; gap: 10px; margin-top: 12px; }
    .ak-choice label { display: flex; gap: 10px; align-items: flex-start; padding: 12px; border: 1px solid var(--border); border-radius: 10px; font-size: 13px; cursor: pointer; }
    .alert { margin-bottom: 12px; }
  `,
})
export class MerchantApiKeys {
  private readonly api = inject(MerchantSelfApi);
  private readonly account = inject(PortalAccountService);
  protected readonly closure = inject(PortalClosure);
  protected readonly statusLabel = KEY_STATUS_LABEL;
  protected readonly tone = TONE;
  protected readonly dateTime = fmtDateTime;
  protected readonly keys = signal<KeySetView[]>([]);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly sheet = signal<{ mode: Mode; key: KeySetView } | null>(null);
  protected readonly secrets = signal<RevealedSecrets | null>(null);
  protected readonly overlap = signal(true);
  protected readonly busy = signal(false);
  protected readonly codeError = signal<string | null>(null);
  protected readonly sheetError = signal<string | null>(null);
  private readonly prompt = viewChild(CodePrompt);

  protected readonly groups = computed(() => {
    const k = this.keys();
    return [
      { title: 'Production', sub: 'One key set per live business, tied to its MID.', empty: this.account.selected() ? 'No production keys here yet. They are issued when a business goes live.' : 'Production keys are issued for each business when it goes live. Until then, build with your sandbox keys.', items: k.filter((x) => x.environment === 'production' && this.account.includes(x.applicationId, x.country)) },
      { title: 'Sandbox', sub: 'For building and testing. No real money moves.', empty: 'Sandbox keys appear here once your portal access is set up.', items: k.filter((x) => x.environment === 'sandbox') },
    ];
  });
  protected readonly sheetTitle = computed(() => ({ collect: 'Collect keys', roll: 'Roll keys', revoke: 'Revoke keys' })[this.sheet()?.mode ?? 'collect']);
  protected readonly verb = computed(() => ({ collect: 'show the secrets', roll: 'roll the keys', revoke: 'revoke the keys' })[this.sheet()?.mode ?? 'collect']);

  constructor() {
    void this.load();
  }

  protected async load() {
    this.error.set(null);
    try {
      this.keys.set(await this.api.keys());
    } catch {
      this.error.set('We couldn’t load your API keys.');
    }
  }

  protected open(mode: Mode, key: KeySetView) {
    this.toast.set(null);
    this.secrets.set(null);
    this.codeError.set(null);
    this.sheetError.set(null);
    this.overlap.set(true);
    this.sheet.set({ mode, key });
  }

  protected close(done = false) {
    const s = this.sheet();
    if (this.secrets() && !done) return; // secrets on screen: leave only through Done
    this.sheet.set(null);
    this.secrets.set(null);
    if (done && s) this.toast.set(s.mode === 'roll' ? `Keys rolled. ${this.overlap() ? 'The old keys stop in 24 hours.' : 'The old keys stopped working.'}` : 'Keys collected. Only the last 4 characters are shown from now on.');
    void this.load();
  }

  protected async run(code: string) {
    const s = this.sheet();
    if (!s) return;
    this.busy.set(true);
    this.codeError.set(null);
    this.sheetError.set(null);
    try {
      if (s.mode === 'collect') this.secrets.set(await this.api.collect(s.key.id, code));
      else if (s.mode === 'roll') this.secrets.set(await this.api.roll(s.key.id, this.overlap(), code));
      else {
        await this.api.revoke(s.key.id, code);
        this.sheet.set(null);
        this.toast.set(`${s.key.id} revoked.`);
        void this.load();
      }
    } catch (e: any) {
      const body = e?.error ?? {};
      const mfa = codeProblem(body.code, body.attemptsRemaining);
      if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else this.sheetError.set(body.message ?? 'Something went wrong. Please try again.');
    } finally {
      this.busy.set(false);
    }
  }
}
