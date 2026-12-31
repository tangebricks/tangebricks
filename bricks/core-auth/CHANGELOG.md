# Changelog

## 3.0.0 — two-factor sign-in, Microsoft and Apple sign-in, no stored provider tokens (stories 14.8, 14.9 and 14.21)

### Breaking

- **The tokens GitHub and Google hand out are no longer stored.** A sign-in does not need them, and nothing in tangebricks
  reads them. Migration 0004 also clears the ones stored so far; links and sessions stay, so nobody has to sign in again.
  `/auth/get-access-token`, `/auth/refresh-token` and `/auth/account-info` now answer 404.
  - **Your app does not call GitHub's or Google's API for its users:** nothing to change. A token GitHub gave out earlier stays valid
    at GitHub; to end those too, use "Revoke all user tokens" in the settings of your OAuth app there. Copies also stay in
    older database backups. The migration runs before the new code is live, so a sign-in in between can still store one until
    that user's next sign-in: run the `UPDATE` in the README's "Calling a provider's API" once after the deploy.
  - **It does:** pass `providerTokens` to `createAuthRoutes` in `src/index.ts`, naming the provider and the scopes, and
    read a token on the server with `providerAccessToken`. Each is stored encrypted. The old ones are cleared all the same, so each user
    signs in with that provider once more before you have one again. See "Calling a provider's API" in the README.
- **Scopes sent by a client are ignored** (`scopes` on `/auth/sign-in/social` and `/auth/link-social`), and so is every
  `additionalParams` entry but `prompt`, `hd`, `hl`, `login` and `allow_signup`. Name the scopes in `providerTokens`.

- For a signed-in person `c.get("user")` always says whether the address is proven (`emailVerified`: true or false).
  multi-workspace shows and accepts an invite sent to an email address only when it is true (story 14.49).
  - What to tell people: somebody who signed up with a password and was invited by email uses the link of "forgotten password"
    first and chooses a new password. An emailed code proves the address too, but the first one removes the password and ends
    the other sessions. Whoever signs in by email already has nothing to do.
  - **Your app sends no emails:** nobody can prove an address with a code or link, so make invites without an email address
    and give the link to the person yourself. Those work as before.

### Added

- A page can name the user it shows in the header `x-expected-user`. When another tab signed in somebody else meanwhile,
  the request is refused with 409 `OTHER_USER` and nothing is changed. Without the header nothing is different (story 15.12).
- The manifest says what each route takes and what it answers (`httpRoutes`, with the new `answers`), so the app's [typed
  client](../../docs/typed-client.md) covers them. No route behaves differently. The package exports the
  schemas of the bodies (story 15.12).
- Sign-in with Microsoft and with Apple, each on once its secrets are set: `MICROSOFT_CLIENT_ID` and
  `MICROSOFT_CLIENT_SECRET` (`MICROSOFT_TENANT_ID` limits who may sign in), or `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`,
  `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY`. The README has every step in both portals. Not run against the real Microsoft or
  Apple yet: only against made-up answers and keys. Users with a personal Microsoft account may be refused.
- For these two the ID token's signature, issuer, audience, age and nonce are checked, and an email the provider does not
  vouch for never starts or joins an account. A refusal does not say whether the address has one.
- Apple's client secret is signed for each use from the `.p8` key, so none expires. The name Apple sends goes on in a
  short-lived cookie, not in an address that request logs keep.
- `MICROSOFT_TENANT_ID` is `organizations` when left out: Microsoft's documentation does not settle whether the verified-email
  claim comes with `common`. No token of these two providers is stored.
- A callback for a provider that is not set up answers 404.
- A user is told by email when a sign-in provider is added to their account. With two-factor on, a provider is added only
  from a signed-in session (`link_while_signed_in` otherwise). The last way in can be unlinked only when emailed codes will work instead.
- A confirmed email change unlinks every sign-in provider (passwords and passkeys stay), so an account of the old address,
  a former employer's for one, no longer signs in. The user can link providers again. A link or sign-in under way during the change
  does not outlive it. `email-change/confirm` also answers `providersUnlinked`.
- Return addresses are checked more strictly: one whose path starts with `//` answers 400.
- Users can turn on two-factor sign-in with an authenticator app: `GET /auth/two-factor`, `POST /auth/two-factor/setup`,
  `/enable`, `/disable` and `/recovery-codes`. Emailed codes, links, passwords and every sign-in provider then answer 403
  `TWO_FACTOR_REQUIRED` with a challenge (a redirecting sign-in carries it in the URL fragment), and `POST
  /auth/two-factor/verify` finishes the sign-in with an app code or a single-use recovery code. A passkey still signs in
  on its own: user verification makes it two factors.
- The step-up list (`STEP_UP_CHECKS`) has `secondFactorRecent`: with two-factor on, passkey changes, the email change and
  account deletion need the second factor from the last 10 minutes. Turning it off and new recovery codes also need a code.
- With two-factor on, `POST /auth/email-change/confirm` and `POST /auth/account/delete` need `twoFactorCode` in the body, an
  app code or a recovery code, as adding a passkey does: 403 `TWO_FACTOR_CODE_REQUIRED` without it, 400
  `INVALID_TWO_FACTOR_CODE` for a wrong or used one. Nothing changes for users without two-factor (story 14.19).
- Migration `0003_two_factor.sql`: the global `two_factor` table, a nullable `session.secondFactorAt`, and a trigger that
  refuses a session without it for a user with two-factor on. It only adds; nothing changes for users without it.
- Sets the sdk's `secondFactor` request variable, which multi-workspace 2.2.0 reads for a workspace's two-factor rule.

- `createAuthRoutes` takes `connectedApps` (capability `connected-apps`, story 14.10): signing out other sessions, or one of
  them, then also ends the apps connected in those sessions, and so do Better Auth's own three revoke endpoints. mcp-oauth
  provides it; nothing changes without it. A password reset, a password change that signs the others out, an email change, and
  two-factor turned on or off end every connected app in the same batch as the sessions. A password change that is refused, or
  fails before the password is written, ends neither.
- A sign-in that renews the stored format of a password keeps its salt, so that a connected app can tell it from a new password.
  Every newly set password has a new salt, as before.

An app with its own sign-in page must handle `TWO_FACTOR_REQUIRED` and `#two-factor=` before its users turn this on; the
reference app's page does. An app that offers the email change or account deletion must also ask these users for a code.

### Changed

- better-auth and its passkey plugin 1.7.32 (from 1.7.27). No new database columns, and passwords are hashed as before. In
  your app: two requests for a code at the same moment send the same valid code, and `/auth/revoke-session` answers
  `status: false` when the session is still there afterwards.
- Migration `0004_one_account_per_provider_identity.sql`: a GitHub, Google, Microsoft or Apple account is linked at most once. If a
  user has the same link twice, one stays. If two different users have it, both rows are kept and the database is still
  upgraded: that provider account signs in to neither user, as before, until one of them unlinks it. The README has a
  query that finds such rows ("One provider account, two users").

### Fixed

- Two first sign-ins with the same provider account at the same moment (two tabs, a double click) both work. They could
  leave two links, and that provider then stopped working for the user. Migration 0004 repairs users this happened to.
- A link refused because something changed while the user was at the provider returns to the app's page with `error=`, where it
  answered JSON.
- Of two requests at the same moment that unlink a user's last two sign-in methods, one is now refused.
- A two-factor code confirmed while the user's email is being changed no longer gives a session. The second step now ends
  together with the sign-in it finishes, so the same holds for a password reset and for `POST
  /auth/sessions/revoke-others`.
- A sign-in belongs to the email it was started for. When the account's email changes before it finishes, it answers as a
  failed sign-in, with or without two-factor, and the user signs in with the new email (story 14.36). Passkeys are not tied
  to an email and go on. A sign-in without a passkey or a provider takes one more database statement.
- Every sign-in method now checks, once its session is stored, that what it rests on is still the user's: the email, the
  password, the passkey or the provider (story 14.39). When it changed meanwhile, the user signs in again.
- A password is stored only while the account is as the request read it. A sign-up, password change or password reset that
  is overtaken by another change answers an error and stores no password: `USER_ALREADY_EXISTS` for `/auth/signup`, and for a
  change or a reset 409 `PASSWORD_NOT_CHANGED` or the answer to an ended session or a used link. The user signs in and tries
  again. An app that shows its own text for these errors may want one for the new code.
- When an account's email is proven for the first time, by an emailed code, a link or a password reset, the sign-in methods and
  sessions from before go in the same database step. After a reset, the new password stays. New for a reset: a user who began
  with a provider that had not verified their email signs in with the new password or a code from then on, and can link
  the provider once it has verified that email.
- Unlinking a provider also ends sign-ins waiting for a second step.
- An email change is one database step with the end of the other sessions, and needs its own session to be there still (401
  otherwise).
- A password change with `revokeOtherSessions` also ends password-reset links still in the mail and sign-ins waiting for a
  second step, as `POST /auth/sessions/revoke-others` does.
- `/auth/login`, `/auth/register`, `/auth/logout` and `/auth/magic-link/confirm` copy each session cookie as its own
  `Set-Cookie` line. When Better Auth set two (a sign-in with `rememberMe: false`), they were joined and a browser lost the second.
- The step-up in front of passkey changes could be skipped with a stolen session: a session cookie written in an unusual
  form, or a database error at that moment, was read as "no session" and the request went on to Better Auth. Cookie names
  are now read the way Better Auth reads them, and that guard lets nothing through without a session it has read itself
  (401 `UNAUTHENTICATED`, or 503 `SESSION_UNAVAILABLE` when it cannot be read). In every release since passkeys were added.

## 2.8.0 — sessions, email change and account deletion (story 14.7)

### Added

- `GET /auth/sessions` lists the caller's own live sessions (device, last use, which is current), `DELETE
  /auth/sessions/:id` signs one out and `POST /auth/sessions/revoke-others` all but the current. A revoked session is
  refused on its next request. No token is in any answer; another user's session id is 404.
- `POST /auth/email-change/request` and `/confirm`: change your email with a code sent to the new address. The other
  sessions and any pending password-reset link stop working, and the old address is told.
- `POST /auth/account/delete`: delete your own account. With multi-workspace 2.1.0 wired in, memberships go too and the
  last owner of a workspace is refused (option `accountDeletionGuard`, capability `account-deletion-guard`).
- The email change and the deletion need a sign-in from the last 10 minutes, the rule passkey changes already had. It is
  now `src/step-up.ts`: `requireStepUp`, `stepUpRefusal`, `signedInRecently`, `emailProven`, `STEP_UP_CHECKS` and `STEP_UP_SECONDS`.

### Changed

- The session lookup records when a session was last used (its `updatedAt`), at most once per 5 minutes: one small D1
  write. No migration.

## 2.7.2 — the session lookup retries a temporary D1 error (story 4.29)

### Changed

- `resolveAuthSession` (the session middleware and `requireAuth`) retries a temporary D1 error during the session
  lookup with the sdk's `withD1Retry` (at most 3 attempts, about 300 ms of waiting), so a moment's D1 outage no longer
  answers a signed-in user 401. When the lookup still fails after the retries, or fails with any other error, the result
  is what it was: no session (401 on a route outside `/api/auth/*`). The lookup may refresh the session's expiry (an
  absolute value), so a replay of it changes nothing. Better Auth logs each failed lookup, so a lasting outage now logs
  up to three lines per request instead of one. See docs/d1-limits.md.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 2.7.1 — where to set up sign-in email (story 4.27)

### Changed

- README only: a deployed app whose mail goes to the outbox cannot sign anyone in by emailed code, its `/readyz` says
  so, and docs/email.md explains how to set up Cloudflare Email Sending or ZeptoMail. No code change.

## 2.7.0 — sign-in codes in the terminal, locally (story 4.19)

### Added

- `PX_DEV_PRINT_SIGNIN_CODES`: set to `true` (or `1`), each emailed sign-in code is also printed once to the console
  (`Sign-in code for <email>: <code>`), so an app signs in under `npm run dev` without reading the outbox. Local only:
  `npm create @tangebricks` writes it into `.dev.vars` and nowhere else, and it is ignored when `PX_ENVIRONMENT` is
  `production`. Unset, nothing about a code is logged, as before.

## 2.6.0 — routes declared one by one (story 6.11)

### Added

- Declares its routes one by one in the manifest (`httpRoutes`): every method and path the code registers, GET
  included. Every core-auth route is an auth route or a session read, so none is ever an MCP tool, and the app's
  OpenAPI document lists the declared operations (the `ALL /auth/*` handler stays out of it) instead of an `/api/auth`
  placeholder. No behaviour change.

## 2.5.0 — passkeys (story 6.18)

### Added

- Passkeys (Better Auth's `@better-auth/passkey` 1.7.27, on SimpleWebAuthn), on both auth profiles. A signed-in user adds
  one from a fresh session (`GET /auth/passkey/generate-register-options`, then `POST /auth/passkey/verify-registration`);
  anyone signs in with one (`GET /auth/passkey/generate-authenticate-options`, then
  `POST /auth/passkey/verify-authentication`; discoverable, no email typed). There is no passkey-first sign-up: an
  account starts with an emailed code or OAuth, so it always has a verified email, and recovery is by emailed code.
- The relying party is the app's origin: `PX_APP_BASE_URL` when set (Studio binds it on deploy), else the request's own
  origin when it is trusted (`PX_ALLOWED_ORIGINS`, or a loopback dev server). With neither, passkeys are off.
  `GET /auth/methods` reports `passkeys: true` when they are on.
- User verification is required (`PASSKEY_USER_VERIFICATION`), and credentials are discoverable (`residentKey:
  "required"`). Each ceremony's challenge lives 5 minutes in the verification table and is consumed on first use.
- A user lists, renames and deletes only their own passkeys (`/auth/passkey/list-user-passkeys`, `update-passkey`,
  `delete-passkey`).
- Migration `0002_passkeys.sql`: the global `passkey` table (public keys only), with `credentialID` UNIQUE so a
  credential belongs to one user.
- Rate limits (per IP, failing closed): sign-in options 30 and passkey sign-ins 20 per 10 minutes; registration options
  and registrations 10 an hour each.
- Exports: `passkeyRelyingParty`, `PASSKEY_USER_VERIFICATION`, type `PasskeyRelyingParty`.
- Security review: adding, renaming or removing a passkey needs a verified email (403 `EMAIL_NOT_VERIFIED`) and a
  session signed in within 10 minutes (`PASSKEY_STEP_UP_SECONDS`, 403 `SIGN_IN_AGAIN`); adding one mails the account's
  owner (kind `passkey-added`); when Better Auth promotes an account whose email was never verified, its passkeys are
  removed; sign-in options also sweep up to 50 expired verification rows and have a global cap (300 per 10 minutes,
  bucket `auth-passkey-options-global`); `/auth/methods` reports passkeys off on a host other than the relying party's.
  Exports `PASSKEY_STEP_UP_SECONDS`, `sweepExpiredVerifications`, `VERIFICATION_SWEEP_LIMIT`, type `PasskeyPlugin`.
- Manifest `planHints`: on an account that is on Workers Paid, the deploy plan suggests `authProfile: "paid"` when the
  blueprint leaves it unset (never switched automatically).


## 2.4.0 — auth profiles: passwordless on Workers Free (story 6.17)

### Changed

- New setting `authProfile`, `"free"` (the default) or `"paid"`. **free**: password sign-up, sign-in, reset and change
  are off. `/auth/signup`, `/auth/login`, Better Auth's `sign-up/email`, `sign-in/email`, `request-password-reset`,
  `forget-password`, `reset-password` (and `reset-password/:token`), `change-password`, `set-password` and
  `verify-password` answer 403 `{ error: { code: "PASSWORDS_DISABLED", message, methods: "/api/auth/methods" } }` before
  Better Auth runs, and Better Auth's own email-and-password support is disabled too. **paid**: everything in free plus
  story 6.10's passwords, which need Workers Paid (its default 30 s of CPU per request covers the ~155 ms hash; no CPU
  limit is set). A route option value other than exactly `"paid"` means free (fail closed).
- `free` needs an email sender: with no `transactional-email` provider in the app it is refused at assembly (manifest
  `settingRules` with `capabilityProvided`). Enable omnichannel-outbound or choose `paid`.
- New setting `passwords` (boolean, default false): `true` states that the app needs passwords. With `authProfile`
  `"free"` the blueprint is refused (manifest `settingRules`, checked at assembly and when the setting is changed).
- **Upgrades keep passwords:** `authProfile` has `upgradeDefault: "paid"`, so an app whose deployed lock lists an older
  core-auth gets `paid` (the upgrade review shows it, with new apps' default `free`). New apps get `free`. An app moved
  to `free` keeps its users: they sign in by emailed code to the same account (matched by the email the code proves).

### Added

- Sign-up and sign-in by emailed one-time code (Better Auth's `emailOTP` plugin), on every profile, when a
  `transactional-email` provider is wired: `POST /auth/email-otp/send-verification-otp` `{ email, type: "sign-in" }`,
  then `POST /auth/sign-in/email-otp` `{ email, otp }` (an unknown email gets an account). Codes are 6 digits, stored
  encrypted with the auth secret, work once for 5 minutes and allow 3 wrong guesses. Only `sign-in` codes can be asked
  for (400 `OTP_TYPE_REFUSED` otherwise); the code-based password reset, email change and email verification are not
  offered (404).
- Turnstile (optional): with the Worker secret `TURNSTILE_SECRET_KEY` set, sending an email code or a sign-in link (and
  on paid a password-reset request) needs a valid token in `x-captcha-response`, for the action `auth-email` and the
  app's host (fails closed). Unset, there is no check (fails open, by configuration). The
  setting `turnstileSiteKey` (public) is listed by `GET /auth/methods` for the app's page.
- Google sign-in beside GitHub, each only when its client id and secret are both set as Worker secrets
  (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). Account linking is explicit: a provider sign-in joins an existing
  account only when the provider says the email is verified and the account's own email is verified.
- `GET /auth/methods`: `{ profile, passwords, emailOtp, magicLink, passkeys, social, turnstileSiteKey }`.
- Rate limits (manifest, per IP and per email, failing closed): code emails 10/hour per IP and 5/hour per email; code
  sign-ins 20 per 10 minutes per IP, 10 per 10 minutes per email and 30 a day per email; code checks 20 per 10 minutes
  per IP.
- Exports: `resolveAuthProfile`, `blockedAuthPath`, `passwordsDisabledBody`, `PASSWORD_PATHS`, `configuredSocialProviders`,
  `EMAIL_OTP_TTL_SECONDS`, `EMAIL_OTP_ATTEMPTS`, `TURNSTILE_ENDPOINTS`, `TURNSTILE_ACTION`, `turnstileEndpoints`. `createBetterAuth`'s fifth argument takes
  `passwords` (default false).
- Passkeys are not in this release (`passkeys: false` in `/auth/methods`).


## 2.3.0 — versioned password hashes, rehashed on sign-in (story 6.10)

### Changed

- New password hashes (sign-up, password reset, change password) carry their algorithm and parameters:
  `v2$scrypt$ln=13,r=8,p=10$<salt>$<key>`, scrypt at N=2^13, r=8, p=10 (one of OWASP's equivalent scrypt minimums;
  8 MiB of memory instead of 32 MiB). Hashing goes through Better Auth's `emailAndPassword.password.hash`/`verify`
  options; nothing is forked.
- A hash with no version prefix (Better Auth's default: scrypt N=2^14, r=16, p=1) still verifies with those parameters.
  When it, or a v2 hash with older parameters, verifies on a password sign-in (`/auth/login`, `/auth/sign-in/email`),
  the password is rehashed with the current parameters for that user (scoped by `userId`, compare-and-set on the old
  hash, `updatedAt` set), after the answer (`waitUntil`) where the Worker has one. A failed rehash is logged as
  `REHASH_FAILED` and never fails the sign-in. `/verify-password` and delete-user never rehash.
- Only canonical legacy rows verify: lowercase hex, a 32-character salt and a 128-character key, exactly as Better
  Auth writes them. A non-canonical legacy row (uppercase hex, another salt or key length, surrounding whitespace) no
  longer verifies, and that user must reset the password.
- Every failed verification spends one current hash's scrypt work (a malformed hash hashes the password once; a legacy
  or older hash is topped up with a throwaway scrypt), the same as an unknown email, so timing does not reveal a hash's
  format.
- The parser is strict: a stored hash that is not exactly one of the two formats, or whose scrypt parameters exceed the
  limits (at most 32 MiB of memory and 2^20 work), does not verify. A malformed stored hash is now a 401 on sign-in,
  where Better Auth's default threw (a 500). Keys are compared in constant time.
- CPU: a current hash takes about twice the time of the legacy one (measured with `pnpm auth:hash-bench`; see the
  README). A legacy account's first sign-in after this release also rehashes once (after the answer where it can).
  Memory: 8 MiB per current hash; verifying a legacy hash still allocates 32 MiB until that account migrates.
- Rate limits: sign-up (`/auth/signup`, `/auth/sign-up/email`) gains a per-email limit, 5/hour, beside the existing
  5/hour per IP. Password sign-in keeps 20 per 10 minutes per IP and 10 per 10 minutes per email. All are manifest
  buckets, changeable per app with `PX_RATE_LIMITS`.

## Unreleased — story 3.8

- Manifest only: each `permissionExempt` entry names its `kind` (`"auth"`), so the app's MCP tools exclude routes by type
  rather than by reading the guard's text. No route or behaviour change; the version is unchanged.

## 2.2.0 — permissions (story 3.4: rbac-policy on every mutating route)

- Manifest `permissionExempt`: the auth endpoints (`POST /auth/signup`, `/auth/login`, `/auth/logout`,
  `/auth/magic-link/confirm` and Better Auth's `/auth/*`) check no workspace permission, each with its reason and the
  guard that protects it, so the route-permission gate (`scripts/lint-route-permissions.ts`) accepts them. No behaviour change.

## 2.1.0 — password reset and email sign-in links (story 3.3)

### Added

- Route option `mailer`, the `transactional-email` capability (`$capability: transactional-email.transactionalEmail`,
  `requiredWhen: "provided"`): wired when an enabled brick provides it, never imported. With it, Better Auth's password
  reset (`/auth/request-password-reset`, `/auth/reset-password`) and the magic-link plugin are on, plus
  `POST /auth/magic-link/confirm` (completes a sign-in link from the app's page). Without it nothing changes.
- Emailed links point at the app's page with the token in the URL fragment (`/#reset-token=`, `/#magic-token=`), never
  in a server-visible URL. A sign-in link signs in only after the user confirms on the page; the confirm route refuses
  another `Origin`, and it and `GET /auth/magic-link/verify` refuse `Sec-Fetch-Site: cross-site`/`same-site`.
- Reset links expire after 30 minutes and sign-in links after 5; both are single-use, and sign-in link tokens are stored
  hashed. A completed reset ends the user's sessions and marks the email verified. Sign-in links never create an
  account, and an unknown email gets the same answer as a known one and no mail. Mail is sent after the answer
  (`waitUntil`) where the Worker has one.
- `PX_APP_BASE_URL` (optional; Studio binds the workers.dev address): the origin of links in emails only. Unset, the
  request's origin is used only when it is in `PX_ALLOWED_ORIGINS`; an untrusted origin or a malformed value mails no
  link (generic 200, logged) and never breaks auth. Better Auth's own base URL stays the request's origin.
- Rate limits: magic-link requests (5/hour per IP, 3/hour per email), completing a reset (10 per 10 minutes per IP),
  confirming a sign-in link and opening Better Auth's link routes (20 per 10 minutes per IP).
- `createBetterAuth` takes a fifth argument, `{ mailer, background }`; `emailLinkOrigin` is exported.

### Changed

- `sessionMiddleware` ignores a stale session (revoked by a password reset, or ended elsewhere) on core-auth's own
  `/api/auth/*` endpoints instead of answering 401, so a browser still holding that cookie can sign in, sign out, ask
  for a reset or open a link. `/auth/me` and `/auth/logout` still answer 401 `INVALID_SESSION` to it, and so does every
  other `/api` route.

## 2.0.0 — conformance kit (story 3.2)

### Breaking

- The brick's own error answers (`/auth/signup`, `/auth/login`, `/auth/logout`, `/auth/me`, `sessionMiddleware`,
  `requireAuth`) have the shared shape `{ error: { code, message } }`, with codes `VALIDATION_ERROR` (keeps `issues`
  alongside), `USER_ALREADY_EXISTS` (409), `SIGNUP_FAILED` (or Better Auth's code), `INVALID_CREDENTIALS`,
  `INVALID_SESSION` and `UNAUTHENTICATED`. Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`. Better Auth's own endpoints
  behind the `/auth/*` catch-all keep Better Auth's shape for its client.

### Added

- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with racing sign-up tests (one email, one
  user, whatever the letter case) and user-to-user session isolation tests. Tenant isolation is skipped with its reason
  recorded: every route and table is global identity data.

## 1.0.0 — initial versioned release
