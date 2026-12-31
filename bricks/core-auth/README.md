# @tangebricks/core-auth

Sign-up and sign-in on Better Auth, with sessions in D1. The default auth profile, `free`, is passwordless (an emailed
code, a sign-in link, a passkey, GitHub, Google, Microsoft or Apple); the `paid` profile adds email and password (see [Auth profiles](#auth-profiles-story-617)). A session is
an `HttpOnly` cookie for browsers or a bearer token for other clients; session tokens are stored only as SHA-256
digests. `sessionMiddleware` (the manifest's `worker.guard`) sets `user` on every `/api` request that carries a valid
session, and answers 401 to a forged or expired one.

Exports: `createAuthRoutes`, `sessionMiddleware`, `requireAuth`, `createBetterAuth`, `resolveAuthSession`, `emailLinkOrigin`,
`passkeyRelyingParty`, `PASSKEY_USER_VERIFICATION` and the types.
Tables: `user`, `session`, `account`, `verification`, `passkey`, `two_factor`, all global (identity exists before and across workspaces).
Secrets: `BETTER_AUTH_SECRET` (Studio generates it); optional: `GITHUB_CLIENT_ID` with `GITHUB_CLIENT_SECRET`,
`GOOGLE_CLIENT_ID` with `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID` with `MICROSOFT_CLIENT_SECRET` (and
`MICROSOFT_TENANT_ID`), `APPLE_CLIENT_ID` with `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY`, and `TURNSTILE_SECRET_KEY`. Settings: `authProfile` (`free` | `paid`,
default `free`), `passwords` (default false), `turnstileSiteKey` (default empty), `sessionDuration`. The brick's own routes answer errors as `{ error: { code, message } }`; Better Auth's endpoints keep Better
Auth's `{ code, message }` for its client.

## Using it

The Reference AI SaaS template (`presets/reference-ai-saas`) uses core-auth as its identity, mounted at `/api`, on the
`free` profile. Its landing page (`public/app.js`) asks `GET /api/auth/methods` what is on, and offers the emailed code
(plus GitHub, Google, Microsoft and Apple when configured, and the password forms only on `paid`):

```sh
# Sign up or sign in by emailed code (every profile, when an email sender is wired). Same answer for any email.
curl -X POST "$APP/api/auth/email-otp/send-verification-otp" -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","type":"sign-in"}'
# The mail holds a 6-digit code. An unknown email gets an account (name is used only then):
curl -X POST "$APP/api/auth/sign-in/email-otp" -c cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","otp":"123456","name":"Ada"}'
curl "$APP/api/auth/methods"   # { profile, passwords, emailOtp, magicLink, passkeys, social, turnstileSiteKey }
```

On the `paid` profile, the brick's JSON password routes work too (on `free` they answer 403 `PASSWORDS_DISABLED`):

```sh
# Sign up: 201 { token, user, session } and the session cookie. The same email again: 409 USER_ALREADY_EXISTS.
curl -X POST "$APP/api/auth/signup" -c cookies.txt -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"correct-horse-battery-staple","displayName":"Ada"}'

# Sign in: 200 { token, user, session }. A wrong password: 401 INVALID_CREDENTIALS.
curl -X POST "$APP/api/auth/login" -c cookies.txt -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"correct-horse-battery-staple"}'

curl "$APP/api/auth/me" -b cookies.txt                     # { user, session }; no session: 401 UNAUTHENTICATED
curl "$APP/api/auth/me" -H "Authorization: Bearer $TOKEN"  # the same with the bearer token
curl -X POST "$APP/api/auth/logout" -b cookies.txt -H "Origin: $APP"
```

Better Auth's own endpoints are there too, under `/api/auth/*` (`sign-up/email`, `sign-in/email`, `sign-out`,
`get-session`, GitHub's `sign-in/social`). Cookie-authenticated writes must come from an allowed origin (the app's own,
plus `PX_ALLOWED_ORIGINS`); see `createHttpGuard` in the sdk.

- Sign-up is safe to retry: an email (in any letter case) belongs to one user, so a repeated or racing sign-up makes
  no second user and answers 409.
- Each sign-in mints a new session. Signing out ends only that session.

## Password reset and email sign-in links (story 3.3)

core-auth sends no email itself. Its route option `mailer` takes the `transactional-email` capability: the assembler
wires it whenever an enabled brick provides that capability (omnichannel-outbound does), and core-auth never imports
the provider. Without one, `request-password-reset` answers Better Auth's 400 `RESET_PASSWORD_DISABLED` and there is no
magic-link endpoint.

With omnichannel-outbound and no provider configured, the mail goes to its **outbox**: stored in the app's own D1 for 24
hours and delivered to nobody. Read it with the deployment's access key (or as a platform operator) on
`GET /api/message-outbox?recipient=<email>` (see omnichannel-outbound's README). A deployed app in that state cannot
sign anyone in by emailed code, and its `/readyz` says so in its `email` field. To reach real inboxes, configure a real
provider: Cloudflare Email Sending (no API key) or ZeptoMail, as [docs/email.md](../../docs/email.md) explains.

```sh
# Ask for a reset link: always 200 { status: true, message } for a known and an unknown email alike (no mail for an
# unknown one).
curl -X POST "$APP/api/auth/request-password-reset" -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com"}'

# The email holds $APP/#reset-token=<token>: the app's page, with the token in the fragment (never sent to a server).
# The page posts it in the body with the new password (it works once):
curl -X POST "$APP/api/auth/reset-password" -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"token":"<token>","newPassword":"a-new-long-password"}'

# Email me a sign-in link: 200 { status: true } for any email; mail only to an existing account.
curl -X POST "$APP/api/auth/sign-in/magic-link" -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com"}'

# The email holds $APP/#magic-token=<token>. The page asks the user to confirm, then posts it from the app's origin:
# 200 { ok, user } and the session cookie; a second use is 400 INVALID_TOKEN.
curl -X POST "$APP/api/auth/magic-link/confirm" -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"token":"<token>"}'
```

- **Tokens.** A reset link works for 30 minutes, a sign-in link for 5. Each works once (consumed atomically). The
  emailed links carry the token only in the URL fragment, which browsers never send to a server, so it is in no request
  URL, Worker log, Logpush record or tail; no answer and no log line carries it either. Sign-in link tokens are stored
  hashed. (Better Auth's own `GET /auth/reset-password/:token` and `GET /auth/magic-link/verify?token=` still work for
  clients that use them, but core-auth's emails never point at them.)
- **Login CSRF (sign-in links).** Opening a link never signs anyone in: the page asks the user to confirm, then posts
  the token to `/auth/magic-link/confirm`, which refuses another `Origin` (403 `ORIGIN_REFUSED`). On that route and on
  `GET /auth/magic-link/verify` the rule is: `Sec-Fetch-Site: cross-site` or `same-site` is refused (403
  `CROSS_SITE_REFUSED`); `same-origin`, `none` (the user opened the address) and no header (not a browser) pass.
  Residual risk: someone who gets a victim to open the attacker's own sign-in link AND press "Sign in" on the app's page
  signs the victim into the attacker's account. The page says to continue only for a link the user asked for; there is
  no stronger check without binding the link to the browser that asked for it.
- **No account enumeration.** A known and an unknown email get the same status and body. The timing is close but not
  equal: a known email stores a token (one D1 write) where an unknown one reads (one D1 read), and the mail itself is
  sent after the answer (the Worker's `waitUntil`) where there is one, so the provider's latency is not in it. The
  mitigation for the remaining difference is the per-email rate limit (3 requests per email per hour). A sign-in link
  never creates an account (`disableSignUp`): sign-up keeps its own limits.
- **Link origin.** Links point at `PX_APP_BASE_URL` when it is set (an http(s) origin; Studio binds the Worker's
  workers.dev address on deploy). Unset, at the URL the request was served at, but only when that origin is in
  `PX_ALLOWED_ORIGINS` (or is a loopback dev server); otherwise no link is mailed, the answer is the same generic 200 and
  an error is logged. A malformed `PX_APP_BASE_URL` does the same: auth keeps working, only email links stop. Links never
  come from a `Host` or `X-Forwarded-Host` header, and `PX_APP_BASE_URL` shapes email links only: Better Auth's own base
  URL (and so the GitHub OAuth redirect URI) stays the request's origin.
- **Sessions.** A completed reset ends every session of that user and marks the email verified (the reset proved
  control of the mailbox), so a later sign-in link keeps the new password. If the email was never verified before, the
  provider sign-ins and passkeys from before go too. A sign-in fails when what it uses (the email, the password, the passkey
  or the provider account) is changed or removed while it is under way; a refused password change or reset answers 409 `PASSWORD_NOT_CHANGED`. The first sign-in by link to an account whose
  email was never verified removes its password and other sign-in methods and ends its sessions (Better Auth's defence
  against an account someone else pre-registered with that email), then marks the email verified. A browser still
  holding a revoked session cookie can use core-auth's own `/api/auth/*` endpoints (sign in again); every other route
  answers it 401 `INVALID_SESSION`.
- **Rate limits** (manifest, per IP and per email, failing closed): reset requests 5/hour per IP and 3/hour per email;
  sign-in link requests 5/hour per IP and 3/hour per email; completing a reset 10 per 10 minutes per IP; confirming a
  sign-in link 20 per 10 minutes per IP; opening Better Auth's reset and sign-in link routes 20 per 10 minutes per IP.
  Password sign-in (`/auth/login`, `/auth/sign-in/email`) 20 per 10 minutes per IP and 10 per 10 minutes per email;
  sign-up (`/auth/signup`, `/auth/sign-up/email`) 5/hour per IP and 5/hour per email. Each bucket's numbers can be
  changed per app with `PX_RATE_LIMITS`. Better Auth's own limiter adds 3 per 10 s on `/sign-in/*`.

## Auth profiles (story 6.17)

No password hash that meets OWASP's minimum fits the Workers Free plan's 10 ms of CPU per request: story 6.10's scrypt
takes about 155 ms (it passes on Free only because the platform enforces the limit loosely, and a Worker that keeps
exceeding it is stopped with error 1102). So core-auth has two profiles, chosen by the setting `authProfile`:

| | `free` (default) | `paid` |
| --- | --- | --- |
| Emailed code (sign-up and sign-in) | on: an email sender is **required** | on, with an email sender |
| Sign-in link (existing accounts) | on, with an email sender | on, with an email sender |
| GitHub, Google, Microsoft, Apple | when their secrets are set | when their secrets are set |
| Passkeys (story 6.18) | on, when the app's origin is known | on, when the app's origin is known |
| Email and password (sign-up, sign-in, reset, change) | **off**: 403 `PASSWORDS_DISABLED` | on (story 6.10's hashes) |
| Workers plan | Free or Paid | **Paid** (its default 30 s of CPU per request covers a ~155 ms hash; Free's 10 ms does not) |

- **Passwords off, failing closed.** On `free`, `/auth/signup`, `/auth/login` and Better Auth's `sign-up/email`,
  `sign-in/email`, `request-password-reset`, `forget-password`, `reset-password` (and `reset-password/:token`),
  `change-password`, `set-password` and `verify-password` answer 403
  `{ error: { code: "PASSWORDS_DISABLED", message, methods: "/api/auth/methods" } }` before Better Auth runs, and Better
  Auth's own email-and-password support is disabled as well. Any route option other than exactly `"paid"` means `free`.
- **`passwords: true`** states that the app needs passwords. With `authProfile: "free"` the blueprint is refused (the
  manifest's `settingRules`: at assembly, and when the setting is changed in Studio or over MCP), and the routes refuse it
  too if built by hand.
- **`free` needs an email sender.** `authProfile: "free"` in an app with no `transactional-email` provider is refused at
  assembly (the manifest's `settingRules` on a capability): enable omnichannel-outbound (its outbox works with no
  configuration), or set `authProfile: "paid"`. The sign-in providers' secrets are only known at deploy time, so a social-only
  `free` app still needs the email sender enabled.
- **No CPU limit is set.** Workers Paid already allows 30 s of CPU per request by default, so the `paid` profile sets no
  `limits.cpu_ms` (setting one would only lower it). Workers Paid includes 30M CPU-ms a month; at ~155 ms per password
  hash that is about 190k password sign-ins.
- **Plan detection (story 6.18): a suggestion, never a switch.** When the blueprint leaves `authProfile` unset and no
  earlier lock fixed it (`upgradeDefault`), Studio's deploy plan and the CLI provisioner plan (`planDeploy`) read the
  account's subscriptions with the deploy token (`GET /accounts/{id}/subscriptions`). On Workers Paid the plan says "This
  account is on Workers Paid; you can set authProfile: paid to allow passwords" (the manifest's `planHints`); the setting
  is never changed for you. A token without Billing Read (403) gives "plan unknown"; so does an answer in another shape,
  or Cloudflare unreachable. None of these blocks the deploy, and `deploy()` itself never reads the plan.

### Measured CPU (`pnpm auth:cpu-bench`)

workerd (Miniflare), one request per run, median of 15 after a warm-up, every outbound call mocked (no network). Wall
time includes local D1 I/O, which is not CPU on the platform; "est. CPU" takes off the no-op floor and the request's D1
calls and fetches, each at its locally calibrated cost (it leans high: a write costs more than the calibration's
`SELECT 1`). One developer machine; the platform's CPU is in the same range but not identical.

| Path | Median (ms) | D1 calls | Fetches | Est. CPU (ms) |
| --- | ---: | ---: | ---: | ---: |
| No-op request (floor) | 2.0 | 0 | 0 | 0 |
| Email code: send | 11.3 | 4 | 0 | 4.5 |
| Email code: verify + sign-up (new user) | 19.8 | 11 | 0 | 6.0 |
| Email code: verify + sign-in (existing user) | 16.4 | 10 | 0 | 3.6 |
| GitHub OAuth callback (mocked GitHub) | 22.9 | 12 | 3 | 5.1 |
| Google OAuth callback (mocked, ID token decoded) | 21.0 | 12 | 1 | 5.2 |
| Microsoft OAuth callback (mocked, ID token verified) | 19.7 | 12 | 2 | 5.1 |
| Apple OAuth callback (mocked, client secret signed, ID token verified) | 20.2 | 12 | 2 | 5.3 |
| Google ID-token sign-in (RS256 signature verified) | 14.8 | 7 | 1 | 4.0 |
| Passkey assertion signature check only (ES256) | 2.2 | 0 | 0 | 0.0 |
| Passkey: register (verify attestation, store) | 22.2 | 13 | 0 | 6.4 |
| Passkey: sign-in (verify assertion, new session) | 15.8 | 9 | 0 | 4.0 |
| Two-factor: emailed code, first step (challenge) | 15.5 | 10 | 0 | 2.7 |
| Two-factor: second step, app code | 16.0 | 12 | 0 | 1.2 |
| Two-factor: second step, recovery code | 16.9 | 12 | 0 | 2.0 |
| Password sign-in, `paid` (story 6.10 scrypt) | 194.5 | 5 | 0 | 186.7 |

The table is the run of 2026-12-29 (story 14.8, which adds one D1 read to every sign-in), except the Microsoft and Apple rows, which are the
middle of five runs on 2026-12-30: Microsoft 4.3 to 5.2 ms, and Apple 5.2 to 6.0 ms in four of them and 11.3 ms in one, on a machine
that was also doing other work. GitHub took 4.7 to 5.8 ms and Google 4.7 to 5.6 ms in the same runs. The passkey rows go through `@better-auth/passkey` with a
software authenticator (an ES256 key in the bench); the signature-only row is the bare ECDSA check, for comparison. The
library's CBOR and ASN.1 parsing and its D1 reads, not the signature, are most of a passkey request's cost.

Plainly: every passwordless path, the second step included, estimates at about 1 to 6.5 ms of CPU, under the Free plan's 10 ms but not far under it; the
OAuth callbacks are the heaviest (a second run measured the GitHub callback at up to 7.3 ms). Raw wall time is 11 to 23
ms, most of it D1. These are local estimates; the live drill's tail (`--auth-profile-check`) is the check on the
platform.

### Setting up each method

- **Emailed codes and sign-in links** need the `transactional-email` capability (omnichannel-outbound); `free` is
  refused without it. Codes are 6 digits, stored encrypted with the app's auth secret (Better Auth's `storeOTP:
  "encrypted"`), work once for 5 minutes and allow 3 wrong guesses; only `sign-in` codes can be asked for (400
  `OTP_TYPE_REFUSED` otherwise), and the code-based password reset, email change and email verification
  (`/email-otp/verify-email`) are not offered (404).
- **The email sender.** With no provider configured the mail goes to the outbox (stored in the app's D1, delivered to
  nobody; read it with the access key). Cloudflare Email Sending on Workers Free reaches only verified destination
  addresses, so real users need Workers Paid with it, or a third-party sender (for example the ZeptoMail adapter of
  omnichannel-outbound). A free app's sign-up depends on that sender working.
- **Turnstile (optional).** Set the Worker secret `TURNSTILE_SECRET_KEY` and the setting `turnstileSiteKey`: then
  sending a code (`/auth/email-otp/send-verification-otp`) or a sign-in link (`/auth/sign-in/magic-link`), and on
  `paid` asking for a password reset (`/auth/request-password-reset`), needs a valid Turnstile token in the
  `x-captcha-response` header. The token must be for the action `auth-email` (the widget's `data-action`) and for the
  app's host (`PX_APP_BASE_URL`'s, else the request's). It fails closed when configured (no token: 400; a rejected
  token, another host or another action: 403; Turnstile unreachable: refused). With no secret there is no check at all: it **fails open only because it
  is not configured**, and the per-IP and per-email rate limits are then the only brake. The reference page loads no
  third-party script (its CSP allows its own origin only), so it renders no widget; an app that turns Turnstile on adds
  the widget (and `https://challenges.cloudflare.com` to its CSP) and sends the token.
- **GitHub.** Create an OAuth app (GitHub, Settings, Developer settings, OAuth Apps, New OAuth App). Homepage URL: the
  app's address. Authorization callback URL: `<app address>/api/auth/callback/github`. Store `GITHUB_CLIENT_ID` and
  `GITHUB_CLIENT_SECRET` as Worker secrets (Studio's secrets panel).
- **Google.** In Google Cloud console, APIs and Services, Credentials, create an OAuth client ID of type Web
  application. Authorized redirect URI: `<app address>/api/auth/callback/google`. Store `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` as Worker secrets. Each provider is on only when both of its secrets are set.
- **Microsoft and Apple** take more steps: see [Microsoft sign-in](#microsoft-sign-in-story-149) and
  [Apple sign-in](#apple-sign-in-story-149).
- **The callback address** is the request's own origin (Better Auth's base URL), `/api/auth/callback/<provider>`:
  register the address people actually use. `PX_APP_BASE_URL` shapes email links only.
- **Passkeys** need no secret and no setting: see [Passkeys](#passkeys-story-618).

### Microsoft sign-in (story 14.9)

> **Not tried against the real Microsoft.** This was built from Microsoft's documentation and tested with made-up answers
> and keys. Sign in with your own accounts before you offer it to users.

You need an Azure account with an active subscription (a free one will do). Everything happens in the
[Microsoft Entra admin center](https://entra.microsoft.com), Microsoft's site for managing sign-ins.

1. **Register the app.** Go to Entra ID, App registrations, New registration. Type a name; your users will see it.
2. **Choose who may sign in**, under Supported account types. Your choice decides the value of `MICROSOFT_TENANT_ID`:

   | Supported account types | `MICROSOFT_TENANT_ID` | Who can sign in |
   | --- | --- | --- |
   | Multiple Entra ID tenants (**start with this one**) | leave it out, or `organizations` | Work and school accounts of any organisation |
   | Single tenant only | your Directory (tenant) ID, from the Overview page | Your own organisation |
   | Any Entra ID Tenant + Personal Microsoft accounts | `common` | See [the warning below](#personal-microsoft-accounts-may-be-refused) |
   | Personal accounts only | `consumers` | See the warning below |

   Use the ID of a tenant, not a name such as `contoso.onmicrosoft.com`: with any other value Microsoft sign-in stays off.
3. **Copy the ID.** Select Register. On the Overview page, copy the Application (client) ID: this is `MICROSOFT_CLIENT_ID`.
4. **Add the callback address.** Go to Manage, Authentication, Add Redirect URI, and choose **Web**. Enter exactly
   `https://<your app's address>/api/auth/callback/microsoft`, with no slash at the end. To try it on your own computer, add
   a second one, such as `http://localhost:8787/api/auth/callback/microsoft`, with the port your app runs on.
5. **Make a client secret.** Go to Certificates & secrets, Client secrets, New client secret. Copy the **Value**, not the
   Secret ID: this is `MICROSOFT_CLIENT_SECRET`. Microsoft shows it once. It expires after at most 24 months, and
   Microsoft sign-in stops working that day, so put a reminder in your calendar to make a new one.
6. **Ask for the verified-email claim.** Without this step nobody can sign up. Go to Manage, Token configuration, Add
   optional claim, choose **ID**, tick `email`, `xms_edov` and `acct`, and select Add. If `xms_edov` is not in the list, go to
   Manage, Manifest, set `optionalClaims` as below (keep any entries that are already there) and select Save:

   ```json
   "optionalClaims": {
     "idToken": [
       { "name": "email", "essential": false },
       { "name": "xms_edov", "essential": false },
       { "name": "acct", "essential": false }
     ]
   }
   ```

   `acct` says whether the user is a guest of your organisation. A guest's email is from outside it, so it is not taken as
   proof. This matters if you let in a single organisation that has guests: without `acct`, core-auth cannot tell.

7. **Leave `acceptMappedClaims` alone.** It is in the same manifest. Never set it to `true`: another organisation's
   administrator could then put any email address in a token for your app, `xms_edov` included, and sign in as its owner.
8. **Save the values** as Worker secrets: in Studio, on the Core Authentication brick, or with
   `npx wrangler secret put MICROSOFT_CLIENT_ID` and so on. The Microsoft button appears once the ID and the secret are set.

#### Why `xms_edov`

The `email` in a Microsoft token is whatever the user's organisation typed in, so it proves nothing by itself. `xms_edov`
("email domain owner verified") is Microsoft's statement that the address belongs to a domain the organisation has proved is
its own. core-auth starts or joins an account only when it is true and `acct` does not say that the user is a guest. It reads no other claim for this.

#### Personal Microsoft accounts may be refused

Microsoft's documentation does not settle whether personal accounts (outlook.com, hotmail.com and others) get `xms_edov`:

- The [optional claims reference](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference) says
  that personal accounts support optional claims, and counts an email from a Microsoft account as verified. It lists the
  kinds of account for some claims, but leaves that empty for `xms_edov`.
- The [manifest reference](https://learn.microsoft.com/en-us/entra/identity-platform/reference-microsoft-graph-app-manifest)
  says that "Apps that support both personal accounts and Microsoft Entra ID can't use optional claims". If that holds,
  an app registered for both kinds gets no `xms_edov` for anyone, and **work accounts are refused too**.

We have not tested which is right. So the default is `organizations`, which goes with Multiple Entra ID tenants: there, the documentation agrees that a work account
gets the claim. If you want personal accounts,
try the wider setting with one personal and one work account first.

A user without the claim comes back to your app signed out. The reference app tells them: "That sign-in did not work here. The
provider may not have confirmed your email address. Sign in another way, for example with an emailed code." An emailed code
to the same address works, and gives them an account. Nothing was created by the refused try.

### Apple sign-in (story 14.9)

> **Not tried against the real Apple.** This was built from Apple's documentation and tested with made-up answers and keys.
> Sign in with your own Apple Account before you offer it to users.

You need two things first:

- **A paid Apple Developer Program membership.** Your role in it must be Account Holder or Admin to make the key.
- **Your app on an https address with a domain name.** Apple refuses `localhost` and IP addresses, so you cannot try this on
  your own computer. Deploy the app and test it there.

Everything happens in [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources).

1. **Make an App ID.** Apple ties web sign-in to an app, even if you have no iPhone app. Go to Identifiers, the add button
   (+), App IDs, App. Enter a description and an explicit bundle ID such as `com.example.app`, tick Sign in with Apple, then
   Continue and Register.
2. **Make a Services ID.** Go to Identifiers, the add button, Services IDs. Enter a description and another identifier, such as
   `com.example.web`, and register it. This identifier is `APPLE_CLIENT_ID`. The App ID will not work in its place.
3. **Connect it to your app's address.** Open the Services ID, tick Sign in with Apple, select Configure, and choose the App ID
   from step 1. Under Website URLs enter your domain, such as `app.example.com`, and the return URL, exactly
   `https://app.example.com/api/auth/callback/apple`. Select Done, Continue and Save.
4. **Make a key.** Go to Keys, the add button. Enter a name, tick Sign in with Apple, select Configure, choose the App ID from
   step 1, then Continue and confirm. Download the `.p8` file and keep it safe: **Apple lets you download it only once**. The key's page
   shows its 10-character Key ID: this is `APPLE_KEY_ID`.
5. **Find your Team ID**, 10 characters, in the membership details of your developer account: this is `APPLE_TEAM_ID`.
6. **Save the key as a secret.** Open the `.p8` file in a text editor (Notepad or TextEdit), select everything, including
   the first line (begin) and the last line (end), and paste it as the value of `APPLE_PRIVATE_KEY`
   in Studio. It does not matter if the line breaks are lost. From a terminal: `npx wrangler secret put APPLE_PRIVATE_KEY < AuthKey_XXXXXXXXXX.p8`.
   Never commit the file or send it to anyone.
7. **Save the other three** the same way. The Apple button appears once all four are set.
8. **Let your emails through.** A user can hide their address: your app then gets one ending in `@privaterelay.appleid.com`,
   and Apple drops mail to it from senders it does not know. Go to Services, Sign in with Apple for Email Communication,
   Configure, and add the domain or address your app sends from. Its mail must pass SPF or DKIM.

Good to know:

- Apple's client secret is a token that expires. core-auth signs a new one for each use, so you have none to renew.
- Apple sends the user's name only the first time. If that sign-in fails, the account has no name.
- A user who hides their address gets an account under the relay address, not the one they may already have with you. Emailed
  codes reach that account only while the relay delivers your mail (step 8) and the user has not turned forwarding off, so
  suggest a passkey or a second provider before they unlink Apple.
- No Apple token is kept, so deleting an account here does not tell Apple. The user can remove the app in their Apple Account settings.

### Calling a provider's API

A sign-in needs nothing from GitHub or Google afterwards, so by default none of their tokens is stored. If your app calls
their API for its users (reads their repositories or calendar, say), name the provider and the scopes where `src/index.ts`
creates the auth routes:

```ts
export const providerTokens = {
  github: { scopes: ["repo"] },
  google: { scopes: ["https://www.googleapis.com/auth/calendar.readonly"], offline: true },
};
createAuthRoutes({ /* what is there already */ providerTokens });
```

A provider you leave out stores nothing. `offline` (Google only) also asks for a refresh token, because Google's access
tokens last an hour; Google then asks the user for consent at each sign-in. The access and refresh token are stored
encrypted with `BETTER_AUTH_SECRET`; an ID token never is. Read one in your own server code:

```ts
import { providerAccessToken } from "@tangebricks/core-auth";
const token = await providerAccessToken(env, providerTokens, userId, "github"); // { accessToken } or null
```

`null` means there is no working token now. Usually the user has to sign in with that provider (again): they never did, the
token has run out and cannot be refreshed, or `BETTER_AUTH_SECRET` was replaced. It is also `null` when the provider could
not be reached for a refresh, so try again later before you ask the user. The user may not have granted every scope: expect the API to
refuse a call. A token that a client posts with an ID token (`idToken.accessToken`) is not stored. Never send the token to a browser; Better Auth's endpoints that would
(`/auth/get-access-token`, `/auth/refresh-token`) answer 404. Scopes a client sends with a sign-in are ignored.

If you turn this off again, stored tokens go when each user next signs in with that provider. To clear them all at once:

```sql
UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL,
  "accessTokenExpiresAt" = NULL, "refreshTokenExpiresAt" = NULL;
```

### One provider account, two users

Since 3.0.0 a provider account is linked at most once. An older database can hold one that is linked to two different
users. The upgrade does not choose between them: it keeps both links, and a sign-in with that provider account goes to
neither (`error=internal_server_error`), as before. Both users still get in another way, such as an emailed code. This
finds them:

```sql
SELECT a."providerId", a."accountId", u."id", u."email" FROM "account" a JOIN "user" u ON u."id" = a."userId"
WHERE a."providerId" <> 'credential' AND EXISTS (SELECT 1 FROM "account" b
  WHERE b."providerId" = a."providerId" AND b."accountId" = a."accountId" AND b."userId" <> a."userId");
```

Ask the people concerned whose it is. The other one unlinks it (`GET /auth/list-accounts`, then
`POST /auth/unlink-account` with its `id`), and it signs in the one who is left.

### If a Microsoft or Apple button is missing or fails

- **No button.** A setting is missing or has the wrong form. The Worker's log says which one, for example `core-auth: apple
  sign-in is off: APPLE_KEY_ID not set`. It never shows a value.
- **An error on Microsoft's or Apple's own page** about a redirect address: the callback address there is not the one your
  users open. It must match letter for letter, `https` and any `www` included.
- **Your app says the sign-in did not work.** `error=` in the address says why, until the page removes it. `email_not_verified`
  or `email_not_found`: the provider did not confirm an email address (for Microsoft, check step 6). `invalid_code`: the client
  secret or the key is wrong or has expired. `unable_to_get_user_info`: the ID token did not pass its checks, for example an
  account from outside `MICROSOFT_TENANT_ID`.
- **In your own page,** pass `errorCallbackURL` with `callbackURL` to `/auth/sign-in/social`, or a refused user ends on Better
  Auth's plain error page. Show one message for every code, except `link_while_signed_in`: tell that user to sign in another way first, then
  link the provider from their account.

### Security trade-offs

- **No passwords on Free** removes password guessing and credential stuffing, and the 1102 errors a 155 ms hash causes.
  The account is then only as safe as its mailbox (or its GitHub, Google, Microsoft or Apple account).
- **Emailed codes** can be phished (a person can be talked into reading one out). A 6-digit code with 3 guesses gives an
  attacker at most 3 in a million per code; the per-email limit (5 codes an hour) and the per-IP limits bound how many
  codes one address can be sent, and at most 30 code sign-in attempts per address a day are accepted. Codes are stored
  encrypted with the auth secret, so a leaked database row alone does not give a code away (a plain digest of a 6-digit
  code could be reversed by trying all million values).
- **A paid app's password and the first code sign-in.** A password sign-up does not prove the mailbox, so the account's
  email stays unverified, and its first code (or link) sign-in removes the password (the pre-registered-account defence
  below). Email verification by code is not offered (it would add a second kind of code to guess), so on `paid` a user
  who signs up with a password and later signs in by code sets a new password with a reset. A password reset marks the
  email verified and keeps the password through later code sign-ins.
- **Account linking.** A sign-in with a provider joins an existing account with the same email only when the provider
  says that email is verified **and** the account's own email is verified (no provider is trusted blindly). Otherwise
  the sign-in is refused (`error=` on the callback), so nobody can take over an account by registering its address at a
  provider that does not check it, or by pre-registering a password account with someone else's address.
- **Microsoft and Apple are checked more strictly** (story 14.9). Every ID token's signature, issuer, audience, age and nonce are
  checked first: an organisation can have tokens signed with a key of its own that say anything, and only this check
  tells them apart. An email the provider does not vouch for (`xms_edov` for Microsoft, `email_verified` for Apple) neither joins an account nor starts
  one. A user who is already linked is found by the provider's own ID, whatever the email says later. Posting an ID token
  to `/auth/sign-in/social`, as a native app would, is not offered for these two.
  Microsoft's signing key must also be one it publishes for the token's own organisation.
- **Provider tokens.** No access, refresh or ID token of any provider is stored, unless the app
  [asks for GitHub's or Google's](#calling-a-providers-api), and a client cannot ask a provider for more permissions.
- **A Google ID token posted by a client** (`idToken` on `/auth/sign-in/social`, for Google One Tap or a mobile app) signs in without a
  nonce. Google's libraries leave the nonce optional, and requiring one here would add nothing: it can be read in the token
  itself, and this server did not issue it. When your app sets one, send it as `idToken.nonce` and it must match. The token's
  signature, issuer and audience (your `GOOGLE_CLIENT_ID`) are checked, and it works for at most an hour after Google made it.
  Treat it as a password: never log it, store it or send it anywhere else.
- **Linking a provider to an existing account** sends that user an email. With two-factor on, a first sign-in with a provider that is
  not linked yet is refused (`link_while_signed_in`): sign in another way, then link it with `POST /auth/link-social`.
  `POST /auth/unlink-account` removes one. The last way in can go only when emailed codes will work instead: the app's sender delivers
  mail (the outbox does not), and the user's email is proven or they have a passkey. Otherwise the answer is 400
  `FAILED_TO_UNLINK_LAST_ACCOUNT`. A provider this app no longer offers does not count as a way in. A link that was started
  before an email change is refused after it (`email_does_not_match`).
- **Return addresses** (`callbackURL`, `errorCallbackURL`, `newUserCallbackURL`, `redirectTo`): one whose path starts with `//`, once `.` and
  `..` are worked out, is refused with 400 `VALIDATION_ERROR`.
- **A refusal does not say whether an account exists.** For Microsoft and Apple, an unconfirmed address gets
  `email_not_verified` whether or not someone here has it, since an organisation's administrator can try any address.
- **What request logs hold.** core-auth and the app's own failure lines never log a callback's address. Cloudflare's
  invocation logs (Workers Logs, on by default) do, with values that look like tokens hidden. A callback's address has the
  provider's one-time `code` and `state`, which are no use without the client secret and the browser that started the
  sign-in. The name Apple sends is not in it: it goes in an `HttpOnly` cookie for at most two minutes, and those logs hide cookies.
- **Pre-registered accounts.** The first code (or link) sign-in to an account whose email was never verified removes its
  password and other sign-in methods and ends its sessions, then marks the email verified (Better Auth's defence).
- **Passkeys** (story 6.18) are phishing-resistant: the browser signs the page's origin and the app's host into every
  answer, and the server checks both. Every account keeps a verified email, so a lost passkey never locks anyone out.

### Passkeys (story 6.18)

Better Auth's `@better-auth/passkey` (1.7.32, MIT), on SimpleWebAuthn (WebCrypto only; it runs in workerd, and the bundled
reference app's register and sign-in round trip is tested there). On both profiles; no secret, no setting.

```sh
# Add a passkey: signed in with a verified email, from a sign-in made in the last 10 minutes (step-up).
curl "$APP/api/auth/passkey/generate-register-options" -b cookies.txt -c cookies.txt    # WebAuthn creation options
curl -X POST "$APP/api/auth/passkey/verify-registration" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"response": <the browser credential as JSON>, "name": "Laptop"}'
# Sign in with one (no email typed: the credential is discoverable). The answer sets the session cookie.
curl "$APP/api/auth/passkey/generate-authenticate-options" -c challenge.txt
curl -X POST "$APP/api/auth/passkey/verify-authentication" -b challenge.txt -c cookies.txt -H "Origin: $APP" \
  -H "Content-Type: application/json" -d '{"response": <the browser assertion as JSON>}'
# Your own passkeys only: list, rename, delete (another user's id answers 401).
curl "$APP/api/auth/passkey/list-user-passkeys" -b cookies.txt
curl -X POST "$APP/api/auth/passkey/delete-passkey" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" -d '{"id":"..."}'
```

- **Who can add one.** Only a signed-in user whose email is verified (403 `EMAIL_NOT_VERIFIED` otherwise: on `paid` a
  password sign-up leaves the email unproven until a code or reset proves it). There is no passkey-first sign-up: an
  account starts with an emailed code or a sign-in provider, so it always has a verified email.
- **Step-up.** Adding, renaming or removing a passkey needs a session signed in within the last 10 minutes
  (`PASSKEY_STEP_UP_SECONDS`), else 403 `SIGN_IN_AGAIN`: sign in again with an emailed code (or a sign-in provider) and retry.
  Better Auth's own fresh-session rule uses the session lifetime (a day), so on its own it would let any stolen session
  add a backdoor passkey or remove the owner's. Listing your passkeys and signing in with one need no step-up.
- **The owner is told.** Adding a passkey mails the account's address ("A passkey was added to your account") through
  the app's email sender (to the outbox without a provider).
- **An unproven account loses its passkeys.** When Better Auth promotes an account whose email was never verified (the
  first code or sign-in link sign-in by the mailbox owner; it already removes that account's links and sessions), core-auth
  removes the account's passkeys too, so nothing made before the mailbox was proven survives the takeover defence.
- **Recovery is by email.** A user who loses every passkey signs in with an emailed code (or a sign-in link) to the same
  account, then adds a new passkey. Removing a passkey never removes the account's email.
- **The relying party** is the app's origin: `PX_APP_BASE_URL` when set (Studio binds the Worker's workers.dev address),
  else the request's own origin when it is trusted (`PX_ALLOWED_ORIGINS`, or a loopback dev server). The passkey is bound
  to that host (WebAuthn's rpID): a passkey made on the workers.dev address does not work on a custom domain, and the
  reverse. With neither (an untrusted origin and no `PX_APP_BASE_URL`), passkeys are off and `/auth/methods` says
  `passkeys: false`. Never from a `Host` or `X-Forwarded-Host` header.
- **User verification is required** (`PASSKEY_USER_VERIFICATION`): the authenticator must check its user (fingerprint,
  face or device PIN), so a passkey alone is two factors. An authenticator that cannot is refused at registration and
  at sign-in. Credentials are discoverable (`residentKey: "required"`).
- **Challenges** are random, stored in the verification table for 5 minutes behind a signed cookie, and consumed on first
  use: a replayed answer, an expired challenge or a challenge from another ceremony is refused (400 `CHALLENGE_NOT_FOUND`).
  The answer must name this origin and this rpID (a phishing page's answer is refused), and its signature must verify.
- **Counter and backup state** are Better Auth's: the signature counter is stored at registration and updated on each
  sign-in; the device type and backup state are stored at registration. Synced passkeys report a counter of 0, which is
  accepted, as WebAuthn allows.
- **One credential, one user.** `credentialID` is UNIQUE, so another account cannot register an existing credential id
  (the attempt fails and the first owner's passkey keeps working).
- **Rate limits** (failing closed, `PX_RATE_LIMITS` overrides): per IP (an IPv6 address counts by its /64), sign-in
  options 30 and passkey sign-ins 20 per 10 minutes, registration options and registrations 10 an hour each; and one cap
  for everyone on sign-in options, 300 per 10 minutes (`auth-passkey-options-global`), since each answer writes a
  challenge row.
- **Expired challenge rows are swept.** Every sign-in-options request also deletes up to 50 expired verification rows
  (`VERIFICATION_SWEEP_LIMIT`), after the answer where the Worker can, so the table does not grow without bound.
- **On another host** (a custom domain beside `PX_APP_BASE_URL`'s host) `/auth/methods` says `passkeys: false` and the
  passkey endpoints are not mounted: a passkey is bound to one host and could not work there.
- **Start-up cost.** The passkey stack (SimpleWebAuthn, its CBOR, ASN.1 and x509 code) adds about 700 KB to the reference
  bundle (4.0 MB to 4.7 MB; gzip 698 KB to 830 KB). Loading the whole bundle as a module, measured in Node (V8, as workerd)
  on one developer machine, median of 9: 143 ms before, 170 ms with passkeys (about 25 ms, 17%). A lazy `import()` of the
  plugin was tried: esbuild still bundles and parses it, the time did not move and the bundle grew, so the import is
  static. The platform's start-up limit is the check on the real figure (the live deploy is refused above it).
- **The reference page** offers "Sign in with a passkey" and, once signed in, "Add a passkey" (with the list and Remove),
  only when the browser has WebAuthn; without it the page is as before. No CSP change was needed: the ceremony talks
  only to the app's own origin.

### Existing password users on a `free` app (migration)

**An upgrade keeps passwords.** `authProfile` has `upgradeDefault: "paid"`: an app whose deployed lock lists core-auth
from before 2.4.0 (without the setting) gets `paid` on its next deploy, so nothing changes for its users; new apps get
`free`. Studio's upgrade review shows it as an added setting, set to "paid" for this app (new apps default to "free").
Once recorded in the lock the value stays until the blueprint sets one; set `authProfile: "free"` to move an upgraded
app to passwordless (it then needs an email sender).

An app moved to `free`: its password users keep their accounts and data and are not locked out. They sign in with an
emailed code to the same account (matched by the email the code proves, in any letter case; the user id and every row
keyed by it stay). A password sign-in answers 403 `PASSWORDS_DISABLED` pointing at the code. An account whose email was
never verified loses its stored password on that first code sign-in (above); a verified one keeps it, and it works again
if the app moves back to `paid`. After the code sign-in, the reference page offers "Add a passkey" (story 6.18).

### Rate limits added

Code emails: 10/hour per IP and 5/hour per email. Code sign-ins: 20 per 10 minutes per IP, 10 per 10 minutes per email
and 30 a day per email (the daily bucket counts every attempt, successful ones too, so it also caps how many codes one
address can be tried against). Code checks: 20 per 10 minutes per IP. All fail closed and can be changed per app with
`PX_RATE_LIMITS`. Better Auth's own limiter adds 3 per 60 s per IP on sending a code, and 3 per 10 s on `/sign-in/*`.

### Sign-in codes in the terminal, locally (story 4.19)

With `PX_DEV_PRINT_SIGNIN_CODES` set to `true` (or `1`), each emailed sign-in code is also printed once to the console:
`Sign-in code for <email>: <code>`. It is for `npm run dev` only: `npm create @tangebricks` writes it into `.dev.vars`
and nowhere else, and the brick ignores it when `PX_ENVIRONMENT` is `production`. Never set it on a deployed Worker.
Without it, no code is ever logged.

## Sessions, email change and account deletion (story 14.7)

A signed-in user manages their own account on both profiles. Every route acts on the caller's own user id, taken from the
session; none takes one.

```sh
# Your live sessions: { sessions: [{ id, current, device, userAgent, ipAddress, signedInAt, lastUsedAt, expiresAt }] }.
curl "$APP/api/auth/sessions" -b cookies.txt
# Sign one out (another user's id and an unknown id are both 404), or every one but this.
curl -X DELETE "$APP/api/auth/sessions/<id>" -b cookies.txt -H "Origin: $APP"
curl -X POST "$APP/api/auth/sessions/revoke-others" -b cookies.txt -H "Origin: $APP"           # { ok, revoked }
# Change your email: a code goes to the NEW address, and the change needs it. Both calls need a step-up.
curl -X POST "$APP/api/auth/email-change/request" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"newEmail":"new@example.com"}'
curl -X POST "$APP/api/auth/email-change/confirm" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"newEmail":"new@example.com","code":"123456"}'                                           # { ok, email, otherSessionsRevoked, providersUnlinked }
# Delete your account. Needs a step-up.
curl -X POST "$APP/api/auth/account/delete" -b cookies.txt -H "Origin: $APP"
# With two-factor sign-in on, the confirmation and the deletion also need a code from the authenticator app, or a recovery code.
curl -X POST "$APP/api/auth/account/delete" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"twoFactorCode":"654321"}'
```

- **Session ids are not credentials.** The list names a session by its row id and never holds a token or its digest.
  (Better Auth's own `/auth/get-session` and `/auth/list-sessions` keep Better Auth's shape for its client, which gives
  the caller the token of the caller's own session. Build a session page on `/auth/sessions`.)
- **Revoking works at once.** It deletes the session's row, and every request reads that row: Better Auth's session
  cookie cache is off. A connection that was already open, such as a WebSocket, is not cut.
- **Last used** is kept to within 5 minutes (`SESSION_TOUCH_SECONDS`): the session lookup writes it at most that often, so
  a session in constant use costs at most 12 small D1 writes an hour. `device` is a guess from the User-Agent.
- The list holds at most 100 sessions (`SESSION_LIST_LIMIT`), the current one first; revoke-others ends them all.
- **Step-up.** The email change, the deletion and passkey changes share one rule (`src/step-up.ts`): the session must have
  signed in within the last 10 minutes (`STEP_UP_SECONDS`), else 403 `SIGN_IN_AGAIN`. Any sign-in counts, so a user without
  a passkey signs in again with an emailed code and retries with the new session. Listing and revoking sessions need no
  step-up: they only take access away, and someone whose session was stolen must be able to do it fast. Your own routes
  can use the rule: `requireAuth`, then `requireStepUp("exporting data")`. The conditions are one list, `STEP_UP_CHECKS`,
  that all of these share. For a user with [two-factor sign-in](#two-factor-sign-in-story-148) on, the second factor must
  have been passed within the same 10 minutes, and changing the email, deleting the account or adding a passkey also needs
  a code in the request.
- **Email change** needs an account whose email is proven (403 `EMAIL_NOT_VERIFIED`) and an email sender (404 without one).
  Asking for an address that already has an account gets the same answer, and no mail. The code works for 5 minutes, for
  the user who asked, with 3 wrong guesses (400 `INVALID_CODE`). Afterwards the other sessions are signed out, a password
  reset link still in the old mailbox stops working, and the old address is told. Passkeys stay. A sign-in with the old email
  that is under way at that moment fails.
  Linked GitHub, Google, Microsoft and Apple sign-ins are removed: one with the old address, such as a former employer's
  account, would otherwise still open the account. The user can link them again when the address matches. Signing in with the old one starts
  a new, separate account under the old address. If the answer says `otherSessionsRevoked: false` and `providersUnlinked: false`, the email did change but
  that clean-up failed: call
  revoke-others, which ends the sessions and pending reset links, and remove each provider with `POST /auth/unlink-account`
  (`GET /auth/list-accounts` lists them).
- **Account deletion** removes the user, their sessions, linked sign-ins and passkeys in one batch. With `multi-workspace`
  their memberships go too, and the last owner of a workspace is refused (409 `LAST_OWNER`) until they delete it or it has
  another owner; neither is possible while the workspace is suspended, so that takes the app's operator. Rows other bricks
  or your own tables keep under the user's id stay: erase workspace data first with `data-privacy-gdpr`'s per-workspace
  erasure, and revoke `oauth-server` grants, which do not check that the user still exists.
- **Rate limits** (failing closed, `PX_RATE_LIMITS` overrides): email-change requests 10 an hour per IP, 5 per user and 3
  per new address; confirmations 20 per 10 minutes per IP and 10 per user. Better Auth's email-code limit applies as
  well: 3 calls a minute per IP to each of the two (429 `RATE_LIMITED`).

### A page that shows somebody else (story 15.12)

All tabs of a browser share one session. When a person signs in as somebody else in one tab, a button in another tab would
act for the new user. Send the id of the user the page shows (`user.id` of `GET /auth/me`) in the header
`x-expected-user`: when somebody else is signed in, the answer is 409 `OTHER_USER` and nothing is changed. The header only
refuses; it never signs anybody in, and without it nothing is different.

## Two-factor sign-in (story 14.8)

A user can protect their account with an authenticator app (6-digit codes, RFC 6238). It is each user's own choice, on
both profiles, and nothing changes for users who do not turn it on. A workspace can
[require it](../multi-workspace/README.md#requiring-two-factor-sign-in-story-148) of its members.

```sh
# 1. A new secret, shown in this answer only: show otpauthUrl as a QR code, and secret as text. Sign-in is still as before.
curl -X POST "$APP/api/auth/two-factor/setup" -b cookies.txt -H "Origin: $APP"                  # { secret, otpauthUrl }
# 2. Turn it on with a code from the app. The 10 recovery codes are shown in this answer only.
curl -X POST "$APP/api/auth/two-factor/enable" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"code":"123456"}'                                                                         # { ok, recoveryCodes }
# From now on every sign-in but a passkey answers 403 with a challenge instead of a session:
# { "code": "TWO_FACTOR_REQUIRED", "twoFactor": { "challenge": "...", "expiresAt": "..." } }
# 3. Finish it within 10 minutes with a code from the app or a recovery code: { token, user, session } and the cookie.
curl -c cookies.txt -X POST "$APP/api/auth/two-factor/verify" -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"challenge":"<challenge>","code":"123456"}'
# Is it on, and how many recovery codes are left?
curl "$APP/api/auth/two-factor" -b cookies.txt                                                   # { enabled, enabledAt, recoveryCodesLeft }
# New recovery codes (the old ones stop working), or turn it off. Both need a step-up and a code in the request.
curl -X POST "$APP/api/auth/two-factor/recovery-codes" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" -d '{"code":"123456"}'
curl -X POST "$APP/api/auth/two-factor/disable" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" -d '{"code":"123456"}'
```

| Sign-in | With two-factor on |
| --- | --- |
| Emailed code, password (`/auth/login` and `/auth/sign-in/email`), sign-in link | 403 `TWO_FACTOR_REQUIRED` with a challenge |
| GitHub, Google, Microsoft, Apple (and a sign-in link opened with a `callbackURL`) | The browser goes on to the `callbackURL` with `#two-factor=<challenge>`; the page asks for the code and posts both |
| Passkey | Signs in. The server refuses a passkey answer without user verification (fingerprint, face or PIN), so a passkey is two factors: the device and the person |
| Anything else that makes a session, now or later | Refused: the check is where Better Auth creates sessions, not on a list of endpoints, and a trigger in the database refuses the row itself |

- **Adding a passkey needs a code too.** A passkey signs in without the second step, so for these users
  `POST /auth/passkey/verify-registration` takes `twoFactorCode` next to `response` (403 `TWO_FACTOR_CODE_REQUIRED` without
  it) and does not offer `createSession`. Better Auth's client cannot add the field: post the registration yourself, as the
  reference app's page does.
- **Changing the email and deleting the account need a code too.** For these users `POST /auth/email-change/confirm` and
  `POST /auth/account/delete` take `twoFactorCode`, an app code or a recovery code (403 `TWO_FACTOR_CODE_REQUIRED` without
  it, 400 `INVALID_TWO_FACTOR_CODE` for a wrong or used one), so a stolen session can do neither, however fresh. Ask `GET
  /auth/two-factor` whether to show the field. The two-factor code is checked first, so a wrong one does not use up the emailed
  code. A right one is then spent even if the emailed code is wrong (400 `INVALID_CODE`) or the change or deletion fails: ask
  for a new two-factor code before the next try. The last owner of a workspace is refused before the code is looked at. Asking for an email change needs no code: it only mails one
  to the new address.
- **Every session has passed it.** Turning it on ends the user's other sessions, and none can be made without it.
- **A code works once.** The 30-second step of the last accepted code is stored, and only a later step is accepted (one
  step of clock drift either way). A recovery code is removed by the statement that checks it. Of several requests at
  once with one code, one succeeds.
- **Guesses are limited.** An account may try 10 codes per 10-minute window and 30 per day window, right or wrong, at sign-in and in the
  settings together, counted before the code is checked (429 `RATE_LIMITED`). An address may post 20 per 10 minutes to
  `verify`, and 20 to the settings routes. All of it fails closed (503) and can be changed with `PX_RATE_LIMITS` (buckets
  `auth-two-factor-account`, `auth-two-factor-account-day`, `auth-two-factor-verify-ip`, `auth-two-factor-settings-ip` and
  `-user`). Someone who already controls the first factor, or a session that signed in within the last 10 minutes, can use
  up the tries of the account; the owner can then still use a passkey or a session that is signed in.
- **What is stored.** The secret is encrypted (AES-GCM, a key from `BETTER_AUTH_SECRET`, bound to the user id). Recovery
  codes (80 random bits) are stored as SHA-256 digests. No route shows either again, and nothing logs them.
- **Turning it on** needs an account whose email is proven, a step-up and a correct code. **Turning it off, or making new
  recovery codes,** needs a step-up and a code in the request itself, so a stolen session can do neither, however fresh.
  The user is told by email about each of these, and about every recovery code used.
- **Turning it on from a stolen session** that signed in within the last 10 minutes would lock the owner out, as an email
  change from it would when two-factor is off. The owner is told by email at once, and needs the app's operator (below).
- **It stays.** A password reset or an email change does not remove it. Account deletion does. A per-workspace erasure
  (`data-privacy-gdpr`) reports the table as kept, because the account lives on outside that workspace; an export leaves
  it out, because it holds only secrets.
- **Lost phone:** sign in with a recovery code, turn it off with another one, and set it up again. A recovery code also works
  for the email change and the deletion. A user with neither the app, a recovery code, a passkey nor a session needs the
  app's operator, who deletes their row in `two_factor` after checking who they are. So does one who can still sign in
  with a passkey but has no code for these changes.
- **Replacing `BETTER_AUTH_SECRET`** makes stored secrets unreadable: app codes stop working (the log says
  `UNSEAL_FAILED`), recovery codes keep working.
- **Passkeys made before turning it on keep working.** Show the user their passkeys at that moment, so they can remove one
  they do not know.
- **Why not Better Auth's `twoFactor` plugin?** In 1.7.27 it asks for the second factor only after a password (or a
  username or phone) sign-in, so emailed codes, links and the sign-in providers would skip it. It also accepts the same app code
  again while it is valid, keeps recovery codes readable, and lets a signed-in user without a password read the secret
  again or turn it off without a code. Its lockout does not count guesses made from a session.

## Password hashes (story 6.10)

Each stored password hash says how it was made, so the parameters can change without locking anyone out:

```text
v2$scrypt$ln=13,r=8,p=10$<salt: 16 bytes hex>$<key: 32 bytes hex>     current (ln is log2 of N)
<salt: 32 hex>:<key: 128 hex>                                           legacy: Better Auth's default, N=2^14 r=16 p=1
```

- **Rehash on sign-in.** When a password sign-in (`/auth/login`, `/auth/sign-in/email`) verifies a legacy hash, or a
  v2 hash with older parameters, core-auth hashes the password again with the current parameters and stores it for that
  user, after the answer (`waitUntil`) where the Worker has one, so its CPU does not delay the sign-in. The update is
  scoped to the user and replaces only the exact hash that verified (a password changed meanwhile is never
  overwritten), and sets `updatedAt`. It keeps the salt of the old hash; only a newly set password gets a new one. It is best-effort: a failure is logged as `REHASH_FAILED` and the sign-in still
  succeeds. Other checks of the current password (`/verify-password`, delete-user) never rehash. Every write of a new
  password (sign-up, reset, change) stores the current format; a sign-in link stores no password.
- **Equal work on failure.** Every failed verification spends the scrypt work of one current hash: a malformed stored
  hash hashes the password once, and a failure on a cheaper legacy or older hash is topped up with a throwaway scrypt.
  An unknown email costs the same (Better Auth hashes once). So a failed sign-in's timing does not tell which format an
  account's hash is in. The tests check this by work factor (N·r·p), not by the clock.
- **Strict parsing.** Anything that is not exactly one of the two formats does not verify, and never throws: a corrupt
  stored hash is a failed sign-in (401), not a 500. A v2 hash's parameters must stay within 32 MiB of scrypt memory
  (128·N·r) and 2^20 work (N·r·p), checked before scrypt runs, so a tampered row cannot make a sign-in allocate or spin
  without bound. Keys are compared in constant time. Nothing logs a password or a hash.
- **Accounts that never sign in again** keep their legacy hash, which still verifies. A password reset also replaces it.
  Only the canonical legacy form verifies (lowercase hex, a 32-character salt and a 128-character key, as Better Auth
  writes it); any other row does not, and that user must reset the password.

### Why these parameters

Measured in workerd (Miniflare) with `pnpm auth:hash-bench`, one hash per request, median of 15 (one developer
machine; the platform's CPU is in the same range but not identical):

| Candidate | ms | OWASP (2026) | Note |
| --- | ---: | --- | --- |
| scrypt N=2^14 r=16 p=1 (legacy, Better Auth's default) | 74 | below: 2/5 of the minimum work | 32 MiB |
| scrypt N=2^14 r=8 p=1 | 39 | below: 1/5 of the minimum work | 16 MiB |
| **scrypt N=2^13 r=8 p=10 (current)** | **154** | **minimum** | **8 MiB** |
| scrypt N=2^14 r=8 p=5 | 161 | minimum | 16 MiB |
| scrypt N=2^15 r=8 p=3 | 199 | minimum | 32 MiB |
| PBKDF2-SHA256 600,000 (WebCrypto) | 295 | minimum | above the platform's PBKDF2 iteration cap (reported as 100,000) |
| PBKDF2-SHA256 100,000 (WebCrypto) | 51 | below: 1/6 of the minimum | |
| PBKDF2-SHA512 220,000 (WebCrypto) | 137 | minimum | above the platform's PBKDF2 iteration cap |

The trade-off, honestly: **no option that meets OWASP's current minimum is cheaper in CPU than the legacy hash.**
OWASP's scrypt minimums all ask for N·r·p of about 2^19.3 to 2^20, and the legacy default is 2^18, so it was already
below the minimum; the cheaper candidates are further below it. The current parameters are the cheapest OWASP scrypt
minimum: about twice the legacy CPU per hash (one sign-up or sign-in, about 155 ms), with a quarter of its memory
(8 MiB instead of 32 MiB). Verifying a legacy hash still allocates its 32 MiB, so until those accounts have signed in
once (or reset), their sign-ins keep that peak. PBKDF2 at OWASP's
counts is either slower or beyond what the platform accepts. No password hash at an OWASP minimum fits the Workers
Free plan's 10 ms CPU limit; passwords are therefore on only in the `paid` auth profile (story 6.17). Changing
`CURRENT_SCRYPT` in `src/password.ts` is safe at any time: existing hashes keep verifying and move to the new
parameters on their next sign-in.

## Conformance

`test/conformance.workerd.test.ts` runs the shared brick conformance kit (migrations, idempotent writes, the error
contract, secret scope; tenant isolation has no workspace data to probe, so the routes are declared global) plus racing
sign-up tests and user-to-user session isolation tests.

## Permissions

These writes check no workspace permission, each for its reason (manifest `permissionExempt`):

| Route | Why | Guarded by |
| --- | --- | --- |
| `POST /auth/signup` | auth endpoint: creates an account before any session or workspace exists | `auth.api.signUpEmail` |
| `POST /auth/login` | auth endpoint: signs in with a password before any session or workspace exists | `auth.api.signInEmail` |
| `POST /auth/logout` | auth endpoint: ends the caller's own session (requireAuth), outside any workspace | `requireAuth` |
| `POST /auth/magic-link/confirm` | auth endpoint: completes a sign-in link, authorised by its single-use token from the app's own origin | `crossSiteRefusal` |
| `POST /auth/sessions/revoke-others` | auth endpoint: ends the caller's own other sessions, outside any workspace | `requireAuth` |
| `DELETE /auth/sessions/:id` | auth endpoint: ends one of the caller's own sessions, outside any workspace | `requireAuth` |
| `POST /auth/email-change/request` | auth endpoint: starts the caller's own email change after a step-up, outside any workspace | `requireAuth` |
| `POST /auth/email-change/confirm` | auth endpoint: completes the caller's own email change after a step-up, outside any workspace | `requireAuth` |
| `POST /auth/account/delete` | auth endpoint: deletes the caller's own account after a step-up, outside any workspace | `requireAuth` |
| `ALL /auth/*` | auth endpoints: Better Auth's own handler (sign-in, password reset, sessions), outside any workspace | `auth.handler` |
