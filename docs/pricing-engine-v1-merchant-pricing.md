# Pricing Engine PRD v1.0 – Merchant Pricing changes (December 2026)

This is the first of three deliveries from the Pricing Engine PRD v1.0. It covers Merchant Pricing.
Host Pricing with cashback (PR 2) and Agent Fees (PR 3) follow. Where this document conflicts with
Parts A–C, this document wins.

## Decisions applied
| Topic | Decision |
|---|---|
| Roles | "Ops" is **Customer Support**. CS sets pricing; FinOps approves changes after onboarding. Maker ≠ checker. |
| Historical Volume | **Retired.** It is no longer offered, and the server refuses it (422). Existing versions are ended by a data upgrade: an active one ends yesterday (Expired), and a scheduled or pending one is cancelled. Each gets a System audit entry ("Ended by data upgrade"). History keeps them, labelled "Historical Volume (retired)". |
| "No primary method" | **Retired.** Primary pricing always needs a technique. Old subscription-only versions are ended the same way. Their subscription fee moves to a secondary charge. |
| Secondary charges | Subscription fees and promotions are **separate records**: their own versions, dates, statuses and approvals, per Master Merchant / sub-merchant × flow × payment method. They are set from the **Secondary charges** section on the merchant's pricing page, not from the primary pricing editor. |
| Subscription fee | Charged on the 1st for the previous month, on top of the primary pricing. |
| Promotion | Replaces the primary pricing while it applies. It can apply when no primary pricing is set. Only one promotion per scope at a time. An end date is required. |
| Conditional promotion | Evaluated per calendar **month** or **quarter** (Weekly is removed; old Weekly ones become Monthly). It is **forward only**: the volume before this transaction is compared with the thresholds. The highest threshold met wins. Until a threshold is met, the primary pricing applies. |
| Approvals | During onboarding, CS charges apply at once. After onboarding, every new charge, change or turn-off goes to FinOps (Approvals → Pricing). Each decision needs an authenticator code. Overlaps are checked again at approval. |
| Turning a charge off | This is a new version that is "turned off" from a chosen date (tomorrow at the earliest), with FinOps approval. An active charge cannot be cancelled after onboarding. |
| USD fixed fees | Converted per transaction using the **previous day's closing rate** in the corridor's local time (MY UTC+8, ID/VN UTC+7). Saturday, Sunday and Monday use Friday's close. Rounding is half up to the minor unit (MYR 2 dp, IDR/VND 0 dp). |
| Rate source | **Simulated.** XE is not connected, so every rate is labelled "Simulated (XE not connected)". About one weekday in 40 has no simulated close. The latest earlier close is then used, the transaction is flagged as a fallback, and FinOps is alerted. |
| Transaction record | Each transaction keeps: USD fee, rate, rate date, source, fallback flag, local fee, and any promotion applied. All of these appear in Transaction details. |
| Pricing version | Each version keeps the indicative rate, its close date and the source that were shown when it was set. |
| "No pricing applies" alert | The daily job alerts CS and FinOps in-app when a switched-on product of a live MID has neither primary pricing nor a promotion. It also sends a simulated email to cs@, product@ and finops@mobi.xyz. Each alert is sent once a day per scope. |
| MDR History | Versions view lists only versions that **took effect** and marks the **current** one. It adds a Secondary charges column and "Approved by", plus a payment method filter. |
| Audit log | Every entry has an **action** (Set during onboarding / Submitted / Approved / Rejected / Cancelled / Effective period changed / Turned off / Ended by data upgrade) and an **item** (Primary pricing / Subscription fee / Promotion). Both are filterable, and the CSV export includes them. |
| Host pricing | Stays on its own tab (Hosts). It is not part of Merchant Pricing. |

## API (simulated backend)
- `POST /api/applications/{id}/charges`: body `{ draft, editOf }`. Creates a subscription fee or promotion version, or turns one off.
- `POST /api/applications/{id}/charges/{chargeId}/cancel`: allowed during onboarding, or for a scheduled or pending charge.
- `POST /api/applications/{id}/charges/{chargeId}/decision`: body `{ decision, reason, code }`. FinOps only, and never the person who submitted it.

## Not built (later)
- A real XE integration and real rate storage. Rates are simulated and deterministic per date.
- Real email delivery. Alert emails are recorded as simulated.
- Subscription fee invoicing. The next charge date and amount are shown, but no invoice is created.
