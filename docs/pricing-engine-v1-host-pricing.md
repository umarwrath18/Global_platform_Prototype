# Pricing Engine PRD v1.0 – Host Pricing and cashback (December 2026)

This is the second of three deliveries from the Pricing Engine PRD v1.0 (Epic 2). It covers Host
Pricing and host cashback. Agent Fees (PR 3) follows. Where this document conflicts with
`partner-management.md`, this document wins.

## Decisions applied
| Topic | Decision |
|---|---|
| Naming | **"Partners" is now "Hosts"** everywhere on screen. `/hosts` is the main URL; old `/partners` links redirect. |
| Roles | **Customer Support** submits host pricing and cashback. **FinOps** approves or rejects them (maker ≠ checker). Tech Ops no longer submits pricing. |
| Host setup | Customer Support can now also do host setup, credentials, status and routing. Tech Ops keeps these rights too. |
| Where to edit | Changes are made per host on the host's page (`/hosts/:id`, section "Payment methods, pricing & cashback"). |
| Host Pricing tab | `/hosts/pricing` lists every host × country × payment method with its pricing and cashback. It has three views: **Pricing & cashback**, **History** and **Audit log**. Filters: country, host, pay-in/payout, payment method, plus state, item or action. The Audit log exports to CSV. This tab is separate from Merchant Pricing. |
| FinOps decision | Shows what is in effect beside what is proposed. A comment is optional to approve and required (≥ 5 characters) to reject. Every decision needs the approver's own **current authenticator code**. Decisions can be made on the host page, on the Host Pricing tab, or through Approvals. |
| Pricing models | Same as merchant pricing: Fixed fee, Percentage, Percentage + fixed, Higher of, Volume-based. No sub-merchants, VA bank splits or secondary charges. |
| Currency | Local currency, or **USD for Fixed fee only** (the same rule as merchant pricing). USD is converted per transaction at the previous day's simulated close. |
| Volume-based tiers | Each version has one **tier basis**: percentage *or* fixed fee, never both. Volume is the host's **calendar-month GPV** for that method, counted before the transaction. **Volume From is exclusive and Volume To is inclusive**, except the first tier, which starts at and includes 0. The last tier has no upper limit. |
| Ending host pricing | "End pricing" creates a new version that turns pricing off from a chosen date (tomorrow at the earliest), with FinOps approval. It is never retroactive. The method then shows "Host pricing missing" from that date. |
| Cashback | A separate record from host pricing, with its own versions, dates and approval. It is a fixed amount per successful transaction, in local currency or USD. Only one cashback applies per host × method at a time. The end date is optional. |
| Conditional cashback | One condition: GPV or transaction count, `≥` or `>` a value, evaluated per calendar **month** or **quarter**. It is **forward only**: it applies to transactions after the condition is met in the period, never back-dated. |
| Turning cashback off | A new version that is turned off from a chosen date (tomorrow at the earliest), with FinOps approval. |
| Transactions | Internal Transaction details (CS, FinOps) show **Host fee (simulated)** and **Host cashback (simulated)** for successful transactions with a known host. These come from approved host pricing and cashback in effect on the transaction date. They are not a host invoice. |
| Audit and history | **Audit log**: every submission, approval, rejection, withdrawal and turn-off, with user, role, previous and new configuration, status and comment. It is append-only. **History**: only approved configurations that took effect, with the one in effect today marked. |

## Data and API (simulated, `src/app/core/mock-server/host-server.ts`, `mobi.gp.hostdb` v4)
- `GET /api/hosts/pricing` · `GET /api/hosts/pricing/history` · `GET /api/hosts/pricing/audit`
- `POST /api/hosts/:id/cost-pricing` (`tierBasis`; `enabled: false` with `editOf` ends pricing)
- `POST /api/hosts/:id/cost-pricing/:vid/decision` (`decision`, `reason`, `code`) · `…/cancel`
- `POST /api/hosts/:id/cashbacks` · `POST /api/hosts/:id/cashbacks/:cid/decision` (`code`) · `…/cancel`
- Stored v3 data is upgraded in place: hosts, credentials (last 4 only) and pricing are kept, and cashback and audit start empty.

Rules live in `src/app/core/hosts/host-pricing.ts`. The editor reuses the merchant pricing editor in "cost" mode.

## Sample data
- Six sample hosts.
- HARSYA QRIS has an approved conditional cashback: IDR 150 per transaction once monthly GPV ≥ 5,000,000,000.
- WINPAY Virtual Account has an unconditional cashback waiting for FinOps.
- WINPAY bank payout has a host pricing change waiting for FinOps.
- Everything is labelled sample or simulated. No host is connected, and no rate comes from XE.

## Not yet
Margin reporting (merchant fee − host fee + cashback), cashback settlement/invoicing, and Agent Fees (PR 3).

## Tests
- `src/app/core/hosts/host-pricing.spec.ts`: tier boundaries, tier basis, forward-only cashback.
- `src/app/core/mock-server/host-server.spec.ts` (16 tests): roles, code-checked decisions, end pricing, cashback, Host Pricing tab, history, audit, v3 upgrade.
