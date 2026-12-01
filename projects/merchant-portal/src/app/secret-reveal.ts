import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { RevealedSecrets } from '@gp/core/merchants/api-keys';
import { Icon } from '@gp/shared/icon';

/** Shows freshly issued secrets ONCE, with copy buttons; the merchant confirms they stored them. */
@Component({
  selector: 'app-secret-reveal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <div class="alert warning compact" role="status"><app-icon name="alert-circle" /><div><strong>Copy these now.</strong> They won’t be shown again. Mobi staff can’t see them either. If you lose them, roll the keys.</div></div>
    @for (f of fields(); track f.label) {
      <div class="sr-field">
        <span class="f-label">{{ f.label }}</span>
        <div class="sr-row">
          <code class="sr-value">{{ f.value }}</code>
          <button type="button" class="btn" (click)="copy(f.label, f.value)"><app-icon [name]="copied() === f.label ? 'check' : 'copy'" [size]="14" />{{ copied() === f.label ? 'Copied' : 'Copy' }}</button>
        </div>
      </div>
    }
    <label class="sr-ack"><input type="checkbox" [checked]="ack()" (change)="ack.set($any($event.target).checked)" /> I’ve stored both secrets in a safe place (e.g. a secrets manager)</label>
    <p class="sr-sim">Simulated keys for this prototype; they don’t work with any real API.</p>
    <div class="sr-actions"><button type="button" class="btn primary" [disabled]="!ack()" (click)="done.emit()">Done</button></div>
  `,
  styles: `
    .sr-field { margin-top: 14px; }
    .sr-row { display: flex; gap: 8px; align-items: center; margin-top: 4px; }
    .sr-value { flex: 1; min-width: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-muted); font-size: 12.5px; overflow-wrap: anywhere; }
    .sr-ack { display: flex; gap: 8px; align-items: flex-start; margin-top: 18px; font-size: 13px; }
    .sr-sim { margin: 8px 0 0; font-size: 12px; color: var(--text-muted); }
    .sr-actions { display: flex; justify-content: flex-end; margin-top: 16px; }
  `,
})
export class SecretReveal {
  readonly secrets = input.required<RevealedSecrets>();
  readonly done = output<void>();
  protected readonly ack = signal(false);
  protected readonly copied = signal<string | null>(null);
  protected fields() {
    const s = this.secrets();
    return [
      { label: 'Secret key', value: s.secretKey },
      { label: 'Webhook signing secret', value: s.webhookSecret },
    ];
  }
  protected async copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      this.copied.set(label);
      setTimeout(() => this.copied.set(null), 2000);
    } catch {
      /* clipboard blocked: the value stays on screen to copy by hand */
    }
  }
}
