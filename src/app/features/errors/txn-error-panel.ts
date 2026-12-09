import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CERTAINTY_LABEL, CLASSIFICATION_LABEL, RETRIABLE_LABEL, TxnErrorView, UNMAPPED_STATUS_LABEL } from '../../core/errors/error-taxonomy';
import { Icon } from '../../shared/icon';

/**
 * Why a transaction failed, in Mobi's words: the host's own code and message, and the Mobi error it
 * resolved to when the transaction reached its final state. The result is a snapshot: later mapping
 * changes never rewrite it; we only say when today's mappings would give a different answer.
 */
@Component({
  selector: 'app-txn-error',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, RouterLink],
  styleUrls: ['./errors.scss'],
  template: `
    @let e = error();
    <section class="sheet-section txe">
      <h3>Error</h3>
      <dl class="er-dl">
        <div><dt>Raised by</dt><dd>{{ e.raisedByMobi ? 'Mobi' : e.hostName }}</dd></div>
        <div><dt>{{ e.raisedByMobi ? 'Mobi reason code' : 'Host code' }}</dt><dd class="mono">{{ e.hostCode || '—' }}</dd></div>
        <div><dt>{{ e.raisedByMobi ? 'Mobi reason' : 'Host message' }}</dt><dd>{{ e.hostMessage || '—' }}</dd></div>
        @if (e.mobiError; as m) {
          <div><dt>Mobi error</dt><dd><strong class="mono">{{ m.code }}</strong> {{ m.message }}<span class="sub-line">{{ m.description }}</span></dd></div>
          <div><dt>Classification</dt><dd><span class="er-class" [class.tech]="m.classification === 'technical'">{{ classLabel[m.classification] }}</span></dd></div>
          <div><dt>Retriable</dt><dd><span [class]="'er-retry r-' + m.retriable">{{ retryLabel[m.retriable] }}</span>@if (m.retryConditions) {<p class="er-cond">{{ m.retryConditions }}</p>}</dd></div>
          <div><dt>Outcome certainty</dt><dd>@if (m.certainty === 'unknown') {<span class="status warning">{{ certLabel[m.certainty] }}</span><p class="er-cond">The payment may have gone through. Confirm the status with the host before advising another attempt.</p>} @else {{{ certLabel[m.certainty] }}}</dd></div>
          @if (m.supportAction) {<div><dt>Suggested Support action</dt><dd>{{ m.supportAction }}</dd></div>}
        } @else {
          <div><dt>Mobi error</dt><dd><span class="status warning">Unclassified</span><p class="er-cond">No mapping matched this host error when the transaction failed.@if (e.unmappedStatus) { Register status: {{ statusLabel[e.unmappedStatus] }}.}</p>
            @if (e.unmappedId) {<a class="link-button" routerLink="/error-codes" [queryParams]="{ tab: 'unmapped', id: e.unmappedId }">Open in the unmapped register</a>}</dd></div>
        }
        @if (e.mapping; as mp) {
          <div><dt>Resolved by</dt><dd><span class="mono">{{ mp.id }}</span> · version {{ mp.version }} · {{ mp.scopeLabel }}</dd></div>
        }
      </dl>
      @if (e.currentDiffers; as c) {
        <div class="alert info compact" role="note"><app-icon name="info" /><div>The mappings have changed since this transaction failed. Today it would resolve to {{ c.mobiErrorCode ?? 'nothing (unmapped)' }}. The result above is kept as it was.</div></div>
      }
      <p class="er-meta-note">Reference data only. It doesn't retry or re-route this payment.</p>
    </section>
  `,
  styles: [`.txe .alert { margin-top: 12px; }`],
})
export class TxnErrorPanel {
  readonly error = input.required<TxnErrorView>();
  protected readonly classLabel = CLASSIFICATION_LABEL;
  protected readonly retryLabel = RETRIABLE_LABEL;
  protected readonly certLabel = CERTAINTY_LABEL;
  protected readonly statusLabel = UNMAPPED_STATUS_LABEL;
}
