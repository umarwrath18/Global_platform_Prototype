import { ChangeDetectionStrategy, Component, inject, signal, viewChild } from '@angular/core';
import { WebhookSetting } from '@gp/core/merchants/merchant-models';
import { MerchantSelfApi } from '@gp/core/merchants/merchant-self-api.service';
import { PortalAccountService } from '@gp/core/merchants/portal-account.service';
import { CodePrompt, codeProblem } from '@gp/shared/code-prompt';
import { Icon } from '@gp/shared/icon';
import { fmtDateTime } from '@gp/shared/merchant-ui';

/**
 * API keys → Webhooks: where Mobi sends payment notifications (IPN callback URL), per country.
 * The merchant sets it during sandbox integration and sends a test; changing it needs a fresh
 * authenticator code or passkey. Required before go-live.
 */
@Component({
  selector: 'app-webhooks-panel',
  host: { class: 'panel-host' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, CodePrompt],
  template: `
    <section class="panel-card" id="webhooks" aria-labelledby="wh-title">
      <div class="panel-head">
        <div>
          <h2 id="wh-title">Webhooks</h2>
          <p>Where Mobi sends payment notifications (IPN): a payment succeeded, failed, expired or was refunded. Set it while you build in sandbox; it's required before go-live.</p>
        </div>
      </div>
      @if (error(); as e) {<div class="alert danger compact wh-alert" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
      @if (toast(); as t) {<div class="alert success compact wh-alert" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}
      @if (!items().length) {
        <p class="empty-line pad">You can set a callback URL once Mobi has approved a country.</p>
      } @else {
        <ul class="wh-list">
          @for (w of items(); track w.applicationId) {
            <li>
              <div class="wh-head">
                <strong>{{ w.countryName }} · {{ w.accountName }}</strong>
                <span [class]="'status ' + (w.live ? 'success' : 'info')">{{ w.live ? 'Live' : 'Sandbox' }}</span>
              </div>
              @if (editing() === w.applicationId) {
                <div class="wh-edit">
                  <label class="f-label" [for]="'wh-' + w.applicationId">Callback URL</label>
                  <input [id]="'wh-' + w.applicationId" class="f-input" type="url" placeholder="https://your-site.com/payments/mobi-notify" [value]="draft()" (input)="draft.set($any($event.target).value)" [disabled]="!!pending()" />
                  <p class="f-hint">https only. Verify each notification with your webhook signing secret before trusting it.</p>
                  @if (!pending()) {
                    <div class="wh-actions">
                      <button type="button" class="btn" (click)="editing.set(null)" [disabled]="busy()">Cancel</button>
                      <button type="button" class="btn primary" (click)="save(w)" [disabled]="busy() || !draft().trim() || draft().trim() === w.url">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Save</button>
                    </div>
                  } @else {
                    <app-code-prompt title="Confirm it's you" message="Enter a code from your authenticator app to change where payment notifications go." confirmLabel="Save callback URL" [busy]="busy()" [error]="codeError()" (confirmed)="save(w, $event)" (cancelled)="pending.set(false)" />
                  }
                </div>
              } @else {
                <code class="wh-url">{{ w.url || 'Not set' }}</code>
                @if (w.lastTest; as t) {
                  <p class="wh-test" [class.bad]="!t.ok"><app-icon [name]="t.ok ? 'check-circle' : 'alert-circle'" [size]="14" />Last test {{ dateTime(t.at) }}: {{ t.detail }}</p>
                } @else if (w.url) {
                  <p class="wh-test muted">Not tested yet. Send a test notification to check your endpoint.</p>
                } @else if (!w.live) {
                  <p class="wh-test muted">Required before go-live.</p>
                }
                <div class="wh-actions">
                  <button type="button" class="btn" (click)="edit(w)">{{ w.url ? 'Change' : 'Set callback URL' }}</button>
                  @if (w.url) {<button type="button" class="btn" (click)="test(w)" [disabled]="busy()"><app-icon name="send" [size]="14" />Send test notification</button>}
                </div>
              }
            </li>
          }
        </ul>
        <p class="wh-sim">Test notifications are simulated in this prototype: no request is sent. Hosts ending in “.invalid” show a failed delivery.</p>
      }
    </section>
  `,
  styles: `
    .wh-list { list-style: none; margin: 0; padding: 4px 20px 8px; display: grid; gap: 12px; }
    .wh-list li { padding: 14px; border: 1px solid var(--border); border-radius: 10px; }
    .wh-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
    .wh-url { display: block; font-size: 12.5px; overflow-wrap: anywhere; }
    .wh-test { display: flex; align-items: center; gap: 6px; margin: 8px 0 0; font-size: 12.5px; color: var(--success, #137a43); }
    .wh-test.bad { color: var(--danger); }
    .wh-test.muted { color: var(--text-muted); }
    .wh-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    .wh-edit { display: grid; gap: 6px; }
    .wh-sim { margin: 0; padding: 0 20px 18px; font-size: 12px; color: var(--text-muted); }
    .wh-alert { margin: 0 20px 12px; }
  `,
})
export class WebhooksPanel {
  private readonly api = inject(MerchantSelfApi);
  private readonly account = inject(PortalAccountService);
  protected readonly dateTime = fmtDateTime;
  protected readonly items = signal<WebhookSetting[]>([]);
  protected readonly editing = signal<string | null>(null);
  protected readonly draft = signal('');
  protected readonly pending = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly codeError = signal<string | null>(null);
  private readonly prompt = viewChild(CodePrompt);

  constructor() {
    void this.load();
  }

  private async load() {
    try {
      this.items.set((await this.api.webhooks()).filter((w) => this.account.includes(w.applicationId, w.country)));
    } catch {
      this.error.set('We couldn’t load your webhook settings.');
    }
  }

  private replace(w: WebhookSetting) {
    this.items.update((list) => list.map((x) => (x.applicationId === w.applicationId ? w : x)));
  }

  protected edit(w: WebhookSetting) {
    this.toast.set(null);
    this.error.set(null);
    this.draft.set(w.url);
    this.pending.set(false);
    this.editing.set(w.applicationId);
  }

  protected async save(w: WebhookSetting, code?: string) {
    this.busy.set(true);
    this.error.set(null);
    this.codeError.set(null);
    try {
      const updated = await this.api.setWebhookUrl(w.applicationId, this.draft().trim(), code);
      this.replace(updated);
      this.editing.set(null);
      this.pending.set(false);
      this.toast.set(`Callback URL for ${w.countryName} · ${w.accountName} saved. Send a test notification to check it.`);
    } catch (e: any) {
      const b = e?.error ?? {};
      if (b.code === 'MFA_CODE_REQUIRED') this.pending.set(true);
      else if (this.pending() && codeProblem(b.code, b.attemptsRemaining)) {
        this.codeError.set(codeProblem(b.code, b.attemptsRemaining));
        this.prompt()?.reset();
      } else {
        this.pending.set(false);
        this.error.set(b.message ?? 'Something went wrong. Please try again.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  protected async test(w: WebhookSetting) {
    this.busy.set(true);
    this.error.set(null);
    this.toast.set(null);
    try {
      const updated = await this.api.testWebhook(w.applicationId);
      this.replace(updated);
    } catch (e: any) {
      this.error.set(e?.error?.message ?? 'Something went wrong. Please try again.');
    } finally {
      this.busy.set(false);
    }
  }
}
