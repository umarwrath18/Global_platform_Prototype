# Transaction Management – Phase 1 (November 2026)

Built from [`transaction-management-requirements.md`](transaction-management-requirements.md) and the
decisions below. Phase 1 covers **finding and understanding** transactions: list, details, search,
filters, export, investigation flags and notes. There is still no transaction service, so every
record is **sample data** (marked *Sample data · not live*).

## Decisions applied
| Topic | Decision |
|---|---|
| Scope | Transactions page and details, investigation flag, notes, audit, export. **On hold:** Requery, Refunds (Q4) and payout retry (Q3: not built; a failed payout is re-created as a new payout). |
| Flows | **PayIn** and **Payout** are separate tabs, each its own API call reading its own table. Never one combined list. |
| Payment types | Methods are grouped by **Payment type**. PayIn: *Online Banking · E-Wallets · QR · Cards · Virtual Account · Over the Counter · Bank Transfer*. Payout: *Bank Transfer · E-Wallet*. Only the types that exist in the selected country show. |
| Data model | **Option A** (below). |
| Host label | **Provider**. Sample providers are generic (*Provider MY-A*…); Provider management replaces them later. |
| Statuses | Pending, Processing, Successful, Failed, Expired (§5.1). **Q1 (b):** "Refunded" is no longer a status; refunds will be separate records with a tag on the original. |
| No pricing in effect (Q9) | The transaction is **blocked**: Failed, reason "No pricing in effect", stopped by Mobi. |
| Fees for merchants (Q8) | **Shown**: Fee and Net amount in the Merchant Portal list, summary and details. |
| Customer data (Q6) | All customer fields are optional (merchants send little). Staff see email and phone masked; the merchant sees what it sent. **IP address and Device**: Risk only (Mobi Support was removed). |
| Permissions (Q13) | §4 as proposed: Sales / Ops, Risk, CS and FinOps view (Mobi Support was later removed); fees only for Sales / Ops, CS and FinOps; export for all; Security Admin has no access; viewer logins can't add notes or flags. |
| Defaults | Sidebar **Transactions** under Dashboard; **Last 24 hours**; 25 rows per page (shared pager 10 / 25 / 50). |
| Expiry windows (Q5) | Not decided here. Sample data uses example windows (QR / e-wallet 15 min, cards / FPX 30 min, VA and bank transfer 24 h, over the counter 48 h) only to produce Expired records. |
| Status conflict (Q7) | Some sample Expired records get a late provider success: flagged **Status conflict**, never applied. The resolution queue comes later. |
| Export (Q10) | Direct CSV download of every matching row (limit 50,000). Background exports come later. |

## Data model (Option A)
- **Main tables:** `payin_transactions`, `payout_transactions`. One row per transaction with the fields
  every transaction has: IDs, merchant / GMID / Master MID / sub-merchant MID, country, currency,
  method, payment type, provider, amount, fee and pricing version, status and times, customer
  fields, Mobi request ID, provider and bank references. Lists, filters, summaries and exports read
  only these (indexed on created date, MID, status, method).
- **Detail tables, one per payment type** (not per method): online banking (buyer bank, FPX ID),
  e-wallet (wallet, account, wallet transaction ID), QR (type, payer app / bank, reference), cards
  (brand, last 4, type, issuer, issuer country, 3-D Secure, approval code, RRN), virtual account (bank,
  VA number), over the counter (outlet, payment code), bank transfer (bank, reference, beneficiary).
  A new wallet is a new catalog row, not a new table.
- Opening a transaction reads its main row plus **one** detail table. A list narrowed to one payment
  type joins that one detail table for its extra columns.
- At real volumes, list / search / export should run on a read replica or search index, not the
  payment database (for Engineering).

In the prototype the records are generated from each live MID's real setup (switched-on products,
live sub-merchants, pricing versions in effect each day) and are the same in both apps. Each record
keeps the time of each step, so a recent transaction moves from Pending / Processing to its outcome
as time passes. Notes, flags and the audit log are stored (`mobi.gp.txnops`).

## Screens
**Global Platform → Transactions**
- Tabs PayIn | Payout; payment type chips; filters: Search (exact Transaction ID or Invoice ID;
  ignores other filters and the date range), Date range (Last hour, Last 24 hours, Today, Last 7 days,
  Last 30 days, Custom up to 93 days), Country, Merchant, Sub-merchant (live sub-merchants only),
  Payment method, Provider, Status; **More filters**: Currency, Amount from / to (one country or
  currency), Flags (Under investigation, Status conflict). Filters live in the URL.
- Summary per status with amounts per currency (never converted).
- Columns: Created, Transaction ID, Invoice ID, Merchant (sub-merchant below), Country, Payment method,
  Provider, Amount, Currency, Status (flags below). Choosing a payment type adds its own columns
  (e.g. E-Wallets: Wallet account; Cards: Card, Approval code; Payout Bank Transfer: Beneficiary
  bank, Beneficiary account). Sort by Created or Amount.
- Details side sheet (`?txn=`): payment path, then numbered sections Customer → Merchant → Mobi →
  Provider → Bank and "{Payment type} details"; tabs Timeline, IPN, Notes, Audit; footer **Flag for
  investigation** / **Clear flag** and **Add note**.

**Merchant Portal → My Transactions**
- Same tabs, chips and filters (Search, Date range, Country when more than one, Sub-merchant when it
  has live ones, Payment method, Status). Summary: Transactions, Successful, Gross volume, Fees, Net
  amount. Columns add **Fee** and **Net amount** (— until Successful).
- Details side sheet: Payment, Amount and fees, Customer (payout: Beneficiary), Bank (Payment
  reference), Settlement, IPN, Timeline (Created → Paid → Settled). No payment path, provider,
  provider codes, pricing version or Mobi request ID.

## New labels and messages (please review)
- Payment path: **Beneficiary** (payout step, in place of Customer).
- Payout amounts: **Total debited** (amount + fee) in place of Net amount.
- Details: **Master MID** (shown when the transaction belongs to a sub-merchant), **Status reason**,
  **Expires**, **Last updated**, **Sent to provider at**, **Bank response code**, **Rate**, **USD fee**,
  **FX rate**, **Rate date**, **Rate source**, **Settlement status** ("Not settled yet" until the
  Settlements module exists), merchant **Reason** (plain-language failure reason).
- Search hint: "Searching for {ID}: other filters and the date range don't apply to an ID search."
- Other flow: "This is a {PayIn / Payout} transaction" · "Show in {flow}".
- Flag: "Flag for investigation" (Reason *, Ticket reference optional) · "Clear the investigation
  flag" (Resolution note *) · "Enter a reason for the investigation." · "Enter a resolution note." ·
  "This transaction is already under investigation."
- Notes: "Enter a note." · "Notes can't be edited or deleted. To correct one, add a new note."
- Footer note: "Requery and refunds come in a later phase."

## API (simulated, proposed contract)
- `GET /api/transactions/{payin|payout}` — list, summary, filter options, type columns, `can`.
- `GET /api/transactions/{flow}/export` — CSV (fees only for fee roles); audited.
- `GET /api/transactions/{flow}/{id}` — details (role-filtered); audited as "Viewed details".
- `POST /api/transactions/{flow}/{id}/notes` · `/flag` · `/flag/clear`.
- Merchant Portal: `GET /api/merchant-portal/transactions?flow=` · `/transactions/export?flow=` ·
  `/transactions/{flow}/{id}`. The merchant is always taken from the session.

## Not in phase 1
Requery, refunds, payout retry, background exports, the status-conflict queue, manual status
correction (OP-1), Provider management, Settlements references, scheduled reports. Demo sub-merchants
(Nusantara's Online Store and Penang Outlet) are approved but not live, so they have no MID and no
transactions; a sub-merchant that CS takes live gets transactions from its go-live.

## Tests
`transaction-server.spec.ts` (records, filters, ID search, permissions, masking, notes, flags,
export, merchant view and isolation); `merchant-portal-server.spec.ts` updated for the shared records.

## Update: transaction details v2 (24 Nov 2026)

Based on the current merchant portal's fields and common practice (Stripe, Razorpay). Design approved
on 24 Nov 2026.

| Topic | Decision |
|---|---|
| Names (both portals) | **Mobi Ref ID** (was Transaction ID), **Merchant Ref ID** (was Invoice ID), **Fee (MDR)**, **Net amount** (pay-in) / **Total debited** (payout). "Payable Amount" is retired. |
| Merchant PayIn list | Date & time · Merchant Ref ID · Mobi Ref ID · Customer ("—" when not sent) · Payment method with the bank, wallet or masked card under it · Amount · Fee (MDR) · Net amount · Status · Settlement (Due / Settled / Paused, with the date). |
| Merchant Payout list | Date & time · Merchant Ref ID · Mobi Ref ID · Beneficiary (name, masked account) · Bank / wallet · Amount · Fee (MDR) · Total debited · Status. No Merchant Name column. |
| Totals | Transactions (with successful count) · Gross / Amount (successful) · Fees (MDR) · Net amount / Total debited, per currency. |
| Search | Any reference: Mobi Ref ID, Merchant Ref ID or the bank's reference (spaces ignored). Settlement filter on PayIn. |
| Details (side sheet) | Amount with breakdown (Amount, Fee (MDR) and rate, Net amount or Total debited) · References (Mobi Ref ID, Merchant Ref ID, bank reference, Sub MID or MID) · Payment (method, bank / wallet / card, customer, Paid at, Reason) or Beneficiary · Settlement (status, date and cycle) · Timeline · IPN. |
| Documents | **Download sales slip** (successful pay-in) and **Download payment advice** (successful payout): one-page PDF with the Mobi logo, amount, paid time and references. Never shows Mobi's fee or net. Generated in the browser (sample). |
| Settlement (sample) | Successful pay-ins settle on the product's cycle (T+n business days). Held settlement (suspension) shows **Paused** to the merchant and **On hold** internally. The Settlements module replaces this later. |
| Internal | Same names; the list adds Fee (MDR) for teams that see fees and a Settlement column on PayIn. Internal-only detail (provider, path, pricing version, IP / device) is unchanged. |
| Not included | Transaction Sub Type (needs a definition first). |
| Internal (added) | Details: the same Amount / Fee (MDR) / Net breakdown for teams that see fees, References at the top, Settlement as its own section (Due / Settled / On hold). List: Customer (pay-in) or Beneficiary (payout) column, and the bank / wallet / card under the method. Sales / Ops and CS can download the sales slip or payment advice to resend to a merchant. |
| Release | Merchant Portal production deploys are no longer on hold (released 24 Nov 2026). |
