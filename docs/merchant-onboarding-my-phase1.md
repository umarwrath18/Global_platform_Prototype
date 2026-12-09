# Merchant onboarding — Malaysia Phase 1 (December 2026)

What the prototype implements from the PRD "Merchant Onboarding — Malaysia Phase 1 | Global Merchant
and Multi-Business Model". Where the PRD left a decision open, the decision taken here is listed under
**Decisions** (no "pending" placeholders in the product).

## Decisions
| Topic | Decision |
|---|---|
| Settlement emails | 1 to 4 per business (at least one; at most four; no duplicates). |
| CS readiness depth | Full item model: **Not started · In progress · Blocked · Complete · Not applicable**. |
| Complete | Needs evidence (reference, ticket or test ID, 3+ characters). |
| Blocked | Needs a description, an owner (Merchant, Customer Support, Tech Ops, Risk, FinOps, Host / partner) and a next action. Blocks the stage. |
| Not applicable | Only on items configured to allow it (today: *Merchant portal access prepared*, *Integration guide shared*), with a reason. Set by Customer Support; recorded in the history. |
| Stage "keys generated" | Shown as **Ready to integrate** (label only; the stored status value is unchanged, so no data conversion). |
| Connection types | Direct Merchant, PSP, Payment Facilitator, Marketplace, Platform. **Direct = no sub-merchants**, enforced by the server (CS and Merchant Portal routes) and explained in the form. A change request to Direct is refused while the business has sub-merchants. |
| Receipts | "Send payment receipts to customers" must be answered **Yes** or **No**; there is no default. |
| Director ID | Each director gives **NRIC or passport** (one, not both). NRIC: 12 digits (`850101-14-5678`); passport: 6–20 letters and digits. |
| Submission | Each submission stores an **immutable snapshot** (number, time, by, data, fingerprint). The form is locked while with Risk; a return keeps the application ID and the next submission adds snapshot 2. Earlier snapshots never change. |
| Callback before go-live | Go-live needs an https callback URL **and** a successful test notification to that exact URL. Changing the URL (merchant or CS) clears the test. The merchant's change needs a fresh authenticator code or passkey. CS can also send the (simulated) test from the readiness panel. |
| Suspension | A suspended Global Merchant can't add a business, add a country, add sub-merchants or go live. |
| Reclassification | Moving a business to a different company (legal name or registration number differs) and back are both recorded, with the trigger. Parent directors and documents are not copied. |
| Queues | Applications list: search by GMID, RID, application ID, business or company; filter by priority and legal company. Each row shows the RID and, when different, the legal company. |
| Guided mode | Moving on with open items auto-completes them **as prototype only**: the item is flagged, its "evidence" says so, and the history reads "Auto-completed (prototype only)". Strict mode never does this. |

## Already in place before this change
GMID / RID per country, several businesses per country with unique names, add country only where
the GMID has no business, priority (default Medium), SWIFT optional, Risk-only approve / return /
reject with reasons, rejection terminal with reapplication linked to the rejected ID, sibling and
shared-bank / registration-number warnings (never decisive), MID only at go-live (idempotent, opaque,
one per application), derived Global Merchant status.

## What isn't real
Readiness evidence, callback tests and notifications are simulated. Production must not rely on
prototype-only simulated verification, sample transactions, fake email/SMS delivery or client-side
persistence as proof of a completed operational control.

## Demo data
Existing browsers keep their stored data: run `mobiDemo.resetMerchants()` (browser console) to get
the updated seed (connection types, director ID types, seeded callback tests).
