# Pricing Engine PRD v1.0 – Agent Fees (December 2026)

This is the third of three deliveries from the Pricing Engine PRD v1.0 (Epic 3). It covers Agent
Fees: the commission an agent earns on the transactions of merchants it brought to Mobi. All
agents, merchant assignments and fees are **sample / simulated data**. No agent is paid from this
prototype.

## Decisions applied
| Topic | Decision |
|---|---|
| Agents | Three **seeded sample agents**, read only. There is no UI to create agents or assign merchants (out of scope). Each takes one live merchant; one agent has none, to show the empty state. |
| Where | A new sidebar item, **Agent Fees** (`/agent-fees`), shown to **Customer Support and FinOps only**. Views: Agents, Requests, History, Audit log, Settlement report. Each agent has a page at `/agent-fees/:id`. |
| Scope of a configuration | Agent × merchant × corridor (merchant account / country) × flow × payment method. It applies to **every sub-merchant** of that merchant account. |
| Pricing methods | **Merchant MDR Based**: agent fee = merchant MDR amount × commission %. **Transaction Value Based**: agent fee = transaction amount × *Agent Pricing to Mobi* % + its fixed fee. *Agent-to-Merchant* and *Mobi-to-Agent* values are optional and **record only**; they are never used to calculate. |
| Missing configuration | Every enabled payment method of the flow must have an agent fee (approved, scheduled or pending). A submission that leaves one out is refused, naming the missing methods. Agent pages and the Agents list show missing methods. |
| Maker-checker | **Customer Support** submits (one merchant account + flow, one or more methods). **FinOps** approves or rejects the whole request with its own **current authenticator code**. A comment is required (≥ 5 characters) to reject. Nobody can decide their own request. Customer Support can withdraw a pending request. |
| Dates | Effective from **tomorrow at the earliest**. The end date is optional. A request whose start date has passed can no longer be approved, only rejected. Overlapping periods are refused; a later open-ended version supersedes the current one. |
| Eligible transactions | **Successful pay-ins**, and **successful or pending/processing payouts**. The configuration in effect on the transaction's **creation date** applies. |
| Calculation | Once per transaction ID, rounded to the corridor's currency (IDR and VND have no minor units). It is deterministic, so the same transaction never gets a second fee. Merchant MDR Based gives no fee when the merchant MDR is unknown. |
| Transactions | Internal Transaction details (fee teams) show **Agent fee (simulated)** with the agent, version and rate for eligible transactions of merchants with an agent. It is never shown in the Merchant Portal. |
| Settlement report | **Merchant-wise Agent Fees Settlement Report**: an in-app table plus CSV. It has the existing transaction columns plus Agent Pricing Method, MDR Variable Rate %, MDR Fixed Fee, Agent rate, version and **Agent Fee Amount**. Filters: agent, country, flow, dates (up to 3 months), "with an agent fee only". It shows totals per currency and the newest 2,000 rows on screen. |
| Approvals | Agent fee requests appear in the shared Approvals inbox (type "Agent fees") and link to the agent page, which opens the review. |
| Audit and history | **Audit log**: append only. It records every submission, approval, rejection and withdrawal, with user, role, previous and new values, status and comment. CSV export. **History**: approved versions that took effect, read only, with the one in effect today marked. |

## Data and API (simulated, `src/app/core/mock-server/agent-server.ts`, `mobi.gp.agentdb` v1)
- `GET /api/agent-fees` lists the agents.
- `GET /api/agent-fees/agents/:id` returns one agent with its merchant accounts, method states and requests.
- `POST /api/agent-fees/agents/:id/requests` submits agent fees. The body is `{ gmid, applicationId, flow, startDate, endDate, items: [{ draft, editOf }] }`.
- `GET /api/agent-fees/requests?status=pending` lists requests.
- `POST /api/agent-fees/requests/:rid/decision` records a decision. The body is `{ decision, reason, code }`.
- `POST /api/agent-fees/requests/:rid/cancel` withdraws a request.
- `GET /api/agent-fees/history` returns the history.
- `GET /api/agent-fees/audit` returns the audit log.
- `GET /api/agent-fees/report?agent&merchant&country&flow&from&to&feeOnly=1` returns the settlement report.
- Rules live in `src/app/core/agents/agent-fees.ts`. Transaction pricing is in `transaction-server.ts` (`priceAgents`, `agentReport`).
- `mobiDemo.reset()` restores the sample agents.

## Open points (not decided by the PRD)
- **Refunds, voids and chargebacks**: the PRD doesn't yet say whether these reverse an agent fee. Nothing is reversed today.
- **Payout status**: pending or processing payouts count as eligible, as the PRD says. Whether a payout that later fails should drop the fee is open.
- **Currency**: agent fees are in the corridor's local currency only (no USD option).
- **Report MDR columns**: these are the merchant pricing inputs used (rate % and fixed fee). Promotions and secondary charges are reflected only in the MDR amount.
