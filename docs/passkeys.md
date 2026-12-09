# Passkeys (MFA phase 2)

Passkeys let users sign in with Touch ID, Face ID, Windows Hello, Android biometrics or a phone
nearby, with no password or code. They are an open standard (WebAuthn / FIDO2), built into all
modern browsers and phones: no vendor, no licence, no per-use cost.

## Decisions
| Topic | Decision |
| --- | --- |
| Role at sign-in | **Full sign-in**: a passkey counts as both factors (the device you have + biometric / PIN). Password + authenticator code stays as the fallback. |
| Who | **Everyone, optional**: merchant and staff logins. Can be made mandatory for staff later. |
| Sensitive actions | **Passkey or code**: every "Confirm it's you" prompt offers **Use passkey instead**. |
| Recovery | Lost device → Customer Support / Tech Ops (merchants) or Security Admin (staff) reset the authenticator, which also removes all the user's passkeys. See [sign-in-recovery-and-blocks.md](sign-in-recovery-and-blocks.md) for passkey limits (PD-06), counter signals (PD-25) and the one-time suggestion (PD-22). |

## Screens
- **Login** (both apps): **Sign in with a passkey** below the password form.
- **After sign-in**: one-time prompt "Sign in faster next time: add a passkey" (Add / Not now).
- **Account security**: Passkeys list (name, added, last used), **Add a passkey** (asks for an
  authenticator code first, then the device's fingerprint / face / PIN), **Remove** (code or passkey).
- **Confirm it's you** (approvals, suspensions, API keys, pricing, settlement…): **Use passkey instead**.
- Emails: "A passkey was added / removed". Audit: PASSKEY_ADDED, PASSKEY_REMOVED, PASSKEY_FAILED,
  PASSKEY_UNKNOWN, LOGIN_SUCCESS (passkey).

## How it works (for developers)
1. **Register** (signed in, after a fresh code): server returns a random challenge, the RP ID (the
   site's domain), the user handle and the user's existing credential IDs. The browser calls
   `navigator.credentials.create()` with `residentKey: required`, `userVerification: required`,
   algorithms ES256 (-7) and RS256 (-257), `attestation: none`. Server checks the client data
   (type, challenge, origin), the authenticator data (RP ID hash, user present + verified flags) and
   stores **only the public key**, the credential ID, the algorithm and the signature counter.
2. **Sign in**: server returns a challenge (no user needed: passkeys are discoverable). The browser
   calls `navigator.credentials.get()`. Server finds the credential by ID, checks client data,
   authenticator data and the **signature** with the stored public key, checks the counter, the
   user's and account's status, the app (merchant vs internal) and the MFA block, then starts the
   session.
3. **Step-up**: same as sign-in but the challenge is bound to the signed-in user and their
   credentials; on success it opens the same 5-minute step-up window as a code.

Rules the production server must enforce: single-use challenges that expire (5 minutes); exact
origin and RP ID; user verification required; signature check; counter must increase (except 0 for
synced passkeys); credential belongs to the user; account / user status and MFA block apply.

**Use a maintained library in production**: `@simplewebauthn/server` (Node), `py_webauthn`
(Python), `webauthn4j` (Java) or `Fido2NetLib` (.NET). The prototype's checks
(`src/app/core/mock-server/webauthn.ts`, run in the browser) are a reference, not production code.

## Prototype notes
- Passkeys work for real in the prototype (real browser prompts). They are bound to the site's
  domain: one made on the production site doesn't work on a Vercel preview link, and vice versa.
- Resetting the demo data doesn't delete a passkey saved on the tester's device; signing in with it
  shows "This passkey isn't registered with Mobi".
- Tests use a software authenticator (`passkeys.spec.ts`) and the browser check uses Chromium's
  virtual authenticator.
