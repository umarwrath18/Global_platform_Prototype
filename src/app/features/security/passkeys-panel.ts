import { ChangeDetectionStrategy, Component, inject, input, OnInit, output, signal, viewChild } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { toClientError } from '../../core/api/api-error';
import { PasskeyView } from '../../core/api/models';
import { AuthService } from '../../core/auth/auth.service';
import { PasskeyCancelled, PasskeyService } from '../../core/auth/passkey.service';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { Icon } from '../../shared/icon';
import { fmtDateTime, fmtRelative } from '../../shared/merchant-ui';

type Pending = { kind: 'add'; name: string } | { kind: 'remove'; item: PasskeyView };

/** Account security → Passkeys: add one on this device, see where they're used, remove. */
@Component({
  selector: 'app-passkeys-panel',
  host: { class: 'panel-host' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, CodePrompt],
  template: `
    <section class="panel-card" aria-labelledby="pk-title">
      <div class="panel-head">
        <div>
          <h2 id="pk-title">Passkeys</h2>
          <p>Sign in with Touch ID, Face ID, Windows Hello or your phone instead of a password and code. Your fingerprint or face never leaves your device.</p>
        </div>
        @if (items().length) {<span class="status success">{{ items().length }} added</span>} @else {<span class="status">Optional</span>}
      </div>
      <div class="panel-body">
        @if (!passkeys.supported) {
          <div class="alert warning compact" role="note"><app-icon name="alert-circle" /><div>This browser or connection can’t use passkeys. Use the latest Chrome, Safari, Edge or Firefox on the secure Mobi site.</div></div>
        }
        @if (items().length) {
          <ul class="pk-list">
            @for (p of items(); track p.id) {
              <li>
                <span class="pk-icon" aria-hidden="true"><app-icon name="key" [size]="18" /></span>
                <div class="pk-text"><strong>{{ p.name }}</strong><span>Added {{ dateTime(p.createdAt) }} · {{ p.lastUsedAt ? 'last used ' + rel(p.lastUsedAt) : 'not used yet' }}</span></div>
                <button type="button" class="btn danger-outline" (click)="remove(p)" [disabled]="busy()">Remove</button>
              </li>
            }
          </ul>
        } @else {
          <p class="pk-empty">No passkeys yet. Your authenticator app keeps working either way.</p>
        }

        @if (passkeys.supported && !pending()) {
          @if (naming()) {
            <div class="pk-add">
              <label class="f-label" for="pk-name">Name this passkey</label>
              <div class="pk-row">
                <input id="pk-name" class="f-input" maxlength="60" [value]="name()" (input)="name.set($any($event.target).value)" (keydown.enter)="add()" />
                <button type="button" class="btn" (click)="naming.set(false)" [disabled]="busy()">Cancel</button>
                <button type="button" class="btn primary" (click)="add()" [disabled]="busy() || !name().trim()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}Continue</button>
              </div>
              <p class="f-hint">So you can tell your devices apart, e.g. “Work MacBook”. Next we’ll ask for a code from your authenticator app, then your device will ask for your fingerprint, face or PIN.</p>
            </div>
          } @else {
            <button type="button" class="btn primary" (click)="startAdd()"><app-icon name="plus" [size]="16" />Add a passkey</button>
          }
        }

        @if (pending(); as p) {
          <app-code-prompt
            title="Confirm it's you"
            [message]="p.kind === 'add' ? 'Enter a code from your authenticator app to add a passkey.' : 'Enter a code from your authenticator app to remove “' + p.item.name + '”.'"
            [confirmLabel]="p.kind === 'add' ? 'Continue' : 'Remove passkey'"
            [tone]="p.kind === 'add' ? 'primary' : 'danger'"
            [busy]="busy()"
            [error]="codeError()"
            (confirmed)="confirm($event)"
            (cancelled)="pending.set(null)"
          />
        }
        @if (error(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
      </div>
    </section>
  `,
  styles: `
    .pk-list { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 8px; }
    .pk-list li { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; }
    .pk-icon { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 9px; background: var(--mobi-blue-tint); color: var(--mobi-blue); flex: none; }
    .pk-text { flex: 1; min-width: 0; display: flex; flex-direction: column; font-size: 14px; }
    .pk-text span { font-size: 12px; color: var(--text-muted); }
    .pk-empty { margin: 0 0 14px; font-size: 13px; color: var(--text-muted); }
    .pk-add { display: grid; gap: 6px; }
    .pk-row { display: flex; gap: 8px; flex-wrap: wrap; }
    .pk-row .f-input { flex: 1; min-width: 200px; }
    .alert { margin-top: 12px; }
    @media (max-width: 600px) { .pk-list li { flex-wrap: wrap; } }
  `,
})
export class PasskeysPanel implements OnInit {
  protected readonly passkeys = inject(PasskeyService);
  private readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  readonly items = input<PasskeyView[]>([]);
  readonly changed = output<string>();

  protected readonly naming = signal(false);
  protected readonly name = signal('');
  protected readonly pending = signal<Pending | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly codeError = signal<string | null>(null);
  private readonly prompt = viewChild(CodePrompt);
  protected readonly dateTime = fmtDateTime;
  protected readonly rel = fmtRelative;

  ngOnInit() {
    // From the "Add a passkey" prompt after sign-in.
    if (this.route.snapshot.queryParamMap.get('add') === 'passkey' && this.passkeys.supported) this.startAdd();
  }

  protected startAdd() {
    this.error.set(null);
    this.name.set(this.passkeys.suggestedName());
    this.naming.set(true);
  }

  protected add() {
    if (!this.name().trim()) return;
    void this.run({ kind: 'add', name: this.name().trim() });
  }

  protected remove(item: PasskeyView) {
    this.error.set(null);
    void this.run({ kind: 'remove', item });
  }

  protected confirm(code: string) {
    const p = this.pending();
    if (p) void this.run(p, code);
  }

  private async run(p: Pending, code?: string) {
    this.busy.set(true);
    this.error.set(null);
    this.codeError.set(null);
    try {
      if (p.kind === 'add') await this.passkeys.register(p.name, code);
      else await this.passkeys.remove(p.item.id, code);
      this.pending.set(null);
      this.naming.set(false);
      await this.auth.reloadSession();
      this.changed.emit(p.kind === 'add' ? `Passkey “${p.name}” added. Next time, choose “Sign in with a passkey”.` : `Passkey “${p.item.name}” removed.`);
    } catch (e) {
      if (e instanceof PasskeyCancelled) {
        this.pending.set(null);
        this.error.set(e.message);
        return;
      }
      const err = toClientError(e) as { code: string; attemptsRemaining?: number };
      if (err.code === 'MFA_CODE_REQUIRED') {
        this.pending.set(p);
        return;
      }
      const mfa = codeProblem(err.code, err.attemptsRemaining);
      if (mfa && this.pending()) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.pending.set(null);
        this.error.set(err.code === 'PASSKEY_DUPLICATE' ? 'This passkey is already added.' : err.code === 'VALIDATION_FAILED' ? 'You can have up to 10 passkeys. Remove one first.' : 'Something went wrong. Please try again.');
      }
    } finally {
      this.busy.set(false);
    }
  }
}
