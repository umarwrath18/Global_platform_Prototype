import { PortalClosure } from './portal-closure';
import { ChangeDetectionStrategy, Component, inject, signal, viewChild } from '@angular/core';
import { IpnMethodView, WebhookSetting } from '@gp/core/merchants/merchant-models';
import { MerchantSelfApi } from '@gp/core/merchants/merchant-self-api.service';
import { PortalAccountService } from '@gp/core/merchants/portal-account.service';
import { CodePrompt, codeProblem } from '@gp/shared/code-prompt';
import { Icon } from '@gp/shared/icon';
import { fmtDateTime } from '@gp/shared/merchant-ui';

/**
 * API keys → Webhooks: where Mobi sends payment notifications (IPN callback URL), per country.
 * One default URL for every payment method, and optionally a different URL per method. The
 * merchant sets them during sandbox integration and sends a test; changing one needs a fresh
 * authenticator code or passkey. The default is required before go-live.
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
              @if (editing() === w.applicationId && !editingMethod()) {
                <div class="wh-edit">
                  <label class="f-label" [for]="'wh-' + w.applicationId">Default callback URL</label>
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
                <span class="wh-label">Production · default for every payment method without its own URL</span>
                <code class="wh-url">{{ w.url || 'Not set' }}</code>
                @if (w.lastTest; as t) {
                  <p class="wh-test" [class.bad]="!t.ok"><app-icon [name]="t.ok ? 'check-circle' : 'alert-circle'" [size]="14" />Last test {{ dateTime(t.at) }}: {{ t.detail }}</p>
                } @else if (w.url) {
                  <p class="wh-test muted">Not tested yet. Send a test notification to check your endpoint.</p>
                } @else if (!w.live) {
                  <p class="wh-test muted">Required before go-live.</p>
                }
                <div class="wh-actions">
                  @if (!closure.readOnly()) {
                  <button type="button" class="btn" (click)="edit(w)">{{ w.url ? 'Change' : 'Set callback URL' }}</button>
                  @if (w.url) {<button type="button" class="btn" (click)="test(w)" [disabled]="busy()"><app-icon name="send" [size]="14" />Send test notification</button>}
                  }
                </div>
              }
              @if (w.pendingChange; as pc) {
                <div class="wh-pending" role="status">
                  <strong>Mobi support proposed a new production callback URL</strong>
                  <code class="wh-url">{{ pc.url }}</code>
                  <p class="muted">Your current URL stays live until you test the new one and confirm it.</p>
                  @if (pcConfirming() === w.applicationId) {
                    <app-code-prompt title="Confirm it's you" message="Enter a code from your authenticator app to switch to the new callback URL." confirmLabel="Use new URL" [busy]="busy()" [error]="codeError()" (confirmed)="pendingAct(w, 'confirm', $event)" (cancelled)="pcConfirming.set(null)" />
                  } @else if (!closure.readOnly() && !w.hold) {
                    <div class="wh-actions">
                      <button type="button" class="btn" (click)="pendingAct(w, 'test')" [disabled]="busy()"><app-icon name="send" [size]="14" />Send test notification</button>
                      <button type="button" class="btn primary" (click)="pcConfirming.set(w.applicationId)" [disabled]="busy() || !pc.tested">Use the new URL</button>
                      <button type="button" class="btn" (click)="pendingAct(w, 'decline')" [disabled]="busy()">Decline</button>
                    </div>
                    @if (!pc.tested) {<p class="muted">Send a successful test before you can switch.</p>}
                  }
                </div>
              }
              <div class="wh-sandbox">
                <span class="wh-label">Sandbox callback URL · optional, used only for testing with your sandbox keys. It is separate from the production URL above.</span>
                @if (sbEditing() === w.applicationId) {
                  <div class="wh-edit">
                    <input class="f-input" type="url" placeholder="https://test.your-site.com/payments/mobi-notify" aria-label="Sandbox callback URL" [value]="sbDraft()" (input)="sbDraft.set($any($event.target).value)" [disabled]="busy()" />
                    <div class="wh-actions">
                      <button type="button" class="btn sm" (click)="sbEditing.set(null)" [disabled]="busy()">Cancel</button>
                      <button type="button" class="btn sm primary" (click)="saveSandbox(w)" [disabled]="busy() || sbDraft().trim() === w.sandboxUrl">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Save</button>
                    </div>
                  </div>
                } @else {
                  <code class="wh-url">{{ w.sandboxUrl || 'Not set' }}</code>
                  @if (w.sandboxLastTest; as t) {
                    <p class="wh-test" [class.bad]="!t.ok"><app-icon [name]="t.ok ? 'check-circle' : 'alert-circle'" [size]="14" />Last test {{ dateTime(t.at) }}: {{ t.detail }}</p>
                  }
                  @if (!closure.readOnly() && !w.hold) {
                    <div class="wh-actions">
                      <button type="button" class="btn sm" (click)="editSandbox(w)">{{ w.sandboxUrl ? 'Change' : 'Set sandbox URL' }}</button>
                      @if (w.sandboxUrl) {<button type="button" class="btn sm" (click)="testSandbox(w)" [disabled]="busy()"><app-icon name="send" [size]="14" />Test</button>}
                    </div>
                  }
                }
              </div>
              @if (w.methods.length) {
                <div class="wh-methods">
                  <p class="wh-label">Per payment method · the same URL for all, or a different one for any method</p>
                  <ul>
                    @for (m of w.methods; track m.code) {
                      <li>
                        <div class="wh-m-row">
                          <strong>{{ m.name }}</strong>
                          @if (!(editing() === w.applicationId && editingMethod() === m.code)) {
                            @if (m.url) {<code class="wh-url">{{ m.url }}</code>} @else {<span class="muted">Same as default</span>}
                          }
                        </div>
                        @if (editing() === w.applicationId && editingMethod() === m.code) {
                          <div class="wh-edit">
                            <input class="f-input" type="url" placeholder="https://your-site.com/payments/{{ m.code }}-notify" [attr.aria-label]="'Callback URL for ' + m.name" [value]="draft()" (input)="draft.set($any($event.target).value)" [disabled]="!!pending()" />
                            @if (!pending()) {
                              <div class="wh-actions">
                                <button type="button" class="btn" (click)="cancelEdit()" [disabled]="busy()">Cancel</button>
                                <button type="button" class="btn primary" (click)="save(w)" [disabled]="busy() || !draft().trim() || draft().trim() === (m.url ?? '')">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Save</button>
                              </div>
                            } @else {
                              <app-code-prompt title="Confirm it's you" [message]="'Enter a code from your authenticator app to change where ' + m.name + ' notifications go.'" confirmLabel="Save callback URL" [busy]="busy()" [error]="codeError()" (confirmed)="save(w, $event)" (cancelled)="pending.set(false)" />
                            }
                          </div>
                        } @else {
                          @if (m.url) {
                            @if (m.lastTest; as t) {
                              <p class="wh-test" [class.bad]="!t.ok"><app-icon [name]="t.ok ? 'check-circle' : 'alert-circle'" [size]="14" />Last test {{ dateTime(t.at) }}: {{ t.detail }}</p>
                            } @else {
                              <p class="wh-test muted">Not tested yet.</p>
                            }
                          }
                          <div class="wh-actions">
                            @if (!closure.readOnly()) {<button type="button" class="btn sm" (click)="edit(w, m)">{{ m.url ? 'Change' : 'Use a different URL' }}</button>
                            @if (m.url) {
                              <button type="button" class="btn sm" (click)="test(w, m)" [disabled]="busy()"><app-icon name="send" [size]="14" />Test</button>
                              <button type="button" class="btn sm" (click)="useDefault(w, m)" [disabled]="busy()">Use default</button>
                            }
                            }
                          </div>
                        }
                      </li>
                    }
                  </ul>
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
    .wh-label { display: block; margin-bottom: 4px; font-size: 12px; color: var(--text-muted); }
    .wh-pending { margin-top: 14px; padding: 12px; border: 1px solid var(--border); border-radius: 10px; }
    .wh-sandbox { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border); }
    .wh-methods { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border); }
    .wh-methods ul { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 10px; }
    .wh-methods li { padding: 0; border: 0; }
    .wh-m-row { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; font-size: 13px; }
    .wh-m-row strong { min-width: 140px; }
    .wh-m-row .wh-url { flex: 1; min-width: 0; }
    .wh-methods .wh-actions { margin-top: 6px; }
    .muted { color: var(--text-muted); }
  `,
})
export class WebhooksPanel {
  private readonly api = inject(MerchantSelfApi);
  protected readonly closure = inject(PortalClosure);
  private readonly account = inject(PortalAccountService);
  protected readonly dateTime = fmtDateTime;
  protected readonly items = signal<WebhookSetting[]>([]);
  protected readonly editing = signal<string | null>(null);
  /** The payment method being edited, or null for the default URL. */
  protected readonly editingMethod = signal<string | null>(null);
  protected readonly draft = signal('');
  protected readonly pending = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly codeError = signal<string | null>(null);
  private readonly prompt = viewChild(CodePrompt);
  protected readonly sbEditing = signal<string | null>(null);
  protected readonly sbDraft = signal('');

  protected editSandbox(w: WebhookSetting) {
    this.toast.set(null);
    this.error.set(null);
    this.sbDraft.set(w.sandboxUrl);
    this.sbEditing.set(w.applicationId);
  }

  protected readonly pcConfirming = signal<string | null>(null);

  protected async pendingAct(w: WebhookSetting, act: 'test' | 'confirm' | 'decline', code?: string) {
    this.busy.set(true);
    this.error.set(null);
    this.codeError.set(null);
    try {
      this.replace(await this.api.pendingWebhook(w.applicationId, act, code));
      if (act !== 'test') this.pcConfirming.set(null);
      if (act === 'confirm') this.toast.set(`The new callback URL for ${w.countryName} · ${w.accountName} is now live.`);
    } catch (e: any) {
      const b = e?.error ?? {};
      if (b.code === 'MFA_CODE_REQUIRED') this.pcConfirming.set(w.applicationId);
      else if (this.pcConfirming() && codeProblem(b.code, b.attemptsRemaining)) this.codeError.set(codeProblem(b.code, b.attemptsRemaining));
      else {
        this.pcConfirming.set(null);
        this.error.set(b.message ?? 'Something went wrong. Please try again.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  protected async saveSandbox(w: WebhookSetting) {
    this.busy.set(true);
    this.error.set(null);
    try {
      this.replace(await this.api.setWebhookUrl(w.applicationId, this.sbDraft().trim(), undefined, undefined, 'sandbox'));
      this.sbEditing.set(null);
      this.toast.set(`Sandbox callback URL for ${w.countryName} · ${w.accountName} ${this.sbDraft().trim() ? 'saved. Send a test to check it.' : 'removed.'}`);
    } catch (e: any) {
      this.error.set(e?.error?.message ?? 'Something went wrong. Please try again.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async testSandbox(w: WebhookSetting) {
    this.busy.set(true);
    this.error.set(null);
    try {
      this.replace(await this.api.testWebhook(w.applicationId, undefined, 'sandbox'));
    } catch (e: any) {
      this.error.set(e?.error?.message ?? 'Something went wrong. Please try again.');
    } finally {
      this.busy.set(false);
    }
  }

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

  protected edit(w: WebhookSetting, m?: IpnMethodView) {
    this.toast.set(null);
    this.error.set(null);
    this.draft.set(m ? (m.url ?? '') : w.url);
    this.pending.set(false);
    this.editingMethod.set(m?.code ?? null);
    this.editing.set(w.applicationId);
  }

  protected cancelEdit() {
    this.editing.set(null);
    this.editingMethod.set(null);
    this.pending.set(false);
  }

  /** The method goes back to the default URL (needs the same confirmation as a change). */
  protected useDefault(w: WebhookSetting, m: IpnMethodView) {
    this.edit(w, m);
    this.draft.set('');
    void this.save(w);
  }

  protected async save(w: WebhookSetting, code?: string) {
    const method = this.editingMethod();
    const name = method ? w.methods.find((x) => x.code === method)?.name : null;
    this.busy.set(true);
    this.error.set(null);
    this.codeError.set(null);
    try {
      const updated = await this.api.setWebhookUrl(w.applicationId, this.draft().trim(), code, method ?? undefined);
      this.replace(updated);
      this.cancelEdit();
      this.toast.set(
        name && !this.draft().trim()
          ? `${name} in ${w.countryName} · ${w.accountName} now uses the default callback URL.`
          : `Callback URL${name ? ` for ${name}` : ''} in ${w.countryName} · ${w.accountName} saved. Send a test notification to check it.`,
      );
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

  protected async test(w: WebhookSetting, m?: IpnMethodView) {
    this.busy.set(true);
    this.error.set(null);
    this.toast.set(null);
    try {
      const updated = await this.api.testWebhook(w.applicationId, m?.code);
      this.replace(updated);
    } catch (e: any) {
      this.error.set(e?.error?.message ?? 'Something went wrong. Please try again.');
    } finally {
      this.busy.set(false);
    }
  }
}
