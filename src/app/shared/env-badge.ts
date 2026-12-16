import { ChangeDetectionStrategy, Component, signal } from '@angular/core';

/**
 * Shows which environment this build is. The Vercel build writes /environment.json from APP_ENV
 * (production | staging); a missing file means a local run. Production shows nothing.
 * Each environment is its own site, so its simulated data (browser storage) is separate too.
 */
@Component({
  selector: 'app-env-badge',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `@if (label(); as l) {<div class="env-badge" role="note" [attr.data-env]="env()">{{ l }}</div>}`,
  styles: `
    .env-badge { position: fixed; top: 0; left: 50%; transform: translateX(-50%); z-index: 2000; padding: 2px 14px; border-radius: 0 0 8px 8px; font: 600 11px/1.6 system-ui, sans-serif; letter-spacing: 0.06em; text-transform: uppercase; background: #f59e0b; color: #1f1300; pointer-events: none; }
    .env-badge[data-env='local'] { background: #94a3b8; color: #0f172a; }
  `,
})
export class EnvBadge {
  protected readonly env = signal<string>('production');
  protected readonly label = signal<string | null>(null);

  constructor() {
    fetch('/environment.json', { cache: 'no-store' })
      .then((r) => (r.ok && (r.headers.get('content-type') ?? '').includes('json') ? r.json() : { name: 'local' }))
      .catch(() => ({ name: 'local' }))
      .then((e: { name?: string; commit?: string }) => {
        const name = (e.name ?? 'production').toLowerCase();
        this.env.set(name);
        this.label.set(name === 'production' ? null : `${name}${e.commit ? ` · ${e.commit.slice(0, 7)}` : ''}`);
      });
  }
}
