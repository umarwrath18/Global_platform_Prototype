import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { MerchantSelfApi } from '@gp/core/merchants/merchant-self-api.service';
import { PortalAccountService } from '@gp/core/merchants/portal-account.service';
import { countryName, worldCountries } from '@gp/core/merchants/onboarding-config';
import { PORTAL_STATUS_LABEL, PortalSubMerchantOptions, PortalSubMerchantRequest, SubMerchantDocument, SubMerchantPortalStatus, SubMerchantView } from '@gp/core/merchants/sub-merchants';
import { Icon } from '@gp/shared/icon';
import { fmtDateTime } from '@gp/shared/merchant-ui';
import { SideSheet } from '@gp/shared/side-sheet';

const TONE: Record<SubMerchantPortalStatus, string> = { submitted: 'info', under_review: 'warning', approved: 'info', rejected: 'danger', live: 'success' };
const STEPS: SubMerchantPortalStatus[] = ['submitted', 'under_review', 'approved', 'live'];

type Form = Omit<PortalSubMerchantRequest, 'documents' | 'accountId'> & { documents: SubMerchantDocument[]; accountId: string };
const EMPTY: Form = { accountId: '', structure: 'trades_under_parent', displayName: '', email: '', website: '', description: '', jurisdiction: '', country: '', methods: [], legalName: '', registrationNumber: '', documents: [] };

/** Sub-merchants: register (sent to Mobi Risk), track the status, fix and resubmit after a rejection. */
@Component({
  selector: 'app-merchant-sub-merchants',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, SideSheet],
  styleUrl: './merchant-portal.scss',
  template: `
    <main class="page">
      <div class="portal-head">
        <div>
          <h1>Sub-merchants</h1>
          <p class="sub">Businesses that take payments under your account. Mobi Risk reviews each one. They use your payment methods and pricing unless Mobi agrees otherwise.</p>
        </div>
        <button type="button" class="btn primary" (click)="openNew()" [disabled]="!!options()?.blocked || !options()"><app-icon name="plus" [size]="16" />Register sub-merchant</button>
      </div>

      @if (options()?.blocked; as b) {<div class="alert info compact" role="status"><app-icon name="info" /><div>{{ b }}</div></div>}
      @if (error()) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ error() }} <button type="button" class="link-button" (click)="load()">Try again</button></div></div>}
      @if (toast(); as t) {<div class="alert success compact" role="status"><app-icon name="check-circle" /><div>{{ t }}</div></div>}

      <section class="panel-card">
        @if (!visible().length) {
          <p class="empty-line pad">No sub-merchants yet.</p>
        } @else {
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th scope="col">Sub-merchant</th><th scope="col">Operating country</th><th scope="col">Setup</th><th scope="col">Status</th><th scope="col">Updated</th></tr></thead>
              <tbody>
                @for (s of visible(); track s.id) {
                  <tr class="clickable" tabindex="0" (click)="view.set(s)" (keydown.enter)="view.set(s)">
                    <td>{{ s.displayName }}<div class="sub-line">{{ s.id }}{{ s.mid ? ' · MID ' + s.mid.mid : '' }}</div></td>
                    <td>{{ countryName(s.country) }}@if (multi() && s.accountName) {<div class="sub-line">{{ s.accountName }}</div>}</td>
                    <td>{{ s.legalEntity ? 'Separate legal entity' : 'Trades under you' }}</td>
                    <td>@if (s.portalStatus; as p) {<span [class]="'status ' + tone[p]">{{ label[p] }}</span>}</td>
                    <td>{{ dateTime(s.history[0]?.at ?? s.createdAt) }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </section>
    </main>

    @if (view(); as s) {
      <app-side-sheet [label]="s.displayName" (dismiss)="view.set(null)">
        <header class="sheet-head">
          <div class="sheet-titles">
            <p class="sheet-eyebrow">Sub-merchant · {{ s.id }}</p>
            <h2 class="sheet-title">{{ s.displayName }}</h2>
            <p class="sheet-sub">{{ countryName(s.country) }} · {{ s.legalEntity ? 'Separate legal entity' : 'Trades under you' }}</p>
          </div>
          <button type="button" class="sheet-close" (click)="view.set(null)" aria-label="Close"><app-icon name="x" [size]="18" /></button>
        </header>
        <div class="sheet-body">
          @if (s.portalStatus === 'rejected') {
            <div class="alert danger compact" role="status"><app-icon name="alert-circle" /><div><strong>Rejected by Mobi Risk.</strong> {{ s.decisionComment }}</div></div>
          } @else if (s.portalStatus) {
            <ol class="sm-steps" aria-label="Progress">
              @for (st of steps; track st; let i = $index) {
                <li [class.done]="stepIndex(s) >= i" [class.current]="stepIndex(s) === i">{{ label[st] }}</li>
              }
            </ol>
          }
          <dl class="sheet-dl">
            <div><dt>Email (notifications and receipts)</dt><dd>{{ s.email }}</dd></div>
            <div><dt>Website</dt><dd>{{ s.website }}</dd></div>
            @if (s.description) {<div><dt>Business description</dt><dd>{{ s.description }}</dd></div>}
            @if (s.jurisdiction) {<div><dt>Country of jurisdiction</dt><dd>{{ worldName(s.jurisdiction) }}</dd></div>}
            <div><dt>Operating country</dt><dd>{{ countryName(s.country) }}</dd></div>
            @if (s.legalEntity; as le) {<div><dt>Legal entity</dt><dd>{{ le.legalName }} · {{ le.registrationNumber }}</dd></div>}
            <div><dt>Payment methods</dt><dd>{{ methodNames(s) }}</dd></div>
            @if (s.documents.length) {<div><dt>Documents</dt><dd>@for (d of s.documents; track d.name) {<div>{{ d.name }}</div>}</dd></div>}
            @if (s.mid) {<div><dt>Live MID</dt><dd>{{ s.mid.mid }}</dd></div>}
          </dl>
          <h3 class="sm-h">Activity</h3>
          <ul class="sheet-timeline">
            @for (h of s.history; track $index) {<li><strong>{{ h.action }}</strong><span>{{ dateTime(h.at) }}{{ h.role === 'merchant' ? ' · you' : h.role === 'system' ? '' : ' · Mobi' }}</span>@if (h.comment) {<p>{{ h.comment }}</p>}</li>}
          </ul>
        </div>
        @if (s.portalStatus === 'rejected' && !options()?.blocked) {
          <footer class="sheet-foot"><button type="button" class="btn primary" (click)="openFix(s)">Fix and resubmit</button></footer>
        }
      </app-side-sheet>
    }

    @if (form(); as f) {
      <app-side-sheet size="editor" [label]="fixing() ? 'Fix and resubmit' : 'Register sub-merchant'" (dismiss)="cancelForm()">
        <header class="sheet-head">
          <div class="sheet-titles">
            <p class="sheet-eyebrow">Sub-merchant</p>
            <h2 class="sheet-title">{{ fixing() ? 'Fix and resubmit' : 'Register sub-merchant' }}</h2>
            <p class="sheet-sub">Mobi Risk reviews it, usually within 2 business days.</p>
          </div>
          <button type="button" class="sheet-close" (click)="cancelForm()" aria-label="Close"><app-icon name="x" [size]="18" /></button>
        </header>
        <div class="sheet-body">
          <fieldset class="sm-structure">
            <legend class="f-label">How is it set up? <span class="req">*</span></legend>
            <label [class.on]="f.structure === 'trades_under_parent'"><input type="radio" name="st" [checked]="f.structure === 'trades_under_parent'" (change)="set('structure', 'trades_under_parent')" /><span><strong>Trades under you</strong><br />A brand or outlet of your business. No separate company.</span></label>
            <label [class.on]="f.structure === 'separate_entity'"><input type="radio" name="st" [checked]="f.structure === 'separate_entity'" (change)="set('structure', 'separate_entity')" /><span><strong>Separate legal entity</strong><br />Its own registered company. Registration details and documents needed.</span></label>
          </fieldset>

          <div class="f-grid">
            <div class="f-field"><label for="sm-name">Business name <span class="req">*</span></label><input id="sm-name" class="f-input" [value]="f.displayName" (input)="set('displayName', $any($event.target).value)" [class.invalid]="issue('displayName')" />@if (issue('displayName'); as m) {<p class="f-error">{{ m }}</p>}</div>
            <div class="f-field"><label for="sm-email">Email <span class="req">*</span></label><input id="sm-email" type="email" class="f-input" [value]="f.email" (input)="set('email', $any($event.target).value)" [class.invalid]="issue('email')" /><p class="f-hint">For notifications and receipts. It isn’t a login.</p>@if (issue('email'); as m) {<p class="f-error">{{ m }}</p>}</div>
            <div class="f-field full"><label for="sm-web">Website <span class="req">*</span></label><input id="sm-web" type="url" class="f-input" placeholder="https://" [value]="f.website" (input)="set('website', $any($event.target).value)" [class.invalid]="issue('website')" />@if (issue('website'); as m) {<p class="f-error">{{ m }}</p>}</div>
            <div class="f-field full"><label for="sm-desc">Business description <span class="req">*</span></label><textarea id="sm-desc" class="f-input" rows="3" maxlength="500" placeholder="What it sells, to whom, and how" [value]="f.description" (input)="set('description', $any($event.target).value)" [class.invalid]="issue('description')"></textarea>@if (issue('description'); as m) {<p class="f-error">{{ m }}</p>}</div>
            <div class="f-field"><label for="sm-jur">Country of jurisdiction <span class="req">*</span></label>
              <select id="sm-jur" class="f-input" (change)="set('jurisdiction', $any($event.target).value)" [class.invalid]="issue('jurisdiction')">
                <option value="" [selected]="!f.jurisdiction">Choose…</option>
                @for (c of world; track c.code) {<option [value]="c.code" [selected]="c.code === f.jurisdiction">{{ c.name }}</option>}
              </select>
              <p class="f-hint">Where the business is legally registered.</p>
              @if (issue('jurisdiction'); as m) {<p class="f-error">{{ m }}</p>}
            </div>
            <div class="f-field"><label for="sm-op">Operating country <span class="req">*</span></label>
              <select id="sm-op" class="f-input" (change)="setAccount($any($event.target).value)" [class.invalid]="issue('country')">
                @for (c of options()?.countries ?? []; track c.applicationId) {<option [value]="c.applicationId" [selected]="c.applicationId === f.accountId">{{ c.name }}{{ multi() ? ' · ' + c.accountName : '' }} ({{ c.currency }})</option>}
              </select>
              <p class="f-hint">Where it takes payments: one of your live countries. Sets its MID and currency.</p>
              @if (issue('country'); as m) {<p class="f-error">{{ m }}</p>}
            </div>
            <fieldset class="f-field full sm-methods">
              <legend class="f-label">Payment methods <span class="req">*</span></legend>
              @for (pm of countryMethods(); track pm.code) {
                <label><input type="checkbox" [checked]="f.methods.includes(pm.code)" (change)="toggleMethod(pm.code, $any($event.target).checked)" /> {{ pm.name }}</label>
              }
              <p class="f-hint">Only your own methods in this country.</p>
              @if (issue('methods'); as m) {<p class="f-error">{{ m }}</p>}
            </fieldset>
          </div>

          @if (f.structure === 'separate_entity') {
            <h3 class="sm-h">Registration</h3>
            <div class="f-grid">
              <div class="f-field"><label for="sm-ln">Registered legal name <span class="req">*</span></label><input id="sm-ln" class="f-input" [value]="f.legalName" (input)="set('legalName', $any($event.target).value)" [class.invalid]="issue('legalName')" />@if (issue('legalName'); as m) {<p class="f-error">{{ m }}</p>}</div>
              <div class="f-field"><label for="sm-rn">Registration number <span class="req">*</span></label><input id="sm-rn" class="f-input" [value]="f.registrationNumber" (input)="set('registrationNumber', $any($event.target).value)" [class.invalid]="issue('registrationNumber')" />@if (issue('registrationNumber'); as m) {<p class="f-error">{{ m }}</p>}</div>
            </div>
            <div class="sm-docs">
              @for (d of docKinds; track d.kind) {
                <div class="sm-doc">
                  <div><strong>{{ d.label }}</strong>@if (d.kind === 'incorporation') { <span class="req">*</span>}<div class="f-hint">{{ d.hint }}</div></div>
                  <label class="btn"><app-icon name="upload" [size]="14" />Choose file<input type="file" accept=".pdf,.png,.jpg,.jpeg" hidden (change)="addDoc(d.kind, $event)" /></label>
                </div>
                @for (x of docsOf(d.kind); track x.name) {<div class="sm-file"><app-icon name="file" [size]="14" />{{ x.name }} <span class="muted">{{ size(x.size) }}</span><button type="button" class="link-button" (click)="removeDoc(x)">Remove</button></div>}
              }
              @if (issue('documents'); as m) {<p class="f-error">{{ m }}</p>}
              <p class="f-hint">Prototype: only the file name and size are recorded; the file itself isn’t stored.</p>
            </div>
          }
          @if (formError(); as e) {<div class="alert danger compact" role="alert"><app-icon name="alert-circle" /><div>{{ e }}</div></div>}
        </div>
        <footer class="sheet-foot">
          <span class="sheet-foot-note">Goes to Mobi Risk for review.</span>
          <button type="button" class="btn" (click)="cancelForm()" [disabled]="busy()">Cancel</button>
          <button type="button" class="btn primary" (click)="submit()" [disabled]="busy()">@if (busy()) {<span class="spinner" aria-hidden="true"></span>}{{ fixing() ? 'Resubmit' : 'Submit for review' }}</button>
        </footer>
      </app-side-sheet>
    }
  `,
  styles: `
    tr.clickable { cursor: pointer; }
    .sm-steps { display: flex; gap: 6px; margin: 0 0 16px; padding: 0; list-style: none; font-size: 12px; }
    .sm-steps li { flex: 1; padding: 6px 8px; border-radius: 8px; background: var(--surface-muted); color: var(--text-muted); text-align: center; }
    .sm-steps li.done { background: var(--mobi-blue-tint); color: var(--mobi-blue); font-weight: 600; }
    .sm-steps li.current { outline: 2px solid var(--mobi-blue); }
    .sm-h { margin: 18px 0 8px; font-size: 14px; }
    .sm-structure { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 0 0 16px; padding: 0; border: 0; }
    .sm-structure legend { margin-bottom: 6px; }
    .sm-structure label { display: flex; gap: 10px; align-items: flex-start; padding: 12px; border: 1px solid var(--border); border-radius: 10px; font-size: 13px; cursor: pointer; }
    .sm-structure label.on { border-color: var(--mobi-blue); background: var(--mobi-blue-tint); }
    .sm-methods { border: 0; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 8px 16px; }
    .sm-methods legend { width: 100%; margin-bottom: 4px; }
    .sm-methods label { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; }
    .sm-methods .f-hint, .sm-methods .f-error { width: 100%; }
    .sm-docs { display: grid; gap: 8px; }
    .sm-doc { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 12px; border: 1px dashed var(--border); border-radius: 10px; font-size: 13px; }
    .sm-file { display: flex; gap: 8px; align-items: center; font-size: 13px; padding-left: 12px; }
    .alert { margin-bottom: 12px; }
    @media (max-width: 600px) { .sm-structure { grid-template-columns: 1fr; } }
  `,
})
export class MerchantSubMerchants {
  private readonly api = inject(MerchantSelfApi);
  protected readonly label = PORTAL_STATUS_LABEL;
  protected readonly tone = TONE;
  protected readonly steps = STEPS;
  protected readonly countryName = countryName;
  protected readonly dateTime = fmtDateTime;
  protected readonly world = worldCountries();
  protected readonly docKinds: { kind: SubMerchantDocument['kind']; label: string; hint: string }[] = [
    { kind: 'incorporation', label: 'Certificate of incorporation', hint: 'PDF or image, up to 10 MB' },
    { kind: 'other', label: 'Other supporting document', hint: 'Optional, e.g. business licence' },
  ];

  protected readonly items = signal<SubMerchantView[]>([]);
  protected readonly options = signal<PortalSubMerchantOptions | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly toast = signal<string | null>(null);
  protected readonly view = signal<SubMerchantView | null>(null);
  protected readonly form = signal<Form | null>(null);
  protected readonly fixing = signal<string | null>(null);
  protected readonly issues = signal<{ field: string; message: string }[]>([]);
  protected readonly formError = signal<string | null>(null);
  protected readonly busy = signal(false);

  protected readonly countryMethods = computed(() => this.options()?.countries.find((c) => c.applicationId === this.form()?.accountId)?.methods ?? []);
  private readonly account = inject(PortalAccountService);
  /** The merchant has more than one account: show account names. */
  protected readonly multi = computed(() => this.account.accounts().length > 1);
  /** Sub-merchants of the account chosen in the switcher (all when "All accounts"). */
  protected readonly visible = computed(() => {
    const sel = this.account.selected();
    return sel ? this.items().filter((s) => s.parentApplicationId === sel) : this.items();
  });

  constructor() {
    void this.load();
  }

  protected async load() {
    this.error.set(null);
    try {
      const r = await this.api.subMerchants();
      this.items.set([...r.items].reverse());
      this.options.set(r.options);
      const v = this.view();
      if (v) this.view.set(r.items.find((x) => x.id === v.id) ?? null);
    } catch {
      this.error.set('We couldn’t load your sub-merchants.');
    }
  }

  protected stepIndex(s: SubMerchantView) {
    return STEPS.indexOf(s.portalStatus ?? 'submitted');
  }
  protected worldName(code: string) {
    return this.world.find((c) => c.code === code)?.name ?? code;
  }
  protected methodNames(s: SubMerchantView) {
    return s.inherited.products.map((p) => p.name).join(', ') || '—';
  }
  protected size(n: number) {
    return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
  }
  protected issue(f: string) {
    return this.issues().find((i) => i.field === f)?.message ?? null;
  }
  protected set<K extends keyof Form>(k: K, v: Form[K]) {
    this.form.update((f) => (f ? { ...f, [k]: v } : f));
  }
  protected setAccount(id: string) {
    const op = this.options()?.countries.find((c) => c.applicationId === id);
    this.form.update((f) => (f ? { ...f, accountId: id, country: op?.code ?? '', methods: op?.methods.map((m) => m.code) ?? [] } : f));
  }
  protected toggleMethod(code: string, on: boolean) {
    this.form.update((f) => (f ? { ...f, methods: on ? [...new Set([...f.methods, code])] : f.methods.filter((m) => m !== code) } : f));
  }
  protected docsOf(kind: SubMerchantDocument['kind']) {
    return this.form()?.documents.filter((d) => d.kind === kind) ?? [];
  }
  protected addDoc(kind: SubMerchantDocument['kind'], ev: Event) {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) this.form.update((f) => (f ? { ...f, documents: [...f.documents.filter((d) => kind === 'other' || d.kind !== kind), { kind, name: file.name, size: file.size }] } : f));
    input.value = '';
  }
  protected removeDoc(d: SubMerchantDocument) {
    this.form.update((f) => (f ? { ...f, documents: f.documents.filter((x) => x !== d) } : f));
  }

  protected openNew() {
    this.toast.set(null);
    this.fixing.set(null);
    this.issues.set([]);
    this.formError.set(null);
    this.form.set({ ...EMPTY, documents: [] });
    const ops = this.options()?.countries ?? [];
    const pick = ops.find((c) => c.applicationId === this.account.selected()) ?? ops[0];
    if (pick) this.setAccount(pick.applicationId);
  }

  protected openFix(s: SubMerchantView) {
    this.view.set(null);
    this.fixing.set(s.id);
    this.issues.set([]);
    this.formError.set(null);
    const op = this.options()?.countries.find((c) => c.applicationId === s.parentApplicationId) ?? this.options()?.countries.find((c) => c.code === s.country);
    const live = !!op;
    this.form.set({
      structure: s.legalEntity ? 'separate_entity' : 'trades_under_parent',
      displayName: s.displayName, email: s.email ?? '', website: s.website ?? '', description: s.description ?? '', jurisdiction: s.jurisdiction ?? '',
      accountId: op?.applicationId ?? '', country: live ? s.country : '', methods: s.methods ?? [], legalName: s.legalEntity?.legalName ?? '', registrationNumber: s.legalEntity?.registrationNumber ?? '', documents: [...s.documents],
    });
    if (!live) this.setAccount(this.options()?.countries[0]?.applicationId ?? '');
  }

  protected cancelForm() {
    if (this.busy()) return;
    this.form.set(null);
  }

  protected async submit() {
    const f = this.form();
    if (!f) return;
    this.busy.set(true);
    this.issues.set([]);
    this.formError.set(null);
    const req: PortalSubMerchantRequest = { ...f, ...(f.structure === 'separate_entity' ? {} : { legalName: undefined, registrationNumber: undefined, documents: [] }) };
    try {
      const id = this.fixing();
      const s = id ? await this.api.resubmitSubMerchant(id, req) : await this.api.createSubMerchant(req);
      this.form.set(null);
      this.toast.set(`${s.displayName} ${id ? 'resubmitted' : 'submitted'}. Mobi Risk will review it; we’ll show the result here.`);
      await this.load();
    } catch (e: any) {
      const body = e?.error ?? {};
      if (Array.isArray(body.errors) && body.errors.length) this.issues.set(body.errors);
      else this.formError.set(body.message ?? 'Something went wrong. Please try again.');
    } finally {
      this.busy.set(false);
    }
  }
}
