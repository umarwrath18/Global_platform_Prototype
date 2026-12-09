# Sign-in recovery, blocks and authenticator change (FR-08, FR-09, FR-10)

Status: **Prototype built, awaiting Product, Engineering and Security review.**
Scope: merchant authenticator recovery and reset (FR-08), authenticator device change (FR-09),
login block management (FR-10), and the related decisions PD-05, PD-06, PD-13, PD-17, PD-20,
PD-21, PD-22 and PD-25. Mobi staff follow the same rules.

> Everything here runs on the prototype's **simulated backend** (browser storage). Emails are
> shown as on-screen previews and are not sent. The security mailbox alerts are recorded, not sent.
> A real deployment needs a server-side store, a real email service and a real monitoring channel.

## 1. Decisions

| Topic | Decision |
| --- | --- |
| Mobi Support team | **Removed.** The `MOBI-SUPPORT` login is gone, and stored data is migrated (auth data version 12). Its completed reset requests become recovery requests. |
| Who recovers merchant users (PD-17) | **Customer Support** and **Tech Ops**. One person handles a request end to end, with no second approver. |
| Who recovers Mobi staff (PD-17) | **Security Admin**, also one person end to end. Security Admin can see merchant users and alerts but can't act on them. |
| Own account | Nobody can unblock or reset their own sign-in. |
| Device details on transactions | **Risk only** (Mobi Support had them before). |
| Identity check | The handler verifies the user through their **registered email** and records the result as **VERIFIED** or **NOT_VERIFIED**. A ticket/reference and a reason are mandatory. NOT_VERIFIED is recorded as a rejected request, and nothing changes. |
| Block scope | **Everyone**, staff included. |
| Device-change failures | **Separate** from the sign-in block. They pause the change for 15 minutes but never block sign-in. |

## 2. Rules

### Sign-in blocks (FR-10, PD-05)

- **3rd consecutive incorrect authenticator code** (sign-in, or a "Confirm it's you" check) → **BLOCKED** (`TOTP_FAILURE`). A correct code resets the count.
- **5 wrong passwords within 15 minutes** → locked for **15 minutes**. A correct sign-in clears it.
- **A wrong password after a temporary lock** (and no successful sign-in since) → **BLOCKED** (`PASSWORD_FAILURE`).
- Unknown login IDs get exactly the same lock and block responses, so the screens don't reveal which IDs exist.
- On a block: every session ends, the user is emailed and Security gets an alert. Password, authenticator and account status don't change.
- A blocked user stays blocked even with the right password. Messages:
  - **Blocked after codes:** "Your account has been blocked due to multiple unsuccessful authenticator verification attempts. Please contact MOBI Support for assistance."
  - **Blocked after passwords:** "Your account has been blocked due to multiple unsuccessful sign-in attempts. Please contact MOBI Support for assistance."
  - **Suspended (BLK-ERR-02):** "Your account is currently suspended. Please contact MOBI Support for assistance."
  - **Unexpected error (BLK-ERR-03):** "We couldn't process your login request at this time. Please try again later."

### Unblock (FR-10)

- Done from **User security → Unblock**: confirm it's you, record the email verification (VERIFIED / NOT_VERIFIED), ticket and reason.
- VERIFIED: the status changes from BLOCKED to ACTIVE and both counters reset. The password, authenticator and MFA settings stay the same. **No session is created**; the user signs in themselves. An unblock email is sent.
- **Suspended or disabled accounts can't be unblocked** (409). Reactivation is a separate account decision.
- Login states shown: **Pending activation**, **Active**, **Blocked**, **Suspended**.

### Authenticator reset (FR-08)

- Done from **User security → Reset authenticator**, with the same verification fields.
- Each request gets a **Recovery Request ID** (`REC-0001`…), whether it is completed or rejected.
- VERIFIED: the authenticator secret is revoked, MFA becomes *not set up*, passkeys are removed and all sessions end. The user sets up a new authenticator at next sign-in (FR-05) and has no access until then. The password and account status don't change. An email is sent.
- A code block (`TOTP_FAILURE`) ends with the reset, because the user had no working codes anyway. A **password block stays** and needs its own unblock.

### Authenticator change (FR-09)

- **Account security → Change authenticator.** Step 1: a code from the **current** authenticator (3 tries). Step 2: a new QR code and key, valid for **5 minutes**, then a code from the **new** authenticator (3 tries).
- The 3rd incorrect code at either step ends the change and pauses it for **15 minutes**. The current authenticator keeps working the whole time.
- Expiry after 5 minutes: nothing changes and no email is sent; the user can start again.
- On success: the new authenticator replaces the old one, **every session ends, including the current one**, and the user signs in again. The sign-in screen says "Authenticator changed".
- Emails go out on success, on each incorrect code and when the change is paused (not on expiry).

### Notifications (FR-09.17, FR-10.18, PD-13)

- Every security email's delivery outcome is recorded (sent / failed, with the failure reason). Failures are not retried automatically and never reverse the action.
- Users see their security emails under **Account security → Security notifications**. Undelivered ones are marked.
- The recovery request shows whether the user was emailed; on failure the handler is told to contact the user another way.
- To demo a failed email, use a login whose seed sets `demo: 'otp-delivery-failure'`.

### Passkeys (PD-06, PD-22, PD-25)

- **5 failed passkey checks within 15 minutes** turn passkeys off for 15 minutes. Password plus authenticator code still work. Security gets an alert.
- A **signature counter that goes backwards** is recorded as a risk signal (audit event and alert). The sign-in is not refused.
- The "add a passkey" suggestion appears once. After **Not now** (or **Add a passkey**) the server remembers and it never appears on its own again.

### Alerts and audit (PD-20, PD-21)

- **Security alerts:** blocked after codes, blocked after passwords, **10 failed sign-in attempts on one login ID within 30 minutes** (at most one alert per 30 minutes; unknown IDs go to Security Admin only), repeated passkey failures, and passkey counter regressions.
- **Audit log:** kept for **12 months**, filterable by category: Recovery & unblock, Blocks & locks, Authenticator change, Sign-in & codes, Passkeys, Emails. Codes, secrets and passwords are never recorded. The prototype also caps the browser log at 5,000 entries for storage reasons; a real backend keeps every record.
- **Visibility:** Customer Support and Tech Ops see merchant users and their events; Security Admin sees everything.

## 3. QA checklist

| # | Steps | Expected |
| --- | --- | --- |
| R-01 | `NUSANTARA-MERCHANT` (Merchant Portal): enter 3 wrong codes | "Account blocked" screen with the FR-10.5 text; block email preview |
| R-02 | Sign in again with the right password | Same blocked message on the sign-in screen |
| R-03 | `MOBI-CS` → **User security** | Merchant users only, blocked first, tab badge shows 1 |
| R-04 | **Unblock** → confirm with your code → Verified, ticket, reason → **Unblock sign-in** | Toast "REC-0001 … unblocked … We emailed …"; Recovery requests lists it |
| R-05 | The merchant signs in again | Reaches the code step and signs in normally |
| R-06 | `MOBI-TECHOPS` → **Reset authenticator** for `LUMI-MERCHANT` → **Not verified** | "REC-… recorded as not verified. Nothing changed" |
| R-07 | Repeat with **Verified** | Reset done; `LUMI-MERCHANT` is asked to set up a new authenticator at sign-in |
| R-08 | Merchant → **Account security → Change authenticator** → 3 wrong codes | "Authenticator change paused … try again in 15 minutes"; button disabled; 3 emails |
| R-09 | `MOBI-RISK` → change authenticator correctly | 5-minute timer on step 2; after verifying, signed out with "Authenticator changed" |
| R-10 | Leave step 2 for 5 minutes | "wasn't verified within 5 minutes, so nothing changed"; no email |
| R-11 | `TANJUNG-ADMIN` (staff): 3 wrong codes; `MOBI-SECURITY` → Mobi staff → Unblock | Done by Security Admin; CS and Tech Ops see no staff |
| R-12 | Wrong password ×5 | Locked for 15 minutes (the button stays disabled) |
| R-13 | `SERIMUTIARA-ADMIN` | BLK-ERR-02 suspended message |
| R-14 | **Security alerts** and **Audit log** (Recovery & unblock filter) as `MOBI-SECURITY` | Alerts with plain summaries; recovery events with actor, reason, REC ID |
| R-15 | Dashboard passkey suggestion → **Not now**, sign out and in | Suggestion doesn't come back |

## 4. Open questions

1. **Lock memory:** a wrong password after a temporary lock blocks the account until a successful sign-in clears it, even days later. Should this expire (for example after 24 hours)?
2. **Email verification process:** the prototype records the outcome only. The actual verification email (template, link or code, expiry) needs defining with Security.
3. **Password block and reset:** a reset keeps a password block. Confirm this is the wanted behaviour, or make the reset also clear it.
4. **"Contact MOBI Support"** now means Customer Support for merchants. Confirm the contact channel (email, phone, portal form) shown on the blocked screens.
