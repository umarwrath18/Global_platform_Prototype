# Error taxonomy & host error mapping (December 2026)

One standard set of **Mobi errors**, and a mapping from each host's own error codes or messages to
them, so every team reads a failure the same way. Sidebar **Error codes**, tabs
**Mobi errors · Host mappings · Unmapped**. Transaction details show the result. No summary cards
and no page-level activity log: each record's change history is in its own side sheet (**History**).
Mobi errors table: Code, Message, Classification, Retriable, Status, Last updated. Host mappings
filters in order **Country → Host → Classification → Status** (no payment-method filter, no Scope
column; the scope is shown in the mapping's sheet).

## Rules
| Topic | Decision |
|---|---|
| Mobi error | Code `ME-####` (issued on save, never reused), standard message, description, category, suggested Support action (internal only). One active Mobi error per scenario (no duplicate active message). |
| Classification | **Technical** (connectivity, timeouts, system/integration) or **Non-technical** (validation, business rules, customer). Set on the Mobi error; mappings inherit it. |
| Retriable eligibility | **Yes / No / Conditional**, set independently of classification. Conditional needs written retry conditions. **Reference data only: it never triggers a retry or a route change.** |
| Outcome certainty | **Final** (definitely not processed) or **Unknown** (may have gone through, e.g. a timeout). Unknown tells Support to confirm the status with the host before advising another attempt. |
| Host mapping | Host + optional country, payment method, flow + host code **or** exact host message → one Mobi error. Code matching is preferred; message matching ignores case and spacing only (nothing fuzzy) and needs a meaningful message. |
| Resolution | Only active mappings pointing at an active Mobi error count. Code match first, then exact message; the most specific scope wins (method > country > flow > host-wide). |
| Host | The **Partners** record (one source of truth). Labelled "Host" on these screens. "Mobi" is a pseudo-host for errors Mobi raises itself (minimum value, no pricing, suspended, expired). |
| Unmapped register | Failed transactions whose host error no mapping resolves, grouped by host + scope + code + message, with count, first/last seen and a sample transaction. Status **New → Under review → Mapped / Ignored**. Unmapped errors stay **Unclassified** and retriable **Unknown**. |
| Who | **Tech Ops** adds and edits Mobi errors and mappings, imports, maps, ignores and reopens (reason required, no second approver). **CS, Risk, FinOps** view and **Request mapping** with a note. **Security Admin** and merchant users have no access. |
| Changes | Every change bumps the version and is audited (who, when, before → after, reason). A Mobi error can't be deactivated while active mappings use it. |
| Transaction snapshot | The first time a failed transaction's details are opened, the result (Mobi error, mapping ID and version) is stored with it. Later mapping changes never rewrite it; the sheet says what today's mappings would give instead. |
| Masking | Host messages are masked on save and display: 6+ digit runs keep the last 4, emails keep the domain, "name:" values are hidden. |

## Bulk import
CSV columns `host, country, method, flow, match, host_error_code, host_error_message, mobi_error_code`
(host = Partner code or `MOBI`). **Check rows** previews every row as Ready / Already mapped / Error;
**Import** saves only Ready rows with one reason. Up to 500 rows.

## Data and API (simulated)
`src/app/core/errors/error-taxonomy.ts` (types, resolver, masking),
`src/app/core/mock-server/error-server.ts` (`mobi.gp.errordb`). Hosts come from
`HostServer.snapshot()`; failures from `TransactionServer.failures()`. Transactions are attributed to a
host as the first active partner registered for their country + method (simulated). Malaysian
e-wallets/OTC and some Vietnamese methods have no partner yet, so their errors appear as
"(not set up in Partners)" and can't be mapped until a partner is set up.

`GET /api/errors` · `GET /api/errors/audit?entity=&id=` · `POST /api/errors/mobi` ·
`PUT /api/errors/mobi/:code` · `POST /api/errors/mappings` · `PUT /api/errors/mappings/:id` ·
`POST /api/errors/mappings/import` · `POST /api/errors/unmapped/:id/request|ignore|reopen`.

## Sample data
20 Mobi errors (ME-1001 … ME-1020, ME-1020 inactive) and about 29 mappings across Public Bank,
CIMB Collect, HARSYA, WINPAY, LINKQU (message matches) and Mobi. CIMB Collect `PRV-96` is left
unmapped on purpose. Not an agreed catalogue.

## Not in this batch
Customer- or merchant-facing error messages, automatic retries or re-routing, maker-checker on
mapping changes, real host error feeds, and alerts on new unmapped errors.
