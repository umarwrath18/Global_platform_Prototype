# Merchant Portal access, API keys and portal sub-merchants

Four flow changes, built on the simulated backend. Nothing here connects to a real mail, SMS or
key service; every value shown as simulated is simulated.

## 1. Customer Support replaces Sales / Operations

- Every action Sales / Operations had is now Customer Support's (`cs`). There are no separate
  Sales / Ops logins. Old data that says `sales` is read as Customer Support.
- One Customer Support person can prepare, submit and (after Risk approval) take an application
  live. A maker-checker on go-live exists behind the `goLiveFourEyes` option (off) for later.
- Demo: `MOBI-CS` (Mei Ling Wong) for the full flow; `123` shows first-time authenticator setup.

## 2. Portal access

| Step | What happens |
| --- | --- |
| Risk approves the **first** country | The primary contact is invited as the business's owner login. Email with a one-time link. |
| Merchant opens the link | Sets their own password (password policy applies). Link works once, expires in 72 hours. |
| First sign-in | Authenticator setup is required (same flow as every login). |
| Before go-live | Portal shows a **Sandbox mode** banner; only sandbox keys exist. |
| Customer Support | Sees status on the merchant page (*Merchant Portal access*), resends the invitation, or **moves the login to a new contact** (reason + authenticator code; the old login is disabled and signed out). |

- One login per business (the owner) for now. The data marks the owner (`owner: true`) so roles can
  be added later without a migration.
- Mobi never creates, sees or sends a password.

## 3. API keys

- **Sandbox keys** are issued with the invitation; **production keys** per country at go-live (tied
  to the live MID). The onboarding stage that used to say "Production keys" is now **Ready to
  integrate** (the merchant integrates in sandbox).
- **Collect (reveal once):** Merchant Portal → API keys → *Collect keys* → fresh authenticator code →
  secret key and webhook signing secret are shown once, with copy buttons and an "I've stored them"
  confirmation. Only the last 4 characters are kept.
- **Roll:** new keys shown once; old keys stop immediately or after a 24-hour overlap.
- **Revoke:** immediate. Roll and revoke each send an email alert and are recorded on the key set.
- **Share securely (Customer Support fallback):** for a key set not yet collected. Customer Support
  (with an authenticator code) sends a one-time link by email and a 6-digit code by SMS to the
  primary contact. The link expires in 72 hours, allows 5 wrong codes, works once, and is logged as
  opened. Customer Support never sees the keys. There is no plain-email option.

## 4. Sub-merchants from the Merchant Portal

- Available once the merchant is live in at least one country (and the country rules allow
  parent-created sub-merchants; they do by default).
- **Trades under you:** business name, email (notifications and receipts, not a login), website,
  business description, country of jurisdiction (any country), operating country (one of the
  parent's live countries; sets the MID and currency) and payment methods (the parent's only).
- **Separate legal entity:** the same plus registered legal name, registration number and a
  certificate of incorporation (other documents optional; prototype keeps file name and size only).
- **Status for the merchant:** Submitted → Under review (when Risk opens it) → Approved → Live, or
  Rejected with the reason. A rejected registration can be fixed and resubmitted (same ID).
- **Risk** reviews each one from Approvals or the merchant page (approve, or reject with a reason).
  Customer Support takes approved sub-merchants live and can still create sub-merchants internally.
- A sub-merchant uses the parent's pricing until Customer Support or FinOps sets its own.

## Same site for both apps

The Global Platform deployment also serves the Merchant Portal at `/merchant` (see
`scripts/vercel-build.mjs` and the `vercel.json` rewrites), so both apps share the browser's demo
data and invitation / secure-share links open the portal on the same site:
`https://global-platform-prototype.vercel.app/merchant/`.

## Endpoints (simulated)

- Internal: `GET /api/merchants/:id/portal-access`, `POST …/portal-access/invite`,
  `POST …/portal-access/transfer` (code), `GET /api/merchants/:id/api-keys`,
  `POST …/api-keys/:keySetId/share` (code), `POST /api/sub-merchants/:id/review-start`.
- Auth (public): `GET /api/auth/invite?token=`, `POST /api/auth/invite/accept`.
- Merchant Portal: `GET /api/merchant-self/overview`, `GET /api/merchant-self/api-keys`,
  `POST …/api-keys/:id/collect|roll|revoke` (code), `GET|POST /api/merchant-self/sub-merchants`,
  `POST …/sub-merchants/:id/resubmit`.
- Secure share (public, SMS code): `GET /api/key-share?token=`, `POST /api/key-share/open`.

## 5. Webhooks (IPN callback URL)

- Not collected at onboarding (Risk doesn't need it; merchants build the endpoint during sandbox).
- Merchant Portal → **API keys & webhooks → Webhooks**: per country, once Risk has approved it and
  setup has started. Set or change the https URL (fresh authenticator code or passkey; email alert;
  recorded in the application history as *Merchant*), then **Send test notification**
  (simulated: no request is sent; hosts ending in `.invalid` fail).
- Customer Support sees the URL and the merchant's last test in the integration step and can still
  set it there. Go-live still requires a URL.
- Endpoints: `GET /api/merchant-self/webhooks`, `PUT /api/merchant-self/webhooks/:applicationId`
  (code), `POST /api/merchant-self/webhooks/:applicationId/test`.
