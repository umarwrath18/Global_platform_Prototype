# Handoff: Sub-Merchant Management (discussion stage, nothing built)

Project: Mobi Global Platform prototype (Angular 21). Repo `umarwrath18/Global_platform_Prototype`.
Internal app is `src/app`; the Merchant Portal is `projects/merchant-portal`. Working branch: `claude/ecstatic-volta-ehymun`.
Pricing Engine v1.0 PRs: #28 and #29 are merged. #30 (Agent Fees) is open and waiting for the user to merge.

Working style: answer in bullets, from a fintech/payments TPM perspective. Discuss before building, ask when something is unclear (with a recommendation), and don't assume. The user merges PRs. Don't build until the user says so.

Source: the "Sub Merchant Management" PRD (.docx, FR-01 to FR-16; there is no FR-11). Re-upload it if you need the details.

## Agreed decisions
- **Onboarding flow**
  - Merchant (or CS on the merchant's behalf) → Risk approves or rejects. That's all.
  - No Executive or Head roles, and no CS configuration or approval step.
  - Remove the CS go-live checklist. Risk approval makes the sub-merchant **Active** and issues its MID.
- **Eligibility:** only merchants whose connection type is **PSP** (`transaction.connectionType === 'psp'`).
  - Suspended or terminated parents can't register new sub-merchants.
  - A classification change never deletes or deactivates existing sub-merchants.
- **Registration form:** only the PRD's 5 fields: Business name, Email, Website, Country of jurisdiction, Trading licence website.
  - Remove "How is it set up?" (trades under you / separate legal entity), business description, operating country, payment methods and legal-entity documents.
  - The sub-merchant trades under the parent's main account in its country of jurisdiction, which sets its MID and currency.
  - Existing separate-entity sub-merchants keep their data, read only.
  - Side effect: block-list entries from terminating a separate-company sub-merchant no longer apply to new ones.
- **Statuses**
  - Internal: Risk Pending, Risk Rejected, Active, Suspended, Terminated.
  - Merchant Portal: Pending, Rejected, Active, Suspended, Terminated.
- **Rejection:** needs a reason, closes the application, and the merchant sees the reason.
  - Re-registering creates a **new application with a new reference**. This replaces today's resubmit-the-same-record behaviour.
  - The old application stays for audit.
- **Copy at activation**
  - When Risk approves, copy the parent's MDR in effect, settlement cycles and enabled pay-in methods onto the sub-merchant.
  - The MDR copy is version 1, recorded as "Copied from Master Merchant at activation", with no FinOps approval.
  - From then on the sub-merchant is independent: parent changes don't flow down, and a method the parent adds later isn't switched on.
  - A method the parent disables still stops working for the sub-merchant.
- **MDR effective date:** the parent's MDR applies only until the sub-merchant's own configured MDR takes effect. Later parent changes never update the sub-merchant's copied values.
- **MDR changes after activation:** CS submits and FinOps approves with an authenticator code, using the existing Merchant Pricing flow at sub-merchant level and an effective date.
- **Settlement:** a cycle per payment method on the sub-merchant, counting every calendar day (weekends and holidays included). The money still goes to the parent's bank account.
- **Suspend, reactivate, terminate:** keep exactly as they are today (`docs/merchant-suspension.md`, `docs/merchant-termination.md`). Don't add new roles.
- **Naming:** keep the current names, with no "Executive", "Head" or "Manager".
- **Terminated sub-merchant:** the parent can still view its transactions.
- **Disabled methods (FR-08)**
  - A waiting MDR request that includes a disabled method plus others: drop that method, the rest continue to FinOps, status "Pending – Disabled Methods Excluded".
  - A waiting request with only the disabled method: cancel it, status "Cancelled – Payment Method Disabled".
  - Keep the reason in history.

## Open questions (Claude's recommendation in brackets)
1. **Settlement days.** The user believes settlement is already counted in calendar days. The code counts **business days**: `settlementDate()` in `src/app/core/mock-server/transaction-server.ts` skips Saturday and Sunday. [Switch the whole platform to calendar days.]
2. **Existing sub-merchants.** [Copy their configuration at the upgrade date and move them to the new statuses: pending_risk_review → Risk Pending, rejected → Risk Rejected, approved and live → Active.]
3. **Reactivating a method for one sub-merchant.** Today it re-inherits the parent's pricing, which conflicts with independence. [Switch it back on with no pricing ("Pricing missing") until FinOps approves new pricing.]
4. **Duplicate check.** The user asked for the best practice, based on how Stripe and Razorpay generally handle it. [Hard block under the same parent: same email or website domain on a Pending, Active or Suspended application. Same email or website as a terminated sub-merchant → "Contact support". Warning only, shown to Risk: same business name, or same email or website under another parent. Rejected applications never block.]
5. **Ending a pricing version without disabling the method.** [Don't allow it. A method that's on must have pricing: supersede it with a new version, or deactivate the method.]

## Existing behaviour to reuse (docs in `docs/`)
- **Sub-merchant code:** `src/app/core/merchants/sub-merchants.ts` (model) and `src/app/core/mock-server/sub-merchants.ts` (server).
- **Sub-merchant pricing:** sub-merchant scope with effective dates and CS → FinOps approval (`pricing-engine-part-a.md` and `part-c.md`, `pricing-engine-v1-merchant-pricing.md`).
- **Method deactivation (Part C):**
  - CS with an authenticator code, no FinOps approval; FinOps gets an in-app alert.
  - Timing is Immediately or On a date. Scope is the whole MID (cascades to sub-merchants) or one sub-merchant.
  - Pricing versions are ended or cancelled accordingly. A scheduled stop can be cancelled.

## Proposed build (one PR, once the questions are answered)
- **Eligibility and form:** PSP gate, the 5-field form for the Merchant Portal and CS, the new statuses, and moving existing sub-merchants over.
- **Risk and copy:** Risk approve or reject, activation with the copied configuration and MID, the duplicate check, and re-registration as a new application.
- **Independence:** the sub-merchant's own settlement and methods, FR-08 statuses, the calendar-day settlement change, and the method reactivation rule.
- **Delivery:** notifications, audit, tests, a browser walkthrough, docs, then the PR.
