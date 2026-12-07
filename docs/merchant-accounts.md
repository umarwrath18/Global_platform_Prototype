# Several merchant accounts per country

A merchant (global merchant, GMID) can have **more than one account in the same country**, e.g. two
Malaysia accounts for two brands, channels or companies in the group. Each account is a **full
application** with its own Risk review, MID, production API keys, settlement bank account, products
and pricing, webhooks and transactions.

## Model
| Level | What it holds |
| --- | --- |
| Global merchant (GMID) | The group / main company (legal name, registration number), primary contact, default MCC, portal login |
| Merchant account (= country application) | Account name; company (**same as the profile** or **a different company** with its own legal name, registration number, documents and directors); MCC (defaults to the merchant's, can differ); bank, products, pricing; one MID |

- The first account in a country may stay unnamed (shown as "Main account"). Every further account
  needs a name, unique for the merchant in that country.
- Existing data: every current application is that country's main account. Nothing changes for it.
- MIDs: one per account. (Sub-merchants keep one per sub-merchant per region.)
- Production API keys: one set per live account (sandbox keys stay one set per merchant).
- Sub-merchants belong to one account (CS chooses it when there are several; the merchant chooses
  the operating account in the portal). Older sub-merchants belong to the country's main account.

## Staff screens
- **Merchant page → Accounts**, grouped by country, with **Add country or account** and per-country
  **+ Add account**. Each row shows the account name, company (and MCC when it differs), status, MID.
- **Add country or account**: choose the country; name the account; choose *Same company* or
  *A different company* (registered name and number). The normal application form follows; for a
  different company nothing is carried over from the group's company.
- **Application page** title: *Malaysia · Nusantara Kids*; an added account's MCC is set in the form.
- **Risk review**: *Other accounts of …* (the merchant's other accounts with company, status and MID)
  and **shared-detail warnings** (same settlement bank account in the country, or the same company
  registration number at another merchant).
- Applications list, Merchant Pricing and pricing approvals show the account name.

## Merchant Portal
- **Account switcher** at the top: *All accounts (n)* or one account (country · name · MID).
  Remembered per user in the browser.
- Dashboard, My Transactions, Pricing & settings, API keys & webhooks and Sub-merchants show the
  chosen account (or all).

## Demo
Nusantara Home Retail (GM-109001) has two live Malaysia accounts: *Main account* and *Nusantara Kids*
(a different company, Nusantara Kids Sdn Bhd, MCC 8299). Staff: `MOBI-CS` → Merchants → Nusantara.
Portal: `NUSANTARA-MERCHANT` → account switcher.

## Endpoints (simulated)
- `POST /api/merchants/:id/applications` `{ country, accountName?, company?: 'same' | 'different', legalName?, registrationNumber? }`
- `PUT /api/applications/:id/mcc` `{ code }` (added accounts, draft or returned)
- `GET /api/applications/:id` → `accountContext { siblings, duplicates }`
- `GET /api/merchant-portal/accounts`; every portal read accepts `?account=<applicationId>`.
