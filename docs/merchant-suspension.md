# Merchant and sub-merchant suspension (November 2026)

How Mobi suspends a merchant, one of its countries, or one sub-merchant when it is flagged for
fraud, compliance or commercial reasons. Replaces the earlier one-step Suspend / Reactivate, which
only paused onboarding. Design reviewed on 13 Nov 2026; all recommendations agreed.

> **Updated 10 Dec 2026 to match the Merchant Management PRD.** Risk and Customer Support have the
> same rights; there is no 24-hour second review; every reactivation needs a second person (Risk or
> Customer Support); FinOps alone releases held money. The rows below marked *(PRD)* replace the
> earlier decisions. Termination is now built: see `merchant-termination.md`.

## Decisions
| Topic | Decision |
|---|---|
| Suspension type | Required: **Suspected fraud · Confirmed fraud · Compliance / KYC · Commercial (e.g. unpaid fees) · Merchant request**. The type sets the default payment controls and who may act. |
| Scope | **Whole merchant** (all countries and all sub-merchants) · **One country** (that MID and its sub-merchants) · **One sub-merchant**. A sub-merchant row's **Suspend** opens the same sheet with that sub-merchant pre-selected. |
| Cascade | A whole-merchant suspension covers its sub-merchants ("With the merchant"). Reactivating the merchant never reactivates a sub-merchant that has its own suspension. |
| Payment controls | **Block new pay-ins · Block payouts · Hold settlement · Block refunds**. Defaults: fraud types all on; Compliance / KYC and Merchant request block pay-ins and payouts; Commercial none (onboarding on hold only). Risk can change any switch. Transactions already in progress finish. |
| Who suspends *(PRD)* | One Risk **or** Customer Support person, with an authenticator code, for any reason type. |
| Second review *(PRD)* | **None.** A suspension takes effect at once and stays until a reactivation is approved. Suspensions recorded earlier with a pending review still show **Review** for Risk. |
| Reactivate *(PRD)* | Risk or Customer Support requests it; a **different** Risk or Customer Support person approves it in Approvals, for every type ("You submitted this. A different person must approve it."). Fields: **Outcome** (No issue found · Resolved with the merchant · Suspended in error, required) and **Reason**. A suspension whose level has been terminated can't be reactivated (`MERCHANT_TERMINATED`). |
| Settlement release | Held settlement is released only by **FinOps** (Approvals → *Settlement release*: **Release settlement** or **Keep on hold** with a reason). Risk or Customer Support can untick *Release settlement* when reactivating and ask FinOps later. |
| MFA | Suspend, review, reactivate, approve and release each need a current authenticator code (the same 5-minute window as other sensitive actions). |
| Case | **Case reference** (required for fraud and compliance), **Detected by** (Transaction monitoring, Chargeback ratio, Scheme / bank alert, Law enforcement request, Internal review, Merchant request), **Reason** (internal only), and **Linked transactions** picked from Transactions flagged *Under investigation*. |
| Notifications | In-app and (simulated) email to Risk, Sales / Ops, CS and FinOps, and email to Mobi Support. The merchant gets a neutral message whenever a payment control is on: "**Your account is under review** – Some services are paused while we complete a routine review. Contact support@mobi.xyz if you have questions." It never mentions fraud or suspension. For **Merchant request** the message is "**Your account is paused** – Your account is paused as you asked. Contact support@mobi.xyz to restart it." |
| Merchant Portal | **Parked** (Merchant Portal work comes later): agreed design is a read-only portal (no exports) for fraud and compliance with the same neutral banner, and "Payments are paused" / "Settlement paused" notes. Nothing in the Merchant Portal app or API changes in this build; blocked transactions simply show as Failed there. |
| Transactions | New pay-ins / payouts in scope fail at Mobi with reason **Merchant suspended** (path: Mobi ✕). Successful pay-ins under a hold show **Settlement on hold**. New flag and filter **Merchant suspended**. |
| Not in scope | "Under review" watch state (the Transactions investigation flag covers it). Termination is a separate feature (`merchant-termination.md`). |

## Screens
- **Merchant page → Suspend**: side sheet with type, scope, payment controls, case reference, detected
  by, reason, linked transactions, *What happens now*, the message to the merchant, then the
  authenticator code. Button: **Suspend merchant** / **Suspend country** / **Suspend sub-merchant**.
- **Merchant page while suspended**: a banner per suspension (type, since / by, case, scope, detected
  by, control chips, *Merchant Portal read only*, what's waiting) with **View case** and the step the
  login can take (**Review**, **Reactivate**, **Approve reactivation**, **Release settlement**).
  Countries show *Suspended – With the merchant / With the country*; sub-merchants show the same, or
  their own suspension with its actions. The lifecycle history shows each step with its details.
- **Approvals**: **Reactivation** (Risk and Customer Support) and **Settlement release** (FinOps);
  **Suspension review** only for suspensions recorded before the PRD change. Each opens the merchant page with the step's side sheet.

## API (simulated)
- `POST /api/merchants/{gmid}/suspensions` — type, scope, country / subMerchantId, controls, caseRef, detectedBy, reason, linkedTransactions, code.
- `POST /api/suspensions/{id}/review` — decision confirm | lift, note, code (second Risk person).
- `POST /api/suspensions/{id}/reactivation` — outcome, reason, releaseSettlement, code.
- `POST /api/suspensions/{id}/reactivation/decision` — approve | reject, note, code (a different Risk or Customer Support person).
- `POST /api/suspensions/{id}/settlement` — release | keep, note, code (FinOps).
- `POST /api/suspensions/{id}/settlement/request` — Risk asks FinOps to release settlement kept on hold.
- `GET /api/merchants/{gmid}` adds `suspensions` and `effects` (what each country MID and sub-merchant is under).
- The earlier `POST …/lifecycle` (merchant and sub-merchant) still works: it records a Commercial
  suspension with no payment controls (older screens and tests).

## Tests
`suspensions.spec.ts` (Risk and Customer Support rights, MFA, case, scope, cascade, no second review, two-person reactivation,
settlement release, transactions blocked, the earlier one-step calls).
