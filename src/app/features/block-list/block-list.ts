import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '../../core/auth/auth.service';
import { BlockEntryView } from '../../core/merchants/block-list';
import { MerchantApi, toMerchantError } from '../../core/merchants/merchant-api.service';
import { StaffRoleService } from '../../core/merchants/staff-role.service';
import { BLOCK_TYPE_LABEL, BlockEntryType, TERMINATION_TYPE_LABEL } from '../../core/merchants/terminations';
import { CodePrompt, codeProblem } from '../../shared/code-prompt';
import { Icon } from '../../shared/icon';
import { fmtDateTime } from '../../shared/merchant-ui';
import { SideSheet } from '../../shared/side-sheet';

type Step = 'request' | 'approve' | 'reject';

/**
 * Block list (PRD TRM-13 to TRM-16): numbers from terminated merchants, masked to their last 4
 * characters. New applications are checked against it. Removing an entry needs two people: one
 * requests it with a reason, a different Risk or Customer Support person approves it.
 */
@Component({
  selector: 'app-block-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, SideSheet, CodePrompt],
  template: `
<main class="page">
  <div class="portal-head">
    <div>
      <h1>Block list</h1>
      <p class="sub">Numbers from terminated merchants. A company registration or bank account match refuses a new application; a director or owner ID match sends it to Risk review.</p>
    </div>
  </div>

  <section class="panel-card">
    <div class="bl-toolbar">
      <input class="f-input" type="search" aria-label="Search" placeholder="Search by number, merchant name or GMID" [value]="q()" (input)="q.set($any($event.target).value)" (keydown.enter)="load()" />
      <select class="f-input" aria-label="Type" (change)="type.set($any($event.target).value); load()">
        <option value="" [selected]="!type()">All types</option>
        @for (t of types; track t) {<option [value]="t" [selected]="t === type()">{{ typeLabel[t] }}</option>}
      </select>
      <button type="button" class="btn" (click)="load()">Search</button>
    </div>

    @if (error(); as e) {
      <div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>
    } @else if (rows().length) {
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th scope="col">Entry</th><th scope="col">Type</th><th scope="col">Number</th><th scope="col">From</th><th scope="col">Reason</th><th scope="col">Added</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
          <tbody>
            @for (e of rows(); track e.id) {
              <tr [class.selected-row]="e.id === entry()">
                <td class="mono">{{ e.id }}</td>
                <td>{{ typeLabel[e.type] }}</td>
                <td class="mono">{{ e.masked }}</td>
                <td><a [routerLink]="['/merchants', e.sourceGmid]">{{ e.sourceName }}</a><div class="muted mono small">{{ e.sourceGmid }} · {{ e.terminationId }}</div></td>
                <td>{{ reasonLabel[e.reasonType] }}</td>
                <td class="muted">{{ dateTime(e.createdAt) }}<div class="small">approved by {{ e.approvedBy }}</div></td>
                <td>
                  @switch (e.status) {
                    @case ('active') {<span class="status danger">Active</span>}
                    @case ('removal_pending') {<span class="status warning">Removal waiting</span><div class="small muted">by {{ e.removal?.requestedBy }}</div>}
                    @case ('removed') {<span class="status">Removed</span><div class="small muted">{{ e.removal?.decidedBy }}</div>}
                  }
                </td>
                <td class="row-actions">
                  @if (e.status === 'active') {<button type="button" class="btn sm" (click)="open(e, 'request')">Request removal</button>}
                  @if (e.status === 'removal_pending' && e.removal?.requestedById !== me()) {<button type="button" class="btn sm primary" (click)="open(e, 'approve')">Review removal</button>}
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    } @else if (loaded()) {
      <div class="empty-state">
        <div class="icon-tile"><app-icon name="shield" /></div>
        <h3>{{ q() || type() ? 'No matching entries' : 'The block list is empty' }}</h3>
        <p>Entries are added when a whole merchant, or a sub-merchant that is a separate company, is terminated.</p>
      </div>
    }
  </section>

  @if (sel(); as s) {
    <app-side-sheet [label]="s.step === 'request' ? 'Request removal' : 'Review removal'" (dismiss)="close()">
      <header class="sheet-head">
        <div class="sheet-titles">
          <p class="sheet-eyebrow">{{ s.e.id }} · {{ typeLabel[s.e.type] }} {{ s.e.masked }}</p>
          <h2 class="sheet-title">{{ s.step === 'request' ? 'Request removal' : 'Review removal' }}</h2>
          <p class="sheet-sub">From {{ s.e.sourceName }} · {{ s.e.sourceGmid }}</p>
        </div>
        <button type="button" class="sheet-close" (click)="close()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
      </header>
      <div class="sheet-body">
        @if (s.step === 'request') {
          <p>A different Risk or Customer Support person must approve the removal. Until then, the entry stays active.</p>
          <label class="f-label" for="bl-reason">Reason <span class="req">*</span></label>
          <textarea id="bl-reason" class="f-input" rows="4" maxlength="500" [value]="text()" (input)="text.set($any($event.target).value)"></textarea>
          <p class="f-hint">10 to 500 characters.</p>
        } @else {
          <div class="bl-reason"><span>Requested by {{ s.e.removal?.requestedBy }} · {{ dateTime(s.e.removal?.requestedAt ?? 0) }}</span><p>{{ s.e.removal?.reason }}</p></div>
          <label class="f-label" for="bl-note">Note <span class="muted">(required to reject)</span></label>
          <textarea id="bl-note" class="f-input" rows="3" maxlength="500" [value]="text()" (input)="text.set($any($event.target).value)"></textarea>
          <p class="f-hint">Approving removes the entry from checks. The record is kept.</p>
        }
        @if (sheetError(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
      </div>
      @if (codeAsk()) {
        <app-code-prompt title="Confirm it's you" message="Enter a code from your authenticator app." [confirmLabel]="stepLabel()" [busy]="busy()" [error]="codeError()" (confirmed)="run(pendingStep()!, $event)" (cancelled)="codeAsk.set(false)" />
      } @else {
        <footer class="sheet-foot">
          <button type="button" class="btn" (click)="close()" [disabled]="busy()">Cancel</button>
          @if (s.step === 'request') {
            <button type="button" class="btn primary" (click)="run('request')" [disabled]="busy()">Submit for approval</button>
          } @else {
            <button type="button" class="btn danger-outline" (click)="run('reject')" [disabled]="busy()">Reject</button>
            <button type="button" class="btn primary" (click)="run('approve')" [disabled]="busy()">Approve removal</button>
          }
        </footer>
      }
    </app-side-sheet>
  }
  @if (toast(); as t) {<div class="toast" role="status">{{ t }}</div>}
</main>
  `,
  styles: `
    .bl-toolbar { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 0 14px; }
    .bl-toolbar input { flex: 1 1 260px; }
    .bl-toolbar select { flex: 0 0 220px; }
    .small { font-size: 12px; }
    .bl-reason { display: grid; gap: 4px; margin-bottom: 12px; }
    .bl-reason span { font-size: 12px; color: var(--text-muted); }
    .bl-reason p { margin: 0; white-space: pre-wrap; }
  `,
})
export class BlockListPage {
  private readonly api = inject(MerchantApi);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  protected readonly roles = inject(StaffRoleService);
  private readonly prompt = viewChild(CodePrompt);

  /** `?entry=` highlights an entry and opens its pending removal (links from Approvals). */
  readonly entry = input<string | undefined>();

  protected readonly types = Object.keys(BLOCK_TYPE_LABEL) as BlockEntryType[];
  protected readonly typeLabel = BLOCK_TYPE_LABEL;
  protected readonly reasonLabel = TERMINATION_TYPE_LABEL;
  protected readonly dateTime = fmtDateTime;

  protected readonly q = signal('');
  protected readonly type = signal('');
  protected readonly rows = signal<BlockEntryView[]>([]);
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly sel = signal<{ e: BlockEntryView; step: 'request' | 'review' } | null>(null);
  protected readonly text = signal('');
  protected readonly busy = signal(false);
  protected readonly sheetError = signal<string | null>(null);
  protected readonly codeAsk = signal(false);
  protected readonly codeError = signal<string | null>(null);
  protected readonly pendingStep = signal<Step | null>(null);
  protected readonly me = computed(() => this.auth.session()?.user.id);
  protected readonly stepLabel = computed(() => (this.pendingStep() === 'request' ? 'Submit for approval' : this.pendingStep() === 'approve' ? 'Approve removal' : 'Reject'));
  private opened: string | null = null;

  constructor() {
    void this.load();
    // Link from Approvals: open the waiting removal once.
    effect(() => {
      const id = this.entry();
      const e = this.rows().find((x) => x.id === id);
      untracked(() => {
        if (e && this.opened !== id && e.status === 'removal_pending' && e.removal?.requestedById !== this.me()) {
          this.opened = id!;
          this.open(e, 'approve');
        }
      });
    });
  }

  protected async load() {
    this.error.set(null);
    try {
      this.rows.set(await this.api.blockList({ q: this.q().trim(), type: this.type() }));
    } catch (e) {
      this.error.set(toMerchantError(e).message ?? "We couldn't load the block list.");
    } finally {
      this.loaded.set(true);
    }
  }

  protected open(e: BlockEntryView, step: 'request' | 'approve') {
    this.text.set('');
    this.sheetError.set(null);
    this.codeAsk.set(false);
    this.sel.set({ e, step: step === 'request' ? 'request' : 'review' });
  }

  protected close() {
    if (this.busy()) return;
    if (this.codeAsk()) return this.codeAsk.set(false);
    this.sel.set(null);
    if (this.entry()) void this.router.navigate([], { queryParams: { entry: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  protected async run(step: Step, code?: string) {
    const s = this.sel();
    if (!s) return;
    const text = this.text().trim();
    if (step === 'request' && (text.length < 10 || text.length > 500)) return this.sheetError.set('Enter a reason of 10 to 500 characters.');
    if (step === 'reject' && text.length < 10) return this.sheetError.set('Enter a note of at least 10 characters to reject.');
    this.pendingStep.set(step);
    this.busy.set(true);
    this.sheetError.set(null);
    this.codeError.set(null);
    try {
      const body = step === 'request' ? { reason: text } : { decision: step, note: text };
      await this.api.blockAction(s.e.id, step === 'request' ? 'removal' : 'removal/decision', { ...body, ...(code ? { code } : {}) });
      this.codeAsk.set(false);
      this.sel.set(null);
      this.flash(step === 'request' ? `Removal of ${s.e.id} sent for approval` : step === 'approve' ? `${s.e.id} removed from the block list` : `Removal of ${s.e.id} rejected`);
      await this.load();
    } catch (e) {
      const err = toMerchantError(e) as { code?: string; message?: string; attemptsRemaining?: number };
      const mfa = this.codeAsk() ? codeProblem(err.code, err.attemptsRemaining) : null;
      if (err.code === 'MFA_CODE_REQUIRED') this.codeAsk.set(true);
      else if (mfa) {
        this.codeError.set(mfa);
        this.prompt()?.reset();
      } else {
        this.codeAsk.set(false);
        this.sheetError.set(err.message ?? "We couldn't do that.");
      }
    } finally {
      this.busy.set(false);
    }
  }

  private flash(msg: string) {
    this.toast.set(msg);
    setTimeout(() => this.toast.set(null), 3500);
  }
}
