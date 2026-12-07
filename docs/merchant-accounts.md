# Businesses per country, with a Regional ID

A merchant (GMID) can run **several businesses in one country**, e.g. Nusantara Home Retail and
Nusantara Kids in Malaysia. Each business is a **full application** with its own Risk review, MID,
production API keys, settlement bank account, products, pricing, webhooks and transactions.

## Hierarchy
```
GMID          GM-109001        Nusantara Home Retail (merchant: group / main company, contact, portal login)
└ Regional ID RID-MY-109001    all of the merchant's businesses in Malaysia
  ├ Business  Nusantara Home Retail   MID-000000003
  └ Business  Nusantara Kids          MID-000000006   (different company: Nusantara Kids Sdn Bhd)
└ Regional ID RID-ID-109001    Indonesia
  └ Business  Nusantara Home Retail   MID-000000005
```
- **Regional ID** `RID-<country>-<GMID number>`: one per merchant per country, from the first
  business there; never changes. Used to refer to, report on and filter a merchant's whole country.
- **Business name**: the name CS gives it, else its trading name. Unique per merchant per country.
- **MID**: one per business, issued at go-live. Production keys: one set per live business.
- **Company**: every business starts as the merchant's company. If CS changes the **registered
  company name** (or, in the merchant's home country, the **registration number**) in Business
  information, it becomes a **different company** — tagged "Different company · full KYB" for Risk,
  with its own documents and directors. Changing them back makes it the merchant's company again.
- **MCC**: the merchant's by default; an added business can have its own (set in its form).
- Sub-merchants belong to one business. Existing applications are each country's first business.

## Staff
- Merchant page → **Businesses**, grouped by country with the Regional ID and **+ Add business**:
  a side panel asks only for the business name, then opens the application.
- **Add country** (top of the section) is for new countries only.
- Application title: *Nusantara Kids · Malaysia*, with the Regional ID in the header.
- Risk review: **Other businesses of …** and shared-detail warnings (same settlement bank account in
  the country; same registration number at another merchant).

## Merchant Portal
- Switcher, grouped by country (Regional ID): *All businesses*, *All Malaysia businesses*, or one
  business. Dashboard, My Transactions, Pricing & settings, API keys & webhooks and Sub-merchants
  follow it. Pricing & settings shows each business's Regional ID.

## Endpoints (simulated)
- `POST /api/merchants/:id/applications` `{ country, accountName? }` (business name)
- `PUT /api/applications/:id` — `data.business.legalName` + `localRegistrationNumber` set the company
- `PUT /api/applications/:id/mcc` `{ code }`
- Portal reads accept `?account=<applicationId>` (one business) or `?region=<country>` (Regional ID);
  `GET /api/merchant-portal/accounts` returns businesses with `regionalId`.
