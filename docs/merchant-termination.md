# Merchant termination and the block list (December 2026)

How Mobi ends a relationship for good: the whole merchant, one country (its MID and sub-merchants),
or one sub-merchant. Built from the Merchant Management PRD (section 4.4) with these choices agreed
on 10 Dec 2026:
- Suspension was brought in line with the PRD in the same change (see `merchant-suspension.md`).
- Day 90 is reached with a **Simulated: move to day 90** button.
- All four parts are in: block list with the onboarding check, Merchant Portal effects, final
  payment by FinOps, and payments refused.
- The final payment breakdown is **simulated and labelled**.

## Rules
| Topic | Rule |
|---|---|
| Who | Risk or Customer Support submits, with an authenticator code. A **different** Risk or Customer Support person approves or rejects it ("This cannot be undone."). The submitter can withdraw it while it waits. |
| Fields | What to terminate (whole merchant · one country · one sub-merchant), **Reason type** (Fraud · Compliance / KYC · Merchant request · Breach of contract · Commercial · Other), **Case reference** (required for fraud and compliance, up to 50 characters), **Internal note** (10–1000 characters, never shown to the merchant). Rejecting needs a reason (10–500). |
| Impact summary | Shown before submitting and to the approver: businesses and sub-merchants affected, active API keys, waiting requests, unsettled money (sample data) and the block list entries it will add (masked to the last 4 characters). |
| On approval (all at once) | Status **Terminated**; new pay-ins and payouts refused with `MERCHANT_TERMINATED`; API keys switched off (so webhooks stop); Merchant Portal view-only; waiting requests withdrawn ("Withdrawn: merchant terminated"); settlement held for **90 days**; block list entries created; staff notified; the merchant gets "**Your Mobi account has been closed** – Payments are no longer accepted. Any remaining balance will be paid after a 90-day holding period. Contact support@mobi.xyz if you have questions." It never mentions the reason. If any step fails, nothing changes. |
| After termination | No details can change (`409 MERCHANT_TERMINATED`): profile, applications, sub-merchants, pricing, suspensions, go-live. Active suspensions at that level can no longer be reactivated. |
| Holding period | The banner shows "Day X of 90 · Holding period ends …" and the money held now (sample data). **Simulated: move to day 90** (prototype only, Risk, Customer Support or FinOps) jumps forward and is recorded as "SIMULATED". |
| Final payment | FinOps only, in Approvals → **Final payment** on day 90. The breakdown per currency: held − chargebacks − bank recalls − fees = to pay. **The deductions are simulated** (1.2 %, 0.3 %, 0.4 % of the held amount) and labelled so. Paying before day 90 needs a reason (10–500). With nothing to pay, FinOps records **No payment due** with a reason. Payment sends "Your final payment … has been sent to your bank account ending XXXX", sets the status **Closed** and ends portal access. |
| Block list | Created only when the **whole merchant**, or a **sub-merchant that is a separate company**, is terminated. Entries: company registration (SSM) numbers, bank account numbers, director / owner ID numbers. Stored without spaces or dashes, in upper case; shown only as `••••1234`. |
| Onboarding check | A new merchant, application submission or separate-company sub-merchant is checked. SSM or bank account match: refused with "We can't accept this application. Contact support@mobi.xyz." Director / owner ID match: the application goes to Risk with a **Block list match** panel; Risk chooses **Continue review** (with a note) or rejects it. Approve and Return wait until the match is reviewed. |
| Removing an entry | Block list page → **Request removal** (reason 10–500, code); a different Risk or Customer Support person approves or rejects it (code). The record is kept, marked Removed. |

## Screens
- **Merchant page**: **Terminate** in the header; **Terminate country** on each live country; **Terminate**
  on each sub-merchant. Banners for a waiting, terminated or closed termination with **View case**,
  **Review termination**, **Make final payment** / **Pay early** (FinOps) and **Simulated: move to day 90**.
  Status chips **Terminated** / **Closed** on the merchant, merchant list, countries and sub-merchants.
- **Approvals**: **Termination** (Risk and Customer Support), **Final payment** (FinOps), **Block list
  removal** (Risk and Customer Support). Each opens the right page and side sheet.
- **Block list** (Risk and Customer Support): search by number, merchant name or GMID; filter by type.
- **Application page**: terminated notice; block list match panel.
- **Merchant Portal**: closed banner on every page with the holding period end date; API keys and
  webhooks view-only; no new sub-merchants. After the final payment: "Your Mobi account is closed"
  screen. Businesses or sub-merchants terminated on their own show their own notice.

## API (simulated)
- `POST /api/merchants/{gmid}/terminations` — scope, country / subMerchantId, type, caseRef, note, code.
- `GET /api/merchants/{gmid}/termination-impact?scope=&country=&subMerchantId=`
- `POST /api/terminations/{id}/decision` — approve | reject, note, code.
- `POST /api/terminations/{id}/withdraw` · `POST /api/terminations/{id}/simulate-day-90`
- `POST /api/terminations/{id}/final-payment` — reason (early or nothing due), code.
- `GET /api/block-list?q=&type=` · `POST /api/block-list/{id}/removal` (reason, code) · `POST /api/block-list/{id}/removal/decision` (approve | reject, note, code).
- `POST /api/applications/{id}/block-list-match` — decision continue, note (Risk).
- `GET /api/merchants/{gmid}` adds `terminations` and `terminationEffects`.

## What is simulated
- Held and unsettled money comes from the sample transaction data.
- Chargebacks, bank recalls and fees in the final payment are fixed percentages, not real figures.
- "Move to day 90" is a prototype shortcut. No money moves and no email is really sent.

## Tests
`terminations.spec.ts` (roles, MFA, case and note rules, one pending per level, impact, different
approver, reject and withdraw, everything applied together, changes and payments blocked, country
scope, final payment, closed status, block list refusal, masking, two-person removal).
