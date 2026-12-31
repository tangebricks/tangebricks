# Live deploy: Studio's real path, proved against your account

Studio deploys to your Cloudflare account through one path: the real Cloudflare REST client
(`createHttpCloudflareApiClient` in `packages/deploy/src/http-control-plane.ts`). MCP's `deploy_plan` and `deploy_apply` call
Studio's own routes, so they use the same path. The in-memory fake (`MockCloudflareControlPlane`) is for tests only. Studio
uses it only when `PX_DEPLOY_CLIENT=fake` and `PX_ENVIRONMENT` is `test` or `development`; with any other `PX_ENVIRONMENT`
(production, preview, unset) that setting is refused.

`scripts/live-studio-deploy.ts` proves this path end to end against a real account. It runs Studio's API in-process with the
real client, drives Studio's own routes, records the evidence and removes everything it created.

## The token

Create a scoped API token, either an account token or a user token under My Profile; both work. Give it these permissions on
the one account you deploy to:

| Permission | Why |
|---|---|
| Account Settings: Read | Read the account's name, and probe the token |
| Workers Scripts: Edit | Upload Workers, set their secrets, Cron Triggers and workers.dev address, register Workflows |
| D1: Edit | Create the environment databases, run migrations, store graphs, fund and read the test wallet |
| Queues: Edit | Create the queues a brick declares. The proof's bricks declare none, but step 1 requires this permission, and the account must have Queues available (`GET /queues` answers 200): a token or account without it is refused at connect |

Workers Routes is not needed: the proof uses only `*.workers.dev` addresses.

The account needs a workers.dev subdomain. Neither Studio nor the script creates it. If it is missing, the deploy stops with
`NO_WORKERS_DEV_SUBDOMAIN`. To add one, open the dashboard, go to Workers & Pages > Overview, choose a subdomain and save.

Studio verifies a token by asking Cloudflare. It tries `GET /accounts/{id}/tokens/verify` first, then
`GET /user/tokens/verify` for a user token. It reads the token's permission groups when the token may read its own policies.
Otherwise (a user token, or an account token that may not read its policies) it makes one harmless read per capability
(account, Workers scripts, D1, queues). A read shows only that the permission group is there with at least Read: the report
says `verifiedBy: "read-probe"` and marks Workers Scripts, D1 and Queues Edit as unconfirmed, and they are confirmed by the
first deploy. A refused read (401/403) names the missing permission; a 400/404 says that capability is unavailable on the
account (for example Queues not enabled). A 5xx or a network failure is never read as a verdict on the token: Studio answers
502 `CLOUDFLARE_UNREACHABLE`, and a recheck never marks a token revoked on such an answer.

## The env file

Keep it outside the repository. Node loads it, and the script never prints a value from it.

```
CLOUDFLARE_ACCOUNT_ID=<32 hex>
CLOUDFLARE_API_TOKEN=<the scoped token>
PX_TELEMETRY_SECRET=<Studio's root secret, 16+ characters>
# optional, for step 6: a token you have already revoked
CF_REVOKED_TOKEN=<a revoked token>
```

## The commands

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --revoked-token-env CF_REVOKED_TOKEN
```

`pnpm live:studio-deploy -- --state-dir <folder>` is the same command. Without `--env-file`, the variables must already be in
the environment.

The run takes these steps:

1. It signs up a throw-away Studio owner in a local Studio database. It connects the token through
   `POST /api/orgs/:org/cloudflare-tokens/verify-and-save` and requires `active` with every permission granted.
2. It creates the project `tangebricks-test-<8 hex>` from `INVOICE_FLOW_BLUEPRINT` (multi-workspace, credit-wallet,
   dynamic-entities) with oidc-verify as its identity (production refuses the stub). It also adds a stored graph
   `trigger.manual -> credit-wallet.debit`. The core-auth identity has its own proof, `--blueprint core-auth` (below).
3. It plans and deploys preview (`/environments/preview/plan`, `/deploy`), then production (`/production/plan`,
   `/promote`). Each address must answer `/healthz` with the access key.
4. It redeploys both. Each redeploy must report `action: noop` with `changes: []`, and the write guard must log no write call.
5. It funds a test workspace's wallet in the production D1 over REST, then starts a signed `POST /__px/workflow-runs`. The
   wallet must be debited exactly once by the real executor. A run with no workspace must get 400 `NO_WORKSPACE`, and a run
   with a bad workspace 400 `BAD_WORKSPACE`. Neither may debit anything.
6. With `--revoked-token-env`, verify-and-save must refuse the revoked token, and an upload made with it must be refused by
   Cloudflare.
7. It tears down everything in the ledger, then lists the account to check that nothing with its prefix is left.
8. It writes the evidence. Each file is checked for every secret before it is written. A pass becomes the canonical
   `evidence/deployed/studio-deploy-result.json` and `studio-deploy-calls.json` (the previous pair moves to `attempts/`). A
   failure is written to `attempts/` only and never replaces a passing result. The result file carries the calls file's sha256,
   so the integrity record covers both. The script then records the results in `evidence/deployed/integrity.json`, as
   `pnpm evidence:record-live` would. Run `pnpm readme:generate` after it.

Step 6 needs a token that differs from `CLOUDFLARE_API_TOKEN`. Before any upload with it, the script asks Cloudflare to verify
it at both endpoints. If Cloudflare says it is active, the step stops and nothing is uploaded with it. A Global API Key (37 hex
characters) is refused before anything is sent.

The command exits 0 only when every step passed and the teardown left nothing.

### The core-auth preview proof (`--blueprint core-auth`, story 1.19)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint core-auth
```

It proves the safe secrets path for an agent-built preview, on the same guard, ledger, prefix and evidence rules:

1. It connects the token as above, then applies a core-auth blueprint (multi-workspace, core-auth as the identity,
   dynamic-entities). Nobody stores a secret: `BETTER_AUTH_SECRET` is generated by Studio, and the GitHub credentials are
   optional. It issues an MCP token with the default agent scopes (`read`, `edit`, `deploy`; never `connect`).
2. As that MCP token, `deploy_apply` to preview must be refused with `APPROVAL_REQUIRED`, and the message must name
   `generate BETTER_AUTH_SECRET`.
3. The owner approves in Studio. The agent's retry with the `approvalId` deploys. The bundle imports `node:crypto`
   (better-auth), so the upload's `compatibility_flags` hold `nodejs_compat`; the address must answer `/healthz`.
4. A user signs up and signs in by email on the deployed preview (`/api/auth/sign-up/email`, `/api/auth/sign-in/email`).
5. The value Studio generated is read from the run's own local vault. No Studio answer the run received (HTTP or MCP) may
   hold it, and it is added to the secrets every evidence file is checked against.
6. It tears down and writes `evidence/deployed/studio-core-auth-result.json` and `studio-core-auth-calls.json` as above. The
   invoice-flow evidence is left alone.

### The public reference app proof (`--blueprint reference-ai-saas`, story 3.1)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint reference-ai-saas
```

It proves that a stranger can open a deployed app and sign up, with no access key:

1. It connects the token as above, then applies the `reference-ai-saas` starter template as Studio ops: core-auth as the
   identity, multi-workspace, the AI-SaaS bricks, and its `public/` landing page (a `set_assets` op).
2. The owner deploys preview. Studio generates `BETTER_AUTH_SECRET` on the owner's own deploy, uploads the landing page
   with Cloudflare's direct-upload flow, and uploads the Worker in public mode (see [Public app mode](#public-app-mode)).
   `/healthz` must answer without the key.
3. A browser-like client that never sends the key, holds cookies and sends an `Origin` on writes:
   - loads `GET /` (it must be the template's page, byte for byte) and `/app.js`;
   - is refused on `/api/workspaces` with no session (401, from the identity guard);
   - signs up with a fresh email, signs out, signs in (a session cookie), reads `/api/auth/me`, creates a workspace and
     sees it listed;
   - is refused on the graph Workflow trigger (`POST /__px/workflow-runs`) and on `/readyz` (401: they keep the key);
   - story 3.8 (step 4a): creates a full and a read-only API key in its workspace with its cookie session. A second agent
     (the official MCP client, holding only a key, never the access key or a cookie) connects to the app's `/mcp`, lists
     the tools, creates a `sample_usage_entries` row through `create_sample_usage_entries` and reads it back through
     `get_sample_usage_entries`; with the read-only key it sees no write tool and its create is refused (403 `API_KEY_SCOPE`).
     This is benchmark line 12, judged by the same code (`scripts/lib/mcp-second-agent.ts`), and it must pass. The same
     read over plain HTTP with the key must answer the same; `/mcp` with no key, or with only the session cookie, must
     answer 401; the owner's audit log, counting only the rows the app wrote itself (`via_capability`), must hold an
     `mcp.tool_call` attempt row and an outcome row (tool, status, key id) for each call, and never a key. Both keys join the secrets the evidence is checked against;
   - story 3.9 (still step 4a): `pnpm app:audit --json <app>` ([the API-key audit CLI](app-audit-cli.md)) runs once with
     each key in `APP_API_KEY` and must list exactly the calls the second agent made with that key (tool and status:
     the full key's create and read, the read-only key's refused create), read through the app's own
     `GET /api/audit/events?actor=self`. This is benchmark line 11, judged by the same code
     (`scripts/lib/app-audit-check.ts`), and it must pass; the evidence records each key's listing (`steps.mcp.auditCli`),
     never a key;
   - story 3.3: asks for a password reset (an unknown email must get the same answer). The script reads the reset mail
     from the app's outbox (`GET /api/message-outbox`, omnichannel-outbound) with the preview's access key; without the
     key the read must answer exactly like a path that does not exist. Each emailed link must be the app's page with the
     token only in its fragment (`/#reset-token=`, `/#magic-token=`). The client posts the reset token with a new
     password (a second use is refused) and signs in with it (the old password is refused). A fresh client asks for an
     email sign-in link; a cross-site confirm is refused (403), the confirm from the app's origin signs in once (a session
     cookie, `/api/auth/me`), a second use is refused, and the new password still signs in afterwards. No real mail is
     sent: the outbox stores it in the app's D1. Every token, link and password joins the secrets the evidence is
     checked against, and no mail body is written to the evidence.
4. An unchanged redeploy must be `noop` with no write call (the assets are part of the fingerprint).
5. The landing page is changed (`set_assets`), preview is redeployed, and `GET /` must serve the new HTML.
6. It tears down and writes `evidence/deployed/studio-reference-app-result.json` and `studio-reference-app-calls.json`.

The email is new on every run (`user-<random>@tangebricks.test`), and the run signs up once, so a repeat stays inside
core-auth's sign-up limit (5 per hour per IP). The run also records the security headers `GET /` was served with.

### The upgrade drill (`--blueprint reference-ai-saas --upgrade-check`, story 6.1)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint reference-ai-saas --upgrade-check --foreign-ledger <path-outside-repo>/<other-run>/ledger.json
```

The tracer of brick upgrades: two releases, one upgrade, one rollback. It makes no model call (llm-gateway runs with
`dailyCallCap` 0, checked in the deployed build) and no payment, so it refuses `--llm-check`, `--payment-check` and
`--plan-check`.

How two versions exist: before connecting, the command clones the repository's committed HEAD into a temporary folder
outside it and prepares and cuts two releases there with `pnpm release:prepare`'s and `pnpm release`'s own code (local
tags in the clone only; nothing is pushed, and the repository itself gets no tag and no file). Release A is HEAD; release B is A plus a version-only patch release of
one reference-app brick (`audit-trail`). Each release is checked out as its own source tree. Studio runs on A's catalog,
then on B's, over the same Studio state, and every build is bundled with the brick sources of the release its own lock
names (a build no release holds is refused, never bundled). The major the drill must see refused is simulated: B's catalog
with that brick at the next major, served by Studio but never released, built or deployed. The clone is removed at the
end, on failure and on Ctrl+C.

1. A is deployed to preview and promoted to production. The checks: `/healthz`, the landing page, a user signs up and
   creates a workspace, then a fresh client signs in as that user and lists the workspace.
2. Studio on B: `GET .../environments/production/upgrades` must show the brick's patch (A to B) and the reviewed change
   that applies it. An agent with an MCP token sees the same in `deploy_plan` and proposes it with `apply_ops`; the owner
   accepts the proposal, deploys preview and promotes. The checks pass again, production's lock is B, the uploaded bundle
   changed, and between A's build and B's only the lock (`project.json`) and generated files differ (0 hand-merged files).
3. Studio on the simulated major: the agent's `deploy_apply` and the owner's deploy are both refused with
   `UPGRADE_MAJOR_REQUIRES_ACK`; no environment changes and no write reaches Cloudflare.
4. Studio back on B: production is rolled back to A's deployment (code only; no data restore). The checks pass, the lock,
   build and uploaded code are A's again, the user and workspace made at A are still there, and the patch shows as
   available again.
5. It tears down and writes `evidence/deployed/studio-upgrade-drill-result.json` and `studio-upgrade-drill-calls.json`
   (workers.dev subdomain and account redacted; every token, password and cookie refused in them).

### The rollback drill (`--blueprint reference-ai-saas --rollback-check`, story 6.4)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint reference-ai-saas --rollback-check --foreign-ledger <path-outside-repo>/<other-run>/ledger.json
```

It proves both kinds of [rollback](#rollback-code-by-default-data-on-request) on a real account. It makes no model call
(llm-gateway runs with `dailyCallCap` 0), no payment and no R2 write, and it uses two D1 databases (preview and
production). It runs on its own: `--upgrade-check`, `--llm-check`, `--payment-check` and `--plan-check` are refused with it.

The releases are cut as for the upgrade drill, in a temporary clone of the committed HEAD. B is a minor release of
`audit-trail` that also adds one additive migration, a nullable column `audit_events.rollback_drill_note`. This is a
test-only fixture patch: it exists only in the clone and is never released.

1. A is deployed to preview and promoted to production. A user signs up and creates a workspace: this is the row written
   before the bookmark.
2. Studio runs on B. The owner applies the upgrade, deploys preview and promotes. Production's promotion takes the D1 Time
   Travel bookmark before B's migration runs. The column must then be in production's schema (read with a `SELECT` on
   `sqlite_master` over REST). A second workspace is created: the row written after the bookmark.
3. (a) Code rollback to A, the default. The dry run must say `kind: "code"` and `dataKept: true`, and must note that older
   code runs on the newer, additive schema. After the rollback, production must run A's lock, build and uploaded code.
   Both workspaces and the column must still be there, and no restore call may have been sent.
4. Forward deploy: production is promoted again from preview, which is on B. It must succeed without running B's
   migration a second time. Production must be on B again with its column, and both workspaces must be there.
5. An agent asks over MCP for the data restore (`deploy_apply` with `rollbackTo` and `restoreData`). The answer must be
   `APPROVAL_REQUIRED`, its message must state the loss window, and nothing may be written.
6. (b) The owner's data restore to A.
   - The dry run with `restoreData` must show the loss window ("Restoring data loses every write made since HH:MM UTC on
     YYYY-MM-DD (... ago).").
   - Without `confirmDataLoss` the restore must be refused with 422 `DATA_RESTORE_CONFIRMATION_REQUIRED`, with nothing
     written.
   - With `confirmDataLoss: "production"`, Studio first asks Cloudflare for the bookmark at the restore point's time (a
     read), then rolls the code back, then sends exactly one restore call.
   - Afterwards the workspace written after the bookmark must be gone, the one written before it must remain, the column
     must be gone, and the checks (health, landing page, sign-in) must pass.
7. A rollback back to B's first production deployment must be refused with 422 `ROLLBACK_TARGET_NEEDS_MIGRATIONS`, because
   B's migration is no longer in the database. Nothing may be written.
8. Forward deploy again: the promotion must run B's migration again, so the column is back. The workspace written before
   the bookmark must still be there and the one written after it must still be gone.
9. It tears down and writes `evidence/deployed/studio-rollback-drill-result.json` and `studio-rollback-drill-calls.json`.
   The workers.dev subdomain and account are redacted, and every token, password and cookie is refused in them.

The run's write guard allows a Time Travel restore only in this drill, only in its data-restore phase, and only of the
production database the run created.

### The eject drill (`--blueprint reference-ai-saas --eject-check`, story 6.6)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint reference-ai-saas --eject-check --foreign-ledger <path-outside-repo>/<other-run>/ledger.json
```

It proves that an app running on Tangebricks can be [ejected](eject.md) and take over its own database. It makes no
model call (llm-gateway runs with `dailyCallCap` 0, checked in the deployed build and in the ejected entry), no payment
and no R2 write, and it uses one D1 database (preview's). It runs on its own: every other drill and check is refused with
it. It needs `npm` on the machine and the npm registry (the ejected folder is installed with `npm ci`).

1. The reference app is deployed to preview through Studio. A user signs up and creates a workspace.
2. The project is exported from Studio and ejected to a temporary folder outside the repository. Its migrations must be
   byte for byte the ones the preview deploy ran. `npm ci --ignore-scripts` installs it.
3. Its `wrangler.jsonc` is pointed at the preview's D1 database, with the Worker name `px-tangebricks-test-<suffix>-ejected`.
   Wrangler must first list the migrations as pending, and the folder's hand-over check must fail. The hand-over
   (`adopt-database --remote`) must record every migration; a second run must write nothing; the check must then pass and
   wrangler must list nothing pending.
4. The ejected Worker is deployed with the folder's own `wrangler deploy --secrets-file` (a generated value for each
   secret the app requires; the file is deleted right after) on the same D1.
5. On the ejected Worker, `/readyz` must answer 200, the landing page must be served, the earlier user must sign in and see
   their workspace, and a new user must sign up and create a workspace that Studio's preview Worker sees too.
   `wrangler d1 migrations list` and `apply` must find nothing to apply, and both migration tables must list each
   migration once.
6. It tears down (the ejected Worker is in the ledger like everything else) and writes
   `evidence/deployed/studio-eject-drill-result.json` and `studio-eject-drill-calls.json`.

Wrangler is a separate process, so it reaches Cloudflare through a local proxy (`scripts/lib/wrangler-proxy.ts`, on
127.0.0.1) that sends every request through the run's write guard. Wrangler is given a one-run proxy token, never the API
token. npm, wrangler and the hand-over get only an allowlisted environment (PATH, HOME, USERPROFILE, SystemRoot, TEMP,
TMP, APPDATA, LOCALAPPDATA, plus the proxy's settings); nothing else from the env file reaches them. The guard reads a D1 binding under either name
(`database_id` from Studio, `id` from wrangler) and requires every id present to be one of the run's own databases.

### The import drill (`--blueprint reference-ai-saas --integration-import-check`, story 6.13)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint reference-ai-saas --integration-import-check --foreign-ledger <path-outside-repo>/<other-run>/ledger.json
```

It proves [import your own API](integration-importer.md) end to end: a public spec imported through Studio runs from a
deployed app. It makes no model call (`dailyCallCap` 0, checked in the deployed build), no payment, and uses one D1
database (preview's). It runs on its own: every other drill and check is refused with it.

The public API is **httpbin.org** by default (`--import-spec-url`, `--import-app` and `--import-operation` choose another).
Its Swagger 2.0 spec is served by the API itself (`https://httpbin.org/spec.json`), and the drill calls `GET /get`, which
only echoes the request: read-only, no auth and no key, one call (far below any limit), and a stable, widely known test
service.

1. The reference app is applied through Studio.
2. The spec URL is previewed through Studio's import route as the owner (format, operations, report).
3. A private address, the metadata address, a loopback address and a plain-http URL must be refused
   (`IMPORT_URL_FORBIDDEN` / `IMPORT_URL_NOT_HTTPS`), and a spec over 2 MiB with 413 `IMPORT_SPEC_TOO_LARGE`, all before any
   request to them.
4. The owner creates and accepts the import proposal for one operation; the project's state must hold the import; a
   workflow `import-check` (a manual trigger, then the imported node) is added.
5. The project is deployed to preview; the build must carry `project-integrations.json`.
6. One signed run of `import-check` on the deployed preview (with its access key); Cloudflare's own record of the Workflow
   run must show it complete, with the imported node's step succeeded.
7. It tears down and writes `evidence/deployed/studio-integration-import-result.json` and
   `studio-integration-import-calls.json`, redacted like every other run.

### The safe deploys drill (`--blueprint safe-deploys`)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint safe-deploys
```

It changes an app that has rows, breaks a deploy, goes back, and replaces Studio's keys, and after each step it reads the
rows with a `SELECT` on the real database. It makes six resources (two Workers, two databases, two Workflows), calls no
model, takes no payment and sends no email: the sign-in codes are read from the app's own outbox. It takes no other check.

1. **A sandbox moves to the account**, preview and production in one go. The same build must arrive, and people must be able to
   sign in on both before anything else is deployed. The sandbox's test rows stay behind, which is by design. A second deploy
   of each environment must then write nothing to Cloudflare.
2. **Fields change while preview has rows.** A text, a date, a long text and a relation are added, and the rows keep their
   values. A rename in one step deletes the old column, so it must be refused until it is confirmed. The way that keeps the
   values is a new field, a migration that copies, and then the old field's removal, which must ask too.
3. **A deploy that only runs a migration** must check that the app answers.
4. **Rules of fields change on a table with rows.** An enum gets a value, a text gets longer, money gets another currency and a
   required field becomes optional, in one deploy. The app must save the new values and the old rows must be the same. The code
   goes back alone and the older app must save a row. Then one rule gets stricter: the rows stay and the app refuses new ones.
5. **A rule gets wider on a table with 8,000 rows.** Every row must be the same, and the evidence has the time the deploy took,
   the time in the database and the rows written.
6. **A deploy fails after its migrations ran.** The drill makes it fail by answering 500 to Studio's check of `/healthz`; the
   migrations and the upload are real. The code goes back alone, with no restore, and the older app must save a row. Another
   deploy then ends, and a deploy with the plan from before it must be refused with `PLAN_OUTDATED`.
7. **The data goes back.** A field is removed and a row is written. Going back with the code alone must be refused; the restore
   must ask first. After it the field's values are there again and the later row is gone.
8. **Studio's keys are replaced** as [running-a-studio.md](running-a-studio.md) says. The saved secret and the Cloudflare token
   must open, the next deploy of both environments must work, and a session from before must still open the app.
9. **A move stops** with `MOVE_DELETES_DATA` when a migration that deletes rows is waiting, and nothing is written.
10. It tears down and writes `evidence/deployed/studio-safe-deploys-result.json` and `studio-safe-deploys-calls.json`.

After every deploy and rollback that works, `/readyz` must answer 200. If it doesn't, the drill sends the query it makes to the
database itself and reports the answer.

The run writes about 42,000 rows to D1, nearly all in step 5. A free account has 100,000 a day for all its databases, until
00:00 UTC, so run it at most twice a day there.

The run's write guard allows one kind of restore: of the preview database this run made, in step 7.

With one account it can't show an environment that is connected to another account; the evidence says so. Workers Free is
enough for every step. It gives a request 10 ms of CPU time, and if Cloudflare stops the app for that (error 1102), the drill
says that it is the plan's limit and lists the requests under `overCpuLimit`.

`scripts/test/live-safe-deploys.node.test.ts` rehearses all of it offline with the real app on the fake Cloudflare.

### The timed jobs drill (`--blueprint timed-jobs`)

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint timed-jobs
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint timed-jobs --resume
```

It shows that Cloudflare's own Cron Trigger runs the timed jobs of apps that Studio deployed. A new trigger can take up to
15 minutes to begin, so the drill is two commands: run the second about ten minutes after the first. In between both apps
stay deployed, and the state folder holds Studio's own database for that run. The second command removes everything; so does
a step that fails, and `--teardown`. It makes six resources and needs two of the account's Cron Triggers.

1. **Preview is a new app.** Nobody is asked. A schedule is due each minute, and the plan has credits due. Each slot must run
   once with none left out, and the credits must be added once.
2. **Production is an app from before its jobs ran.** It gets preview's build without the line that marks it, so its jobs are
   left off, and its rows are made months old. In all the minutes until the second command nothing may run.
3. **Production gets the current build.** Without `confirmTimedJobs` it must be refused with `TIMED_JOBS_CONFIRMATION_REQUIRED`
   and nothing uploaded. With it, the overdue slot must not be made up for, the next ones must run, and one period of credits
   must be added.
4. It writes `evidence/deployed/studio-timed-jobs-result.json` and `studio-timed-jobs-calls.json`, with the outcome and CPU time
   of each run and the database's queries by the minute.

The schedules call the app's own address, and no email, payment or model is involved. The calls must reach the app, which its
history and the tail of its Worker show. They do because Studio deploys an app with `global_fetch_strictly_public`; without that flag
Cloudflare answers a call to a `workers.dev` address of the same account with 404 (error 1042).

`scripts/test/live-timed-jobs.node.test.ts` rehearses it offline.

### Another run's resources on the same account (`--foreign-ledger`)

The run refuses to start when the account holds a `px-tangebricks-test-*` resource its own ledger does not list. When a
long-running deploy from another run lives on the same account (for example the Studio deployed by story 2.14), pass that
run's ledger:

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint reference-ai-saas --foreign-ledger <path-outside-repo>/<other-run>/ledger.json
```

The file must be a ledger: JSON with an 8-hex `suffix` and `entries`, every entry named
`px-tangebricks-test-<that suffix>-...`, and a suffix that is not this run's. Anything else stops the command before it
connects. The resources it lists as not removed are printed, then left alone: they do not stop the run, they are not
counted as left behind, and the write guard already refuses every write to them (they carry another suffix). Any other
unledgered resource still stops the run.

## Public app mode

A deployed app normally sits behind the access-key gate (`packages/deploy/src/worker/gate.ts`): every request needs
`x-poc-key`, because the test identity (`stub`) trusts a request header. An app whose identity is a real guard (core-auth,
oidc-verify) is bundled in **public mode** instead (`bundleWorker` reads the identity from the assembled `project.json`):

- **Without the key:** everything under `/api` (each brick route runs behind the identity guard, which answers 401 to a
  caller with no session; core-auth's `/api/auth/*` signs users up and in), `GET /healthz`, the app's static assets,
  and (story 3.8) exactly `/mcp`, the app's MCP server, which accepts only a bearer API key
  ([MCP on your app](mcp-on-your-app.md)).
- **Still with the key:** the signed `/__px/*` control-plane routes (the graph Workflow trigger among them), the `/poc/*`
  proof routes, `/readyz`, `/openapi.json` and every other path. The demo page is not served.
- **The stub identity is never public.** `bundleWorker` refuses `publicMode: true` with it, and the assembler and the deploy
  tool refuse static assets with it.

Cookies are core-auth's own (`hardenedBetterAuthOptions`: the request's own origin is trusted, the session cookie is
`HttpOnly`, `Secure` and `SameSite=Lax`), and the CSRF guard still refuses a cookie write from another origin.

### Static assets

A blueprint's `assets` (a template's `public/` folder, path to text) are assembled into `public/` and declared in
`wrangler.jsonc`. On deploy they are uploaded with Cloudflare's direct-upload API for Workers static assets: an upload
session with the full manifest (each file's hash and size), the buckets of files Cloudflare does not hold yet (base64, with
the session's upload token, never the API token), and the completion token in the script upload's metadata with an `ASSETS`
binding and `html_handling: "auto-trailing-slash"`, `not_found_handling: "none"`, `run_worker_first: true`.

Every request reaches the Worker first. The gate serves a GET or HEAD that is neither public nor key-only from the `ASSETS`
binding and adds `Content-Security-Policy: default-src 'self'; ...; frame-ancestors 'none'` (an asset's own CSP is kept,
with `frame-ancestors 'none'` added when missing), `X-Content-Type-Options: nosniff` and
`Referrer-Policy: strict-origin-when-cross-origin`. Cloudflare's `_headers` file is not used: it does not apply to
responses a Worker returns. A path with no asset falls through to the key check.

Assets ship only with a known, real identity: the CLI provisioner refuses them without a lock naming one, and Studio
refuses them (422 `ASSETS_NEED_REAL_IDENTITY`) when the build's `project.json` names none or the stub.

- Deploy limits: a file over 25 MiB, more than 50 MiB in all, more than 1,000 files, or a path that would shadow a Worker
  route (`/api`, `/__px`, `/poc`, `/healthz`, `/readyz`, `/demo`, `/openapi.json`, `/mcp`) is refused before anything is
  uploaded.
- Studio limit, separate and smaller: a Studio project's blueprint state is one stored row, so its assets are capped at 50
  files and 512 KiB of text in all; a larger `set_assets` is refused with `ASSETS_TOO_LARGE`. A bigger site is deployed from
  files with the CLI provisioner.
- Review: `set_assets` is a destructive op for agents (it needs a proposal an editor accepts), and the semantic diff lists
  each added, removed and changed file with its size and sha256, plus a bounded line diff of the text.
- The assets' hash is part of the deploy fingerprint: an unchanged page is a no-op, a changed one redeploys.
- Nothing is ledgered for them: they belong to the script version and are deleted with it. A rollback re-deploys an older
  version, and that version's assets come back with it.

## What it creates

Every resource is named `px-tangebricks-test-<8 hex>-...`, a prefix separate from `projectx-poc-*`. For each environment
(preview and production) it creates:

- a D1 database, `...-<env>-db`;
- a Worker, `...-<env>`, with its workers.dev address switched on;
- a Workflow, `...-<env>-graphs`, for class `GraphRunner`.

The run is safe in these ways:

- **It refuses to start** if the account already holds a `px-tangebricks-test-*` Worker, database, Workflow or queue that its
  ledger does not list.
- **Writes are guarded.** Every write, from Studio or from the script, passes a guard. The guard refuses a name without this
  run's own prefix, and a database or queue id that the run did not create or list under that prefix.
- **Creates are recorded first.** Each create is written to the ledger (`<state-dir>/studio-ledger.json`) before it is sent.

## Teardown

The run tears down at the end, and also when it fails. On Ctrl+C it stops sending, waits for what was on its way, and tears
down before it ends. If the process was killed, run:

```
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --teardown
```

This deletes exactly what the ledger lists, through the same guard. The ledger holds a fingerprint of the account it
belongs to, and with the credentials of another account the command is refused. It reports any prefixed resource that the ledger does not
know, and leaves that resource alone.

## Offline

`scripts/test/live-studio-deploy.node.test.ts` runs the whole flow against the fake Cloudflare
(`packages/deploy/test/support/fake-cloudflare.ts`) and a small stand-in for the deployed Worker. It proves the script's logic
without the network. It does not prove that Cloudflare behaves as documented: only the live run settles that. Endpoints not yet
exercised against the live API are marked in `packages/deploy/src/provisioner/cloudflare.ts`.

## What Studio does on a real deploy

- It bundles the Worker and uploads it under the bundle's own sha256 (gate and runtime included), so a change in any layer
  redeploys and the drift check compares the account against what was really uploaded.
- "No changes" is judged against the account: the Worker's annotated code hash, the database's own state table and
  migrations. A Worker missing in the account is redeployed whatever Studio remembers.
- Secrets: Studio keeps an HMAC of each secret value (never the value). A changed value (a rotated root secret, a new vault
  value) is put again; a secret no longer bound is deleted. A brick secret bound to a vault entry that is gone fails the deploy
  with 422 `SECRET_NOT_IN_VAULT`. Each secret put makes a new Worker version holding the secrets put before it, so the
  access key is put last, and again after any other changed secret (story 6.1): the keyed smoke check below then answers
  only from a version that holds every secret of the deploy. Before, the key went first and a brick secret last, so a
  first deploy (or a promotion) could pass the smoke check while requests were still served by a version without
  `BETTER_AUTH_SECRET`; the upgrade drill's sign-up straight after its promotion answered 500.
- Generated secrets (story 1.19): a brick secret its manifest marks `"generate": "random-32-bytes"` is made by Studio on a
  preview deploy, after the deploy's approval (an MCP token's deploy needs one, AD-V8; the approval's fingerprint and summary
  name the secrets it generates). Studio takes 32 random bytes from Web Crypto, seals them in the vault as a `brick_secret`
  row (key hint `generated`, never the value's last characters), binds the ref, and deploys. A redeploy reuses the stored
  value. Production never generates: it stays `MISSING_REQUIRED_SECRETS` until the owner binds a value or promotes from
  preview. An `"optional": true` secret never blocks.
- Every app is uploaded with the compatibility flag `global_fetch_strictly_public` (what an app fetches goes over the public
  internet, also on its own zone), and one whose bundle imports `node:*` with `nodejs_compat` too. The flags are not part of the code's
  hash: an app that is live gets a new one with the next deploy that uploads code.
- Story 3.3: it binds `PX_APP_BASE_URL` (plain text) to the Worker's own workers.dev address, read from the account
  before the upload, so core-auth's email links point at the app's own origin and never at a request's claimed one.
- Static assets (story 3.1): the assembled `public/` files are uploaded with the Worker, and their hash joins the bundle's
  sha256 in the uploaded code hash, so a changed page redeploys and an unchanged one does not.
- After an upload or a secret change it runs the same keyed smoke check as the CLI provisioner (`/healthz` with the access
  key). A Worker that does not answer fails the deploy with 502 `SMOKE_CHECK_FAILED`.
- After a deploy or rollback that changed the app and did not end well, the next one uploads the Worker again, gives every
  secret that may differ its chosen value, removes the ones no longer chosen and runs the smoke check, also when the plan has
  nothing new. The plan's answer has `lastDeployDidNotPass` until then.
- One deploy or rollback of an environment runs at a time; a second one is refused with 409 `ENVIRONMENT_DEPLOY_RUNNING`. One
  that was cut off stops counting after five minutes. A deploy planned before another one ended answers 409
  `ENVIRONMENT_PLAN_OUTDATED`, and one that another deploy overtook stops and is not recorded (409 `DEPLOY_TAKEN_OVER`).
- A secret of the project can't have a name Studio sets itself: `POC_ACCESS_KEY`, `PX_TELEMETRY_SECRET`,
  `PX_TELEMETRY_WEBHOOK_SECRET`, `PX_ENVIRONMENT`, `PX_PROJECT_ID`, `PX_APP_BASE_URL`, `GRAPH_RUNNER`, `DB` and `ASSETS`. A
  project that has one from before gets the plan blocker `SECRET_NAME_RESERVED` until it is removed.
- A Cloudflare failure is answered as a structured error with Cloudflare's code: 422 `NO_WORKERS_DEV_SUBDOMAIN`, 502
  `CLOUDFLARE_ERROR` or `CLOUDFLARE_UNREACHABLE`. The audit log records the steps done and every write call made before it.
- Each request or deploy gets its own client, so its call log and the token it holds end with the request. The request budget
  is per process and per account (not per user), kept in a bounded LRU.

## Rollback: code by default, data on request

A rollback (`POST /api/projects/:project/environments/:env/rollback`, the dialog's Roll back button, or MCP's
`deploy_apply` with `rollbackTo`) puts an earlier deployment of the same environment back. The 6.1 rules apply: the
target must be one of that environment's own deployments, high-water marks hold, a major moving forward needs an
acknowledgement, and the build is bundled from lock-matched sources.

**Who can do what.** Running a rollback, with or without the data restore, takes deploy rights. In Studio that is an org
member whose role is owner, admin or builder (a viewer cannot). An MCP token needs the `deploy` scope and the owner's
approval. Only such a member can confirm a data restore: by typing the environment's name, or by approving an agent's
request. The review (`dryRun: true`, or MCP's `deploy_plan` with `rollbackTo`) changes nothing. Any builder or above may
run it, and so may an MCP token with any scope, including `read`.

**Timed jobs.** When the version you go back or forward to runs the app's timed jobs and the live one does not, the review lists
them and the rollback needs `confirmTimedJobs` (story 14.54). A version from before 0.7 runs none, so going back to one stops them.
A rollback that also restores the data takes back the record of what the jobs did since. Emails about a failed payment and calls of
schedules from that time can then go out a second time.

- **Code only, the default.** The previous Worker build is re-uploaded. No migration runs and no SQL is generated: the
  database keeps every migration and every row. Destructive migrations are blocked at deploy, so the schema normally only
  grows, and the older code runs on the current schema. The plan (`dryRun: true`) says so in `rollback`:
  `kind: "code"`, `dataKept: true`, and `schema.note`, which lists the newer migrations.
- **What counts as additive.** It is an allowlist. Every statement of every migration since the target must be one of:
  - a `CREATE TABLE` with a new name;
  - a `CREATE INDEX` that is not `UNIQUE`;
  - an `ADD COLUMN` that is nullable or has a `DEFAULT`, with no `CHECK`, `REFERENCES`, `UNIQUE`, `PRIMARY KEY` or
    generated clause. A date, long text, relation or money field that Studio itself added counts as well: its `CHECK` holds
    while the column is empty, and older code never writes it;
  - a plain `INSERT INTO` a table the same migration created.

  Anything else is "not recognised as additive". That includes renames, drops of anything, unique indexes, triggers,
  views, `REPLACE` and `INSERT OR ...`, updates, deletes, and a migration whose SQL is not on record. Any of these makes
  the code-only rollback refused with 422 `ROLLBACK_NEEDS_DATA_RESTORE`, naming the migration and its first statement off
  the list. Only the rollback with the data restore runs then. If the data cannot be restored either, neither runs, and
  the remedy is a fix deployed forward.
- **A target the database is behind.** If the target deployment ran migrations the database no longer has (a rollback
  "back" to a newer deployment after a data restore), its code would run without them. That rollback is refused with 422
  `ROLLBACK_TARGET_NEEDS_MIGRATIONS`, listing them; the review shows `schema.rollbackAllowed: false`. Deploy that revision
  forward instead: a deploy takes a bookmark and runs the migrations.
- **Data restore, opt-in.** With `restoreData: true`, D1 also goes back to the Time Travel bookmark Studio took before the
  migrations of the deployment being undone. That is the first restore point after the target, and it must belong to the
  environment's current database. The plan states the loss window: the bookmark's time, how long ago that was, and the
  sentence "Restoring data loses every write made since 14:02 UTC on 2026-11-30 (about 37 minutes ago)." Studio's dialog
  and approval work out "how long ago" when they are shown.
  - The owner confirms by typing the environment's name (`confirmDataLoss`). In Studio this is a separate checkbox, then
    a text field. Without it the answer is 422 `DATA_RESTORE_CONFIRMATION_REQUIRED`.
  - An agent (an MCP token) cannot restore without the owner's approval. The approval request states the loss window and
    any retention warning, and the approval binds the bookmark.
  - These are each 409, with nothing changed:
    - `NO_RESTORE_POINT`: there is no bookmark, or the bookmark belongs to a database the environment no longer uses.
    - `RESTORE_POINT_EXPIRED`: the bookmark is past D1 Time Travel's retention. That is 30 days on Workers Paid, kept here
      with a one-hour margin, and 7 days on Workers Free.

    The code-only rollback is offered only when it is allowed.
  - Studio does not know the account's plan. Before changing any code it asks Cloudflare for the bookmark at the restore
    point's time. A point of the last day is within every plan's retention, so there Studio only asks whether the database's
    history answers: Cloudflare refuses a time in the first moments of a database. If Cloudflare refuses, the answer is 409 `RESTORE_POINT_UNVERIFIED` and nothing is changed. Past 7
    days the plan also carries a warning.
  - The code goes back first, then the data. The answer carries `previous_bookmark`, which undoes the restore.
  - Just before the restore, Studio writes the time in its own state table in the database and takes a bookmark. If the restore
    call fails, it reads the database back before recording anything. A restore takes that time back too, so it shows what
    happened; without it, Studio compares the applied migrations.
    - **It shows the restore happened** (only its answer was lost): it is recorded as restored, with `answerLost: true`.
      `previous_bookmark` is the bookmark Studio took just before.
    - **It shows it did not happen, and the code-only rollback was allowed:** the code stays rolled back and the answer
      is 502 `DATA_RESTORE_FAILED`.
    - **It shows it did not happen, and the code-only rollback was refused:** the code it replaced is uploaded again, so
      the older code never stays on a schema it was refused on. The answer is 502 `DATA_RESTORE_FAILED` with
      `codeRolledBack: false`.
    - **It cannot be read, or does not show it:** the answer is 502 `DATA_RESTORE_STATE_UNKNOWN`, with what to check and
      `previous_bookmark`. The environment is marked unknown, and
      deploys and promotions are refused with 409 `ENVIRONMENT_STATE_UNKNOWN` until any rollback review reads the
      database back and reconciles.
- **What is recorded.** After a code rollback, the environment keeps its newer migrations on record, so a later deploy does
  not run them again. After a data restore, the target's migrations are on record, and the next deploy runs the newer ones
  again.

## Deploy kits (story 11.2)

A Studio that runs as a Worker has no bundler. It builds the Worker from a **deploy kit** instead: the platform, the SDK,
hono and every brick, prebuilt once per catalog by `pnpm kit:build` (one esbuild run, code splitting, unminified, the same
bytes from the same commit). A deploy then runs `compose` (`packages/deploy/src/kit/compose.ts`): it strips the types of
the build's own files (sucrase), points their imports at the kit's modules, and uploads a multi-module Worker with only
the kit modules the build reaches. Nothing is fetched and no code is evaluated.

- **Where kits live.** In Studio's own static assets, under `/__kits/<kitHash>/{manifest.json,kit.pack}`, read only
  through the `KITS` binding (`run_worker_first`, so no kit is served publicly). Kits are keyed by their hash, not the
  catalog version: a release that changes only platform code keeps the catalog and gets another kit, and both are kept.
  `pnpm kit:build -- --assets apps/studio-api/kit-assets` lays them out and writes `/__kits/current.json`, the pin of
  this Studio's own kit (nothing is set by hand); Studio's `dev` and `deploy` scripts run it first. Released kits are
  pinned in `packages/deploy/kits.lock.json` (append-only, guarded by `test/kits-lock.node.test.ts`; a release appends
  its kit with `pnpm kit:build -- --pin <tag>`) and collected with `--from <dir>` from the files a release attaches
  (`--release-files`). The source is a small interface (`KitSource`), so R2 can be added later.
- **Which kit.** A new deploy: the kit whose brick versions are exactly the build's lock, this Studio's own kit first.
  None: `BUILD_SOURCE_MISMATCH`, nothing uploaded. No kit installed at all (a fresh clone, an empty `kit-assets`):
  `KITS_NOT_CONFIGURED`. Each kit is checked against its hash once per isolate: `KIT_HASH_MISMATCH` otherwise.
- **Recorded.** Each deployment records its `kitHash`. A rollback composes with exactly that kit again (read by its hash
  from the assets), or refuses with `KIT_NOT_FOUND`; a promotion composes with the kit the source environment ran.
- **Imports are parsed, not scanned.** compose finds every import, re-export, `import()` and `require()` with a real
  JavaScript parser (acorn), and parses each rewritten module again: an import it did not rewrite is refused.
- **The CLI does the same.** The live script and `poc-deploy` compose from a kit built from the working tree (and from
  each release tree in the upgrade drill), so a CLI deploy and a hosted deploy of one build upload the same bytes.
  `PX_DEPLOY_BUILDER=esbuild` keeps `bundleWorker` as a dev fallback; it stays the tests' oracle.
- **Not yet composed.** Isolated bricks and alert (tail) Workers are refused on the kit path
  (`COMPOSE_ISOLATED_BRICK_UNSUPPORTED`, `COMPOSE_TAIL_WORKER_UNSUPPORTED`); a dynamic `import()` or a package outside the
  kit is refused too.
- **Code hash.** A composed Worker's code hash is a sha256 over its (module name, module hash) pairs, so the first deploy
  of each environment after this change uploads once more even when nothing else changed.

A Studio with neither kits nor an injected bundler still refuses with 501 `DEPLOY_BUNDLER_NOT_CONFIGURED`.
