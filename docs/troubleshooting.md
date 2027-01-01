# Troubleshooting

Each entry is a symptom, its cause, and the fix. The messages are the ones the code prints or answers. Start with the
[quick start](quick-start.md) if you have not made an app yet.

## Creating the app

### Node is too old

**Symptom.** npm warns about the engine of `@tangebricks/create`, or wrangler fails under `npm run dev`.

**Cause.** `@tangebricks/create` declares Node.js 22.12 or later (`"engines": { "node": ">=22.12" }`), which is what
wrangler needs.

**Fix.** Install Node.js 22.12 or later, check it with `node --version`, and run `npm create` again in a new folder.

### `is not empty; choose a new folder (nothing was written)`

**Symptom.** `npm create @tangebricks@latest my-app` prints
`create-tangebricks: <folder> is not empty; choose a new folder (nothing was written)` and exits 1.

**Cause.** The folder already exists and has files in it. `npm create` writes only into a folder that does not exist
yet, or is empty. A file with that name gives `<folder> is a file, not a folder`.

**Fix.** Name a new folder, or empty the old one. Nothing in it was changed.

### `name the folder to create`

**Symptom.** `create-tangebricks: name the folder to create`, then the usage, and exit 1.

**Cause.** No folder was named, and `npm create` could not ask: there is no terminal (a CI job, a script), or `--yes`
was passed.

**Fix.** Name the folder: `npm create @tangebricks@latest my-app`.

### `--preset` or `--no-install` seem to be ignored

**Cause.** npm passes on only what comes after `--`. An option before it is npm's, not the command's.

**Fix.** Put every option after `--`:
`npm create @tangebricks@latest my-app -- --preset b2b-workspace-app --no-install`. An unknown preset name is refused
with `unknown preset "<name>"; the presets are: ...`.

### npm warns about install scripts for `esbuild` and `workerd`

**Symptom.** npm 11 warns during the install that `esbuild` and `workerd` have install scripts not covered by
`allowScripts`, or that their install scripts were skipped.

**Cause.** npm now asks a project to list the packages allowed to run install scripts. The app's `package.json` lists
none.

**Fix.** Nothing: the warning is safe. Both packages get their program from a platform-specific optional dependency
that npm installs anyway; the install script only checks that it is there. To approve them, run
`npm approve-scripts esbuild workerd` in the app's folder, then `npm rebuild esbuild workerd`.

### `npm create @tangebricks@latest` makes an older release

**Cause.** npm caches package information, so right after a release `latest` can still resolve to the previous
version for a while. While a release candidate is out, the newest code is on the `next` tag, not `latest`.
`npm view @tangebricks/create dist-tags` shows both.

**Fix.** Ask for the version you want, such as `npm create @tangebricks@0.6.0 my-app`, or
`npm create @tangebricks@next my-app` for a release candidate. Run `npm cache clean --force` if `latest` still looks
old.

### `npm install exited ...`

**Symptom.** `npm install exited <code>. The app is written; run npm install in <folder>, then npm run dev.`

**Cause.** The files were written, then `npm install` failed (often the network or the npm registry).

**Fix.** Do what it says: `cd` into the folder, run `npm install`, then `npm run dev`.

## Running it locally

### `/readyz` answers 503

**Symptom.** `GET /readyz` answers 503 with `{ "ok": false, "checks": { ..., "migrations": "pending: <names>" } }`.

**Cause.** `/readyz` answers 200 only once every migration listed in `MIGRATIONS` (in `src/index.ts`) has run on the
database. `npm run dev` applies them to the local D1 first; a database that was never migrated, or a migration you
added, shows as pending. `mismatched: <names>` means a migration that ran differs from the file now in `migrations/`.
The migration of one of your own tables also shows as pending while the table lacks a column that `src/entities.json` names.

**Fix.**

- Locally, stop and start `npm run dev` again: it applies new migrations before it starts the Worker.
- Deployed, run `npm run deploy`: it applies only new migrations.
- When you add a migration file, add its name to `MIGRATIONS` too, or `/readyz` will not wait for it.
- Never edit a migration that has already run. Add a new one instead.

### `npm run dev` starts on 8788 with old settings

**Symptom.** `npm run dev` says it is ready on `http://localhost:8788` (or a later port) instead of 8787, and
`http://localhost:8787` still answers, but with the settings, secrets or code of an earlier run.

**Cause.** An earlier `npm run dev` did not stop cleanly, most often on Windows after the terminal window was closed
or Ctrl+C reached only part of the process tree. Its `workerd` process still holds port 8787, so the next run takes the
next free port.

**Fix.** Find the process that listens on 8787 and stop it, then run `npm run dev` again.

On Windows, in PowerShell:

```powershell
Get-NetTCPConnection -LocalPort 8787 -State Listen | Select-Object OwningProcess
Get-Process -Id <OwningProcess>          # expect workerd
Stop-Process -Id <OwningProcess>
```

Or in Command Prompt: `netstat -ano | findstr :8787` shows the process id in its last column, and
`taskkill /PID <pid> /F` stops it. On macOS or Linux, `lsof -nP -iTCP:8787 -sTCP:LISTEN` shows the process id, and
`kill <pid>` stops it.

### Workers AI calls fail under `npm run dev`

**Cause.** `npm run dev` runs `wrangler dev --local` with remote bindings off, so it needs no Cloudflare login. Workers
AI has no local version, so the `reference-ai-saas` LLM gateway's calls fail there.

**Fix.** Run `npx wrangler login`, then `npx wrangler dev` instead of `npm run dev`. The AI calls then run on your
account and are billed to it (see [Workers Free vs Paid](workers-free-vs-paid.md#workers-ai)).

### Where is my sign-in code?

**Cause.** With no email provider configured, sign-in codes and links are stored in the app's own outbox, in D1. Nothing
leaves the app.

**Fix.** Look in the terminal running `npm run dev`. An app made by `npm create @tangebricks` has
`PX_DEV_PRINT_SIGNIN_CODES=true` in `.dev.vars`, so each code sent is printed there once:

```text
Sign-in code for you@example.com: 123456
```

The switch is for local use only. It lives in `.dev.vars`, never in `wrangler.jsonc`, and the app ignores it when
`PX_ENVIRONMENT` is `production`; never set it on a deployed Worker. Without it, no code is ever logged.

The outbox can also be read directly. `npm create` puts a random `POC_ACCESS_KEY` in `.dev.vars` (for an app made
another way, set a long random one there and restart `npm run dev`):

```sh
curl "http://localhost:8787/api/message-outbox?recipient=you@example.com" -H "x-poc-key: <your POC_ACCESS_KEY>"
```

A deployed app with no email provider keeps its codes there too. To read them, give it a long random key of its own with
`npx wrangler secret put POC_ACCESS_KEY --env staging`, then use the same command with the app's address and that key.

To send real mail, configure a provider: see [Email](email.md).

### Users don't get the sign-in email

**Symptom.** On a deployed app, asking for a sign-in code (or a reset or sign-in link) answers 200, but no mail
arrives.

**Cause and fix.** Open the app's `/readyz` and read its `email` field ([Email](email.md#is-mail-being-delivered)):

- **`"provider": "outbox"` with a `warning`.** No provider is set up: the mail is stored in the app's database and
  delivered to nobody. Set one up as [Email](email.md) explains (`PX_EMAIL_PROVIDER` and its settings).
- **A `problem`.** A provider is chosen but cannot send, and nothing is sent. `EMAIL_BINDING_MISSING`: the Worker has
  no `send_email` binding named `EMAIL`; add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc` and deploy
  again. `PX_EMAIL_FROM_MISSING_OR_INVALID`: set `PX_EMAIL_FROM` to one address. `UNKNOWN_PROVIDER`: check the spelling
  of `PX_EMAIL_PROVIDER` (`cloudflare`, `zeptomail` or `outbox`). `PX_EMAIL_CREDENTIALS_MISSING`: ZeptoMail needs its
  token. Any other `PX_EMAIL_..._INVALID` or `..._REFUSED`: that setting is not valid JSON or has a value the provider
  refuses (for example a `fromName` with a line break); [Email](email.md) lists what each one takes.
- **`"delivered": true`, and still no mail.** The provider took it. Look in the spam folder first; mail from a domain
  without SPF, DKIM and DMARC often lands there ([the sender domain](email.md#the-sender-domain-spf-dkim-and-dmarc)).
  Then read the Worker's logs (`npx wrangler tail`) while you ask for a code again: a failed send logs a line with
  the provider's error code. With Cloudflare Email Sending on Workers Free, `CLOUDFLARE_E_RECIPIENT_PLAN_RESTRICTED`
  means the recipient is not a verified destination address: verify it, or move to Workers Paid
  ([Cost](email.md#cost)).

## Signing in

### `403 PASSWORDS_DISABLED`

**Symptom.** A password sign-up or sign-in answers 403
`{ "error": { "code": "PASSWORDS_DISABLED", "message": "...", "methods": "/api/auth/methods" } }`.

**Cause.** core-auth's `authProfile` setting is `"free"`, the default and what both templates use. On `free`, every
password route is off: sign-up and sign-in use an emailed code, a sign-in link, passkeys, or GitHub and Google.
Password hashing does not fit the Workers Free CPU limit, so passwords need `authProfile: "paid"` and Workers Paid.

**Fix.** Sign in with an emailed code, as the message says: `POST /api/auth/email-otp/send-verification-otp`
`{ "email", "type": "sign-in" }`, then `POST /api/auth/sign-in/email-otp` `{ "email", "otp" }`. `GET /api/auth/methods`
lists what is on. To allow passwords, set `authProfile: "paid"` and run the app on
[Workers Paid](workers-free-vs-paid.md).

### `429 RATE_LIMITED` on sign-up or sign-in

**Symptom.** 429 `{ "error": "Too many requests", "code": "RATE_LIMITED", "retryAfter": <seconds> }` with a
`Retry-After` header.

**Cause.** core-auth limits each auth route per IP and per email address. Some of them:

| Route | Limit |
|---|---|
| Send an emailed code | 10 an hour per IP, 5 an hour per email |
| Sign in with an emailed code | 20 per 10 minutes per IP, 10 per 10 minutes per email, 30 a day per email |
| Password sign-up | 5 an hour per IP, 5 an hour per email |
| Password sign-in | 20 per 10 minutes per IP, 10 per 10 minutes per email |

Better Auth's own limiter adds these, counted per IP and per route in each Worker instance's memory, whenever the
request carries Cloudflare's client address (`cf-connecting-ip`):

| Route | Better Auth's limit |
|---|---|
| `/sign-in/*` (an emailed code, a link, a password) and `/sign-up/*` | 3 per 10 seconds |
| `/change-password`, `/change-email` | 3 per 10 seconds |
| `/request-password-reset`, `/send-verification-email`, `/forget-password/*` | 3 per 60 seconds |
| Send or check an emailed code (`/email-otp/*`) | 3 per 60 seconds |
| Open a sign-in link (`/magic-link/verify`, also behind `POST /api/auth/magic-link/confirm`) | 5 per 60 seconds |
| Any other `/api/auth/*` route | 100 per 10 seconds |

So signing in with a code allows a burst of 3 tries in 10 seconds from one IP. These limits are fixed in the code: the
first two rows and the last in `packages/sdk/src/better-auth-hardening.ts`, the emailed-code and sign-in-link rows in
Better Auth's email-OTP and magic-link plugins. `PX_RATE_LIMITS` does not change them. Testing from one machine reaches them quickly; wait 10 seconds between sign-in tries and a
minute between code requests.

**Fix.** Wait for `Retry-After`. To change a limit for your app, set `PX_RATE_LIMITS` to a JSON object keyed by bucket
name, for example `{"auth-otp-send-account":{"limit":10,"windowSeconds":3600}}`. The bucket names are in
`bricks/core-auth/brick.manifest.json` (`rateLimits`).

Locally, an app made by `npm create @tangebricks` already has generous limits: its `.dev.vars` sets every core-auth
bucket to 1000 a minute in `PX_RATE_LIMITS`. The deployed app keeps the brick's own limits.

To clear a local app's counters at once, stop `npm run dev` and empty the limit tables in the local D1:

```sh
npx wrangler d1 execute DB --local --command "DELETE FROM px_rate_limits"
# only when the app has the edge-traffic-armor brick:
npx wrangler d1 execute DB --local --command "DELETE FROM arm_rate_limits"
```

Both tables hold only counters, so emptying them loses nothing else.

### `503 RATE_LIMIT_UNAVAILABLE`

**Cause.** The limiter could not count: its table (`px_rate_limits`) is missing or D1 failed. Auth limits fail closed,
so the request is refused rather than let through.

**Fix.** Apply the migrations (see [`/readyz` answers 503](#readyz-answers-503)). On a deployed app, check that D1 is
reachable.

## Payments

### Payment routes answer `503 NOT_CONFIGURED`

**Cause.** No payment provider, or no currency, is configured. This is the default: the wallet and plans work, and
purchases say payments are not configured. A configured provider that lacks a secret or a setting answers the same, and
names only what is missing.

**Fix.** Nothing, unless you are trying payments. Payments are in beta and tested in test mode only: see
[Payments (beta)](payments-beta.md).

### `503 NOTIFY_URL_UNAVAILABLE`

**Cause.** The app's address is one no payment provider can reach (localhost, an IP address, a name without a dot), so
no order is created.

**Fix.** Set the `publicOrigin` setting to the app's public `https://` address. See [Payments (beta)](payments-beta.md).

## Agents and MCP

### `/mcp` is not mounted

**Symptom.** The app has no `/mcp` route. Assembly or eject printed:
`mcp: /mcp is not mounted: public-api-keys can authenticate MCP callers, but every tool call must be audited and no
enabled first-party brick provides "audit-logging" (auditRecorder) (enable one of: audit-trail)`.

**Cause.** An app serves `/mcp` only with both `public-api-keys` and `audit-trail`. Without `public-api-keys` there is
no `/mcp` at all, and no message.

**Fix.** Enable both bricks. The two `npm create` templates have both. See
[MCP on your app](mcp-on-your-app.md#when-it-is-mounted).

### `validate_blueprint` warns `NO_AGENT_ACCESS`

**Symptom.** Over Studio's MCP server, `validate_blueprint` answers with a warning `NO_AGENT_ACCESS`: "No other agent or
program can reach this app: it has no API keys and no /mcp."

**Cause.** The blueprint stores data (it has entities) but enables neither `public-api-keys` nor `audit-trail`. It is
a warning, not an error: the app still builds and deploys.

**Fix.** If anything outside the app should use it, enable `public-api-keys` and `audit-trail`. Otherwise ignore it.

### `/mcp` answers 401, 403 or 429

- **401:** no `Authorization: Bearer <key>` header, or the key is wrong, revoked or expired. A cookie is never read.
- **403:** the request carries an `Origin` that is neither the app's own nor in `PX_ALLOWED_ORIGINS`. A tool call can
  also answer 403 `API_KEY_SCOPE` (a read-only key tried a write) or `FORBIDDEN_PERMISSION`.
- **429 `RATE_LIMITED`:** more than 120 MCP requests a minute for one key. Wait for `Retry-After`, or change the
  `mcp-key` bucket with `PX_RATE_LIMITS`.

See [MCP on your app](mcp-on-your-app.md#rules) for every rule, and [MCP setup](mcp-setup.md) for the client config.

### Studio's MCP server answers `PROPOSAL_REQUIRED` or `APPROVAL_REQUIRED`

**Cause.** These are the owner's gates, not failures. An agent's edit that touches a money brick, is destructive,
upgrades a brick, or reaches a live production deployment must be a proposal that an editor accepts in Studio
(`PROPOSAL_REQUIRED`). A deploy by an MCP token waits for a person's approval (`APPROVAL_REQUIRED`).

**Fix.** Accept the proposal, or approve the deploy, in Studio, then let the agent retry. See
[How changes go live](how-changes-go-live.md#an-app-built-in-studio-or-over-mcp).

## The database

### `D1_ERROR: Network connection lost` and other temporary D1 errors

**Symptom.** A request fails now and then with a D1 error such as `Network connection lost.` or `... storage caused
object to be reset.`, and works when tried again.

**Cause.** D1 restarted or lost its connection for a moment. Cloudflare marks these errors as safe to retry. The
wallet balance, the audit listing and the session lookup retry them already; your own queries do not.

**Fix.** Wrap your own reads in `withD1Retry` from `@tangebricks/sdk`. Wrap a write only if replaying it changes
nothing. `D1 DB is overloaded` is not temporary: make the queries cheaper or spread the load. See
[D1 limits and temporary errors](d1-limits.md).

## Deploying

### Several Cloudflare accounts

**Symptom.** `npm run deploy` stops with a wrangler message, then: "Is wrangler logged in (`npx wrangler login`, or
CLOUDFLARE_API_TOKEN)? If your login reaches several Cloudflare accounts, set CLOUDFLARE_ACCOUNT_ID to the one to
deploy to."

**Cause.** wrangler cannot ask which account to use while `npm run deploy` runs, or it is not logged in.

**Fix.** Run `npx wrangler login` once. If the login reaches several accounts, set `CLOUDFLARE_ACCOUNT_ID` to the one to
deploy to, then run `npm run deploy` again. It is safe to run again: it reuses the database and keeps the secrets.

### `deploy: wrangler is not installed here`

**Cause.** The app was created with `--no-install`, or `npm install` did not finish.

**Fix.** Run `npm install` in the app's folder, then `npm run deploy`.

### `still to set (the app needs them)`

**Cause.** `npm run deploy` deployed, but the app needs secrets that only you can provide.

**Fix.** Set each one it names with the command it prints (`npx wrangler secret put <NAME> --env <env>`): staging and
production each need their own.

### `wrangler.jsonc has no env blocks`

**Cause.** The app was made with `npm create` before staging and production came in, so `npm run deploy` has no env
to deploy to. It ran nothing.

**Fix.** Add the two env blocks by hand: [How changes go live](how-changes-go-live.md#an-app-created-before-staging).

### `could not take a restore point`

**Cause.** `npm run deploy` reads a D1 Time Travel bookmark before it migrates a database that already existed, and
wrangler could not read one (a network error, or a token without D1 access). It stopped before migrating or deploying.

**Fix.** Run `npm run deploy` again. If it keeps failing, run the command it names
(`npx wrangler d1 time-travel info <database> --env <env> --json`) to see wrangler's own error.

### `refused, nothing was run: staging must never reach production`

**Cause.** In `wrangler.jsonc`, `env.staging` names the same D1 database (id or name) or the same Worker as
`env.production`, so a staging deploy would migrate or replace production.

**Fix.** Give staging its own: `"name": "<app>-staging"`, and a `d1_databases` entry with
`"database_name": "<app>-staging"` and `"database_id": "REPLACE_AT_DEPLOY"`. The next `npm run deploy` creates it.

### Error 1102 on sign-in

**Cause.** The Worker went over its CPU time for a request. A password hash takes about 155 ms of CPU, far over the
Workers Free plan's 10 ms, and Cloudflare stops a Worker that keeps exceeding it.

**Fix.** Use the passwordless `free` auth profile, or move the account to Workers Paid. See
[Workers Free vs Paid](workers-free-vs-paid.md).

### A Tangebricks deploy answers `503 this deployment has no access key configured`

**Cause.** A Worker deployed by Studio or the repository's provisioner (not by `npm run deploy`) sits behind an access
key gate. It fails closed: with no `POC_ACCESS_KEY` secret, or one shorter than 16 characters, every request that needs
the key is 503. With a key set, a request without the right `x-poc-key` header is 401 `unauthorized`. In public app
mode, `/api/*`, `/healthz` and `/mcp` skip the key.

**Fix.** Deploy again through Studio or the provisioner, which sets the key. An app made with `npm create`, or ejected,
has no such gate.

## Upgrading

### `could not read the registry; nothing was changed`

**Cause.** `npx @tangebricks/cli@latest upgrade` asks the registry through npm (`npm view`, `npm pack`), and npm could
not reach it, or the package it names is not on it.

**Fix.** Check the network, and that your `.npmrc` points at a registry that has the `@tangebricks` packages. Run the
command again; it changed nothing.

### `refused, nothing was changed: commit or stash the changes to ...`

**Cause.** The app is in a git repository and a file the upgrade would write has uncommitted changes.

**Fix.** Commit or stash them, then run `--apply` again: `git diff` then shows exactly what the upgrade changed.

### A brick is `refused`, `held back` or `waits`

**Cause.** A refused move is a major, a 0.x minor or a prerelease move; a held-back brick needs something the command
does not write, or adds a destructive migration; one that waits cannot be installed by npm until another package moves.

**Fix.** For a refused one, read its notes and run again with `--accept-major <brick>`. A held-back one is taken by
hand: [Upgrading an app](upgrading-an-app.md#a-brick-held-back). For one that waits, run the command the dry run ends
with, or clear what it names as in the way ([Moves that go together](upgrading-an-app.md#moves-that-go-together)).

### The upgrade is written but the app no longer type-checks

**Cause.** A newer release changed something the app's code uses (usually after an accepted major).

**Fix.** Fix the errors the command listed, using the release notes it printed, or undo the upgrade with git.

## Finding a request

### Find a failing request by its ID

Every response of the app carries an `x-request-id` header, on every status: 404s, refusals, `/readyz` and `/mcp`
included. A caller may send its own `x-request-id` (8 to 128 letters, digits, `.`, `_`, `:` or `-`) and gets the same
one back; anything else is replaced with a fresh ID.

1. Read the ID from the response: `curl -i https://<your-app>/api/...` prints it with the other headers, and a browser
   shows it in the developer tools' Network tab (the app lets allowed cross-origin callers read it too).
2. Open the Worker in the Cloudflare dashboard (**Workers & Pages**, then the app's Worker), go to its
   **Observability** tab, and search the logs for the ID. While you reproduce the problem, `npx wrangler tail` shows
   the same lines live.
3. A response with status 400 or more, or a thrown error, has one JSON line:

   ```json
   {"level":"warn","event":"request_failed","requestId":"3f1c...","method":"GET","route":"/api/workspaces/:id","status":401,"errorCode":"UNAUTHORIZED","workspaceId":"ws_...","cfRay":"8f1e...-SIN"}
   ```

   `level` is `warn` for a 4xx and `error` for a 5xx or a thrown error. `route` is the route's pattern, never the path
   the caller sent (`unknown` when no route matched). `errorCode` is the `code` of the app's JSON error body, or the
   name of a thrown error. `workspaceId` is there once the workspace was checked. The line never holds an error
   message, a header, the query string or a body, so it carries no token, code or email. A successful request writes
   no extra line; Workers Logs still records its invocation.

Workers Logs are on by default. If your app has none, check `observability` in `wrangler.jsonc`; the
[observability runbook](runbooks/observability.md) says how logs are turned on and off and what they cost.
To send unhandled errors to Sentry or a similar service as well, see
[Send errors to Sentry or another service](runbooks/observability.md#send-errors-to-sentry-or-another-service).

## Still stuck

- Security problems: report them privately as [SECURITY.md](../SECURITY.md) says.
- Anything else: open an issue, with the command, the full message, the response's `x-request-id`, and your Node and
  wrangler versions.
