# Testing guide: demo logins and team walkthrough

This guide is for anyone testing the prototype. Each demo login belongs to **one fixed team**, the
same way real staff will. To see another team's view, sign in with that team's login. Only
`MOBI-ADMIN` has the **View as** switcher, so it can look at every team's screens from one login.

## Before you start

- **Password:** every demo login uses **`Mobi@123`**.
- **MFA codes:** after the password you need a 6-digit code. Use the **Demo authenticator** card on
  the screen (dashed pink, labelled *Prototype*). It shows the live code the screen is waiting for.
  You can also scan the QR code with any authenticator app. Each code works once, so after using one,
  wait for the next.
- **First sign-in for `123`, `TANJUNG-MERCHANT` and `LUMI-ADMIN`:** you set up MFA first (scan or
  type the key, then enter a code). Other logins already have MFA on.
- **Two people at once:** some steps need two people, such as submitter and approver. Use two tabs in
  the same browser window: each tab keeps its own sign-in and both share the demo data. (A private
  window or another browser has its own separate data.)
- **Demo data:** it lives in your browser and resets when a new build changes the data. Run
  `mobiDemo.reset()` in the browser console to start again.

## Internal app (Global Platform)

| Login            | Team                       | Use it to                                                               |
| ---------------- | -------------------------- | ----------------------------------------------------------------------- |
| `123`            | Customer Support (Sarah Lim) | Shows first-time authenticator (MFA) setup; same permissions as `MOBI-CS` |
| `MOBI-RISK`      | Risk                       | Approve, return or reject applications, change requests and sub-merchants |
| `MOBI-CS`        | Customer Support (Mei Ling Wong) | Register merchants, submit applications, setup and go-live, pricing changes, sub-merchants, portal access; **User security**: unblock and reset merchant users |
| `TANJUNG-ADMIN`  | FinOps                     | Approve or reject pricing changes in **Approvals**                        |
| `MOBI-SECURITY`  | Security Admin (Tech)      | **User security**: unblock and reset **Mobi staff**; see all security alerts and the audit log |
| `MOBI-TECHOPS`   | Tech Ops                   | **Partners** and **Routing**: add and set up partners, set credentials and cost pricing (FinOps approves), switch partners and methods on / off, set routes and overrides; **Error codes**: view Mobi errors and host mappings, import mappings |
| `MOBI-ADMIN`     | Prototype admin            | Switch teams with **View as** to review any screen                      |
| `TANJUNG-VIEWER` | Viewer (Customer Support)  | Check read-only access                                                 |

`123` has access to **Malaysia, Indonesia and Vietnam**. The sidebar shows the login's team as a
fixed **Team** label; only `MOBI-ADMIN` gets the **View as** dropdown.

Security Admin has no merchant permissions and sees User security, Partners and Routing. The system
refuses any merchant change it tries. Tech Ops also has **User security** for merchant users. The Mobi
Support login was removed: Customer Support and Tech Ops handle merchant sign-in recovery.

## Merchant Portal

| Login                | Merchant                                         |
| -------------------- | ------------------------------------------------ |
| `NUSANTARA-MERCHANT` | Nusantara Home Retail, live in Malaysia and Indonesia (best for testing) |
| `TANJUNG-MERCHANT`   | Tanjung Global Trading (MFA setup on first sign-in) |
| `LUMI-MERCHANT`      | Lumi Home Living, no live countries yet (sandbox only) |

New merchants don't get a demo login: their primary contact is **invited** when Risk approves the
first country. The invitation appears in the **Email preview** with a **Set your password** link
(opens the Merchant Portal at `/merchant/accept-invite`). The link works once and expires in 72
hours. The authenticator is set up at the first sign-in. Mobi never creates or sends a password.

Screens: **Dashboard**, **My Transactions** (PayIn | Payout, with Fee and Net amount, and details in a
side sheet), **Pricing & settings**, **Sub-merchants** and **API keys**. Until the first country is
live, a **Sandbox mode** banner shows and only sandbox keys exist. Pricing & settings is read
only: it shows the pricing in effect, any approved change that starts later, the settlement cycle,
the IPN callback URL, limits and the MID for each live country. Transactions and balances are sample
data.

## Walkthrough: from registration to a pricing change

1. **Customer Support registers the merchant.** Sign in as `MOBI-CS`. Go to **Merchants**, create a merchant, then
   start a country application (Malaysia, Indonesia or Vietnam). Fill in the registration form and
   **Submit** it for Risk review.
2. **Risk reviews it.** Sign in as `MOBI-RISK`. Open the application from **Approvals** or
   **Applications** and approve it (or return it with a reason to test the round trip back to Customer Support). The first approval
   invites the merchant's primary contact to the Merchant Portal (see the Email preview).
3. **Customer Support completes readiness.** Still as `MOBI-CS`, open the application. In the readiness panel:
   - turn on products and set their pricing (onboarding pricing applies when saved, no approval);
   - set a settlement cycle for each PayIn product;
   - the **IPN callback URL**: the merchant sets it in the Merchant Portal (API keys & webhooks →
     Webhooks), or Customer Support enters it in the integration step;
   - choose **Confirm onboarding** (the merchant integrates with sandbox keys);
   - finish the go-live checks and choose **Go live**. Production keys are issued for that country.
     (The same Customer Support person can do every step for now; maker-checker comes later.)
4. **Customer Support requests a pricing change.** Sign in as `MOBI-CS`. Open **Merchant Pricing**, pick the
   merchant and submit a new rate with a start date. It goes to FinOps as *Pending approval*.
5. **FinOps approves it.** Sign in as `TANJUNG-ADMIN`. Open **Approvals** (Waiting for FinOps), click the change
   and approve or reject it. You'll be asked for a current authenticator code. The person who
   submitted a change can never approve it.
6. **The merchant sees it.** Sign in to the Merchant Portal as the merchant's portal user (for the
   seeded merchant, `NUSANTARA-MERCHANT`) and open **Pricing & settings**. A future-dated change
   shows as an upcoming change until its start date.

Shortcut: the seeded Nusantara Home Retail (Malaysia) is already live, so you can start at step 4.

## Other things to try

- **Suspend a merchant for fraud:** as `MOBI-RISK`, open Merchants → Tanjung Global Trading →
  **Suspend**. Keep *Suspected fraud* and *Whole merchant*, enter a case reference and a reason, choose
  **Suspend merchant** and enter your authenticator code. The banner shows the controls and the
  second review due in 24 hours.
- **Second review and reactivation:** sign in as `MOBI-ADMIN` with **View as** Risk (a second Risk
  person), open **Approvals** → *Suspension review*, then confirm or lift it. To reactivate, one Risk
  person chooses **Reactivate** on the banner and the other approves it. Then, as `TANJUNG-ADMIN`
  (FinOps), open **Approvals** → *Settlement release* and release the held settlement.
- **Suspend one sub-merchant:** open a merchant's sub-merchant → **Details** → **Suspend**. The same
  sheet opens with that sub-merchant selected.
- **Transactions:** as `TANJUNG-ADMIN` (FinOps) open **Transactions**. Switch PayIn / Payout, pick a
  payment type (e.g. E-Wallets adds *Wallet account*), filter by country, provider or status, and click a
  row: the side sheet shows the payment path and the details. Try the same row as `MOBI-RISK`: no fees,
  but IP address and Device. Search a transaction ID while on the wrong tab to see "Show in …".
- **Investigation flag and notes:** in a transaction's sheet choose **Flag for investigation** (reason,
  optional ticket), then **Add note**. The flag shows in the list and under More filters → Flags.
  **Clear flag** asks for a resolution note. `TANJUNG-VIEWER` can look but not add notes or flags.
- **Same records in both apps:** open a Nusantara Home Retail transaction in the Global Platform, then
  find it by ID in the Merchant Portal as `NUSANTARA-MERCHANT`: same amount, fee and status, without the
  provider details.

- **Deactivate a payment method:** as `MOBI-CS`, open Merchant Pricing → a live merchant → **View** on an
  active rule → **Deactivate**. Choose the whole MID or one sub-merchant, Immediately or On a date,
  add a reason, then enter your authenticator code. Sign in as `TANJUNG-ADMIN` to see the FinOps alert
  under Notifications. In Merchant Pricing → **Sub-merchants** you can deactivate or reactivate one sub-merchant's method.
- **Settlement or USD fee change:** saving a settlement cycle, or submitting a Fixed Fee in USD, asks for
  your authenticator code once; for the next 5 minutes it isn't asked again.
- **Unusual-change alert:** as `MOBI-CS`, submit a pricing change that drops a rate by 30% or more (e.g.
  FPX 1% → 0.6%), or sets it to 0. FinOps gets a warning; the change is still submitted.
- **E-wallets and payouts:** Product & Payment Config shows the e-wallets grouped, and Bank Transfer plus
  one e-wallet payout already on for the live demo merchants.

- **IPN after go-live:** as `MOBI-CS` or `MOBI-CS`, open a live application and change the IPN callback
  URL in the Go-live panel. It saves directly, no Risk approval, and appears in the application
  history. As `MOBI-RISK` the field is read only.
- **Open uploaded documents:** as `MOBI-CS` (Customer Support), open an approved application (e.g.
  APP-2026-0009) → **Request a change** → **Documents**, replace a file with a real PDF, JPG or PNG
  and send it. Then, in another tab of the same window, sign in as `MOBI-RISK`: the change request
  shows the **Current** and **Proposed** files side by side; click either to open it. Seeded files
  open a *Sample document* page. Views and downloads appear in the application's Activity.
- **Profile or bank change after Risk approval:** as `MOBI-CS`, request a change on an approved merchant;
  approve it as `MOBI-RISK` from **Approvals**.
- **Sign-in blocked, recovery and authenticator change:** see the QA checklist in
  [sign-in-recovery-and-blocks.md](sign-in-recovery-and-blocks.md). In short: 3 wrong codes block a
  login; `MOBI-CS` or `MOBI-TECHOPS` unblock or reset merchant users, `MOBI-SECURITY` does staff. Each
  request records the email verification and gets a REC-… ID. Users change their own authenticator in
  **Account security**.
- **Login scenarios:** `TANJUNG-RAVI` (user disabled), `SERIMUTIARA-ADMIN` (account suspended),
  `NUSAPANGAN-ADMIN` (account inactive), `TANJUNG-KEVIN` (service unavailable), `LUMI-ADMIN`
  (no active countries).

## Portal access, API keys and sub-merchants

- **Resend or move the login:** as `MOBI-CS`, open a merchant → **Merchant Portal access**. Resend an
  expired invitation, or **Move login to a new contact** (needs a reason and an authenticator code;
  the old login is disabled and signed out).
- **Collect API keys:** in the Merchant Portal open **API keys** → **Collect keys**, enter a code
  from the authenticator, copy the secret key and webhook signing secret (shown once). Afterwards
  only the last 4 characters show. **Roll** (old keys stop now or after 24 hours) and **Revoke**
  also need a fresh code and send an email alert.
- **Share securely (fallback):** as `MOBI-CS`, on the merchant page under API keys choose **Share
  securely** for keys not yet collected. The Email preview shows a one-time link and an **SMS
  preview** shows the code. Open the link, enter the SMS code, and the keys are shown once. Staff
  never see the keys.
- **Sub-merchants from the portal:** as `TANJUNG-MERCHANT`, open **Sub-merchants** → **Register
  sub-merchant**. Choose *Trades under you* or *Separate legal entity* (adds registration details and
  a certificate of incorporation). Operating country is one of your live countries; payment methods
  are your own. Then as `MOBI-RISK`, open Tanjung Global Trading → sub-merchant **Details** (the
  merchant now sees *Under review*) and approve or reject with a reason. After a rejection the
  merchant can **Fix and resubmit**. Customer Support can still add sub-merchants on the merchant page.

## Check the merchant invitation (new merchant to Merchant Portal)

The invitation link is **not** for creating a merchant: Customer Support creates the merchant; the
link lets the merchant's primary contact set up their own portal login.

1. As `MOBI-CS`: **Merchants → Add new merchant**. Use any email you like for the primary contact
   (e.g. `ana@acme.test`); it becomes the portal login ID. Add a country application, fill it in
   (or pre-fill it) and **Submit**.
2. As `MOBI-RISK` (another tab of the same browser): approve the application. The **Email preview**
   pops up in this tab: *You're invited to the Mobi Merchant Portal*.
3. Click **Set your password**. The Merchant Portal opens at `/merchant/accept-invite`. Set a
   password, then sign in with the email and that password and set up the authenticator.
4. The portal shows **Sandbox mode** and sandbox **API keys**. As `MOBI-CS`, the merchant page shows
   *Merchant Portal access: Active*.

Missed the preview? As `MOBI-CS`, open the merchant → **Merchant Portal access → Resend
invitation**; the new preview shows in that tab (the old link stops working). Use the shared site
(`…vercel.app/login` and `…vercel.app/merchant/`) in one browser so both apps see the same data.

## Passkeys (sign in with Touch ID, Face ID, Windows Hello or a phone)

1. Sign in as usual (e.g. `MOBI-CS`). Choose **Add a passkey** on the prompt, or go to **Account
   security → Add a passkey**. Enter a code from the Demo authenticator, then confirm with your
   device (fingerprint, face, PIN or phone).
2. Sign out, then choose **Sign in with a passkey** on the login page: no password or code.
3. Any **Confirm it's you** step (e.g. suspend a merchant) now offers **Use passkey instead**.
4. Remove it from **Account security** (asks for a code or passkey).

Works on a real device and browser on the shared site. A passkey made on a preview link only works
on that link.

## Webhooks (IPN callback URL)

The callback URL isn't on the onboarding form any more. After Risk approval and once setup has
started, the merchant sets it per country in the Merchant Portal: **API keys & webhooks →
Webhooks → Set callback URL / Change** (https only, needs an authenticator code or passkey, and
emails an alert), then **Send test notification** (simulated; hosts ending in `.invalid` fail).
Customer Support sees the URL and the merchant's last test in the application's integration step,
can still enter it there, and go-live still requires it. Try it as `NUSANTARA-MERCHANT`.

**Per payment method.** The URL above is the default for every method. Under *Per payment method*,
**Use a different URL** gives one enabled method its own URL (same code step-up and email for the
merchant); **Test** sends a simulated notification to that URL, and **Use default** removes it.
Customer Support can do the same in the application's IPN box (e.g. `APP-2026-0007` as
`MOBI-CS`). Notifications for a method go to its own URL, otherwise to the default. Go-live needs
only the default.

## Several businesses in one country (Regional ID)

- **Staff:** as `MOBI-CS`, open **Merchants → Nusantara Home Retail**. *Businesses* groups them by
  country with the Regional ID (e.g. `RID-MY-109001`). Choose **+ Add business** next to Malaysia,
  type the business name and **Start application**. In Business information, change the
  **Registered company name** to see it tagged *Different company · full KYB*.
- **Risk:** the review shows the merchant's other businesses and any shared bank account or
  registration number.
- **Merchant Portal:** as `NUSANTARA-MERCHANT`, the switcher offers *All businesses*, *All Malaysia
  businesses* or one business.

## Pre-fill an application from a document

As `MOBI-CS`, open a draft application (e.g. **APP-2026-0015**, Malaysia). In *Fill in manually, or
pre-fill from a document*, choose **Download a filled sample**, then **Upload Mobi form** with that
file. Review the values, choose **Fill N fields**, and check the *From document* tags. Edit one value
to see *Changed after pre-fill*, then open **Preview** to see what Risk will see. In Malaysia,
**Upload SSM profile** shows the (simulated) SSM reading.

## Onboarding rules added in Batch 1
- **Duplicate contacts:** as `MOBI-CS` → **New merchant**. Using an existing contact email (for example `farah.ismail@tanjungtrading.example`) or phone shows "Is this the same business?". It never blocks: enter a reason (5+ characters) to continue. Risk sees the shared contact, and your reason, in the application's duplicate warnings. The same registration number in the same country is still a hard block.
- **Business names:** 3 to 100 characters, unique per merchant and country ignoring case, spaces, punctuation and accents ("Café Shop" = "cafe shop"). A merchant can have at most 20 businesses.
- **Malaysia time:** "today" for the incorporation date is the Malaysian date, wherever the user is.
- **Direct connection:** an account that has sub-merchants can't be switched to Direct Merchant.
- **Portal invitation:** can't be sent or resent while the merchant is suspended or terminated.

## Error codes (error taxonomy)
- Sign in as `MOBI-TECHOPS` → **Error codes**. **Mobi errors** and **Host mappings** are read-only tables: rows don't open a side sheet, and there are no Add or Edit buttons.
- **Mobi errors** columns: Code, Message, Description, Classification, Retriable (Yes or No only), Status, Last updated.
- **Host mappings → Import** (Tech Ops only; other teams don't see the button): **Use the sample rows** → **Check rows** → add a reason → **Import**.
- There is no Unmapped tab. `/error-codes?tab=unmapped` opens Mobi errors.
- **Transactions** → filter Failed → open one: the **Error** section shows the host code and message, the Mobi error, classification, retriable and outcome certainty, or Unclassified when no mapping matched.
- `MOBI-SECURITY` has no access.

## What isn't real

No emails or SMS are sent: OTP codes, invitations and secure links appear in an on-screen **Email preview**, and Tech alert emails are
recorded as simulated. There is no transaction service: transactions are sample data generated
from each live merchant's setup and pricing. Uploaded files are kept only in the browser they were
uploaded from (IndexedDB); seeded documents have no file. The exchange rates used for pricing limits are fixed
sample rates. API keys are generated in the browser and don't work with any real API; only their last
4 characters are stored. Sub-merchant documents record only the file name and size. SSM profile reading is simulated; the
Mobi application form PDF is read for real.

## Onboarding rules added in Batch 2

- **CS step back (D2):** on an application in keys generated, integration or go-live verification, CS can use *Step back* with a reason (5+ characters). Status returns to Product & Payment Config, integration and go-live checks reopen, sandbox keys are kept.
- **Sandbox callback URL (D5):** sandbox and production URLs are separate. Sandbox must be https and needs no authenticator code; production still does. The Merchant Portal Webhooks panel has a sandbox block with its own test.
- **Suspended business (B5):** the business stays visible but read-only. Callback URL changes, webhook tests and key roll/revoke are refused with a message pointing to support@mobi.xyz. The portal shows a banner per business on hold; staff see "X of Y businesses suspended" on the merchant list and detail. Fraud/compliance holds use the neutral review wording.
- **Company change warning (D8):** when a business switches between the merchant's company and a different company, existing directors, bank details and documents are kept and a warning is shown on the Registered company name field. Nothing is auto-cleared.
- **Rename (after approval):** CS requests a *Business name* change (3-100 characters, unique per merchant and country ignoring case, spaces and accents). Risk approves it in Approvals.

## Onboarding rules added in Batch 3

- **Version check:** Risk decisions and go-live actions send the version the screen loaded. If the application changed since, the server answers 409 `STALE_VERSION` and the screen asks the user to reload.
- **Risk claim:** Risk can *Claim it* on a pending review; another Risk user is blocked from deciding until it is released, taken over, or 30 minutes pass. Decisions clear the claim. There is no supervisor role yet, so any Risk user can take over (it is logged).
- **Callback URL on a live business:** when CS sets a new production URL, the current URL stays live and the merchant sees the proposal in Portal → Webhooks. They send a test, then confirm with an authenticator code (or decline). Confirm is refused until a test passes. CS sees a note on the Go-live panel while it is waiting.
- **First live transaction:** go-live puts the business in "Live · awaiting first transaction". CS confirms it from the Go-live panel once the first real payment is seen. Businesses live before this change have no such state.
- **Environments:** see `docs/environments.md`.

## QA re-walk fixes (FC_004, FC_034, FC_082, FC_072)

- **FC_004:** a Direct Merchant connection doesn't use sub-merchants. The Merchant Portal hides the Sub-merchants section when every business is Direct, and the server refuses sub-merchant creation (CS or portal) under a Direct account (409). The demo's Nusantara Home Retail account is now a marketplace so its sub-merchants still make sense.
- **FC_034:** director NRIC / passport numbers are masked (last 4) on the application summary and Preview, like bank accounts. The edit form still shows the full value to the person typing it.
- **FC_082:** the Website hint now reads "Optional. Risk may ask for it for online businesses." It never blocks submission.
- **FC_072:** a draft save or submit is refused (409 `STALE_VERSION`) if a different person changed the application since this screen loaded. Your own other actions (uploads, MCC, pre-fill) don't trigger it.
