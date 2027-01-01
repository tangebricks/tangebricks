# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) once it reaches 1.0.

## [Unreleased]

### Breaking

- **core-auth 3.0.0: an invite sent to an email address waits until that address is proven.** Somebody who signed up with a
  password uses the link of "forgotten password" once; then the invite is there. In an app that sends no emails, make invites
  without an address: those work as before.
- **credit-wallet 3.0.0: who can read the whole credit history is now a permission.** Owners and admins have it; a member gets
  their own entries from `GET /wallet/history`. Every member still sees the balance and the prices, spends credits and starts
  a top-up.
  - **To keep the whole history for members**, give their custom role in rbac-policy the permission
    `credit-wallet/ledger.read`. An API key follows its own role: a `member` key reads the entries that key made.
  - Migration 0006 adds an index; no data changes.
- **marketplace-splits 3.0.0: who can read vendors' terms, balances and payouts is now a permission.** Owners and admins have
  it; members no longer read them. The brick's README shows how an app gives a seller their own numbers.
- **A privacy export no longer holds the token of an invite.** It still lists the invites, and says which column it left out.
  An app gets this when it upgrades multi-workspace to 3.0.0: `upgrade` rewrites `src/privacy.generated.ts`. If you changed that
  file yourself, merge the difference `upgrade` shows.
- **checkout-gateway 2.0.0: who can read invoices is now a permission.** Owners and admins have it; members no longer read the
  workspace's invoices, or payment sessions that somebody else started. A person still reads the sessions they started, and
  every member can still start a payment.
  - **To keep it for members**, give their custom role in rbac-policy the permission `checkout-gateway/invoices.read` (and
    `checkout-gateway/sessions.read`). An API key follows its own role: a `member` key no longer reads invoices.
  - The answers no longer hold `metadata_json`, `billing_details_json` and an invoice's `line_items_json`; use `metadata`,
    `billing_details` and `line_items`, which were always there.
- **multi-workspace 3.0.0: an invite's token is for people at or above its role.** In `GET /workspaces/:id/invites` an admin
  still sees that an `owner` invite is open, now with `token: null`. Each invite has an `id`, and
  `DELETE /workspaces/:id/invites/<id>` revokes it; revoking by token works as before. If your app shows an invite link from
  this list, leave it out when `token` is `null`. An `owner` invite that is open when you upgrade stays valid; an owner can
  revoke it and make a new one.

- **A workflow step that names a connection uses that one or fails.** Until now a step whose `connectionRef` (or
  `connection`) named a connection that did not exist was sent through another account of the same app. It now fails with
  `INTEGRATION_CONNECTION_MISSING`, which names the step and the connection, before anything is sent. This holds for Test
  Step, runs in Studio and deployed apps, for bricks and steps that use `ctx.connection`, and for a name that an expression
  leaves empty. A step that names no connection, or only its app, works as before.
  - **Before you deploy with this release**, look at each app step (`int:...`) that has a `connectionRef`. In an app that keeps
    its own connections in `px_connections`, a connection must be saved under exactly that name; or clear the setting to use
    the app's connection. The project's readiness in Studio and `validate_blueprint` list each step whose connection is not
    saved in Studio.
  - A connection comes from the step's settings only. A `connectionRef` or `connection` in the data that reaches a step is
    data, also when its settings name none: the step then uses the app's connection. To take the name from the data, say so
    in the settings: `"connectionRef": "{{trigger.output.account}}"`.
  - `{ "scope": "workspace", "app": ..., "ref": ... }` now fails when `ref` is not the id, account or label of the workspace's
    connection.

- **The daily clean-up deletes old runs and logs.** The settings under Settings, Data retention were saved but not used. If your
  Studio has the [daily clean-up](docs/running-a-studio.md#daily-clean-up) on, its first run after this upgrade deletes the
  runs that ended more than 14 days ago with their steps, and the logs, request counts and queue counts older than 7 days, in
  every project that has no other setting. **Before you upgrade**, raise the days in the projects that need more (up to 90 and
  30), or take the cron trigger away. Without the clean-up nothing is deleted, and the settings page says so.
  - The switch for step input and output in production, and the extra keys to hide, now count for everything Studio stores:
    runs in Studio, tests of a step, pinned outputs, reports of deployed apps and logs. What was stored before stays until its
    days are over. A deployed app's own database is not changed; [the docs](docs/running-a-studio.md#how-long-run-data-is-kept)
    say how to set the same there.
  - A report of a run may name its environment (`envName`). A report that does not is treated as production.

- **The timed jobs of an app that Studio deployed run now. Until this release they never did.** Studio registered the Cron
  Trigger at Cloudflare, but the deployed app had no handler for it. So plan credits on a schedule, emails about a failed
  renewal, the check of subscription checkouts, the schedules of cron-alarms and the clean-up of old runs did nothing. Apps
  made with `npm create`, and ejected apps, were not affected.
  - **They start only when a person says yes.** The first deploy, promotion, rollback or move that would start them in an app that is
    live already lists each job with what it does, and waits for the confirmation. An app that is not deployed again stays as it is.
    A timed job that a brick or setting brings later is asked about too.
    An agent sees the same list and passes `confirmTimedJobs`; its deploy needs a person's approval as before, and the approval shows the list.
    Through the API the answer is 422 `TIMED_JOBS_CONFIRMATION_REQUIRED`.
  - **Nothing is made up for.** Times that were missed are not run, and credits come for the current period only. Paid orders that
    are still owed credits get them. [What each job does first](docs/upgrading-an-app.md#timed-jobs-in-an-app-that-studio-deployed).
  - A failed job makes the cron run fail at Cloudflare, so you see it there; the other jobs still run.
  - Going back to a version from before this release leaves the jobs off again. A queue handler of an app is still not called in a Studio deploy.
- **cron-alarms 2.0.0: all five fields of a cron expression count.** Until now only the minute did: `0 9 * * *` ran every hour. It now
  runs once a day at 09:00 UTC. Look at your schedules that have an hour, day, month or weekday.
- **webhook-gateway 2.0.0: the event id of a webhook comes from its body.** It is the field of the subscription's `eventIdPath`, or
  else the SHA-256 of the whole body; headers such as `X-Request-Id` no longer give it. If a sender has its id only in a header,
  set `eventIdPath` to a field that is different for each event: without one, two events with exactly the same body are one event.
  - A body can be at most 256 KB; a larger one gets 413.
  - `connectionRef` finds a connection of the subscription's own workspace or a shared one, and no other. In an app that
    Studio deployed, it must also be of the app's project.
  - `runId` is `null` when no workflow was started, as in every deployed app for now.
  - A signature scheme of your own must contain `{body}`, and the body is checked exactly as it was sent.
- **What a deployed app fetches goes over the public internet, also on its own zone.** An app gets Cloudflare's flag
  `global_fetch_strictly_public`: from Studio with the next deploy that uploads code, and in a new or ejected app in `wrangler.jsonc`.
  Until now a schedule, webhook or workflow step that called the app's own `workers.dev` address, or another one of your account, got 404.
  - **Look at it only if your app is on a domain of your own** and calls another address of that domain. The call no longer goes straight to
    the server behind Cloudflare: your firewall, Access and Worker routes apply to it. A route such as `example.com/*` that leads
    to the app itself then answers the call with the app.
  - An app made before this release keeps its `wrangler.jsonc`. To get the same, add the flag to `compatibility_flags`.

- **A free switch between paid plans stays within one interval** (subscription-plans 5.0.0, a major). `POST
  /subscriptions/change` compared the bare prices, so a customer on a plan of 9000 a year could switch for free to one of 4900 a
  month for the rest of the year. A switch from a paid plan to a priced one with another interval (monthly, yearly, paid once) now
  answers 402 `PAYMENT_REQUIRED`, whichever is cheaper. Free switches to an equal or cheaper plan with the same interval and to
  a free plan go on, and switches already made stay. If your app offers a change between intervals, send the customer to
  `POST /subscriptions/checkout`. Guide: [subscription-plans](docs/bricks/subscription-plans.md).
- **An API key ends with its creator's membership** (public-api-keys 4.0.0, a major). When someone leaves a workspace, is
  removed or deletes their account, the keys they made end for good. After the upgrade, keys made before their creator's
  current membership answer 401; `GET /api/api-keys` shows them as `stopped_reason: "membership_ended"`, so replace those.
  Other keys go on. Guide: [public-api-keys](docs/bricks/public-api-keys.md).
- **A custom role follows the membership it was given in, in your own checks too** (rbac-policy 4.0.0, a major). Brick
  permissions already worked this way; now `requirePermission(resource, action)`, `can` and `/api/policies/check` do. Someone
  who left a workspace and joined again needs their custom roles assigned again. Members who stayed notice nothing, and there
  is no migration. If your app keeps its members behind SQL views, check `joined_at` first: see
  [the guide](docs/adopting-existing-tables.md).
- **core-auth 3.0.0 (breaking): the tokens GitHub and Google hand out are no longer stored.** Nothing in tangebricks uses
  them; the upgrade also clears stored ones, and nobody has to sign in again. An app that calls GitHub's or Google's API for its users
  turns on `providerTokens`, which stores them encrypted, and each user signs in with that provider once more. Scopes a client
  adds to a sign-in are ignored. Read [the notes](bricks/core-auth/CHANGELOG.md) first.
- **A role refusal names the role it needs.** On a brick's owner/admin or owner-only route, a signed-in caller without
  the role now gets 403 `{ error: { code: "FORBIDDEN_ROLE", message: "Role admin required" }, requiredRole: "admin" }`
  (`owner` on owner-only routes), plus `role`, the caller's own, for a member of the workspace. Before:
  `{ error: "Forbidden" }`. Clients: match `error.code`; the status is still 403 and the signed-out 401 is unchanged.
  Affects binary-assets, cron-alarms, data-privacy-gdpr, feature-flags, identity-federation,
  integration-connections, llm-gateway, oauth-server, omnichannel-outbound and webhook-gateway, through
  `@tangebricks/sdk`'s `workspaceRoleRefusal`. credit-wallet's admin routes answer `FORBIDDEN_PERMISSION` with the `permission`.

### Removed

- **The admin-console brick is retired; use [platform-admin](docs/bricks/platform-admin.md)** (#153). It was quarantined,
  its impersonation routes had no role check, and it was never published to npm. platform-admin covers credit grants,
  workspace suspension, flag overrides and user approval, for the operators you list in `PX_PLATFORM_OPERATORS`. It has no
  impersonation, on purpose, and no support or auditor roles, read-only workspaces or free-form workspace limits.
  - A project that still lists admin-console opens as before, its history included. Studio, the MCP server and
    `tangebricks eject` say that it was retired and name platform-admin, and Studio's Bricks page has a Turn off for it.
    The project can't be built or deployed until it is off. Once off it stays off: undo and a revert to a revision that
    had it are refused, while a revert to one without it works.
  - No migration drops its tables. `adm_super_admins`, `adm_tenant_overrides` and `adm_impersonation_sessions` stay in a
    database that has them, and nothing reads them any more. A data-privacy export or erasure no longer covers them, so
    delete those rows yourself if you must.

### Fixed

- **A new workspace has its plan's free credits on its first use, whatever that is** (subscription-plans 5.0.0 with
  credit-wallet 3.1.0, and llm-gateway 1.3.0 for AI calls). Until now they came only when something read its plan, so code or an AI agent that made a workspace and
  asked the AI at once got 402 `INSUFFICIENT_CREDITS`, and `GET /api/wallet` said 0. You can take out a call to
  `GET /api/subscriptions/current` that was there only for this. Workspaces that have no subscription yet are covered too.
- **A suspended workspace gets no monthly plan credits while it is suspended** (subscription-plans 5.0.0).
- **An AI call over a daily limit says which limit it was** (llm-gateway 1.3.0). `429 DAILY_CAP_REACHED` now has `scope`
  (`app`, `workspace` or `unpaid`, the share of all workspaces that have never paid) and `resetAt`.
- **A scheduled run that is cut off leaves a trace** (cron-alarms 2.0.0). Its row in the history is written before the target is
  called and begins with `NO_OUTCOME` until the outcome is known. Until now such a run was missing from the history. No time is
  called twice.
- **Only correctly signed webhooks count towards a sender's rate limit** (webhook-gateway 2.0.0), and repeats of an event to a
  subscription do not. Each delivery has a line in the app's log, and a delivery whose workflow an adapter could not start is taken
  again when the sender retries.
- **Emails about a failed renewal reach large workspaces on Workers Free** (rbac-policy 4.0.0). With rbac-policy, a workspace with more
  than about 30 members got none, because each member took a database query of its own. All are read in one now; who may manage
  billing is decided as before. [What still limits them on Free](docs/workers-free-vs-paid.md).
- **Moving a sandbox to your Cloudflare account keeps what is newer and goes where you said.**
  - A sandbox that was deployed again while it moved, or is being deployed when the move ends, stays. The answer and the audit log
    then have `sandboxKept: "newer_deploy"`.
  - A move that names a saved token your organization does not have answers 404 `TOKEN_NOT_FOUND`, and nothing is deployed.
    One that names an account and would go to another one (`accountId`, or a saved token next to a new one) answers 409
    `TOKEN_ACCOUNT_MISMATCH`. Until now `accountId` without a token was ignored.
  - A sandbox that was already moved can't be moved again: 409 `SANDBOX_ALREADY_MOVED`. One that has ended still can.
  - With two active sandboxes, sending a finished move again no longer puts the older one over the newer app: 409
    `SANDBOX_OLDER_THAN_MOVED`. To move it anyway, send what it runs (`shown.buildHash`), as Studio's page does.
    This also holds when the moved sandbox was deployed again since and has ended.
- **A sandbox gets a new or changed secret with its next deploy**, also when nothing else changed. Until now only a deploy with a new
  build brought a new one, and a changed value in the request was not used.
- **A live payment key saved for production only no longer stops sandbox deploys**, since the sandbox never gets it. A live key the
  sandbox would get is refused as before, also one in a saved connection. One for production only can be saved at any time, also
  while a sandbox is active; for any other environment it is refused then, as before.
- **A run in Studio takes no live payment key.** A preview run, a rerun, a test run and Test Step answer 403
  `SANDBOX_LIVE_PAYMENTS_BLOCKED`, and nothing runs, when the request brings one or the project has saved one that they would get.
  If you saved a live key for every environment, save it again for production only and use a test key for the others.
  A connection saved while a run is going is checked too, when a step asks for it.
- **A sandbox deploy checks again, before it writes anything, that nobody was suspended and the project is still there**, also when
  only workflows changed.
- **A sandbox deploy names a secret it can't read.** It is in `secretsLeftOut` with `unreadable: true`; save it again.
- **When Studio can't read a project's blueprint, more of it says so**: 503 `PROJECT_STATE_UNAVAILABLE`, in place of an error without a reason
  or an answer as if the project were empty. This holds for deploys and their plan, the environments, runs and Test Step, builds,
  the secrets and connections lists, the upgrades review and the OpenAPI file, and for reading a project, its versions, their
  differences, its export, suggestions, pins and activity, and for a change an
  agent applies, an import by an agent and an API import, which then change nothing. A drift check also refuses a body it can't read (400
  `INVALID_DEPLOY_BODY`).
- **Running a run again with the version it ran (`useCurrentDraftRev: false`) runs that version or nothing.** When that version is not
  kept, or the run was recorded without one, as the runs a deployed app reports are, the answer is 409 `RUN_REVISION_NOT_KEPT`. When it has no such workflow, it is 404
  `WORKFLOW_NOT_FOUND`. A rerun from Studio's page runs the draft, as before.
- **A run of the deployed workflow (`useDeployedGraph`) is kept with the deployed version**, no longer with the draft's.
  Runs recorded before keep the draft's version of that time.
- **The OpenAPI file of one version can be downloaded again.** `GET /api/projects/<project>/openapi.json?rev=<n>` answered 404 for every version.
- **Studio's MCP endpoint follows the protocol more closely.**
  - A refusal's `error.code` is now an integer. Studio's own code, such as `FORBIDDEN_PROJECT`, is in `error.data.code`.
  - A tool call without an `id` is refused with 400 and nothing runs. Until now it ran.
  - A change that fails with an unexpected error is in the activity log. It answers a JSON-RPC error. When a call can't
    be logged, the answer says so.
- **A sandbox deploy no longer replaces a running app with an empty page.** When the project can't be built, it answers 422
  `ASSEMBLE_FAILED` and the sandbox keeps running what it ran. An empty project still gets its first sandbox.
- **A sandbox gets today's version of a build.** A build that Studio saved before an update, and no longer uses for Preview, was still
  used for the sandbox.
- **Smaller things for sandboxes.** A project with more than one sandbox shows the one made last. The sandbox deploy and the move
  refuse a body they can't read with 400 `INVALID_DEPLOY_BODY`, as other deploys do (until now 422 `VALIDATION_FAILED`, or broken
  JSON was ignored). One expired sandbox that can't be removed no longer keeps the others from being removed; the answer says how many failed (`failedCount`),
  and `ok` is then `false`. An agent's approval counts as used once its sandbox deploy has changed something.
- **A deploy, promotion or move that was recorded no longer answers with an error when reading it back fails.** The answer then has
  `status: "deployed"` in place of `environment`.
- **Studio carries out a deploy request as it was sent, or refuses it.** For the plan, the deploy and the promotion:
  - A field Studio can't read now gives 400 `INVALID_DEPLOY_BODY`, which names the field. Until now the whole body was left out
    and the deploy went ahead. No body, an empty one and extra fields are fine, as before.
  - `rev` or `revision` must be the revision that ships: the project's draft, or what Preview runs for Production. Another one
    gives 409 `REVISION_NOT_DRAFT` or `PRODUCTION_SHIPS_PREVIEW`. Until now a plan and a deploy ignored it and used the draft.
    When Studio makes secrets for the deploy, binding them is one more revision, and that one ships.
- **A rollback that restores the data says what really happened when Cloudflare's answer is lost.** Studio leaves a mark in the
  database just before, and looks for it after. When it still can't tell, it says "unknown" and what to check. It also takes a
  bookmark just before the restore, so you can go back to the data as it was.
- **A rollback to an old record that doesn't say its Cron Triggers keeps the ones that run**, and records them. Until now it
  recorded "none", and a later rollback to that record could remove them.
- **Smaller things.** The audit log lists a refused plan as `environment.plan` and a refused promotion as `environment.promote`,
  and has a row for a promotion that waits for a destructive change to be confirmed. The environments are listed when the
  sandbox's usage can't be read. A rollback that was recorded no longer answers with an error when reading it back fails.
- **A subscription payment that waits for its checkout is no longer deleted** (subscription-plans, beta). A payment notice that no
  workspace was linked to went after seven days, also when the customer's checkout was still unanswered. The plan then stayed off although it was paid.
- **An app deletes old run data once an hour, by an index and in pieces**, and no longer reads for it every minute. Runs that never
  ended go after 90 days without a new step.
- **The data of a new database can go back.** A rollback with the data was refused with `RESTORE_POINT_UNVERIFIED` when the restore
  point was from the first moments of the database, because Cloudflare does not look up times that early. Nothing was changed.
- **Studio, the MCP tools and the docs say what a trigger does in a deployed app.** They said that a webhook, a schedule or a
  new record starts a workflow. In a deployed app it doesn't yet; you can test the workflow in Studio. The trigger picker,
  the Workflows page of a deployed project, the deploy plan and the MCP tools now say so; so do the docs.
- **An app's `openapi.json` lists the inbound webhook route only when the webhook-gateway brick is on.** A workflow with a
  webhook trigger listed it too, although the app had no such route.
- **`upgrade` no longer holds a brick back because the summary of one of its workflow steps changed.** Every other change of a
  step is treated as before.
- **The workflows of the templates work.** Those of `ai-credits-saas`, `reference-ai-saas`, `b2b-workspace-app`, `marketplace`
  and the payment alert of `stripe-discord-ops` could not succeed. Existing projects are not changed; a new one gets:
  - `usage_entry_flow` in the two AI templates (it was `credit_grant_flow`): it writes a webhook's title and status as a usage entry.
    No workflow of a template grants credits.
  - in `b2b-workspace-app`, the workflow notifies the lead of a new project, when it has one. `projects` has a new optional field
    for that, `lead_user_id`.
  - in `marketplace`, the workflow writes a payout record for a new listing to the new table `seller_payouts`. No credits move.
- **An If step with `exists` answers no for a field that is not there.** It answered yes, because it looked at the field's name.
- **A wider rule of a field reaches a table that is already deployed.** A new enum value or currency, a longer text, wider bounds
  and a field that is not required any more used to stop at the app: the deploy succeeded and the database refused the row. The
  deploy now copies the column's values into one with the wider rule; the plan shows it, and nothing is deleted. A stricter rule
  counts for new values only, and the plan says that the rows that are there are not changed. See `docs/entities.md`.
- **Moving a sandbox to Production is refused while the app uses the stub identity**, with the code and words of a promotion
  (`PRODUCTION_IDENTITY_STUB_FORBIDDEN`), before anything is written. A move to Preview works as before.
- **The workflow steps Create Entity Record and Send In-App Notification do what they say** (dynamic-entities 1.2.0,
  in-app-notifications 3.2.0). In a deployed app they failed with `NOT_CONFIGURED`; the executors of the packages answered
  "created" and "delivered" and stored nothing. Now they store the record or the notification as the brick's route does: with
  the same checks, in the workspace of the run, and once per step of a run, also when the step is repeated.
  - **Before you deploy**, look at the workflows that have these steps: their runs start to write rows and to notify people. No
    person's permission is asked, because a run has no signed-in user.
  - An app that runs workflows itself wires Create Entity Record with `createEntityRecordExecutor({ entities })`; the plain
    `executeEntityCreateRecord` fails with `NOT_CONFIGURED`.
  - The experimental step Run Sandboxed Script handed its input back as the output of a script. It now fails with
    `NOT_CONFIGURED`. So does Batch without a database, where it counted jobs that were stored nowhere.
- **After a move from the sandbox people can sign in.** The move now makes the secrets that Studio makes on a first deploy, such as
  the session secret, for Preview and Production. Before, sign-in failed until Preview was deployed again and promoted. A
  secret that somebody has to save stops the move before anything is written to your Cloudflare account, as it stops a deploy,
  and an agent's approval lists what is made.
- **`/readyz` answers 200 again after a field of a table changed**, once the table has the app's columns. It answered 503 for good,
  because the table's first migration reads differently now. An app from `tangebricks eject` can also take over such a database.
  Apps made before get this with their next deploy, or with an `upgrade` that brings a newer package.
- **An app of 0.6 can be upgraded with the command alone.** `npx @tangebricks/cli@latest upgrade` stopped at core-auth 3.0.0,
  because it can use new secrets, for Microsoft and Apple. They are optional, so the command now only names them. In an app from
  `tangebricks eject` it also says to apply the migrations before you deploy. What changes for your users, and what
  to do, is in [From 0.6 to 0.7](docs/upgrading-an-app.md#from-06-to-07); for Studio it is in
  [Moving to a newer version](docs/running-a-studio.md#moving-to-a-newer-version).
- **An invite to an address that is not proven yet says so** (multi-workspace 3.0.0), where it said that the invite was sent to another
  address.
- **Studio: a deploy, move or rollback does not delete data or replace a newer deploy unseen.**
  - Moving a sandbox to your Cloudflare account stops when a custom migration that deletes or overwrites data still waits from an earlier plan,
    as it already did for fields and tables that would be deleted. Deploy from the Deploys page, where the plan shows its SQL.
  - Planning custom migrations and reviewing a rollback save only what they are about, so a deploy that ends meanwhile keeps its
    record. A migration that is planned while a deploy runs waits for the next one.
  - A move that includes Production checks once more, after Preview, that the person may still deploy and is not suspended.
  - After a failed deploy that added a field, a rollback of the code alone works again: the older code runs with the new column.
  - An environment that was connected to another account can be deployed there without a new change, and its plan says why.
  - A deploy that only runs migrations also checks that the app answers.
  - A rollback of the code alone also works after a deploy that added a date, long text, relation or money field: the older code
    never writes the new column. Any other column with a `CHECK` still needs the data restore or a fix deployed forward.
  - After a failed deploy with a custom migration, a rollback judges that migration by its SQL, as it does after a deploy that
    passed. One that only adds no longer stands in the way.
  - The plan of an environment that was connected to another account lists the database changes that will run there. Studio reads
    that account's database for it and changes nothing; when it can't, the plan says so and lists them all. A custom migration
    that ran in the account before is not part of a new deploy: add it again if the new database needs it.
- **A saved key belongs to one step of one workflow.** When another workflow gets a step with the same id, the first step keeps
  its key and the new one asks for its own; until now neither used it. Keys that are bound today go on working as they are.
  `bind_secret_ref` and `unbind_secret_ref` take an optional `workflowId`, which says whose key is meant when two workflows have
  the id. An exported project with such a key can be imported from this version on.
- A step that is changed into a step of another app, or into another kind of step, asks for its key again. Undoing the change
  gives the key back. So do the steps of an imported API that is replaced by one with another address.
- Importing a project keeps the saved keys that its bricks and steps already have in this project. For anything else that the
  file binds to a saved key, Studio asks you to choose one. Names under which nothing is saved yet come with the file as before.
- A direct deploy to Production stops when one of its secrets was saved again for Preview only while the deploy ran.
- Studio's record of a deploy's secrets is left out of an answer however the request's address is written.
- **Studio: pages to download your data and to delete an account or an organization.** The account menu has **Your account**, also
  for somebody without a project or with an unconfirmed address. Each organization has its own page there with its members, its
  file, and its deletion. The pages say what goes, what stays and what keeps running before anything is sent. When an answer
  gets lost, they look at what happened before they say anything. Other open tabs forget what was deleted.
- **Studio: people can download what it keeps.** `GET /api/me/export` gives a person one JSON file about them, with everything
  in organizations they are alone in. `GET /api/orgs/<id>/export` gives an owner one of the organization. Only within ten
  minutes after signing in (`EXPORT_SIGN_IN_AGAIN`), and never for an agent token. Values of secrets and other people's
  email addresses are not in it. The file says what is missing and how to get it. See [Export your data](docs/export-your-data.md).
- **Studio: a person can delete their account.** `POST /api/me/delete`, signed in and with the password, or within ten minutes
  after signing in where there is none. Organizations they are alone in go too; the others go on, and one that would be left
  without an owner stops the deletion (`ACCOUNT_ONLY_OWNER`, 409). Name, address and sign-in methods are deleted at once, also
  from invitations and audit logs. The daily clean-up now finishes every deletion that could not be finished at once, not only
  that of projects. See
  [When a person deletes their account](docs/sign-up-controls.md#when-a-person-deletes-their-account).
- **Studio: deleting an organization deletes everything in it.** It left Cloudflare tokens, connected apps, open invitations
  and the first-steps records behind. They go now, and email addresses go out of its audit log, which stays. While a deploy or
  rollback of one of its projects runs, the deletion is refused (`ORG_DEPLOY_RUNNING`, 409) and nothing changes. A deletion that
  can't be finished at once answers 202 with what is left, and the same request finishes it. A request that
  was still running can't bring anything back: it is refused, with `OWNER_DELETED` (410) where nothing more exact is known. The
  same now holds for a deleted project. A personal organization that is made again is a new one, with a new id. Sign-ins with
  Cloudflare are ended there too, and the answer says when Cloudflare did not confirm it. Apps in your own Cloudflare account keep running, and the answer lists them. See
  [When an organization is deleted](docs/sign-up-controls.md#when-an-organization-is-deleted).
- **Studio: a deploy after a failed one tells the truth.** When a deploy or rollback stopped after it had changed the app, the
  next deploy could find nothing new and answer that all was well, without asking the app. It now sends the app and its secrets once
  more and checks that the app answers, before it is recorded and before Preview can be promoted. The plan says that the last deploy
  didn't finish and offers Deploy, and its answer has `lastDeployDidNotPass`. A deploy that really has nothing to do is as quick as before.
- **Studio: an app gets the secrets that were chosen for it.** After a failed deploy, a secret put back to its earlier value is
  sent again, and a secret that only the failed deploy had added is removed when it is no longer chosen. **If a deploy failed before
  you updated and you changed a secret since,** save that secret with a new value and deploy, so that the app surely has it; a
  secret that only that deploy had added has to be removed from the Worker in Cloudflare. An environment connected to another
  Cloudflare account and back gets its chosen secrets again too.
- **Studio: a rollback after a failed deploy looks at the database first.** The failed deploy may have changed it, so the review
  says what the older version would find there. Workflows that a failed deploy had already stored are put back as well.
- **Studio: one deploy or rollback of an environment at a time.** A second one is refused (`ENVIRONMENT_DEPLOY_RUNNING`, 409) with
  nothing changed. One that was cut off stops counting after five minutes. A deploy planned before another one ended is refused too
  (`ENVIRONMENT_PLAN_OUTDATED`).
- **Studio: a secret can't take a name that Studio sets in every app.** These are `POC_ACCESS_KEY`, `PX_TELEMETRY_SECRET`,
  `PX_TELEMETRY_WEBHOOK_SECRET`, `PX_ENVIRONMENT`, `PX_PROJECT_ID`, `PX_APP_BASE_URL`, `GRAPH_RUNNER`, `DB` and `ASSETS`. **If your
  project has such a secret,** its plan names it and nothing is deployed until you remove it: delete the secret in Connections, then
  save its value under another name if your app needs it.
- **Studio: a sandbox ends when its page says it does.** Each deploy to a sandbox now moves its end to 7 days from then, also
  when the deploy changes nothing. Until now only the date on the page moved: the sandbox stopped answering 7 days after it was
  first made and was deleted with its data a day later, however often it was deployed to. A sandbox that is still there
  keeps to the date its page shows. Nothing but a deploy that worked moves the end. A deploy within a day after the end brings the sandbox
  back with its data, unless the clean-up job deleted it first. The usage limits of a Studio for other people count a sandbox as running until that same end.
- **Studio: what you confirm is what goes live.** A deploy, a promotion to Production and a move from the sandbox now send what
  the sheet showed. When something else would go live by then, for example because somebody deployed Preview again, nothing goes
  live, the answer is `PLAN_OUTDATED` (409), and you look at the new plan first. A plan answers `shown`: the build, the revision,
  the Cloudflare account and the database changes. A client of the API sends it back as `shown` with the deploy; one that sends
  nothing works as before. The move from the sandbox says which revision moves. A rollback was held to the deploy it showed already.
- **Studio: an agent's `deploy_apply` for Production does what its plan says.** It promotes what Preview runs. Until now the plan
  had no blockers and the deploy answered `MISSING_REQUIRED_SECRETS` when Studio had made a secret for Preview. The plan and the
  approval request name the secrets of Preview that Production gets. With nothing on Preview it deploys the draft directly, as before.
  While something is on Preview, a `rev` other than its revision is refused (`PRODUCTION_SHIPS_PREVIEW`), and an approval for
  Production that an agent asked for before this release and has not used yet is asked for again.
- **Studio: the names of Cloudflare accounts are for owners and admins,** and so are a token's last characters. An account's name
  is often its owner's email address. Builders, viewers and agents now see `Account` and the first characters of the account's id, in
  the lists of accounts and environments, in the plan of a deploy, in a drift check, and in the approvals list.
  So do the answers and error messages of a deploy, a promotion, a rollback and a move from the sandbox.
  The connect events leave both out, as the activity log does. Connecting, checking and choosing an account work as before.
- **An idempotency key answers only the caller who used it.** In credit-wallet (`/wallet/deduct`, `/wallet/charge`,
  `/wallet/transfer`) and marketplace-splits (`/marketplace/splits`, `/marketplace/payouts`) a retry by the same person is answered
  as before. When another member sends the same key with the same request, the answer is 409 `IDEMPOTENCY_KEY_REUSED` and nothing is
  taken; before, it was the first person's result. marketplace-splits has a migration, `0003_key_owner.sql`.
- **A deployed app uses a workspace's connection only for the address it is for** (integration-connections 1.1.0). When a workflow
  step of an API first uses the connection, the app notes the API's address. If the app later calls that API at another address, the
  step fails with `CONNECTION_ADDRESS_CHANGED` and nothing is sent, until the workspace connects again. Existing connections keep working:
  the first use after the update notes the address the app has then. This matters for apps that give the brick a provider of their own.
- **A privacy export leaves out keys, tokens and codes, and what a brick keeps encrypted or as a hash:** the keys of connections
  (integration-connections, webhook-gateway) and channels (omnichannel-outbound), the keys that sign webhooks (outbound-webhooks,
  webhook-gateway), the secrets of sign-in connections (identity-federation), the hashes of API keys (public-api-keys), and the
  tokens, codes and client secrets of oauth-server 1.0.1. The rows are still in it, and it names each column with the reason. An
  app gets this with `upgrade`, which rewrites `src/privacy.generated.ts`.
- **Studio takes requests of up to 1 MiB.** Up to 32 MiB is read, for a known sign-in or agent token, where a request can be that
  long: importing a project or an API, changes and suggestions, the MCP endpoint, running or testing a workflow, pinning an output,
  a deploy with migrations of your own, filling a table, and the access list for a restore.
- **Taking over a database works after a table was removed in Studio.** `adopt-database` of an ejected app no longer refuses when
  the migrations that ran explain the table that is still in the database, or that it is gone. It leaves the table and its rows
  as they are, and names it.
- **Studio keeps the keyboard focus on "Major upgrades acknowledged"** in the deploy and rollback sheets, also on a slow computer.
- **Studio no longer lists an issue that is none** for a project with a brick that leaves a column out of its privacy export
  (mcp-oauth, and now multi-workspace). The browser's catalog has no migrations to look the column up in.
- **Studio: a saved key is used only for the address it was saved for.** This is about APIs you imported into a project. When
  such an API gets another address (another base URL, or one more allowed host), its steps stop with
  `CONNECTION_ADDRESS_CHANGED` before anything is sent. The message names both addresses; save the key again in Connections if
  you trust the new one. Connections and the project's readiness say which keys this is about.
  - Keys you saved before this version go on working for the APIs your projects have when you upgrade. You don't need to save
    them again.
  - Built-in apps are not affected: a new version may change their address.
  - A sign-in for an imported API is renewed only at a token address that was saved with it, and a `pageUrl` that a step gives
    must be below the API's base URL. So must a next page that is read from a field of the answer, for an imported API with a
    key. If your API's pages are elsewhere on its host, import it with a shorter base URL and save its key
    again.
- **The runtime keeps the address of a stored connection.** `px_connections` has a new column `saved_for`; the runtime adds it
  to a table that lacks it. An app that writes this table itself can leave it empty, and its connections work as before.
- **Studio: a key you chose for a workflow step ends with the step.** When a step or its workflow is removed, or its trigger is
  replaced by one with another id, the key is unbound in the same change. A step added later with the same id gets no key until you
  choose one for it. Undo and going back to an earlier revision bring the step back with its key, and a renamed step keeps it. When two
  workflows have a step with the same id and one of the two is removed, choose the key of the other one again.
- **core-auth: a password change that signs the others out ends the connected apps together with the sessions,** also when it is
  interrupted, and so does a password reset. See the brick's changelog.
- **Studio: Production only gets what Preview runs.** The plan of Production shows Preview's build, but `POST
  .../environments/production/deploy` (also behind an agent's `deploy_apply`) put the project's draft live. It is now refused with
  `PRODUCTION_SHIPS_PREVIEW` while the draft is not what Preview runs: deploy Preview, then promote it. A promotion with nothing
  on Preview shipped the draft and was recorded as promoted from Preview; it is refused with `NOTHING_ON_PREVIEW`, and the
  Production sheet says to deploy Preview first. A direct deploy
  of a project that has nothing on Preview works as before.
- **Studio: a decision on an approval request is answered as made** when only its log entry could not be written; the answer then
  has `notRecorded: true`. Until now it was a 500.
- **The MCP server's in-memory store makes a change whose op ids were used before for something else,** as Studio does. It
  answered such a change as already made. Accepting a proposal there always makes its change.
- **A sandbox checks its payment keys and its storage limit in more cases.** A live payment key is recognised in more written
  forms, and the storage limit holds for every statement that writes rows.
- **Hiding secrets in logs and telemetry is fast on long texts,** and a private key that was cut off before its last line is
  hidden too.
- **Studio: a promotion ships exactly what Preview runs.** When the draft was edited after the last deploy of Preview, promoting
  shipped Preview's code but planned the draft's field changes, crons, secrets and workflows with it, so Production's database
  could gain or lose a column for a revision that wasn't deployed. Everything now comes from the revision Preview's build was
  made from. The same holds when you move the sandbox to your Cloudflare account.
  - The Deploys page says when your draft is newer than Preview. If Studio can't read Preview's revision, it refuses and asks
    you to deploy Preview again.
  - The checks for Production look at what Preview runs as well: a project that switched from the stub identity to Better Auth
    has to deploy Preview again before it can be promoted. Until now such a promotion shipped the build with the stub.
  - An agent's approval to promote stays valid when only the draft changes. Approvals requested before this release have to be
    requested again.
  - A cron is removed from the app in Cloudflare when the last one is taken out of the project.
- **Studio: a changed field or entity reaches an app that is already deployed.** On a Cloudflare account every deploy that
  added or removed a field, or removed an entity, of an app that was already there failed with "no such table". Such a
  deploy now changes the app's own table, also when a field is named like a word of SQL (`order`, `group`).
  - A field or an entity that was removed and comes back is made again. It comes back empty: removing it deleted its values,
    which Studio asks you to confirm each time. Moving a sandbox to your account can't ask, so a move that would delete a
    field or an entity there is refused; use the Deploys page.
  - A field can't change between text, number and money once it is deployed. Studio now says so in the plan, and what to do
    instead: keep the old field and add one with another name.
    A wider rule of a field (more options, a higher limit, optional instead of required, text to long text) is made; see above.
  - Before a deploy writes anything, Studio compares its record with the tables in your database. When they differ, for
    example after a deploy that stopped half-way or on another Cloudflare account, nothing is deployed and you are asked to
    look at the new plan first.
  - A required field left in a table that the app no longer has made every new row fail. The next deploy removes it, once you
    confirm.
  - A sandbox that you deploy again gets the fields you added since. Fields you removed stay in its database.
  - A custom migration without a name was skipped when an earlier one had none either. It runs now. A name that was already
    used for other SQL is refused.
- **A rerun uses the data its run started with.** A rerun that is sent no `triggerPayload` now uses the source run's. Where
  a step it runs reads that data and not all of it is kept (secret values are hidden, large data is shortened), or reads a hidden value of an earlier step by an expression, the rerun is
  refused (`TRIGGER_DATA_UNAVAILABLE`, `UPSTREAM_OUTPUT_UNAVAILABLE`) and nothing runs; send `triggerPayload`, or run the whole workflow. This holds in
  Studio and for `POST /__px/runs/rerun` of a deployed app.
- **A run id is used once,** as long as its run is in the history. A second run or rerun with the same `runId` is refused with `RUN_ID_USED` (409) and runs no
  step, also when both arrive at the same moment. This holds for `POST /__px/runs` and `/__px/runs/rerun` too.
- A workflow that can't run answers 422 `WORKFLOW_INVALID` with the reasons. A run asked to use the deployed workflow no
  longer runs the draft when there is none. A test of one step can't be rerun as a run.
- A shortened output is no longer used as a step's input or accepted as a pin. A pin request that can't be read, or names no
  output, leaves the pin as it is, and values of stored connections are hidden in pins.
- **Studio: accepting a suggestion always makes its change.** Op ids are chosen by the caller, so a later change can use the
  same ones. An edit or suggestion whose op ids were all used before is answered as already made only when its content is the
  same too, and an accepted suggestion is recorded together with its change.
- **Studio: the data browser leaves out more columns of the bricks' own tables** (invite codes, sign-ins under way, received
  webhook headers, stored hashes and sealed values), also in deployed apps. A test now reads every brick's tables. When the project's blueprint
  can't be read, the answer is 503 `PROJECT_STATE_UNAVAILABLE` instead of a part of it.
- **Studio: seeding preview data is all or nothing.** It writes an audit row, leaves a row whose id is there as it is (counted
  in `keptCount`), refuses ledger tables, and answers 422 `SEED_ROWS_INVALID` for rows it can't write, with nothing written.
  Each row needs a text `id` and `workspace_id`, and one request can add 1,000 rows.
- **Studio: a change that is made but can't be logged is answered as made**, with `notRecorded: true`, for edits, suggestions,
  accept, reject and data browser writes. A preview that can't be looked up no longer reads as one that is not deployed.
- **Studio: signing in to an app is finished by the person who started it.** When the app sends the browser back, Studio checks
  that the same person is signed in there and may still change the project's connections; otherwise nothing is connected. A
  sign-in that was started can be used once. The new tab now shows a short page that says how it ended, instead of raw JSON,
  and it comes back to the address Studio is open at, also behind a development proxy.
- **Studio: re-authorizing a connection follows the rules of saving it.** A new value or new credentials go through the same
  checks, the check for live payment keys while a sandbox is active included. Signing in again asks for the scopes of the
  last sign-in, or the app's usual ones, and the audit log says "started" until the sign-in is done.
- **Studio: smaller fixes around connections.** Saving a connection closes an agent's request for the app however its name is
  capitalised, several requests at the same moment no longer fail, a test no longer overwrites the status of a value saved
  meanwhile, and an app's error text is no longer repeated in Studio's answer.
- **Studio: an approval of an import or a revert shows the settings it changes.** The Inbox lists each brick, workflow
  step and table setting before and after (a value under a secret's name is never shown), and rates the request by the rules a suggestion is rated by,
  money settings included. Before, every import was shown as normal risk.
- **Studio: a deploy, rollback, sandbox deploy or move that worked is answered as done**, also when a step or a log line of
  it could not be saved. The answer says `notRecorded`, and the deploy and rollback sheets say it too. A move whose sandbox
  could not be removed says so.
- **Studio: a rollback checks the live deployment again right before it changes the app.** If a newer one is live by then, it
  stops and nothing is changed.
- **Studio: live connections follow the sign-in they were opened with**, as they already followed membership and agent tokens.
- **Studio: an app step uses the key picked in its settings** (a deployed app does not get that choice: set `connectionRef` for
  it). Picking a key also replaces a connection the step named before. When two workflows have a step of the same id, a key
  bound to that id is not used and the readiness list asks for the choice again; new steps get an id no other step has.
  Runs and Test Step used the account of the app that was saved last instead. A key that was picked and later deleted now
  makes the step fail with its name, and readiness lists it.
- **Studio: the secrets a deploy gives an app belong to the project, not to its name.** The secret an app signs its run reports
  with, the one Studio signs its requests to the app with and the key of the app's access gate are now made for one project.
  A project made later under the same name gets others, and Studio checks that a run report comes from the project it is
  stored under. A new display name or another Cloudflare account changes nothing.
  - **After the upgrade, deploy every environment once, production too.** An app keeps working and reporting until then with
    the secrets it has; the deploy replaces them, also when nothing else changed. If you or a script use an app's access
    key, it changes with that deploy.
  - Do the same after you restore Studio's own database to an earlier point.
  - A script that made these secrets from the root secret and the project's name gets them from `projectSecrets`
    (apps/studio-api/src/project-signing.ts) instead. A run report for a project that Studio does not have is refused.
    Studio takes reports only from the apps it deployed itself.
  - A run, a tested step or a log line is not kept when its project was deleted before it ended.
- **Studio: a run keeps to the project it began in.** When a project is deleted while a run, a rerun or a tested step of it is
  under way, the run stops at its next step or its next use of a saved connection or of the project's data, and answers 404. It
  never goes on with a later project of the same name. Nothing changes for other runs, and a new display name does not matter.
  Test data and preview data stay where they are.
- **Studio: an edit is not answered as saved when its project was deleted and made again meanwhile**, and a secret or
  connection that could not be saved because the project was deleted says so.
- **Studio: a live change no longer makes the page show steps that are not the saved ones.** A change by someone else is applied
  only to the revision it was made on; after a gap the page loads the saved state again.
- **Studio: more connection values are redacted from runs**: short secrets kept as text in nested fields (a PIN, a pass), user name and
  password pairs under other field names, and copies in capitals. The audit row of a generated secret now keeps a hash of
  the person's address, as other secret rows do.
- **Studio: a refused request leaves no project.** A project that does not exist is now created only by project create or by
  a first write that is really made: an edit, a proposal, an import, a secret, a connection or a request for one. A request that is refused,
  or whose change does not pass its checks, creates nothing, and every other request about a project that does not exist
  answers 404. A write also checks that the project still belongs to your organization when it is saved; if it was removed
  meanwhile, the answer says so.
- **Studio: an approval says what its action does, and holds for the revision it was given for.** An agent's import is
  listed as "create" for a project with no blueprint yet and as "replace" for one that has a blueprint, also when the
  request names no `mode`; mode "create" over a blueprint is refused without asking anyone. If the blueprint changed after
  an approved revert or import was asked for, the answer is a conflict, nothing changes, and the agent asks again. An
  import approval that was still open during the upgrade may have to be asked for again. For moving a sandbox to
  your Cloudflare account, an approval lists the migrations and covers their SQL, and an agent confirms destructive ones
  by name.
- **Studio: the live connection of an agent token closes when the token is revoked**, by hand or with the member it
  belongs to. Access is checked again as a connection opens. If a connection could not be closed, the answer says
  `socketsNotClosed`; revoke the token again to retry.
- **Studio: a revert or import that was made is answered as made** when only its log entry could not be written; the answer
  then has `notRecorded: true`. A refused one is in the audit log as `forbidden`, and the body `null` is a client error.
- **Studio: a full run or rerun uses the project's saved connections, as Test Step does.** Until now such a step failed in
  a run although its own test worked. The page first lists the steps that reach outside Studio, for Test as well, and only
  those steps may use a connection; the audit log names them. Through the API, name them in `connectionSteps`: a step you
  leave out fails with `CONNECTION_NOT_CONFIRMED` instead. The page's run is refused when the workflow changed after its
  steps were listed. An agent's whole-workflow test names no steps, so it tests such a step alone. A connection saved for
  production is not used, and connection values are redacted from the run's answer, steps and logs. Deployed apps run as
  before.
- **Studio: smaller fixes around saved secrets and builds.** A rollback's dry run and answer name each secret it leaves as
  the app has it, and why. Connections shows every step that uses a connection when two workflows have a step of the same
  id. The audit log keeps a hash of the address a secret was changed from. A build that finishes after its project was
  deleted is not saved, and one too large to keep is refused with `BUILD_TOO_LARGE` and what to do.
- **Studio: Esc closes the open menu, not the settings behind it.** Esc pressed right after opening "Data from earlier
  steps", a list or a menu in a step's or brick's settings closed the settings, or asked to discard your edits. It now
  closes only what you opened.
- **Studio: a new value for a secret or connection keeps the rest.** Its workspace, environment, scopes, auth type and
  header settings stay unless the request names them, and the audit row lists what a request changed. One key no longer
  replaces a connection made by signing in, or one that holds several values: Studio says so and the old one keeps
  working. A value saved through Connections is also what the next deploy gets. A sign-in or a token refresh that finishes
  after someone changed or deleted the connection leaves it as it is now. If you gave a new value to a connection
  limited to one workspace, check its workspace and save it again with the one you want.
- **Studio: a deploy gets only the secrets saved for its environment.** `envScope` (`all`, `preview`, `production` or
  `sandbox`) now holds for the preview, the sandbox and runs inside Studio too. Studio's own page saves secrets for every
  environment, so this changes something only for secrets saved through the API with another one. A deploy that needs one
  saved for another environment stops and names it; an optional one is named in the plan, a sandbox deploy lists what it
  left out. To use it everywhere, save it again with `envScope: "all"`. Other names for an environment are refused.
- **Studio says when a secret was saved but not bound, or could not be unbound.** A secret that can't be unbound is not
  deleted, and refused deletes are in the audit log.
- **Studio keeps no GitHub token, and links a GitHub account to one user.** Studio signs people in with GitHub and never
  used the token it got, so it no longer stores one. The first request after you deploy the new Studio clears stored
  tokens and merges a user's duplicate GitHub links; nobody is signed out. `/api/auth/get-access-token`,
  `/api/auth/refresh-token` and `/api/auth/account-info` answer 404, scopes a client adds to a sign-in are ignored, and a
  return address whose path starts with `//` is refused. Two first sign-ins at the same moment both work.
  - If you run Studio with GitHub sign-in: deploy as usual. To end the tokens GitHub gave out before, use "Revoke all user
    tokens" in the settings of your GitHub OAuth app; sign-ins to Studio go on. D1 Time Travel keeps the old rows until its
    retention ends.
  - Where two different users have one GitHub account, Studio changes nothing: it signs in neither, as before. This lists
    them: `SELECT "accountId", group_concat("userId") FROM "account" WHERE "providerId" = 'github' GROUP BY "accountId"
    HAVING count(*) > 1`. Delete the row that is wrong.
- **Studio: connecting a Cloudflare token checks the project it names.** The project must exist and belong to the
  organization you connect for, both when a token is saved and when a Re-check finishes connecting it. Anything else is
  refused before the token is checked. An organization with no project yet gets its environments when it opens its first.
- **Studio: a stored Cloudflare token says only what was checked.** A token saved without a check (the Connected apps
  screen does this for an analytics token) no longer shows a check time or permissions nobody confirmed, and no deploy
  picks it by itself until a Re-check passes. A Re-check of an expired token asks Cloudflare again instead of failing, and
  takes no other token in its body. A token with
  a check time but no check result, as earlier versions could save, is not picked by itself either: run Re-check once. When the token a new one replaces can't be removed, Studio says so.
- **Studio's "Continue with GitHub" works.** It starts the sign-in, comes back to the page you asked for, and says so when
  you cancelled or GitHub refused. It shows only where Studio has `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
- **Studio: an owner can repair environments recorded under another organization.** Connecting Cloudflare to such a project
  answers 409 `ENVIRONMENT_ORG_CONFLICT`. `GET /api/projects/<project>/environment-repair` now says what a repair removes,
  and a POST there with its `confirmWith` does it, with an audit row. The saved account, token and record of what is
  deployed go; the project, its secrets and everything in Cloudflare stay. Connect Cloudflare again afterwards, and read
  the plan: it is one for a first deploy.
- **Studio records projects and deployments where they belong.** Creating a project answers 409 when its name was taken or
  removed meanwhile. A project's deployment history and rollbacks use its own organization's deployments only. A deploy or
  rollback whose environment was removed meanwhile answers 409 `DEPLOYMENT_NOT_RECORDED` instead of success. When a
  Cloudflare token was connected but the log could not be written, the answer is still a success, with `notRecorded`.
- **Studio checks the Cloudflare account again when it records a deploy.** A deploy, promotion, rollback or move is
  recorded on its environment only while that is still connected to the account the work was done in. When it is not, the
  answer is 409 `DEPLOYMENT_ACCOUNT_CHANGED` (or `DEPLOYMENT_NOT_RECORDED` when the environment is gone), and it and the
  audit log name what was made and where: the account, the app's address, the Worker, the database, the queues and any
  data restored. An approval used for it stays used. A move goes only to the account it named. A rollback review whose
  environment changed meanwhile answers 409 `ENVIRONMENT_CHANGED`. The environment and its history are now written
  together; if that fails after the app was changed, the answer is 500 `DEPLOYMENT_SAVE_FAILED` with the same facts.
  When only a later log write fails, the answer is a success with `notRecorded`. After a data restore, the bookmark that
  undoes it is also kept with the environment.
- **A move from the sandbox that stops before production says so.** It answers 409 `MOVE_STOPPED_AT_PRODUCTION` with where
  the preview is and what became of production, and it keeps the sandbox and the approval used.
- **An approval of a deploy, promotion or rollback names its Cloudflare account and holds for that account only.** Approvals
  still waiting, or given and not used, when you update must be asked for again.
- **Studio's Connections page can remove deploy settings recorded under another organization.** It says when a project has
  them, and an owner reads what is lost and what stays before confirming. Until now this was only in the API.
- **D1 restore points say which organization they belong to.** Older ones get it from the deployment history or the audit
  log. When the first one after the target has no organization on record, a rollback with `restoreData` is refused and no
  later one is used in its place; its bookmark can still be restored by hand, as `docs/runbooks/d1-restore.md` says.
- **Studio's audit log keeps refusals of people outside the organization short.** Each shows who, the action and the reason,
  and there is a daily limit; a row says when it was reached. Refusals of members are recorded as before.
- **Two sign-ins with the same GitHub or Google account at the same moment both work.** They could leave the user with a
  provider sign-in that no longer worked; core-auth 3.0.0's migration repairs that.
- **The reference app shows a form only when it is its turn.** "Enter your code" and others were on the page all the time.
  An app made from the template before this keeps its own `public/styles.css`: add `[hidden] { display: none !important; }`.
- **The upgrade command can cross a platform minor.** `npx @tangebricks/cli@latest upgrade` could not take an app from
  0.6 to a 0.7 release: some bricks were held back on the old sdk while others moved to the new one, and npm refused the
  mix (ERESOLVE). It now moves only a set npm can install, and the dry run ends with the exact command, each
  `--accept-major` included. Wiring a new release needs in `src/index.ts` (a route option, a rate limit, a table in the
  workspace purge) is merged into your file, shown first, and your own changes stay; where it is not clear that they do, the brick is held back. When something is really in the way,
  the dry run names it and says what to do, and nothing is written. The command also no longer suggests `npm test` to an
  app without that script. See [Upgrading an app](docs/upgrading-an-app.md#moves-that-go-together).
- **The upgrade command keeps an app's `hono` in step with its bricks.** `npx @tangebricks/cli@latest upgrade` used to
  raise the bricks and leave the app's own `hono` behind, so npm installed several copies and the app no longer
  type-checked. It now raises an older `hono` with them and, when a package stays on another version, adds npm's
  `"overrides": { "hono": "$hono" }`, so there is one copy. Both are in the preview. It never lowers `hono`, never takes a
  new major without `--accept-major hono`, and keeps your own override. See
  [Upgrading an app](docs/upgrading-an-app.md#the-apps-hono).
- **Studio makes far fewer database round trips.** Studio's pages made 33 to 107 one-by-one database calls per
  request, most of them checking tables that were already there. `/api/auth/me` and a project load now make 5. Sessions,
  roles, memberships and tokens are still read by every request, so a sign-out or a role change holds on the next one.
- **Reauthorizing a connection in Studio keeps its scope.** Signing in again through OAuth used to save the connection
  as shared by every workspace of the project, in the preview environment. It now keeps its own workspace and
  environment. If you reauthorized a connection limited to one workspace, check its scope and connect it again if needed.
- **marketplace-splits payouts can no longer be paid twice** (#154). Version 2.0.0 of the brick moves money in one
  database batch with an idempotency key, keeps the rest of a split after a smaller payout, needs a permission on every
  route that changes something, and answers 404 for an unknown vendor. Breaking for apps that already use it: see
  [its changelog](bricks/marketplace-splits/CHANGELOG.md). It stays quarantined, because no payment provider sends the
  payouts it records.
- **realtime-presence members act only as themselves** (#155). In version 2.0.0 of the brick, joining or leaving a room
  as another member needs `realtime-presence/rooms.manage`, and unknown users and rooms are 404. Breaking for apps that
  already use it: see [its changelog](bricks/realtime-presence/CHANGELOG.md). It stays quarantined, because it still
  polls over HTTP.

### Added

- **The starter app's first screen shows what the app does.** An app from `npm create @tangebricks` (the template
  `reference-ai-saas`) opens on a page that says what is already built. After signing in, a person creates a workspace, asks the AI,
  sees the credits before and after the answer, and can make a one-day, read-only API key with a `curl` command that uses it.
  When the AI cannot answer, the page says why and whether anything was charged. It works on a phone, with the keyboard alone
  and in dark mode. It is plain HTML, CSS and JavaScript in `public/`: start with `public/workspace.js` to make it yours, and
  set your brand colour at the top of `public/styles.css`. An app you already made keeps its own page.
- **The Try page can be switched on** (`apps/trial-web` and `apps/trial-api`, still off). It names who is responsible for it, has its own terms and
  privacy notice, records which terms a visitor accepted, and waits up to five minutes for a new address.
  [Putting it live](docs/try-page-go-live.md) has every step. [After you claim your trial app](docs/after-you-claim.md) is for visitors.
- **People connect an MCP client to your app by signing in** (the new brick mcp-oauth, beta). Until now an agent needed an API key. The
  person signs in to the app, sees what the client asks for and allows it for one workspace, to read or to read and write, and can
  end it at any time. Add `mcp-oauth` to the app's bricks and set `MCP_OAUTH_SECRET`; API keys keep working. See
  [its page](docs/bricks/mcp-oauth.md).
- **Use one part of a brick without the rest.** `@tangebricks/credit-wallet/service` (the ledger), `@tangebricks/multi-workspace/middleware`,
  `@tangebricks/audit-trail/service` and `@tangebricks/edge-traffic-armor/middleware` leave out the brick's routes and Hono. The main imports
  stay as they are. What your app then checks itself, with two examples: "Using part of a brick" in
  [docs/using-bricks-outside-the-monorepo.md](docs/using-bricks-outside-the-monorepo.md#using-part-of-a-brick).
- **A new password for people who forgot theirs.** Where Studio can send email, the sign-in page has "Forgot your password?":
  a code by email, then a new password. **Your account** has a form to change the password. Both end every other sign-in of
  the person and send an email about the change. See [A forgotten password](docs/sign-up-controls.md#a-forgotten-password).
- **A Studio you run for other people can ask them to accept your terms.** Set the address and the version of your terms, and
  if you want the address of your privacy policy and a least age. The sign-in page links both, whoever makes an account ticks
  one box, and Studio writes down who accepted which version and when. Somebody who signs in with GitHub for the first time,
  and everybody after a new version, is asked before they can change anything; reading, downloading, deleting and signing out
  work without it, and agents and apps go on. Studio brings no text of its own, and without the settings nothing changes. See
  [Terms and privacy policy](docs/sign-up-controls.md#terms-and-privacy-policy).
- **Connect Cloudflare by signing in, instead of pasting a token.** A person signs in at Cloudflare, comes back to the page
  they were on and chooses the account to deploy to. Studio checks the account's rights before it connects anything, renews
  the access by itself, and tells Cloudflare when the account is disconnected. When a deploy, a rollback or a drift check
  finds that the access ended, Studio offers **Connect again**, which replaces the old connection in every project of the
  organization. It is off until the person who runs the Studio registers an OAuth client at Cloudflare and sets
  `PX_CLOUDFLARE_OAUTH_CLIENT_ID` and `PX_CLOUDFLARE_OAUTH_CLIENT_SECRET`; without them nothing changes, and pasting a token
  works as before. It was tested against a stand-in, not yet against the real Cloudflare. See
  [Let people connect Cloudflare by signing in](docs/connect-cloudflare-sign-in.md).
- **Ready-made account screens** (#174). `npx @tangebricks/cli@latest account`, run in an app's folder, adds pages to sign up,
  sign in (password, code by email, another service), use two-factor sign-in, get a new password, see and end sessions, and
  delete the account. An app with the bricks for it also gets pages for workspaces and invites, API keys, and plans. They become
  files of the app, to change as you like. No app gets them without the command. See
  [docs/account-screens.md](docs/account-screens.md).
- **The typed client knows what six bricks' routes take and answer**: core-auth, multi-workspace, public-api-keys, rbac-policy,
  subscription-plans and checkout-gateway. `api.get("/api/workspaces")` is typed from the path to the last field, so a page for
  sign-in, workspaces, API keys, roles or plans needs no types of its own ([guide](docs/typed-client.md)).
  - A brick says it in its manifest: the new optional field `answers` of `httpRoutes`, one JSON Schema for each success status. A
    brick without it works as before. No route behaves differently, and no MCP tool was added or taken away.
  - A webhook that a payment provider calls is not in the client's types: it wants the provider's signature.
- **A created app has a typed client for its own API** (#174). `client/api.ts` is a small `fetch` client with no dependency,
  for a browser, a Worker or a script, with a session cookie or an API key. Its types are made from the app's
  `openapi.json`: a wrong field, path or query parameter does not compile. `npm run add-entity` and an upgrade write them
  again, `npm run client` does it by hand, and `npm run typecheck` fails when they are out of date. An older app gets it
  with `npx @tangebricks/cli@latest client`. See [Call your app's API with types](docs/typed-client.md).
- **Running a Studio for other people** ([docs](docs/running-a-studio.md)). A daily clean-up that deletes what has ended, when you give
  Studio a cron trigger; `GET /healthz`, which says whether Studio and its database work, for an uptime check; and how to set alerts for
  errors and spending in Cloudflare. A Studio you run for yourself needs none of it, and nothing is on until you turn it on.
- **Each of Studio's own keys can be replaced without losing a saved secret** ([docs](docs/running-a-studio.md#keys)). Keep the old
  key beside the new one (`PX_VAULT_KEY_OLD`, `PX_CONN_KEY_OLD`, `PX_TOKEN_KEK_OLD`): saved values open with either, an operator
  route encrypts them again with the new one, and says when the old one can go. `PX_TELEMETRY_SECRET_OLD` keeps the reports of
  deployed apps coming until each is deployed again. The docs also say what to do when a key leaked. A Studio without a second
  key works as before.
- **What to do when something goes wrong with a Studio you run for others** ([docs](docs/bad-days.md)). A guide with the steps in
  order, and what it needs: `PX_STUDIO_CLOSED` closes Studio for everybody but its operators; after its database was put back to an
  earlier moment, one operator request takes access away again from everybody who had lost it since; and a check says what no
  longer fits together, without changing anything. A Studio without the setting works as before.
- **Sign-up controls for a Studio you run for other people** ([docs](docs/sign-up-controls.md)). Settings for invite-only sign-up with
  a waiting list, a confirmed email address, and a Turnstile bot check; operator routes to invite people, and to stop new
  accounts or new sandboxes and deploys at once. `PX_STUDIO_LIMITS` limits how many organizations, projects, sandboxes, sandbox
  deploys, agent tokens and invitations one person and one organization may have, and how many new sandboxes the whole Studio
  makes in a day. An operator can suspend a person or an organization, and undo it: everything of theirs in Studio stops at
  once, their sandboxes too, and nothing is deleted. All of it is off by default: without the settings Studio works as before.
- **Studio: sign in to an app with your own OAuth client.** An owner or admin adds the client id and secret the app gave them,
  once for the organization, under Connections, Connect an app. Studio shows the callback address to register, signs in with
  that client, and renews the access with it. The secret is sealed, never shown again, and sent only to the app's own token
  address. Before, Studio had no client to sign in with, so no real app could accept it. An app without a client now offers
  saving a key instead and says who can add one, and an agent that asks for a connection is told the same. It has not been
  tried with a real app yet. A sign-in is not copied to a deployed app. See
  [Connect an app](docs/connect-an-app.md).
- **Past-due plans, dunning emails and plan gates, in beta and for test mode only** (part of #173). subscription-plans
  4.4.0 follows a recurring Stripe subscription through its signed events: a failed renewal makes the plan `past_due`, the
  customer keeps it for `pastDueGraceDays` (3 by default), and then the workspace goes to the default plan. `dunningEmails`
  (off by default) writes to the people who manage billing at each step. `requireEntitlement` and `requireLimit` gate a
  route and say why they refuse. It follows the subscriptions your own code links, and those the app starts (next entry).
  With `recurringSubscriptions` off, canceling in the app does not stop Stripe from charging for one your code linked: cancel
  at Stripe too. Apps that have none behave as before. See
  [Payments (beta)](docs/payments-beta.md) and [the design note](docs/billing-past-due.md).
- **Start a recurring subscription through Stripe, in beta and for test mode only** (part of #173). The setting
  `recurringSubscriptions` of subscription-plans, off by default, adds `POST /subscriptions/start`. It was written from Stripe's
  documentation and has not been run against Stripe yet; a live key is refused. A cancel (at the period's end or at once) is carried
  out at Stripe and is a success only once Stripe has confirmed it; it can be resumed, an open payment page can be closed, and there is a link to Stripe's
  customer portal. A workspace is not deleted while Stripe charges for one. The start route is also in
  the list of an app that offers its routes as MCP tools, and answers 404 while the setting is off.
- **An app can send its unhandled errors to Sentry or a similar service** (#175). Set one function with
  `requestIds({ reportError })` in `src/index.ts`. It gets the request ID, route pattern, status and error name after the
  response has gone, never a message, stack, URL, header or body, and it can't change or delay a response. Off by default.
  Guide, with a Sentry example: [Send errors to Sentry or another service](docs/runbooks/observability.md#send-errors-to-sentry-or-another-service).
- **A page for trying tangebricks without an account** (`apps/trial-web`, not live yet). A visitor accepts Cloudflare's
  terms, watches the eight real setup steps, opens the app, reads its sign-in codes and can keep it. After a claim it shows how
  to replace the app's two secrets. See [its README](apps/trial-web/README.md).
- **Sign-in with Microsoft and Apple.** core-auth 3.0.0 offers both next to GitHub and Google, each once its secrets are
  set, and the reference app shows the buttons and a plain message when a sign-in is refused. Apple needs a paid developer
  account and an https domain. An account starts or is joined only with an email the provider vouches for, so users with a
  personal Microsoft account may be refused; an emailed code works for them. Tested only against made-up answers and keys, not
  yet against the real Microsoft or Apple. Set-up steps: [core-auth](bricks/core-auth/README.md#microsoft-sign-in-story-149).
- **Two-factor sign-in with an authenticator app.** In core-auth 3.0.0 a user can require a code from an authenticator app,
  or a single-use recovery code, after every sign-in method but a passkey, which is two factors by itself. With it on,
  changing the email, deleting the account and adding a passkey need a code as well.
  multi-workspace 2.2.0 lets an owner require it of admins or of everyone. Off until a user or an owner turns it on. An
  app with its own sign-in page has to handle the second step first. Guide: [core-auth](docs/bricks/core-auth.md).
  API keys follow the rule: public-api-keys 4.0.0 refuses a key with 403 until the person who made it has two-factor on, and
  the owner is told which keys would stop before the rule changes.
- **A privacy export can leave out the app owner's own data, and says so.** A brick's manifest names the columns with a
  reason (`exportOmit`); the export lists both under `$omitted_columns`, never the value, and an unknown column is refused.
  llm-gateway uses it for the owner's estimated cost of an AI call. Exports of apps without such a column are unchanged.
- **A backend for trying tangebricks without an account** (`apps/trial-api`, switched off). It makes a temporary
  Cloudflare account for a visitor, deploys the `reference-ai-saas` template into it, and gives only that visitor the
  address, the sign-in codes and the link to keep the app. See [its README](apps/trial-api/README.md).
- **AI spend caps in money** (#178). llm-gateway 1.3.0 can cap what AI calls cost per UTC day, for the app, for each
  workspace and for each subscription-plans plan, from a price table you set. The most a call can cost is reserved before it
  runs, so parallel calls cannot pass a cap, and a model without a price is refused while a cap is set. Off by default. See
  [its README](bricks/llm-gateway/README.md#spend-caps-in-money-story-146).
- **Users manage their own sessions, email and account.** core-auth 2.8.0 lists a user's sessions and signs out one or
  all others at once, changes an email with a code sent to the new address, and deletes an account. The email change and
  the deletion need a sign-in from the last 10 minutes, as passkey changes already did. multi-workspace 2.1.0 refuses the
  deletion of a workspace's last owner. Guide: [core-auth](docs/bricks/core-auth.md).
- **An upgrade command for created apps.** `npx @tangebricks/cli@latest upgrade` (and `npm run upgrade` in new apps)
  lists each `@tangebricks/*` package's newer release with its CHANGELOG notes and the migrations it adds, and changes
  nothing; `--apply` raises the pins, appends the new migrations after the app's own and registers them, installs,
  applies them locally and type-checks, putting the files back if install or the local apply fails. Majors need
  `--accept-major <brick>`, and a brick that needs new wiring or adds a destructive migration is held back with the
  by-hand steps. `pnpm upgrade:check` proves it against fixture releases on a local registry. Guide:
  [Upgrading an app](docs/upgrading-an-app.md).
- **Apps made with `npm create` get staging and production, with a restore point.** `npm run deploy` deploys
  `<app>-staging` (its own Worker, D1 database and secrets); `npm run deploy -- --env production` deploys `<app>`. A
  guard refuses a staging bound to production's database or Worker, and before migrating an existing database the deploy
  prints a D1 Time Travel bookmark and the command that restores it (it stops if it cannot take one). The app's workflow
  deploys staging on push and production only from a manual run. `pnpm create:check` dry-runs both envs; the
  `create:live` drill deploys both. Docs: [How changes go live](docs/how-changes-go-live.md) (going back, and upgrade
  steps for older apps), the quick start, start.txt and [Workers Free vs Paid](docs/workers-free-vs-paid.md). Plain
  `tangebricks eject`, the assembler and Studio are unchanged.
- **Temporary D1 errors are retried on three reads, and a D1 limits guide.** `@tangebricks/sdk` exports
  `withD1Retry`: it retries one D1 call only on an error Cloudflare marks as temporary (`Network connection lost.`, a
  storage reset and the like), at most 3 attempts and about 300 ms of waiting, and throws every other error at once.
  credit-wallet 2.1.2 (balance read), audit-trail 1.3.2 (event listing) and core-auth 2.7.2 (session lookup, so a
  moment's D1 outage no longer answers a signed-in user 401) use it; no brick write is wrapped. New guide:
  [docs/d1-limits.md](docs/d1-limits.md), with a troubleshooting entry.
- **Sign-in email through Cloudflare Email Sending, and a loud outbox-only signal.** `@tangebricks/omnichannel-outbound`
  2.1.1 has a built-in `cloudflare` provider: `PX_EMAIL_PROVIDER=cloudflare`, `PX_EMAIL_FROM` and a `send_email`
  binding named `EMAIL` send sign-in mail with no API key. An assembled app's `/readyz` gains an `email` field
  (provider, delivered, and a warning while mail only goes to the outbox); its status code does not change.
  `.dev.vars.example` names the providers. New guide: [docs/email.md](docs/email.md), with a troubleshooting entry,
  "Users don't get the sign-in email".
- **Each release tag gets its GitHub Release.** After the release workflow has every package on npm, a separate job
  creates the tag's GitHub Release from its `CHANGELOG.md` section: a candidate as a pre-release, a release as Latest.
  See "The release workflow" in [RELEASING.md](RELEASING.md).
- **The command line is `tangebricks`.** `@tangebricks/cli` installs a `tangebricks` command (`npx tangebricks --help`,
  `pnpm tangebricks eject ...` in the repository). `projectx`, its old name, still works and runs the same file.

### Changed

- **Studio's activity log shows invited email addresses, hints of keys and names of Cloudflare accounts to owners and admins
  only**, like the members page. Everybody else in the organization, and agents, see the same entries without them. The code
  for a network address in the log is made with Studio's own secret. It is in no answer: `ipHash` is gone from the entries.
- **An invitation to an organization is deleted 30 days after it was answered, was withdrawn or ran out**, when the
  [daily clean-up](docs/running-a-studio.md#daily-clean-up) is on.
- **[What Studio stores](docs/what-studio-stores.md)** lists every table, how long it is kept and when it is deleted. The docs also
  say how to switch off Cloudflare's request logs.
- **`openapi.json` describes a table's routes as they answer.** A record comes as `{ item }`, a list has `total`, `limit` and
  `offset`, a delete answers `{ deleted: true }`, an optional field can be null, and there is no `workspace_id`. The list's
  `limit` and `offset` and the error answers are described too, and `X-Workspace-Id` is no longer required, because an API
  key has its own workspace. The routes themselves did not change.
- An app's MCP tool that lists a table takes `limit` and `offset`, so an agent can read past the first 50 rows.
- `tangebricks upgrade` writes the routes a new brick release changes into `openapi.json`, and keeps what
  you changed there. Before, it only said that they changed.
- **A checkout buys the plan as it was offered** (subscription-plans 5.0.0). If a plan's interval was changed while a checkout was
  open, the payment gave the new interval at the old amount: 900 for a month became a year, and a paid year could become a
  month. The order now keeps the interval and the plan credits it was started with. Open checkouts from before the upgrade
  still complete. Migration 0007 only adds columns and an index. The checkout also answers `replaces_plan` when the payment
  would end another paid plan early: show it to your customer. Guide: [subscription-plans](docs/bricks/subscription-plans.md).
- **A plan paid once, canceled at once and bought again starts when it is paid** (subscription-plans 5.0.0), no longer at the end of the
  canceled period. One order whose credits cannot be granted no longer holds up those of the others, and changing or canceling a
  plan is limited to 20 requests a minute for each workspace.
- **A sign-in belongs to the email it was started for** (core-auth 3.0.0). One that is under way while the account's email
  changes fails, and the user signs in with the new email. Passkeys go on.
- **An open invite belongs to its maker's current membership** (multi-workspace 2.2.0). If the person who made one left the
  workspace and joined again since, it answers `INVITE_REVOKED`: make a new one. `GET /api/workspaces/:id/invites` marks such
  invites `revoked: true`. Other invites go on, and there is no migration. If your app
  keeps its members behind SQL views, check their times first: see [the guide](docs/adopting-existing-tables.md).
- **The repository's GitHub Actions workflows are locked down.** Every action is pinned to a commit SHA, each job gets
  only the token permissions it needs (`id-token: write` only in the job that publishes to npm, which no longer uses a
  shared cache), and the evidence workflow no longer pastes a branch name into a script. CI fails on a high-severity
  zizmor finding. Nothing in the packages changes.
- **Outbound webhook headers carry the product name.** `@tangebricks/outbound-webhooks` sends `X-Tangebricks-Event` and
  `X-Tangebricks-Signature`, and its User-Agent is `tangebricks-webhook-dispatcher/1.0`. The MCP server reports its name
  as `tangebricks`. The old internal name "ProjectX" is gone from docs, comments and messages; storage names that
  deployed apps rely on (`_projectx_*` tables, key derivation strings, Cloudflare resource prefixes) are unchanged.
- **Placeholder addresses use the product name or example.com.** The hosted sandbox address is
  `<id>.sandbox.tangebricks.com` (one constant for routing and preview URLs; the hosted sandbox is not launched). The
  default Studio and app base URLs are `studio.tangebricks.local` and `app.tangebricks.local`
  (`@tangebricks/integration-connections`' default OAuth callback). `@tangebricks/checkout-gateway`'s gateway-less
  placeholder checkout URL is `https://checkout.example.com/...`.

### Security

- **Unsigned webhooks are refused on every public deploy (#151).** `PX_WEBHOOK_ALLOW_UNSIGNED="dev"` was refused only for
  `production`. A deploy with a real identity serves `/api` without the access key, so a preview or staging deploy with
  the flag accepted unsigned webhooks from anyone. The plan now adds `DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY`, a secret
  with that name is refused too, and a deploy, promotion or rollback checks again before it uploads and deletes such a secret
  the Worker still holds. `npm run deploy` in an
  app made with `npm create` refuses the flag for staging and production; an app created earlier keeps its old script.
  Local dev and deploys behind the access key are unchanged.
- **hono 4.13.28 and parse5 8.1.1.** Every brick, app and package that pins hono moves from 4.13.20 to 4.13.28, with Hono's
  security fixes up to that version: its AWS Lambda adapters (GHSA-fchq-xxfc-3c5m), `app.mount()`, `validator()`, patterns in
  route parameters and JSX streaming, none of which the bricks use. If your own routes use them, upgrade soon. A `HEAD`
  request to a route that streams its answer now ends the stream at once. Published bricks get a patch version. New apps
  start on 4.13.28; in an existing app, the upgrade command raises the app's own `hono` with its bricks. parse5, a
  development dependency through
  jsdom, is held at 8.1.1 or later (GHSA-wp8c-jm64-5g84, a crash on malformed input).

### Deprecated

- `X-ProjectX-Event` and `X-ProjectX-Signature` on outbound webhooks. They are still sent with the same values as the
  new headers, so existing receivers keep verifying; they will be removed in a future major version.

## [0.6.0] - 2026-12-15

### Added

- **Real deploys from the hosted Studio (story 11.2).** A Studio running as a Worker now builds the app's Worker from a
  prebuilt deploy kit (`pnpm kit:build`) kept in its own static assets, instead of refusing with
  `DEPLOY_BUNDLER_NOT_CONFIGURED`. The CLI composes the same way, so both upload the same bytes. Each deployment records
  its kit; a rollback replays exactly that kit and a promotion keeps the kit Preview ran. Kits are kept by their hash, so a
  release that changes only platform code keeps its older kit too. See "Deploy kits" in [docs/live-deploy.md](docs/live-deploy.md).
- **Add a table with one command (story 4.18).** An app made by `npm create @tangebricks` has
  `npm run add-entity <name> [field:type ...]`: it writes the table's declaration, its migration (registered for the
  readiness check with its sha256), its OpenAPI description and its privacy rule, and refuses a taken or reserved name
  without changing a file. The table's routes, workspace guard and MCP tools follow. See
  [docs/add-a-table.md](docs/add-a-table.md), which also lists the steps by hand.

### Changed

- **A clearer sample table, and first-run notes (story 4.20).** The `reference-ai-saas` and `ai-credits-saas`
  templates' sample table is now `sample_usage_entries`; their sample workflow writes to it as
  before. Apps and Studio projects made from the earlier templates keep their old table; Studio adds its sample rows
  only to a table named `sample_usage_entries`, so their next sandbox deploys add none. The quick start and troubleshooting guide now cover npm 11's install-script warning for `esbuild` and
  `workerd`, a stale `workerd` holding port 8787 after `npm run dev` stops, npm's `latest` tag lagging `next` before
  v0.6.0, and Better Auth's own sign-in limits as the code sets them.
- **One extra redeploy per environment.** A composed Worker's code hash is computed over its modules, so the first deploy
  of each environment after upgrading uploads the Worker once more, even with no other change.

### Bricks

34 bricks changed version since v0.6.0-rc.3 (its release snapshot, releases/v0.6.0-rc.3.json). Each quotes its own CHANGELOG.md for the versions it gained.

#### audit-trail 1.3.0 → 1.3.1

> **1.3.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### binary-assets 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### checkout-gateway 1.2.0 → 1.2.1

> **1.2.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### core-auth 2.6.0 → 2.7.0

> **2.7.0** — sign-in codes in the terminal, locally (story 4.19)
>
> ### Added
>
> - `PX_DEV_PRINT_SIGNIN_CODES`: set to `true` (or `1`), each emailed sign-in code is also printed once to the console
>   (`Sign-in code for <email>: <code>`), so an app signs in under `npm run dev` without reading the outbox. Local only:
>   `npm create @tangebricks` writes it into `.dev.vars` and nowhere else, and it is ignored when `PX_ENVIRONMENT` is
>   `production`. Unset, nothing about a code is logged, as before.

#### credit-wallet 2.1.0 → 2.1.1

> **2.1.1** — source comments tidied (story 4.12)
>
> ### Changed
>
> - Two option comments in `src/routes.ts` no longer refer to another product's settings; no behaviour change.
> - NOTICE names the current copyright holders.

#### cron-alarms 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### data-privacy-gdpr 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### document-parsing 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### dynamic-entities 1.1.0 → 1.1.1

> **1.1.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### edge-traffic-armor 3.1.0 → 3.1.1

> **3.1.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### feature-flags 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### identity-federation 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### in-app-notifications 3.1.0 → 3.1.1

> **3.1.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### integration-connections 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### live-chat 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### llm-gateway 1.2.0 → 1.2.1

> **1.2.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### metered-usage 2.2.0 → 2.2.1

> **2.2.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### multi-workspace 2.0.0 → 2.0.1

> **2.0.1** — source comment tidied (story 4.12)
>
> ### Changed
>
> - The `requireNotSuspended` comment in `src/middleware.ts` no longer refers to another product; no behaviour change.
> - NOTICE names the current copyright holders.

#### oidc-verify 2.1.0 → 2.1.1

> **2.1.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### omnichannel-outbound 2.0.0 → 2.1.0

> **2.1.0** — the message from the step's settings (story 9.13)
>
> ### Added
>
> - **Send to, Subject and Message settings.** The `send_message` node can take its message from its `to`, `subject`
>   and `body` settings (after their `{{steps.…}}` expressions are resolved). With none of them set, it sends its `in`
>   message as before. With any of them set, the recipient comes from `to` alone, never from the input: a `to` that
>   resolves to no text (null, empty, an object) fails the step with `SEND_TO_EMPTY` and sends nothing. A `body` that
>   holds text replaces the input's body and template, a `subject` that holds text its subject, and the `channel`
>   setting the input's channel. The rule is `sendMessageFromStep` in `@tangebricks/sdk`, shared with Studio's test
>   mode, which shows the same message as "would be sent" and sends nothing.

#### outbound-webhooks 2.0.0 → 2.0.1

> **2.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### platform-admin 2.2.0 → 2.2.1

> **2.2.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### product-analytics 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### public-api-keys 3.2.0 → 3.2.1

> **3.2.1** — rate-limited key requests answer in the promised error shape (PR #244)
>
> ### Fixed
>
> - A key request refused by the rate limiter now answers 429 with `{ "error": { "code": "RATE_LIMITED", "message":
>   "Too many requests" } }`, the shape this brick promises since 2.0.0, instead of the shared limiter's flat shape. The
>   `Retry-After` and `RateLimit-*` headers are kept.
>
> ### Changed
>
> - NOTICE names the current copyright holders.

#### queue-jobs 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### rbac-policy 3.1.0 → 3.1.1

> **3.1.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### search-faceted 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### subscription-plans 4.2.0 → 4.2.1

> **4.2.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### tabular-engine 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### threaded-discussions 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### user-onboarding 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### user-profile 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### vector-memory 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

#### webhook-gateway 1.0.0 → 1.0.1

> **1.0.1** — current copyright holders in NOTICE
>
> ### Changed
>
> - NOTICE names the current copyright holders; no code change.

## [0.6.0-rc.3] - 2026-12-10

### Changed

- **Publishing is tokenless from this release on.** Every package was set up for trusted publishing from the release
  workflow, the bootstrap token was deleted, and each package requires 2FA and disallows tokens. This release
  validates the trusted publishers of the ten release-version packages within npm's 48-hour window. See
  [RELEASING.md](RELEASING.md#trusted-publishing-expires-unless-a-publish-validates-it).
- **`pnpm npm:trust`** takes `--only <packages>` to set up just the bricks a release will publish, and counts a package
  that already has the trusted publisher (npm's 409) as set up once `npm trust list` confirms it.

### Bricks

No brick changed its version since v0.6.0-rc.2 (its release snapshot, releases/v0.6.0-rc.2.json).

## [0.6.0-rc.2] - 2026-12-09

### Fixed

- **The npm publish no longer gives up while npm is still listing a new package.** The `v0.6.0-rc.1` run uploaded
  `@tangebricks/sdk`, then failed its 3-minute check: npm took about 5 minutes to list the brand-new package.
  `pnpm release:publish` now uploads every package first, then checks them all together, waiting up to 20 minutes.
  `0.6.0-rc.1` of `@tangebricks/sdk` stays on npm; this release candidate replaces it.

### Bricks

No brick changed its version since v0.6.0-rc.1 (its release snapshot, releases/v0.6.0-rc.1.json).

## [0.6.0-rc.1] - 2026-12-09

### Added

- **npm publishing from a release tag (story 4.5).** Pushing a `v*` tag runs the new release workflow: after the
  owner's approval in the `npm-publish` environment and `pnpm release:check`, `pnpm release:publish` publishes the 44
  packages on the publish list to npm with provenance, in dependency order. It refuses a tag that differs from the
  packages' version. A re-run skips versions npm already has with identical files. A brick whose content changed without
  a version bump fails the publish. The first publish uses a 7-day bootstrap token; then `pnpm npm:trust -- --apply`
  sets up trusted publishing on every package, the token is deleted, and the packages are set to require 2FA and
  disallow tokens. See [RELEASING.md](RELEASING.md).
- **Release candidates and release versions.** `v0.x.y-rc.N` tags are releases. `pnpm release:prepare` now stamps the
  release's version into the ten release-version packages (sdk, telemetry, cli, create, mcp-server, assembler,
  blueprint, runtime, core-nodes, gateway-adapters), which were still at `0.0.0`. `pnpm release` refuses while any of
  them is not at the release's version (`--publish-dry-run` warns). A release candidate publishes them under `next`;
  bricks keep their own versions, under `next` too while a first-party peer they name is a pre-release.
- `node scripts/create-live.ts --from-npm <version>` runs the `npm create @tangebricks` live drill from the real npm
  registry, with its own evidence file.

### Changed

- **Bricks name their first-party packages as peers.** Every `@tangebricks/*` runtime dependency of a brick (and
  gateway-adapters' dependency on credit-wallet) is now a `peerDependency` (`workspace:^`, packed as `^<version>`), so
  an app holds exactly one copy of each package and a mismatch fails at install. Apps made by `projectx eject` and
  `npm create @tangebricks` pin the SDK and every first-party peer. A brick already on npm whose only change is a
  first-party range that still accepts this release's versions is not republished. The published `package.json` drops
  `devDependencies`.

### Fixed

- **Studio API: intermittent HTTP 500s on Cloudflare Workers.** About 1 in 20 requests (sign-in, `/api/auth/me`, orgs,
  projects, project operations) failed with "This promise was created by a request that has since ended". The session
  schema step shared one pending database sweep between requests, and a request cancelled mid-sweep (a page reload)
  left it unable to settle for every later request in that isolate. Only a plain "swept" flag is now shared.

### Bricks

1 brick changed version since v0.5.0 (its release snapshot, releases/v0.5.0.json). Each quotes its own CHANGELOG.md for the versions it gained.

#### outbound-webhooks 1.0.0 → 2.0.0

> **2.0.0** — permissions (story 4.10: release review)
>
> ### Breaking
>
> - Every route checks `outbound-webhooks/webhooks.manage` (owner or admin by default) with the sdk's
>   `requirePermission`: listing, adding and removing endpoints, sending events, and listing and replaying deliveries. A
>   member now gets 403 `FORBIDDEN_PERMISSION` (with `permission: "outbound-webhooks/webhooks.manage"`); before, any
>   member of the workspace could. Clients calling these routes as a member: use an owner or admin, or, with
>   rbac-policy installed, a custom role granted the qualified permission.
>
> ### Added
>
> - Manifest `permissions`.
>
> ### Fixed
>
> - `outboundWebhookMiddleware` keeps a webhook service the app already set on the request (for example one with its own
>   fetcher or host resolver) instead of always replacing it with a default one.

## [0.5.0] - 2026-12-03

Private beta. This release closes Phase 1 (real proof) and passes the G1 private beta gate: see
[docs/g1-gate.md](docs/g1-gate.md). It is provided as is, with payments in test mode only; see "Beta terms and support"
in the README for how to ask questions, report bugs and join the beta. Packages are not on npm yet.

### Highlights

- **Agent benchmark passes in both start modes.** Iteration 6 passes on all five briefs, from scratch and from a template
  (story 1.36 added template-start mode; 1.38 counts brick removals as the bricks stage). A fifth brief that asks for
  agent access (1.39) passes the API-key and audit lines. The harness signs in for real (1.33) and leaves a running test
  Studio alone (6.8). See [docs/benchmark.md](docs/benchmark.md).
- **Agent access.** Agents reach for the public API keys and audit trail bricks when a brief needs other agents to use
  the app (4.8); `npm create` templates ship both by default (1.34); `validate_blueprint` warns when an app has no agent
  access path (1.35).
- **Packages outside the monorepo.** Every publishable package goes through one publish path and is checked against a
  local registry (4.1, 4.2); ejected apps depend on the `@tangebricks/*` packages (4.3); `npm create @tangebricks` starts
  an app from a template (4.4).
- **Docs.** Generated brick reference pages (4.6), quick start and guides (4.7), contributor experience (4.9).
- **Maintenance.** Refactor sweep: always-on diagnostic tail, glob headroom, name cleanup (6.12).

### Bricks

No brick changed its version since v0.4.0 (its release snapshot, releases/v0.4.0.json).

## [0.4.0] - 2026-12-02

### Story 6.14: importer typed responses, pagination and name fidelity

Changed:

- **Collision-safe operation ids.** When several spec operations sanitize to the same id, every one of them (the first
  too) now gets `<base>_<method>` (then `_<method>_2`, ...): at most 64 characters with the suffix, never `__`, never an
  id another operation uses. Each is includable by its own id; naming the shared base id is still refused as
  `OPENAPI_IMPORT_AMBIGUOUS_OPERATION` with the candidates listed. Ids that collide with nothing are unchanged (the five
  packs' ids did not move). The cashfree-pg-min fixture now imports 2/2, Stripe 612/612 and GitHub 1254/1254.
- **OpenAPI auto-pagination.** `has_more`, `next_cursor`, `nextPageToken`, `next` and `Link` responses with the matching
  request parameter get `pagination` (`PAGINATION_MAPPED`). Detected pagination (OpenAPI and Discovery) carries
  `followPages: false` and `maxPages: 5`: one page per run, with `truncated` and `nextCursor`.
- **Path params by wire name.** `callOperation` substitutes a path placeholder from the param whose `wireName` is that
  placeholder, so an altered path param name reaches the wire as the spec wrote it.
- **Importer-aware fidelity checks.** `response_schema_ignored`, `pagination_unmodelled`, the three name classes and
  `op_id_collision_overwrites` are cleared only when the importer's output models them, with a degraded-import test per
  class. The committed baseline is ratcheted down: `response_schema_ignored` 2089 to 362 and `pagination_unmodelled`
  377 to 25 across the corpus; no count rose.

Added:

- **`followPages` node input** (optional boolean) on every paginated integration node, and a `followPages` option on
  `callOperation`; `nextCursor` is absolute (offset/page), and `link` / `bodyNextUrl` nodes get a `pageUrl` input to continue
  from it under the same `allowedHosts` checks. Studio import refuses a colliding base id with `IMPORT_AMBIGUOUS_OPERATION`.
  Curated pack pagination keeps following by default. The `truncated` and `nextCursor` ports lose their
  labels to keep paginated nodes inside the 250-token `get_node` budget.

### Story 6.13: import your own API from Studio and MCP

Added:

- **Import API in Studio and over MCP.** A builder imports an OpenAPI 3.x, Swagger 2.0 or Google Discovery spec, by https
  URL or uploaded file, into one project: `POST /api/projects/:project/integrations/import/preview` shows the importer's
  report (lenient mode, generated curation), `.../proposal` creates a pending proposal with the new human-only
  `set_integration` op (strict-mode manifest, every approximated or unsupported entry acknowledged; refused while a selected
  operation is blocking). The new MCP tool `import_api` (113 definition tokens; Session B 7859 of 8000) runs the same
  service from a URL and always ends in a pending proposal that only a human session can accept (AD-V8).
- **Safe fetch and caps.** Spec URLs only through the sdk's egress guard (https, public addresses, every redirect
  re-checked) with a timeout and a streamed 2 MiB cap; uploads capped while they stream. Private, loopback, metadata,
  plain-http and userinfo URLs are refused with stable codes before any request; a larger spec is 413
  `IMPORT_SPEC_TOO_LARGE`.
- **Per-project integrations** (`state.integrations`, blueprint): manifest, `specHash` and source only (never the spec,
  never a credential), at most 10 per project and 128 KiB each, sharing a 1 MiB content budget with static assets. They
  are merged over the shipped catalog wherever a project's catalog is read (`withProjectIntegrations`, assembler):
  `applyOps`, readiness, diff (`SemanticDiff.integrations`, requires human approval), semantic and build hashes, export
  and import, Studio's runtime executors, the MCP node index, studio-web's palette, the assembler
  (`project-integrations.json`) and the deploy bundle's Workflow registry.
- **Credential scrub** (`@tangebricks/integrations/worker`): sample values on security schemes and credential-named
  parameters and headers, server URL secrets and key-shaped values are removed from the manifest and the report.
- **Live drill** `--integration-import-check` on the reference app (offline tests; the owner runs the live drill).

Changed:

- `@tangebricks/integrations` gains a Worker entry (`./worker`) without the tokenizer or `node:crypto`
  (`importIntegrationCore`, `computeSpecHashWeb`); the CLI, `fidelity:check` and `openapi:import --all --check` are
  unchanged. `computeSpecHash` moved from `util.ts` to `spec-hash.ts` (same export from the package).
- Runtime: binding an integration executor no longer registers its manifest isolate-wide, and project-scoped catalog
  entries are never registered globally; `buildExecutorsFromCatalog` resolves the catalog's own operations first.

### Story 6.11: brick routes as MCP tools on built apps

Added:

- **Routes declared one by one** (assembler, generic). Manifest `httpRoutes`: each route's method, path (relative to the
  mount), `operationId`, summary, the `permission` it checks or its `exempt` kind, its query parameters, whether it reads
  an `Idempotency-Key` header, its JSON body (`body.from`, the zod schema it parses, and `body.schema`, that schema as
  JSON Schema) and `tool: false`. The schema refuses a duplicate route or operationId, a permission the brick does not
  declare, a write with neither a permission nor an exemption (or both), an exemption that is not exactly its
  `permissionExempt` entry, and a GET with an exemption, a body or an Idempotency-Key. A brick without `httpRoutes` is
  valid as before.
- **OpenAPI from declarations.** A declaring brick's operations replace its `GET`/`POST /api/<prefix>` placeholders: the
  declared `operationId`, the security of its guard (workspace header behind a workspace guard), path, query and
  `Idempotency-Key` parameters, the body schema, and `x-px-brick`, `x-px-permission`, `x-px-exempt`, `x-px-tool`,
  `x-px-idempotency-key`. Bricks without declarations keep the placeholders.
- **Brick routes as MCP tools.** `mcp-tools.json` adds every eligible declared route (fail closed: under the brick's own
  workspace-guard paths, not denylisted, not exempt of any kind, a write naming a declared permission, not `tool: false`,
  not the authenticator brick's, and a permission that one of the authenticator's `worker.mcpAuthenticator.keyRoles`
  holds by default, since a key is never granted more). Every `permissionExempt` route is excluded now, not only
  operator ones. Assembly fails, naming both operations, when two operations of an app share an `operationId` (an
  entity's CRUD id and a declared route's, say). `auth` exemptions are documented with no security, like webhook and
  public routes. A tool for a
  route that reads `Idempotency-Key` takes an `idempotencyKey` argument (sdk), sent as that header and nothing else.
  Tool calls still go through the existing `/mcp` sub-request path, so every guard runs unchanged.
- **The eight segment bricks declare every route:** core-auth 2.6.0, rbac-policy 3.1.0, subscription-plans 4.2.0,
  metered-usage 2.2.0, public-api-keys 3.2.0, edge-traffic-armor 3.1.0, platform-admin 2.2.0, in-app-notifications 3.1.0
  (their route body schemas are now exported). The reference template's app gains the subscription-plans, metered-usage
  and edge-traffic-armor tools; no operator, webhook, self, auth or key route is a tool.
- **Drift gate.** `pnpm lint:route-permissions` (in `ci:gates`) fails, for a declaring brick, when a registered route
  (GET included) is not declared or a declared one is not registered, naming it; when the declared permission, exemption,
  query names or Idempotency-Key header differ from the code; and when a declared body schema is not exactly
  `z.toJSONSchema(<from>, { io: "input" })` of the zod schema the brick's `src/routes.ts` exports (zod 4.6.7 generates
  it; `pnpm routes:schemas` writes them).
- **Attack suite.** `packages/assembler/test/brick-tools.attack.test.ts` calls every brick tool of the route-permissions
  app through `/mcp` and the same request over HTTP with the same key: the same status and body for an admin, member and
  read-only key, cross-tenant, an invalid body, the checkout's rate-limit bucket and Idempotency-Key replays.

### Story 6.18: passkeys and automatic plan detection for auth profiles

Added:

- **core-auth 2.5.0: passkeys** (Better Auth's `@better-auth/passkey` 1.7.27 on SimpleWebAuthn 13, all MIT apart from
  `asn1js` BSD-3-Clause, `reflect-metadata` Apache-2.0 and `tslib` 0BSD; WebCrypto only, tested in workerd and in the
  bundled reference app). On both profiles. A signed-in user adds one from a fresh session; anyone signs in with one (no
  email typed). User verification is required; challenges are single-use and expire after 5 minutes; the answer must
  name the app's origin and host; a user lists and deletes only their own. No passkey-first sign-up: every account keeps
  a verified email, and recovery is by emailed code. The relying party is `PX_APP_BASE_URL` (or a trusted request
  origin). Migration `0002_passkeys.sql` (the global `passkey` table, `credentialID` UNIQUE); per-IP rate limits on the
  ceremony routes. `GET /auth/methods` reports `passkeys: true`. The reference page offers "Sign in with a passkey" and,
  after a code sign-in, "Add a passkey", only where the browser has WebAuthn.
- **Plan detection, shown never applied.** Manifest `planHints` (assembler, generic): `{ setting, plan: "workers-paid",
  suggest, message }`. When the blueprint leaves that setting unset and no earlier lock fixed it, Studio's deploy plan
  (`accountPlan` in `POST .../environments/:env/plan`, shown in the plan dialog) and the CLI provisioner plan
  (`planDeploy`, `formatPlan`) read `GET /accounts/{id}/subscriptions` with the deploy token and show the message on
  Workers Paid. Without Billing Read (403), an unknown answer shape or Cloudflare unreachable: "plan unknown". Never a
  blocker; `deploy()` never reads it. core-auth's hint suggests `authProfile: "paid"`. The deploy code names no brick
  (`packages/deploy/src/account-plan.ts`).
- **Security review fixes:** adding, renaming or removing a passkey needs a verified email and a sign-in from the last 10
  minutes; adding one emails the owner; an unproven account's passkeys are removed when the mailbox owner first signs in;
  expired challenge rows are swept and sign-in options have a global cap; the SDK limiter counts IPv6 callers by /64 and
  has a `global` key; Studio keeps each account's plan probe 5 minutes, says "token unavailable" when the deploy token
  cannot be read, and caps the subscriptions answer at 256 KiB.
- **The live drill asks again for `/app.js`** (as it does for `/`) when it is not served yet right after the landing page:
  a changed file is a new asset hash, which can appear later.
- **`pnpm auth:cpu-bench`** measures the passkey register and sign-in requests through the library (about 4 ms of
  estimated CPU each, like the other passwordless paths).
- **`--auth-profile-check`** also registers a passkey on the code session (a software authenticator in the driver: an
  ES256 key, real verification on the live Worker), signs out and signs in with the passkey alone, inside the CPU tail.

### Story 6.17: auth profiles for Workers Free and Paid (passwordless on Free)

Changed:

- **core-auth 2.4.0: `authProfile`, `"free"` (the default for new apps) or `"paid"`.** On `free`, password sign-up,
  sign-in, reset and change answer 403 `PASSWORDS_DISABLED` (no OWASP password hash fits the Workers Free plan's 10 ms of
  CPU); people sign up and in with an emailed 6-digit code (Better Auth's `emailOTP`: stored encrypted, 5 minutes, 3
  guesses, rate-limited per IP and per email), a sign-in link, or GitHub/Google when their secrets are set. `free` needs
  an email sender (refused at assembly without one). `paid` adds story 6.10's passwords and needs Workers Paid.
  `passwords: true` with `free` is refused. Optional Turnstile on sending (`TURNSTILE_SECRET_KEY`), Google sign-in,
  `GET /auth/methods`. See core-auth's README and CHANGELOG.
- **Upgrades keep passwords.** An app that already ran an older core-auth gets `authProfile: "paid"` on upgrade (the
  setting's `upgradeDefault`), shown in the upgrade review; only new apps start passwordless.
- **Templates.** The reference template runs `free`; its landing page offers the emailed code (password forms only on
  `paid`). The ai-credits-saas, b2b-workspace-app, marketplace and stripe-discord-ops templates gain
  omnichannel-outbound, so every template has a sign-in method.

Added:

- **Manifest `settingRules`** (assembler, generic): a brick refuses a combination of its own settings (checked at assembly
  and by `checkBrickConfig`, so Studio and MCP refuse it too), or of a setting and whether the app provides a capability
  (`{ "capabilityProvided": "<capability>", "equals": false }`, checked at assembly).
- **Setting `upgradeDefault`** (assembler, generic): the value an app whose previous lock lists the brick but not the
  setting gets instead of `default`; it stays recorded in the lock. The upgrade review names the default new apps get.
- **`pnpm auth:cpu-bench`** (`scripts/measure-auth-cpu.ts`): the CPU of each sign-in path in workerd, outbound calls
  mocked. Passwordless paths estimate at 3 to 5 ms; a password sign-in about 170 ms.
- **The live reference drill signs in by emailed code** (read from the outbox with the access key) and checks that a
  password sign-up and a password reset are refused; the upgrade, rollback, eject and core-auth preview drills sign up by
  code too. `--auth-profile-check` adds a live tail of the preview Worker (Cloudflare's tail API on the run's own Worker;
  the token needs Workers Tail Read), opened before the auth traffic and the page-change redeploy, whose events must
  show no `exceededCpu` / 1102 on `/api/auth/*`.

Not in this story: passkeys (`@better-auth/passkey`), and reading the account's plan on deploy.

### Story 6.7: release notes and evidence per release

Added:

- **`pnpm release:prepare`** (`scripts/release-prepare.ts`, `scripts/lib/release-notes.ts`), run on a clean `main`
  before `pnpm release`. It moves the Unreleased content of this file into a new `## [0.x.y] - date` section, leaves a
  fresh Unreleased, and adds a "Bricks" subsection: each brick whose version changed since the previous release, quoting
  the brick's own CHANGELOG for the versions it gained (parsed with `parseChangelog`, as `catalog:build` parses them). It
  regenerates the README's "What works today" section, whose staleness reference is the newest release here. It writes
  `releases/v0.x.y.evidence.json`: the verdicts and inputsHash, the live evidence index of
  `evidence/deployed/integrity.json` (file, sha256, `commandStartedAt`, label), and the `release:check` result at
  preparation time, with stale and unlabelled runs listed. It commits nothing, and `--dry-run` writes nothing.
- **`pnpm release`** commits the catalog snapshot together with those prepared files. It refuses when the version was
  not prepared; when its prepared files are stale (HEAD moved, the evidence or README changed, the evidence snapshot
  was edited, or its date differs from the CHANGELOG section's); when the snapshot records live-evidence integrity
  errors or no verdicts; and when the tree has any other change. A failed `release:check` result is printed as a loud
  warning, not refused. The live upgrade drill prepares each release in its clone before cutting it. "Cutting a release"
  in CONTRIBUTING.md has the steps. Nothing is pushed or published.

Changed:

- **`release:check` uses the README's staleness rule.** A live run is stale for a release when it started before the
  release's day (`isStale`), and the release is the newest one in CHANGELOG.md at `--ref`. Before, the cut-off was the
  release commit's time, so a run from the release day itself counted as current in the README but failed
  release:check. `commitDateOf` is removed.

### Story 6.6: an ejected app goes live and keeps its data

Added:

- **The database hand-over.** Every ejected folder ships `scripts/adopt-database.mjs` (`npm run adopt-database --
  --remote`). It records the migrations a Tangebricks deploy ran (`_projectx_migrations`) in wrangler's own table
  (`d1_migrations`), so `wrangler d1 migrations apply` sees them as applied and runs nothing twice. It matches each
  migration without its counter, refuses with nothing written when a migration that ran is missing from `migrations/`
  or its sha256 differs from the file, writes only rows that are not there yet (a second run writes nothing), and has
  `--dry-run` and `--check`. Its source is `packages/cli/src/adopt-database.ts`, shipped with the types removed.
- **A deploy workflow** in every ejected folder, `.github/workflows/deploy.yml`: `npm ci`, type-check, build, stop on an
  unset `database_id` or a due hand-over, `wrangler d1 migrations apply`, `wrangler deploy`, with `CLOUDFLARE_API_TOKEN`
  and `CLOUDFLARE_ACCOUNT_ID` repository secrets that only the wrangler steps see. Checked offline (YAML and steps).
- **Eject from a Studio export**: `projectx eject <export.json>` ejects the blueprint Studio assembles and deploys.
- **The live eject drill**, `scripts/live-studio-deploy.ts --blueprint reference-ai-saas --eject-check`: deploy through
  Studio, write data, export and eject, hand over the same D1, deploy the ejected Worker with wrangler, check it, tear
  down. Wrangler reaches Cloudflare only through a local proxy into the run's guard (`scripts/lib/wrangler-proxy.ts`),
  with a one-run proxy token instead of the API token. Not run yet; its evidence will be
  `evidence/deployed/studio-eject-drill-result.json`.
- `pnpm eject:check` also checks the landing page and runs the hand-over with the folder's own wrangler on a local D1
  migrated the Tangebricks way.

Changed:

- Ejected apps serve their `public/` files themselves (`src/ejected-assets.ts`, wired in as the not-found handler) with
  the security headers the deploy wrapper added. Before, an ejected app with a landing page answered 404 on `/`.
- `.dev.vars.example` lists `POC_ACCESS_KEY` as an optional secret with what reads it (no gate stands in front of an
  ejected app); the README says which settings a Tangebricks deploy set by itself, that workflows do not run, and how
  to take a newer release (eject again and compare).
- Eject refuses a brick that runs isolated (`isolation: "dispatch"`), by name: it is a Worker of its own that eject does
  not write.
- The live runs' write guard accepts wrangler's spelling of a D1 binding (`id` as well as `database_id`); every id
  present must be one of the run's own databases. The fake Cloudflare accepts both too.
- `docs/eject.md` is the full Eject page.

Review fixes:

- An app with a landing page and no cron or queue (its entry ends `export default app;`) ejects again: the asset
  handler is wired in right after `const app = new Hono();`, which works for both entry shapes.
- The hand-over ships as a command (`scripts/adopt-database.mjs`) that calls `main` unconditionally, plus its code
  (`scripts/adopt-database.lib.mjs`). Before, a "was I run directly" check could make it exit 0 having done nothing
  when run through a symlink, junction or substituted drive.
- With `--remote` the hand-over prints the database id and checks with `wrangler d1 list` that `database_id` is the
  database `database_name` names; it refuses otherwise (`--force-database` overrides). It also refuses, in the
  hand-over and in `--check`, a migration file renumbered after wrangler recorded it under its old name, and says how
  to fix it.
- The deploy workflow: actions pinned to release commits (version in a comment); the job runs only on `main` (a run
  started by hand elsewhere deploys nothing); `npm ci --ignore-scripts` (`pnpm eject:check` and the drill install the
  same way, so wrangler, workerd and esbuild are proven to work without install scripts); the hand-over check names the
  database it migrates (`--database <binding>`); comments and README say migrations apply before the deploy and must
  only add. With `--no-lockfile` it installs with `npm install` and no npm cache; with `--allow-stub-identity` it only
  fails, saying why.
- The eject drill's child processes (npm, wrangler, the hand-over) get only an allowlisted environment (PATH, HOME,
  USERPROFILE, SystemRoot, TEMP, TMP, APPDATA, LOCALAPPDATA, plus the proxy's settings).

### Story 6.15: the packages are renamed to `@tangebricks/*`

Changed:

- **Every workspace package and brick is renamed from `@poc/<name>` to `@tangebricks/<name>`** (the `@poc` scope on npm
  belongs to someone else; the owner holds `@tangebricks`). Imports, dependencies, the assembler's emitted code, its
  emitted `package.json` and "Assembled by" headers, the catalog, the bundler's aliases, eject, the lint and import
  rules, the docs and the tests use the new names. Nothing is published to npm.
- Brick sources changed (package names only) without version bumps. The next release's snapshots will show those
  bricks with `sourceChanged` at the same version.
- Ejected apps: the README now says the `@tangebricks/*` packages are installed from `vendor/` (`file:`), not from npm.
- Unchanged: env, secret and binding names (`POC_ACCESS_KEY`, the `x-poc-key` header, `PX_*`, ...), the `poc:*`
  scripts, the `/poc/*` routes and the `projectx` bin.

Migration note (the only places the old names are still read):

- A project assembled before the rename has files that start with `// Assembled by @poc/assembler` or
  `// Emitted by @poc/assembler`. An upgrade still classifies them as generated (`classifyAssembledFile`).
- The bundler resolves every `@poc/<name>` import, from any importer and with or without `brickSourceRoot`, as the
  `@tangebricks/<name>` import it was renamed to. So a stored build assembled before the rename (promoted, rolled back
  to or served from a cached revision) is still bundled and deployed, and so is a release source tree cut before it
  (story 6.1).
- A brick manifest written before the rename names its `$import` module `@poc/...`. The manifest schema (and so
  `build-catalog`) and the assembler read it as `@tangebricks/...` (`normalizeImportSpecifier`); any other value is
  checked as before.
- H12's "no glue code" check compares the files it scans with the hashes the live run took. A scanned file that differs
  only by the rename (every `@tangebricks/` back to `@poc/` gives the recorded hash exactly) still matches; any other
  edit leaves the check unreported. This shim goes when story 6.16 re-records H12 live.
- Code outside this repository that imports `@poc/*` (a vendored tarball, an ejected app) keeps working with the copies
  it has. It switches names when it next takes packages from a commit with the rename.

### Story 6.5: `projectx eject`

Added:

- **`pnpm projectx eject <blueprint-or-preset> --out <dir>`** (new package `@poc/cli`, bin `projectx`) writes an app as a
  self-contained folder that builds and deploys with plain `npm` and `wrangler`, with nothing from this repository.
  - It vendors only the first-party packages the app's code reaches, file by file, into `vendor/<package>/`, with their
    licences. Each `workspace:*` dependency becomes `file:./vendor/<package>`. Third-party packages are pinned to the
    lockfile's exact versions. `wrangler`, `typescript` and `@cloudflare/workers-types` are pinned dev dependencies.
    Eject writes a `package-lock.json` with `npm install --package-lock-only --ignore-scripts`; `--no-lockfile` skips it.
  - Generated headers now read "Ejected from Tangebricks <catalog version> on <date>. This code is yours to edit."
    `project.json` is kept and marked `ejected`.
  - It also writes:
    - a README, with a warning that the `@poc` npm scope belongs to someone else;
    - `LICENSE`/`NOTICE` for the vendored code (the app itself is not stamped with a licence);
    - `tsconfig.json` and a `.gitignore`;
    - `.dev.vars.example`, with empty secret placeholders and every other setting the code reads.
  - **Readiness after plain wrangler.** The ejected `wrangler.jsonc` names `migrations_table: d1_migrations`. The ejected
    `/readyz` accepts migrations recorded there as well as those a Tangebricks deploy recorded. What the assembler emits
    for Tangebricks deploys is unchanged.
  - **Safe `--force`.** The marker records every written file's sha256. `--force` refuses a folder with `.git`, an invalid
    marker, or any file that is unknown or changed, and lists them; only then does it remove eject's own files.
    `--out` inside the repository is refused, and relative paths are read from the user's folder (`INIT_CWD`).
  - It refuses the `stub` identity unless `--allow-stub-identity` is passed. Bricks that reach `@poc/assembler` at run
    time are refused by name with the import chain: webhook-gateway, integration-connections and identity-federation.
  - Its self-check fails on any `workspace:` dependency, any path out of the folder, any `@poc/*` import not resolved
    from `vendor/`, and the repository's or home folder's path in any spelling.
  - SQL migrations are kept byte for byte, so they match what ran on a database a Tangebricks deploy migrated.
  - See [docs/eject.md](docs/eject.md).
- **CI job `eject`** (`pnpm eject:check`, required through `cp0`). It ejects the reference app to a folder outside the
  checkout and installs it with `npm ci`. It builds with `npx wrangler deploy --dry-run --outdir dist`, applies the
  migrations with `wrangler d1 migrations apply --local`, and checks that `/readyz` answers 503 before them and 200 after.
  It fails if any installed (at any depth) or bundled file resolves into the repository, or if `npm run typecheck` fails.

Changed:

- `@poc/sdk` declares `hono` as a peer dependency (`^4`); it imports hono's types.
- The assembled `src/index.ts` types the scheduled and queue handlers' `env.DB` as `D1Like` (it was `unknown`), so the
  generated code type-checks against the Workers types. Three spots in `@poc/sdk` now type-check against them too:
  `TextDecoder` options, a timer that may be unset, and associated data copied into a fresh `ArrayBuffer`. Behaviour is
  unchanged.

### Story 6.4: honest rollback

Changed:

- **A rollback restores the code and keeps the data by default.** The previous Worker build goes back, and no migration
  runs. The rollback plan (`dryRun`) carries `rollback`: `kind: "code"`, `dataKept: true`, and a note that older code runs
  on the current schema, which only grew. If a migration since the target is not purely additive, the code-only rollback
  is refused with 422 `ROLLBACK_NEEDS_DATA_RESTORE`. Not purely additive means a drop, a rewrite, a rebuilt table, a
  `NOT NULL` column with no default, or SQL that is not on record. The answer names each such migration and why.
  `reviewRollbackSchema` and `describeDataRestoreWindow` are in `@poc/deploy`.
- **The data restore is opt-in and says what it loses.** `restoreData` goes back to the D1 Time Travel bookmark taken
  before the migrations of the deployment being undone. The plan states the loss window: "Restoring data loses every write
  made since 14:02 UTC on 2026-11-30 (about 37 minutes ago)."
  - The owner confirms by typing the environment's name (`confirmDataLoss`). Without it the answer is 422
    `DATA_RESTORE_CONFIRMATION_REQUIRED`.
  - An agent needs the owner's approval. The approval states the loss window and binds the bookmark.
  - A missing bookmark is 409 `NO_RESTORE_POINT`. One past Time Travel's retention (30 days on Workers Paid, 7 on Free,
    with a warning past 7) is 409 `RESTORE_POINT_EXPIRED`. Each says why and offers the code-only rollback.
- **Studio's rollback dialog** shows the code rollback (data kept, or refused with the reason), then the data restore as a
  separate checkbox with its loss window and a typed confirmation. The pending approval shows an agent's data restore and
  its loss window.
- **MCP.** `deploy_plan` with `rollbackTo` reviews a rollback. `deploy_apply` with `rollbackTo` runs it: code only, or
  with `restoreData`, which waits for the owner's approval. Both return the same review as Studio.
- **Recorded migrations.** A code rollback now leaves the newer migrations on record for the environment, as the database
  still has them. Before, it recorded the target's migrations.

Review fixes:

- **Additive is an allowlist.** A migration counts as additive only when every statement is one of: a new `CREATE TABLE`;
  a non-unique `CREATE INDEX`; an `ADD COLUMN` that is nullable or has a default, with no `CHECK` or `REFERENCES`; or a
  plain `INSERT INTO` a table the same migration created. Anything else is "statement not recognised as additive".
- **A target the database is behind is refused.** Rolling back to a deployment whose migrations the database no longer
  has (for example after a data restore) gives 422 `ROLLBACK_TARGET_NEEDS_MIGRATIONS`. Deploy it forward instead.
- **Restores are checked before and after.**
  - Before any code changes, Studio asks Cloudflare for the bookmark at the restore point's time. A refusal gives 409
    `RESTORE_POINT_UNVERIFIED` and nothing changes.
  - A failed restore is checked against the database's own migrations:
    - if it actually happened (only the answer was lost), it is recorded as restored;
    - if it did not happen and the code-only rollback was refused, the code it replaced is uploaded again;
    - if the database cannot be read, the environment is marked unknown and deploys are refused (409
      `ENVIRONMENT_STATE_UNKNOWN`) until a rollback review reconciles it.
- **Restore point checks.** A restore point of another database (the environment's database was recreated) gives
  `NO_RESTORE_POINT`. The 30-day retention limit keeps a one-hour margin, and the retention warning appears in the
  approval too.
- **Who can review.** A rollback review (dry run) is allowed for any MCP token scope, `read` included.
- **MCP lists.** The MCP lists are capped and appear only once.
- **Studio.** The dialog and the approval work out "how long ago" when they are shown, and show a readable UTC time.
  - The disabled confirm button says why.
  - Ticking the data restore moves focus to the confirmation field.
  - The approval's data restore box is a labelled group.
- **The live drill** now does a forward deploy after the code rollback and again after the restore. After the restore it
  also tries a rollback back to B, which must be refused. The Time Travel exception in the write guard covers only the
  data-restore phase and the production database.

Removed:

- **Generated "down" SQL.** `computeRollbackPlan` no longer builds `DROP TABLE` / `DROP COLUMN` statements or placeholder
  undo SQL from the migrations, and returns no `downgradeMigrations`. A rollback never runs generated SQL, so it no longer
  asks for `confirmDestructive`; the field is accepted and ignored.

Added:

- **The live rollback drill** (`scripts/live-studio-deploy.ts --blueprint reference-ai-saas --rollback-check`). B adds one
  additive migration, a fixture patch cut in the drill's clone only. The drill proves that a code rollback keeps both rows
  and the newer column, and that the confirmed data restore takes the row written after the bookmark away. Only this drill
  may send a Time Travel restore, and only for its own database. See `docs/live-deploy.md`.

### Story 6.3: the upgrade review

Added:

- **Release notes from the bricks.** `pnpm catalog:build` reads each brick's `CHANGELOG.md` (`## <x.y.z>` sections
  only: `Unreleased` and prerelease headings are left out; newest first, each version cut to 2,000 characters) into
  `catalog.json` and into `packages/assembler/changelogs.generated.ts`, which only Studio's API imports. They are kept out
  of `catalog.generated.ts`, which the MCP Worker bundles, and out of the catalogVersion hash, so fixing a changelog typo
  is not a new catalog release.
- **The review on the API.** `GET .../environments/:env/upgrades` (the next new revision; `?acknowledgeUpgrades=` marks
  given acknowledgements) and the plan's `upgrades` (exactly the build that plan deploys, a cached or promoted one too)
  carry `review`: per brick whose version moves from the upgrade baseline (the deployed lock plus high-water marks), its
  version change and kind with the acknowledgement a major needs (and whether it was given), the changelog excerpt for the
  versions after `from` up to `to` (null notes when the changelog has no section), the migrations it adds that have not
  run in the environment (by the planner's rule, keyed without the counter; a destructive one flagged with the deploy
  plan's own analysis over everything applied, and still blocked until confirmed), and the settings that are added,
  removed, changed, change their default, need a value or hold a value the new version refuses (`settingsUnknown` when
  Studio's catalog does not serve the version). `buildUpgradeReview` in `@poc/assembler`, reusing `checkSettingsUpgrade`.
  GET upgrades reads the environment's build history only when a brick was re-added, and then only each build's
  `project.json`, for its latest 500 deployments, cached per build.
- **Studio.** The upgrade badge opens a "Review upgrade" dialog that names the environment it reviewed and continues to
  that environment's deploy plan; the deploy plan offers the review (of the next new revision until its plan loads, then
  of the plan's own build) next to the story 6.2 acknowledgement panel, and shows given acknowledgements. The dialog keeps
  focus inside and closes on its own Escape. Release notes are the changelog's markdown, shown as text, never as HTML.
- **MCP.** `deploy_plan` returns the same review in a compact form (`upgrades.review`; on an `UPGRADE_MAJOR_REQUIRES_ACK`,
  `UPGRADE_REFUSED` or `BRICK_DOWNGRADE_REFUSED` refusal, `upgradeReview`, with the agent's acknowledgements), bounded:
  the newest 3 versions per brick, notes cut to 280 characters, at most 4,000 characters in all with a "more" marker.

Fixed:

- **Renumbered migrations no longer run twice.** The assembler numbers an app's migrations with one counter across all
  bricks, so a brick that adds a migration renumbers every later one. Studio's BYOC plan and apply, the sandbox plan and
  apply, `computeDeployPlan`, the rollback plan, drift, the sandbox dispatcher, the mock control plane and Studio's own
  applied-migrations record matched applied migrations by full file name: a renumbered `ALTER TABLE ... ADD COLUMN` ran
  again, failed, and left D1 half-migrated. They now decide by `migrationKey` (the name without its counter) on both
  sides, so existing ledgers with full names still match (`AppliedMigrationSet`, `packages/deploy/src/migration-key.ts`),
  as the provisioner already did. The mock D1 now fails a migration that already ran under another counter, as D1 would.

### Story 6.2: major-upgrade acknowledgement in Studio and MCP

Added:

- **Acknowledging a major in Studio.** When a plan, deploy, promotion or rollback is refused with
  `UPGRADE_MAJOR_REQUIRES_ACK`, the deploy plan and rollback dialogs list each brick as `<brick>: <from> → <to> (major)`
  with a reminder to read its release notes, one checkbox per brick and a confirm that sends the refused action again with
  `acknowledgeUpgrades`. An acknowledgement covers its own brick only: an unchecked brick stays refused. Before this, the
  refusal was a dead end in the UI.
- **The owner sees what an agent acknowledges.** An agent's deploy, promotion or rollback that carries acknowledgements
  records them in its approval as `acknowledgedMajors` (each with its brick, from and to), the pending-approvals bar
  shows them in their own block, and the `APPROVAL_REQUIRED` message names them. They were already bound into the
  approval's fingerprint (story 6.1): a retry with other acknowledgements is `APPROVAL_STALE`.
- **MCP.** `deploy_plan` and `deploy_apply` say how to pass `acknowledgeUpgrades`. A refusal answers
  `requiresAcknowledgement` and an `UPGRADE_MAJOR_REQUIRES_ACK` issue whose fix names the acknowledgements and the owner's
  approval, instead of the generic "validate the blueprint" hint.

### Story 6.1: tracer, two releases, one upgrade, one rollback

Added:

- **`pnpm release`.** Cuts a local release: `releases/v0.x.y.json` (each brick's id, version and source hash, and the
  catalogVersion), a signed-off commit of it and a local tag `v0.x.y`. It never pushes and never publishes.
- **Upgrade available.** `GET /api/projects/:project/environments/:env/upgrades` compares the environment's deployed lock
  with Studio's catalog (per brick from, to, and patch, minor or major). The plan answer carries it as `upgrades`, MCP's
  `deploy_plan` shows it, and the Studio top bar shows "Upgrade available".
- **Upgrade refusals.** Studio's plan, deploy and promote (and MCP's deploy tools) pass the deployed lock as
  `previousLock`: a major nobody acknowledged is refused with `UPGRADE_MAJOR_REQUIRES_ACK`, a downgrade with
  `BRICK_DOWNGRADE_REFUSED`, before anything is built or written. `acknowledgeUpgrades: ["<brick>@<major>"]` acknowledges
  a major. A first deploy is unchanged. Before this, a Studio redeploy could move a brick across a major silently.
- **`diffAssembledProjects`** in `@poc/assembler`: an upgrade's diff may touch only the lock and generated files.
- **Stored builds keep their code.** A promotion, rollback or cached build is bundled again only when the bundler resolves
  exactly the brick versions of its lock (`BUILD_SOURCE_MISMATCH` otherwise). An unreadable deployed lock refuses the
  deploy (`DEPLOYED_LOCK_UNREADABLE`); a brick removed and added back is checked against the highest version the
  environment ran; majors are acknowledged brick by brick in the shared planner. A rollback must target its own
  environment (`ROLLBACK_TARGET_OTHER_ENVIRONMENT`), and one that moves a brick forward across a major needs the
  acknowledgement. `pnpm release` refuses branches other than `main` (unless `--allow-branch`) and never leaves a
  half-cut release.
- **Secrets before the smoke check.** Studio puts a Worker's access key last, and again after any other changed secret, so
  its keyed smoke check proves every secret of the deploy is on the serving version (a promotion could otherwise answer
  500 on a sign-up made right after it, before `BETTER_AUTH_SECRET` reached the serving version). The upgrade drill
  records a failing answer's status, `cf-ray` and body (redacted) in its stop reason.
- **`--upgrade-check`** for `scripts/live-studio-deploy.ts --blueprint reference-ai-saas`: the live drill (releases A and B
  cut in a temporary clone, an upgrade proposed by an agent, accepted, previewed and promoted, a simulated major refused,
  a rollback to A with the data intact). `bundleWorker` takes `brickSourceRoot` to bundle a build with its own release's
  brick sources, and `createStudioApiApp` takes the `catalog` it serves.

### Story 3.11: refactor sweep (Phase 2a deferrals)

Fixed:

- **Local test runs no longer change tracked files.** The clean-tree test reset `evidence/` with `git checkout` after
  each test (discarding uncommitted evidence) and staged a marker file in the real index; it now compares `evidence/`
  byte for byte and proves the dirty-tree refusal in a throwaway git repository. Tests that seed files into the tree or
  run whole-repo gates (knip, dependency-cruiser, oxlint, lefthook, evidence stamp, proof-check tamper, the clean-tree
  and verify-run tests) run in a `node-serial` vitest project: one file at a time, after every other project
  (`vitest.node-serial.config.ts`). `pnpm mcp:budget` (in `ci:gates`) and `pnpm catalog:tiers` (`ci:tiers`) only check
  unless asked to write: `--write` updates `evidence/`, and `evidence:refresh` still writes through `POC_EVIDENCE_DIR`.
  `catalog:tiers` now derives tiers from the evidence its own test run measured, not from the previous committed file.
- **Catalog and tier evidence agree.** llm-gateway's test evidence derived production (conformance kit, 48 assertions),
  so Studio's badge said Production for a brick that is not: two of its mutating routes (`POST /ai/generate`,
  `POST /ai/templates`) check no permission, which story 3.4's gate refuses in a production brick. The tier derivation
  in `pnpm catalog:tiers` now applies that rule (blocker `ROUTE_PERMISSIONS_UNCHECKED`, or `ROUTE_PERMISSIONS_INVALID`
  for the gate's other problems), so llm-gateway derives beta, as declared. `catalog:tiers` fails when the committed
  tiers differ from what it derives (a warning only while the evidence is stale); `evidence:stale` also reports tier
  drift and dirty committed evidence; `evidence:refresh` rebuilds the catalog and the refresh workflow commits it; and
  in CI `evidence:check` refuses committed evidence stamped from a dirty tree. A manifest may no longer set a host
  option (`gateway`, `clientVerifyCredits` and the like) as a route option. `evidence/brick-tiers.json` and the catalog are regenerated from the current files; no build depends on
  an older tiers file any more.
- **Data Browser reload race.** The rows load keys on the active table's name, so a catalog reload no longer starts a
  second rows load; a load with nothing to show invalidates any still in flight. The test waits until the view is quiet.
- **Accessibility.** The axe audit covers the public page files section of a review (an added, a changed and a removed
  file).
- **Versions.** checkout-gateway 1.2.0 and credit-wallet 2.0.0 release the story 3.7 entries.
- **credit-wallet 2.0.0 (breaking):** a host-passed `gateway` is credited only by the verified webhook unless the host
  opts in with `clientVerifyCredits: true`. See `bricks/credit-wallet/CHANGELOG.md` for the required host change.

Re-deferred, with reasons:

- **Live sign-up 500 (seen once in 3.8).** core-auth hashes with Better Auth's scrypt (N=16384, r=16, p=1, 64-byte key;
  about 32 MiB and tens of milliseconds of CPU per sign-up or sign-in, through workerd's native `node:crypto`). That can
  exceed the Workers Free plan's 10 ms CPU limit, which is enforced loosely, so an occasional failure fits. The stored
  hash does not record its parameters, so lowering them would lock out every existing password; a safe change needs a
  versioned hash format with rehash-on-login. Not reproduced in about eight live runs since; the next live run should
  record the Worker's outcome (`exceededCpu`) if it recurs.
- **A free-plan cap for llm-gateway (`unpaidDailyCallCap`).** The wallet capability llm-gateway receives
  (`balanceMilli`, `debit`, `refund`, `settled`) cannot tell whether a workspace was ever paid for: `settled` needs an
  exact key, and paid credits sit under per-order keys. It needs a new capability method and a definition of "paid"
  (plan upgrade, top-up, test mode), so it becomes a new story.
- **Brick routes as MCP tools (3.8).** Needs per-route manifest declarations; a new story.
- **Anthropic provider for llm-gateway (3.5).** Deferred by owner decision.
- **Stripe live test-mode check (3.6).** An optional owner step.
- **Recommended follow-up reviews (3.1, 3.2, 3.3, 3.4, 3.8, 3.9).** Moved to the release review before the epic 4
  launch.

### Bricks

16 bricks changed version since v0.3.0 (the brick manifests at that tag, which has no release snapshot). Each quotes its own CHANGELOG.md for the versions it gained.

#### audit-trail 1.0.0 → 1.3.0

> **1.1.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> - `POST /audit/events` checks `audit-trail/audit_events.record` (every member by default, as before) with the sdk's
>   `requirePermission`. Manifest `permissions`. No behaviour change.

> **1.2.0** — the app's MCP server audits through this brick (story 3.8)
>
> ### Changed (public route behaviour)
>
> - `POST /audit/events` also refuses `mcp.*` actions with 400 `RESERVED_ACTION` (as it already did `platform.*` and
>   `audit.*`). Only the app writes them, through `auditRecorder` (`via_capability = 1`): its MCP server records every
>   tool call as `mcp.tool_call`, so a workspace member cannot plant or fake one. A client that posted its own `mcp.*`
>   actions must use another namespace. Minor, not major: the route's request and answer shapes do not change; one more
>   namespace joins the reserved list.
>
> ### Added
>
> - `GET /audit/events` rows carry `via_capability` (boolean): true for a row the app wrote through `auditRecorder`.
>   Additive.

> **1.3.0** — a caller reads its own events (story 3.9: the API-key audit CLI)
>
> ### Added
>
> - `GET /audit/events?actor=self` lists only the caller's own events: for an API key, the rows whose actor is
>   `apikey:<keyId>` (its MCP `mcp.tool_call` rows among them). It needs nothing beyond the verified workspace context, so
>   a read-only key can audit itself (`pnpm app:audit`). `actorId` naming the caller's own actor is the same read. Any
>   other `actor` value is 400 `VALIDATION_ERROR`, and so is `actor=self` with an `actorId` naming someone else.
> - Permission `audit_events.read` ("Read every actor's audit events in the workspace"): checked by `GET /audit/events`
>   without `actor=self` (all actors, or `actorId` naming another actor) and by `GET /audit/export`, with the sdk's
>   `requirePermission`. Its default roles are every member, which is what both routes allowed before, so no caller's
>   access changes. Minor: one query value and one permission are added; the request and answer shapes do not change.
>
> ### Changed
>
> - `GET /audit/events` (and the CSV export) order rows by `created_at DESC, id DESC`: rows with the same timestamp come in
>   a fixed order, so `limit`/`offset` paging neither repeats nor skips one. The order of rows with different timestamps
>   does not change.

#### checkout-gateway 1.0.0 → 1.2.0

> **1.1.0** — payments by configuration
>
> ### Story 3.6: test-mode checkout
>
> - New settings `paymentProvider` (`cashfree`, `stripe`, or empty, the default) and `paymentEnvironment` (`sandbox` or
>   `production`, empty by default and set explicitly), and the optional Worker secrets `PX_PAYMENT_KEY_ID`,
>   `PX_PAYMENT_SECRET_KEY` and `PX_PAYMENT_WEBHOOK_SECRET`. With a provider set, sessions create the provider's order
>   through `resolvePaymentGateway` (`@poc/gateway-adapters/configured`), and the provider is told to notify
>   `/checkout/webhook`. A missing secret answers 503 `NOT_CONFIGURED`. Without a provider nothing changes.
> - `POST /checkout/sessions` takes an optional `customerPhone` for providers that require one (Cashfree).
> - A refused webhook now writes a warning log line. The line holds no header, body or secret.
> - New setting `publicOrigin` and optional secret `PX_CHECKOUT_WEBHOOK_SECRET` (this brick's own Stripe endpoint secret,
>   falling back to `PX_PAYMENT_WEBHOOK_SECRET`). A host no provider can reach is 503 `NOTIFY_URL_UNAVAILABLE`.

> **1.2.0** — webhook retried until the payment shows
>
> ### Story 3.7
>
> - `POST /checkout/webhook` answers 409 `PAYMENT_NOT_CONFIRMED` (was 200) when the order re-fetched from the provider is
>   not paid yet, so the provider retries a webhook that arrived before the payment shows. The session stays pending.

#### core-auth 1.0.0 → 2.6.0

> **2.0.0** — conformance kit (story 3.2)
>
> ### Breaking
>
> - The brick's own error answers (`/auth/signup`, `/auth/login`, `/auth/logout`, `/auth/me`, `sessionMiddleware`,
>   `requireAuth`) have the shared shape `{ error: { code, message } }`, with codes `VALIDATION_ERROR` (keeps `issues`
>   alongside), `USER_ALREADY_EXISTS` (409), `SIGNUP_FAILED` (or Better Auth's code), `INVALID_CREDENTIALS`,
>   `INVALID_SESSION` and `UNAUTHENTICATED`. Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`. Better Auth's own endpoints
>   behind the `/auth/*` catch-all keep Better Auth's shape for its client.
>
> ### Added
>
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with racing sign-up tests (one email, one
>   user, whatever the letter case) and user-to-user session isolation tests. Tenant isolation is skipped with its reason
>   recorded: every route and table is global identity data.

> **2.1.0** — password reset and email sign-in links (story 3.3)
>
> ### Added
>
> - Route option `mailer`, the `transactional-email` capability (`$capability: transactional-email.transactionalEmail`,
>   `requiredWhen: "provided"`): wired when an enabled brick provides it, never imported. With it, Better Auth's password
>   reset (`/auth/request-password-reset`, `/auth/reset-password`) and the magic-link plugin are on, plus
>   `POST /auth/magic-link/confirm` (completes a sign-in link from the app's page). Without it nothing changes.
> - Emailed links point at the app's page with the token in the URL fragment (`/#reset-token=`, `/#magic-token=`), never
>   in a server-visible URL. A sign-in link signs in only after the user confirms on the page; the confirm route refuses
>   another `Origin`, and it and `GET /auth/magic-link/verify` refuse `Sec-Fetch-Site: cross-site`/`same-site`.
> - Reset links expire after 30 minutes and sign-in links after 5; both are single-use, and sign-in link tokens are stored
>   hashed. A completed reset ends the user's sessions and marks the email verified. Sign-in links never create an
>   account, and an unknown email gets the same answer as a known one and no mail. Mail is sent after the answer
>   (`waitUntil`) where the Worker has one.
> - `PX_APP_BASE_URL` (optional; Studio binds the workers.dev address): the origin of links in emails only. Unset, the
>   request's origin is used only when it is in `PX_ALLOWED_ORIGINS`; an untrusted origin or a malformed value mails no
>   link (generic 200, logged) and never breaks auth. Better Auth's own base URL stays the request's origin.
> - Rate limits: magic-link requests (5/hour per IP, 3/hour per email), completing a reset (10 per 10 minutes per IP),
>   confirming a sign-in link and opening Better Auth's link routes (20 per 10 minutes per IP).
> - `createBetterAuth` takes a fifth argument, `{ mailer, background }`; `emailLinkOrigin` is exported.
>
> ### Changed
>
> - `sessionMiddleware` ignores a stale session (revoked by a password reset, or ended elsewhere) on core-auth's own
>   `/api/auth/*` endpoints instead of answering 401, so a browser still holding that cookie can sign in, sign out, ask
>   for a reset or open a link. `/auth/me` and `/auth/logout` still answer 401 `INVALID_SESSION` to it, and so does every
>   other `/api` route.

> **2.2.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> - Manifest `permissionExempt`: the auth endpoints (`POST /auth/signup`, `/auth/login`, `/auth/logout`,
>   `/auth/magic-link/confirm` and Better Auth's `/auth/*`) check no workspace permission, each with its reason and the
>   guard that protects it, so the route-permission gate (`scripts/lint-route-permissions.ts`) accepts them. No behaviour change.

> **2.3.0** — versioned password hashes, rehashed on sign-in (story 6.10)
>
> ### Changed
>
> - New password hashes (sign-up, password reset, change password) carry their algorithm and parameters:
>   `v2$scrypt$ln=13,r=8,p=10$<salt>$<key>`, scrypt at N=2^13, r=8, p=10 (one of OWASP's equivalent scrypt minimums;
>   8 MiB of memory instead of 32 MiB). Hashing goes through Better Auth's `emailAndPassword.password.hash`/`verify`
>   options; nothing is forked.
> - A hash with no version prefix (Better Auth's default: scrypt N=2^14, r=16, p=1) still verifies with those parameters.
>   When it, or a v2 hash with older parameters, verifies on a password sign-in (`/auth/login`, `/auth/sign-in/email`),
>   the password is rehashed with the current parameters for that user (scoped by `userId`, compare-and-set on the old
>   hash, `updatedAt` set), after the answer (`waitUntil`) where the Worker has one. A failed rehash is logged as
>   `REHASH_FAILED` and never fails the sign-in. `/verify-password` and delete-user never rehash.
> - Only canonical legacy rows verify: lowercase hex, a 32-character salt and a 128-character key, exactly as Better
>   Auth writes them. A non-canonical legacy row (uppercase hex, another salt or key length, surrounding whitespace) no
>   longer verifies, and that user must reset the password.
> - Every failed verification spends one current hash's scrypt work (a malformed hash hashes the password once; a legacy
>   or older hash is topped up with a throwaway scrypt), the same as an unknown email, so timing does not reveal a hash's
>   format.
> - The parser is strict: a stored hash that is not exactly one of the two formats, or whose scrypt parameters exceed the
>   limits (at most 32 MiB of memory and 2^20 work), does not verify. A malformed stored hash is now a 401 on sign-in,
>   where Better Auth's default threw (a 500). Keys are compared in constant time.
> - CPU: a current hash takes about twice the time of the legacy one (measured with `pnpm auth:hash-bench`; see the
>   README). A legacy account's first sign-in after this release also rehashes once (after the answer where it can).
>   Memory: 8 MiB per current hash; verifying a legacy hash still allocates 32 MiB until that account migrates.
> - Rate limits: sign-up (`/auth/signup`, `/auth/sign-up/email`) gains a per-email limit, 5/hour, beside the existing
>   5/hour per IP. Password sign-in keeps 20 per 10 minutes per IP and 10 per 10 minutes per email. All are manifest
>   buckets, changeable per app with `PX_RATE_LIMITS`.

> **2.4.0** — auth profiles: passwordless on Workers Free (story 6.17)
>
> ### Changed
>
> - New setting `authProfile`, `"free"` (the default) or `"paid"`. **free**: password sign-up, sign-in, reset and change
>   are off. `/auth/signup`, `/auth/login`, Better Auth's `sign-up/email`, `sign-in/email`, `request-password-reset`,
>   `forget-password`, `reset-password` (and `reset-password/:token`), `change-password`, `set-password` and
>   `verify-password` answer 403 `{ error: { code: "PASSWORDS_DISABLED", message, methods: "/api/auth/methods" } }` before
>   Better Auth runs, and Better Auth's own email-and-password support is disabled too. **paid**: everything in free plus
>   story 6.10's passwords, which need Workers Paid (its default 30 s of CPU per request covers the ~155 ms hash; no CPU
>   limit is set). A route option value other than exactly `"paid"` means free (fail closed).
> - `free` needs an email sender: with no `transactional-email` provider in the app it is refused at assembly (manifest
>   `settingRules` with `capabilityProvided`). Enable omnichannel-outbound or choose `paid`.
> - New setting `passwords` (boolean, default false): `true` states that the app needs passwords. With `authProfile`
>   `"free"` the blueprint is refused (manifest `settingRules`, checked at assembly and when the setting is changed).
> - **Upgrades keep passwords:** `authProfile` has `upgradeDefault: "paid"`, so an app whose deployed lock lists an older
>   core-auth gets `paid` (the upgrade review shows it, with new apps' default `free`). New apps get `free`. An app moved
>   to `free` keeps its users: they sign in by emailed code to the same account (matched by the email the code proves).
>
> ### Added
>
> - Sign-up and sign-in by emailed one-time code (Better Auth's `emailOTP` plugin), on every profile, when a
>   `transactional-email` provider is wired: `POST /auth/email-otp/send-verification-otp` `{ email, type: "sign-in" }`,
>   then `POST /auth/sign-in/email-otp` `{ email, otp }` (an unknown email gets an account). Codes are 6 digits, stored
>   encrypted with the auth secret, work once for 5 minutes and allow 3 wrong guesses. Only `sign-in` codes can be asked
>   for (400 `OTP_TYPE_REFUSED` otherwise); the code-based password reset, email change and email verification are not
>   offered (404).
> - Turnstile (optional): with the Worker secret `TURNSTILE_SECRET_KEY` set, sending an email code or a sign-in link (and
>   on paid a password-reset request) needs a valid token in `x-captcha-response`, for the action `auth-email` and the
>   app's host (fails closed). Unset, there is no check (fails open, by configuration). The
>   setting `turnstileSiteKey` (public) is listed by `GET /auth/methods` for the app's page.
> - Google sign-in beside GitHub, each only when its client id and secret are both set as Worker secrets
>   (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). Account linking is explicit: a provider sign-in joins an existing
>   account only when the provider says the email is verified and the account's own email is verified.
> - `GET /auth/methods`: `{ profile, passwords, emailOtp, magicLink, passkeys, social, turnstileSiteKey }`.
> - Rate limits (manifest, per IP and per email, failing closed): code emails 10/hour per IP and 5/hour per email; code
>   sign-ins 20 per 10 minutes per IP, 10 per 10 minutes per email and 30 a day per email; code checks 20 per 10 minutes
>   per IP.
> - Exports: `resolveAuthProfile`, `blockedAuthPath`, `passwordsDisabledBody`, `PASSWORD_PATHS`, `configuredSocialProviders`,
>   `EMAIL_OTP_TTL_SECONDS`, `EMAIL_OTP_ATTEMPTS`, `TURNSTILE_ENDPOINTS`, `TURNSTILE_ACTION`, `turnstileEndpoints`. `createBetterAuth`'s fifth argument takes
>   `passwords` (default false).
> - Passkeys are not in this release (`passkeys: false` in `/auth/methods`).

> **2.5.0** — passkeys (story 6.18)
>
> ### Added
>
> - Passkeys (Better Auth's `@better-auth/passkey` 1.7.27, on SimpleWebAuthn), on both auth profiles. A signed-in user adds
>   one from a fresh session (`GET /auth/passkey/generate-register-options`, then `POST /auth/passkey/verify-registration`);
>   anyone signs in with one (`GET /auth/passkey/generate-authenticate-options`, then
>   `POST /auth/passkey/verify-authentication`; discoverable, no email typed). There is no passkey-first sign-up: an
>   account starts with an emailed code or OAuth, so it always has a verified email, and recovery is by emailed code.
> - The relying party is the app's origin: `PX_APP_BASE_URL` when set (Studio binds it on deploy), else the request's own
>   origin when it is trusted (`PX_ALLOWED_ORIGINS`, or a loopback dev server). With neither, passkeys are off.
>   `GET /auth/methods` reports `passkeys: true` when they are on.
> - User verification is required (`PASSKEY_USER_VERIFICATION`), and credentials are discoverable (`residentKey:
>   "required"`). Each ceremony's challenge lives 5 minutes in the verification table and is consumed on first use.
> - A user lists, renames and deletes only their own passkeys (`/auth/passkey/list-user-passkeys`, `update-passkey`,
>   `delete-passkey`).
> - Migration `0002_passkeys.sql`: the global `passkey` table (public keys only), with `credentialID` UNIQUE so a
>   credential belongs to one user.
> - Rate limits (per IP, failing closed): sign-in options 30 and passkey sign-ins 20 per 10 minutes; registration options
>   and registrations 10 an hour each.
> - Exports: `passkeyRelyingParty`, `PASSKEY_USER_VERIFICATION`, type `PasskeyRelyingParty`.
> - Security review: adding, renaming or removing a passkey needs a verified email (403 `EMAIL_NOT_VERIFIED`) and a
>   session signed in within 10 minutes (`PASSKEY_STEP_UP_SECONDS`, 403 `SIGN_IN_AGAIN`); adding one mails the account's
>   owner (kind `passkey-added`); when Better Auth promotes an account whose email was never verified, its passkeys are
>   removed; sign-in options also sweep up to 50 expired verification rows and have a global cap (300 per 10 minutes,
>   bucket `auth-passkey-options-global`); `/auth/methods` reports passkeys off on a host other than the relying party's.
>   Exports `PASSKEY_STEP_UP_SECONDS`, `sweepExpiredVerifications`, `VERIFICATION_SWEEP_LIMIT`, type `PasskeyPlugin`.
> - Manifest `planHints`: on an account that is on Workers Paid, the deploy plan suggests `authProfile: "paid"` when the
>   blueprint leaves it unset (never switched automatically).

> **2.6.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`): every method and path the code registers, GET
>   included. Every core-auth route is an auth route or a session read, so none is ever an MCP tool, and the app's
>   OpenAPI document lists the declared operations (the `ALL /auth/*` handler stays out of it) instead of an `/api/auth`
>   placeholder. No behaviour change.

#### credit-wallet 1.0.0 → 2.1.0

> **1.1.0** — milli credits, transfers, real payment adapters, operator grants, shadow reconciliation
>
> Everything below ships together in the 1.1.0 tarball. Stories 2.3, 2.5 and 2.6 were released under this version; they
> are no longer "Unreleased".
>
> ### Story 2.9: shadow reconciliation and ledger metadata
>
> - `walletCharger.debit`, `grant` and `refund` take an optional trailing `metadata` (a plain JSON object, at most 2000
>   characters as JSON), merged into the ledger row's metadata. The operation tag (`op`, and `refunds` on a refund) wins
>   over a key of the same name, and metadata plays no part in deciding whether a retry is the same operation. Without
>   it, behaviour is unchanged. A host mirroring its own ledger records its row id here.
> - `reconcileWallets(db, [{ workspaceId, balanceMilli }])`: compares a host's balances (in thousandths) with this
>   brick's, read-only. Per row `{ workspaceId, hostMilli, brickMilli, diffMilli, refused }` (a workspace with no wallet
>   has `brickMilli: null` and is compared as 0), the totals, `mismatchedRows`, `missingWallets`, `refusedRows`, and
>   `exact`, true only when every row was read and every difference is 0. It reads the brick's balances in one query per
>   chunk of at most 90 workspaces (never one query per workspace), so a host can page through thousands of workspaces
>   within D1's limits.
>
> ### Story 2.6: operator grants
>
> - `walletCharger.grant(db, ws, milli, key, reason, userId?)`: an idempotent top-up tagged `op: "grant"`, for
>   platform-admin's credit grants. A retry is a duplicate only when the row under the key is a grant of the same amount;
>   any other use of the key is `IDEMPOTENCY_KEY_REUSED`. A missing wallet is opened only for a live workspace (registered
>   and not suspended), otherwise `WALLET_NOT_FOUND`.
> - `createWallet().refund` takes an optional `match` (tags recorded on the top-up and required of a duplicate), as
>   `deduct` already did. Without it, behaviour is unchanged.
>
> ### Story 2.5: fractional credits, action costs, transfers
>
> - **Breaking: credits are thousandths.** Migration 0004 stores every credit amount as a whole number of thousandths
>   (`credit_wallets.balance_milli`, `credit_ledger.amount_milli`, `credit_ledger.balance_after_milli`), renaming the
>   columns and multiplying every existing value by 1000 in the same migration. CHECKs and indexes are kept;
>   `credit_ledger` is rebuilt (through `credit_ledger_v3`) to add the transfer types and `transfer_code`. Order amounts
>   are money and are unchanged.
> - **Breaking for library callers.** `createWallet` and `walletCharger` take and return thousandths, under new names:
>   `getBalanceMilli`, `deduct/refund({ amountMilli })`, `balanceAfterMilli`, `creditsMilli`,
>   `walletCharger.balanceMilli`, `debit/refund(db, ws, milli, ...)`, `settled() -> { milli, type }`. Whole-credit code
>   fails to compile.
> - **Routes accept decimals.** Credit amounts may have up to three decimals (a number or a decimal string); responses
>   carry both credits and thousandths (`currentBalanceMilli`, `amountMilli`, `balanceAfterMilli`, `chargedMilli`,
>   `creditsMilli`). The `creditsPerUnit` route option may be a decimal with up to three places.
> - **Action costs.** New `credit_action_costs` table; `GET /wallet/costs`, owner/admin `PUT` and `DELETE
>   /wallet/costs/:action`, `POST /wallet/charge` (rate limit `wallet-charge`), the optional `defaultActionCosts` setting
>   and `walletCharger.chargeAction`.
> - **Transfers.** `POST /wallet/transfer` (owner/admin, never an API key; rate limit `wallet-transfer`): one atomic
>   batch, two ledger rows (`transfer_out`, `transfer_in`) sharing a `transfer_code`, idempotent per source workspace and
>   key.
> - **Import tool.** `scripts/import-wallet-balances.ts` and `importWalletBalances` load decimal balances exactly, dry run
>   by default, with a reconciliation report.
> - **Idempotency keys are checked for the same operation.** A key already on the workspace's ledger answers
>   `duplicate: true` only for the same operation (same type and amount; for a charge, the same action and quantity);
>   anything else is 409 `IDEMPOTENCY_KEY_REUSED` and takes nothing.
> - **Transfer destinations** must be live, unsuspended workspaces (`findWorkspaceState` in `@poc/sdk`) with a wallet;
>   sufficiency is checked first.
> - **`defaultActionCosts`** costs are capped at 999999.999 in both the pattern and the parser; a duplicate action keeps
>   its first cost.
> - **Erasure:** `credit_ledger` is now retained on user erasure (financial records), not deleted.
> - The import tool refuses unknown workspaces, wallet-less workspaces (unless `--create-wallets`), wallets that already
>   hold credits or an import (unless `--allow-existing`) and JSON number balances, and reconciles resulting balances.
> - The client reads the new fields; the widget shows credits to the thousandth (unchanged code: `toLocaleString`).
>
> ### Story 2.3: real payment adapters
>
> - **Breaking for host-written gateways: the unit rule.** Every amount on `PaymentGateway` is now a whole number in the
>   currency's minor unit (paise, cents), and the field is renamed so an adapter written for the old contract fails to
>   compile instead of charging the wrong amount: `createOrder({ orderId, amountMinor, currency, customerId })` and
>   `GatewayOrder.amountMinor`. The wallet's own orders stay in whole major units (rupees); it converts with
>   `toMinorUnits` from `@poc/sdk` when it creates an order and before it compares the provider's amount.
> - **`providerRef`.** `createOrder` returns the provider's own reference for the order, the wallet stores it
>   (`credit_orders.provider_ref`, migration 0003), and `fetchOrder(orderId, providerRef)` receives it back.
> - **`verifyWebhook`** returns `{ kind: "invalid" }` (401), `{ kind: "ignored" }` (200) or
>   `{ kind: "order", orderId, providerRef? }` instead of `{ orderId } | null`.
> - **Verification.** A "PAID" answer is credited only if the order id, the exact amount, the currency and the customer
>   match the stored order; a mismatch answers 409 `verification_mismatch` and credits nothing.
> - **Currency.** New `currency` route option (`paymentCurrency` setting, an ISO 4217 code, empty by default); with a
>   gateway and no currency the payment routes answer 503 `NOT_CONFIGURED`. Migration 0003 stores each order's currency.
> - **Webhook.** New unguarded `POST /payments/webhook` (64 KiB body limit, IP rate limit `wallet-webhook`).

> **1.2.0** — shadow report
>
> ### Story 2.11: migration switch
>
> - `walletShadowReport(group, result, checkedAt?)`: turns a `reconcileWallets` result into the sdk's generic
>   `ShadowReport` `{ group, exact, compared, differing, checkedAt }`. `compared` is every row given, `differing` counts
>   mismatched and refused rows, `exact` is the result's own, and `checkedAt` (a `Date` or ISO string) defaults to now.
>   Nothing else changes.

> **1.3.0** — payments by configuration, credited only by the verified webhook
>
> ### Story 3.6: test-mode checkout
>
> - New settings `paymentProvider` (`cashfree`, `stripe`, or empty, the default) and `paymentEnvironment` (`sandbox` or
>   `production`, empty by default: either one must be set explicitly, neither is assumed). With a provider set, the assembler passes
>   `resolvePaymentGateway` from `@poc/gateway-adapters/configured`, and the routes build that provider's gateway per
>   request from the optional Worker secrets `PX_PAYMENT_KEY_ID`, `PX_PAYMENT_SECRET_KEY` and `PX_PAYMENT_WEBHOOK_SECRET`.
>   A missing secret, an unknown provider or a Stripe key for the other environment answers 503 `NOT_CONFIGURED`. Without
>   a provider nothing changes, and the assembled entry is the same apart from the version.
> - With a configured gateway the wallet is credited only by the verified webhook. `POST /payments/verify` (the client's
>   return path) then reports the stored order's state (`pending` or `PAID`, always `credited: false`) and never credits. A
>   host that passes its own `gateway` keeps the earlier verify behaviour.
> - `POST /payments/create-order` takes an optional `customerPhone` (8 to 15 digits, optional leading +). It is passed to
>   the provider and never stored. Cashfree refuses an order without one (400 `CUSTOMER_DETAILS_REQUIRED`). The provider is
>   told to notify this brick's own `/payments/webhook` (Cashfree's `order_meta.notify_url`).
> - A refused webhook (missing, forged or stale signature) now writes a warning log line. The line holds no header, body
>   or secret.
> - New setting `publicOrigin` (the app's public `https://` address) and optional secret `PX_WALLET_WEBHOOK_SECRET` (this
>   brick's own Stripe endpoint secret, falling back to `PX_PAYMENT_WEBHOOK_SECRET`). The notify URL is `publicOrigin`,
>   else the request's host over https; a host no provider can reach is 503 `NOTIFY_URL_UNAVAILABLE`.
> - Client idempotency keys starting with `order:` are refused (400 `IDEMPOTENCY_KEY_RESERVED`) on `/wallet/deduct`,
>   `/wallet/charge` and `/wallet/transfer`. When an order's ledger key is held by anything but that order's top-up,
>   `confirmOrder` returns `ledger_key_conflict` (500 on the routes, logged) instead of `already_processed`.

> **2.0.0** — webhook-only by default
>
> ### Story 3.11: a host-passed gateway no longer credits on the client's verify (breaking)
>
> - `createWalletRoutes({ gateway })` (a host passing its own `PaymentGateway` in code) is now credited only by the
>   verified webhook, like an assembled app with `paymentProvider` set. `POST /payments/verify` reports the stored order's
>   state (`pending` or `PAID`, always `credited: false`) and never credits.
> - **Required change for hosts:** a host that mounts `createWalletRoutes` with its own `gateway` and relies on
>   `POST /payments/verify` to credit must either deliver the provider's signed webhook to `POST /payments/webhook` (the
>   recommended path) or opt in explicitly with `createWalletRoutes({ gateway, clientVerifyCredits: true })`, which
>   restores the 1.x verify behaviour (re-fetch the order, check it as the webhook does, credit it once). The option is a
>   host option in code, not a manifest setting, and has no effect without a host-passed `gateway`.
> - **Existing projects:** a major version. An assembly checked against a project's previous lock refuses the move from
>   1.x (`UPGRADE_MAJOR_REQUIRES_ACK`) until it is acknowledged with `acknowledgeUpgrades: ["credit-wallet@2"]`, and a
>   provisioner deploy over a deployed 1.x lock is blocked (`BRICK_MAJOR_UNACKNOWLEDGED`) until it is planned with
>   `allowMajor`. Assembled apps never pass a gateway, so their behaviour does not change.
> - Hosts that use only the wallet library (`createWallet`, `walletCharger`, `importWalletBalances`, `reconcileWallets`)
>   and do not mount `createWalletRoutes` are not affected. Assembled apps are not affected (they never pass a gateway).
>
> ### Story 3.7: plan payments
>
> - `POST /payments/webhook` answers 409 `PAYMENT_NOT_CONFIRMED` (was 200) when the order re-fetched from the provider is
>   not paid yet, so the provider retries a webhook that arrived before the payment shows. Nothing is credited. The
>   client's `POST /payments/verify` is unchanged.
> - Client idempotency keys starting with `plan-credits:` are refused too (400 `IDEMPOTENCY_KEY_RESERVED`) on
>   `/wallet/deduct`, `/wallet/charge` and `/wallet/transfer`: subscription-plans grants credits under those keys.

> **2.1.0** — paid credits (story 6.9)
>
> - **`walletCharger.hasPaid(db, workspaceId)`**: true once a verified payment has been applied to the workspace (a paid
>   ledger row, a paid mark, or a top-up only a verified payment writes), false otherwise, including for a workspace with
>   no wallet. It never turns false again. llm-gateway asks it to decide whether a workspace shares the unpaid pool of its
>   daily AI cap. Any verified payment counts, sandbox (test mode) payments included.
> - **`walletCharger.markPaid(db, workspaceId, key)`**: records a verified payment that credits nothing (a paid plan with
>   no plan credits), once per key, in the new `credit_paid_marks` table. No ledger row is written.
> - **Migration 0005** adds `credit_ledger.paid` (0 or 1, default 0), a partial index on the paid rows and the
>   `credit_paid_marks` table. Existing writers and readers keep working: a row written without the column is unpaid.
> - **Rolling deploys.** A provider's retry of an order that is already processed marks that order's own top-up paid, and
>   `hasPaid` also recognises a verified-payment top-up by its key, so a top-up an older Worker wrote while the deploy
>   rolled out still counts.
> - **What is paid.** The wallet's own verified-order top-up (`order:<id>`, written by `confirmOrder`) and a grant made with
>   `walletCharger.grant(..., metadata, { paid: true })` (subscription-plans 4.1.0 passes it for a verified plan payment's
>   refill). Free-plan grants, operator grants, refunds, imported balances and transfers are not.
> - **Backfill.** Rows written before 0005 are marked from the only keys a verified payment ever wrote: an `order:<id>`
>   top-up whose metadata names the same order, and a `plan-credits:<plan>:order:<id>` top-up. This is the one place
>   "paid" is read from a key; from 0005 on the marker is written by the code that verified the payment.
> - **Grant retries.** A retry is the same operation as before (`op: "grant"`, same amount). A paid retry of a grant
>   already on the ledger is a duplicate and marks that row paid, so a paid refill written by an older wallet and retried
>   after the upgrade is recognised instead of refused.
> - A minor version: the capability only gains a method and an optional argument. Code that reads `hasPaid` must allow
>   for a wallet without it (an older credit-wallet).

#### dynamic-entities 1.0.0 → 1.1.0

> **1.1.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> - Entity writes check `dynamic-entities/entities.create`, `entities.update` and `entities.delete` (every member by
>   default, as before) with the sdk's `requirePermission`, for every declared entity. Manifest `permissions` and
>   `permissionHelpers` (`mayWrite`). No behaviour change.

#### edge-traffic-armor 1.0.0 → 3.1.0

> **1.1.0** — named buckets, per-user key, packable
>
> - `trafficArmorMiddleware({ rateLimit })` takes `bucket` (default `armor`), so an app can mount the middleware several
>   times with separate counts, and `key: "user"` (the signed-in user's `uid` or `id`, falling back to the IP). The
>   defaults are unchanged: bucket `armor`, keyed by IP.
> - The package can be packed and installed outside the monorepo: a `files` list, `license` Apache-2.0 with `LICENSE` and
>   `NOTICE`, and a README with a "Using outside the monorepo" section.

> **2.0.0** — conformance kit (story 3.2)
>
> ### Breaking
>
> - Every error answer of the routes and the IP-rule check has the shared shape `{ error: { code, message } }` (codes
>   `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, and `IP_BLOCKED` for the
>   middleware's 403). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`. The rate limiter's 429 is the SDK's and is unchanged.
> - `POST /armor/rules` and `DELETE /armor/rules` are owner/admin only (403 `FORBIDDEN` for a plain member). Before, any
>   member could block the owner's own IP. Reading rules and incidents is unchanged.
>
> ### Added
>
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).
>
> ### Fixed
>
> - Two racing `POST /armor/rules` for one IP in one workspace could fail with a 500 (the second insert hit the unique
>   `(workspace_id, ip_or_cidr)` key). The loser now updates the winner's rule: one rule, both answer 201.

> **3.0.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> ### Breaking
>
> - A member refused on `POST` or `DELETE /armor/rules` now gets 403 `FORBIDDEN_PERMISSION` (with
>   `permission: "edge-traffic-armor/ip_rules.write"`) instead of `FORBIDDEN`. Clients: match the new code; the status is still 403.
>
> ### Added
>
> - `POST` and `DELETE /armor/rules` check `edge-traffic-armor/ip_rules.write` (owner or admin by default, as before)
>   with the sdk's `requirePermission`.
>   With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
> - Manifest `permissions`.

> **3.1.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`). On an app with an MCP server, `list_ip_rules`,
>   `add_ip_rule`, `remove_ip_rule` and `list_armor_incidents` are tools, each the HTTP request with the same
>   `ip_rules.write` check. The body schemas are generated from `AddRuleSchema` and `RemoveRuleSchema`, now exported from
>   the package. No behaviour change over HTTP.

#### in-app-notifications 1.0.0 → 3.1.0

> **2.0.0** — conformance kit (story 3.2)
>
> ### Breaking
>
> - Every error answer has the shared shape `{ error: { code, message } }` (codes `UNAUTHORIZED`, `FORBIDDEN`,
>   `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `NOT_A_MEMBER`, `NOT_FOUND`,
>   `IDEMPOTENCY_KEY_REUSED`). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
> - `PATCH /notifications/:id/read` and `DELETE /notifications/:id` need the verified workspace: without it they answer
>   400 `MISSING_WORKSPACE_CONTEXT` (they are behind the workspace guard in an assembled app, so a guarded app sees no
>   change). `NotificationService.markAsRead`, `existsForUser` and `delete` take a required `workspaceId`.
>
> ### Added
>
> - `POST /notifications` honours an `Idempotency-Key` header (1 to 200 characters): the notification is stored once per
>   key in the caller's workspace. A retry with the same content (user, title, body, type, action URL and metadata)
>   answers 200 with the stored notification (`replayed: true`); the same key with different content answers 409
>   `IDEMPOTENCY_KEY_REUSED`. Racing retries store one row. Without the header nothing changes. New
>   `NotificationService.createOnce`.
> - Migration 0002: `idempotency_key` and a unique index on `(workspace_id, idempotency_key)`. Additive.
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).
>
> ### Fixed
>
> - `PATCH /notifications/:id/read` and `DELETE /notifications/:id` match only a notification of the caller's verified
>   workspace (or a platform-wide one). Before, a user who belongs to two workspaces could mark read or delete their
>   workspace A notification while acting in workspace B.

> **3.0.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> ### Breaking
>
> - A caller refused on `POST /notifications` now gets 403 `FORBIDDEN_PERMISSION` (with
>   `permission: "in-app-notifications/notifications.send"`) instead of `FORBIDDEN`. A signed-in caller without a verified
>   workspace context gets 403 `FORBIDDEN_PERMISSION` too. Clients: match the new code; the status is unchanged.
> - `NotificationService.delete` is renamed `deleteForUser` (same arguments and result).
>
> ### Added
>
> - `POST /notifications` checks `in-app-notifications/notifications.send` (owner or admin by default, as before) with the
>   sdk's `requirePermission`.
>   With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
> - Manifest `permissions`, and `permissionExempt` (with their guards) for marking read, marking all read and deleting:
>   they act on the caller's own notifications only.

> **3.1.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`). On an app with an MCP server, `list_notifications`,
>   `get_unread_notification_count` and `send_notification` (with an `idempotencyKey` argument) are tools, each the HTTP
>   request with the same `notifications.send` check; the routes that act on the caller's own notifications (exempt
>   `self`) are not, since a key acts for a workspace, not a person. `CreateNotificationSchema` is now exported from the
>   package. No behaviour change over HTTP.
>
> ### Also in this version (story 3.8)
>
> - Manifest only: each `permissionExempt` entry names its `kind` (`"self"`), so the app's MCP tools exclude routes by type
>   rather than by reading the guard's text. No route or behaviour change.

#### llm-gateway 1.0.0 → 1.2.0

> **1.1.0** — Workers AI provider and hard cost caps (story 3.5)
>
> - **Workers AI adapter** (`WorkersAiAdapter`, provider `workers-ai`): generation through the Worker's `AI` binding, no
>   key and no external account. The routes register it whenever the binding is present; without it, generate still
>   answers `503 NOT_CONFIGURED`. The brick declares the binding (`bindings: { "AI": "ai" }`), so every assembled app with
>   llm-gateway gets `"ai": { "binding": "AI" }` in its wrangler.jsonc and Studio attaches it on deploy. Each call has a
>   30-second time limit (`504 PROVIDER_TIMEOUT`).
> - **Daily call caps** (migration 0003, table `ai_daily_call_counters`): `dailyCallCap` (whole app, default 200 per UTC
>   day) and `workspaceDailyCallCap` (per workspace, default 50). A slot is taken atomically before the model is called;
>   over the cap answers `429 DAILY_CAP_REACHED`, a counter error refuses the call (`503 DAILY_CAP_UNAVAILABLE`), and 0
>   turns generation off.
> - **Defaults are cheap**: `models` is `@cf/ibm-granite/granite-4.0-h-micro:0.1:0.5` and `maxTokens` 256 (was
>   `gpt-4o-mini:1:2` and 4096).
> - **maxTokens is clamped**: a request asking for more than the ceiling gets the ceiling instead of `400`. A value that is
>   not a whole number of 1 or more is still `400`.
> - **Idempotency-Key**: a repeated key in the same workspace answers `409 IDEMPOTENCY_KEY_REUSED` and never reaches the
>   model or the wallet (table `ai_request_keys`).
> - **Usage**: a provider that reports no token usage is billed the whole reservation.
> - **The account's cost is covered**: a call whose Workers AI attempt timed out or came back empty is charged the whole
>   reservation, not refunded. Each provider attempt takes its own daily slot, and nothing falls back after a timeout.
> - **Hard maxima**: `dailyCallCap` and `workspaceDailyCallCap` at most 5000, `maxTokens` at most 4096. The global cap is
>   per app database, so per environment. A cheap balance read comes before the slots; the workspace slot is taken first.
> - **Idempotency keys** store the user, return the first call's `logId` on a replay, and expire (24 hours used, 10
>   minutes pending).
> - **Workers AI errors** are logged as class, code and a short hash only.
> - The `ai` binding may only be declared by a first-party brick with isolation `none`, under a name nothing else uses.

> **1.2.0** — the unpaid share of the daily cap (story 6.9)
>
> - New setting **`unpaidDailyCallCap`**: model calls per UTC day shared by every workspace that has never paid. Default
>   `-1`: 20% of `dailyCallCap`, rounded down, at least 1, and 0 when `dailyCallCap` is 0. Otherwise 0 to 5000; a value
>   above `dailyCallCap` is clamped to it with a warning logged once (it does not stop the Worker).
> - A call from a workspace that never paid takes a slot of the shared `unpaid` counter between its workspace slot and the
>   app slot (same atomic upsert, same give-back rules); over it the call answers `429 DAILY_CAP_REACHED`. Paid
>   workspaces use only the app-wide pool.
> - "Paid" comes from credit-wallet's `walletCharger.hasPaid` (credit-wallet 2.1.0), read through the `charger` the
>   assembler wires with `billingMode` `wallet`. New host-only route option `paidLookup` (not in the manifest) for a host
>   that mounts the routes with billing `none` and still wants the split.
> - **No lookup, no split:** with no wallet (billing `none` in an assembled app, or no credit-wallet), a host charger
>   without `hasPaid` or a wallet older than credit-wallet 2.1.0, every workspace keeps the whole `dailyCallCap`, as before,
>   and a warning is logged once. **Fail closed** only when a configured lookup throws or answers something that is not a
>   boolean: the workspace is then held to the unpaid pool.
> - Any verified payment counts as paid, sandbox (test mode) payments included.
> - Existing projects take the new setting at its default on their next assembly. The assembled entry passes the new
>   option, so its hash changes.

#### metered-usage 1.0.0 → 2.2.0

> **2.0.0** — conformance kit (story 3.2)
>
> ### Breaking
>
> - Every error answer has the shared shape `{ error: { code, message } }` (codes `UNAUTHORIZED`, `FORBIDDEN`,
>   `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `METER_NOT_DEFINED`, `INVALID_VALUE`,
>   `IDEMPOTENCY_KEY_REUSED`, `INGEST_FAILED`). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
> - The same idempotency key with a different meter or value is refused with 409 `IDEMPOTENCY_KEY_REUSED` and counts
>   nothing; before it was answered as a duplicate of the first event.
> - A database failure while recording an event answers 500 `INGEST_FAILED` without the database message; before it was a
>   400 carrying the raw message.
>
> ### Added
>
> - `POST /events` honours the `Idempotency-Key` header (1 to 128 characters) as the same key as the body's
>   `idempotencyKey`; sending both with different values is a 400. Before, the header was ignored and a retried request
>   counted twice.
> - `ingestEvent` results carry a `code` when `ok` is false.
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with racing-write tests.
>
> ### Changed
>
> - `meterRoute` reads the verified workspace (`ctx`) first, then the older `workspace` variable.

> **2.1.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> - `POST /events` checks `metered-usage/usage.record` (every member by default, as before) with the sdk's `requirePermission`.
> - Manifest `permissions`, and `permissionExempt` for `POST /meters` (a platform-operator route, guard `platformOperatorRefusal`).
>   No behaviour change.

> **2.2.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`). On an app with an MCP server, `list_meters`,
>   `record_usage_event` (with an `idempotencyKey` argument, sent as the Idempotency-Key header) and `get_usage_summary`
>   are tools; the operator's `POST /meters` is not. The body schemas are generated from `DefineMeterSchema` and
>   `IngestEventSchema`, now exported from the package. No behaviour change over HTTP.
>
> ### Also in this version (story 3.8)
>
> - Manifest only: each `permissionExempt` entry names its `kind` (`"operator"`), so the app's MCP tools exclude routes by type
>   rather than by reading the guard's text. No route or behaviour change.

#### multi-workspace 1.0.0 → 2.0.0

> **1.1.0** — emailed and expiring invites, members, roles, rename, invite list and revoke (story 2.8)
>
> - Migration `0002_invite_email_expiry.sql`: `mw_invites` gains nullable `email` (stored lower-cased) and `expires_at`
>   (ISO-8601, UTC). Existing invites stay open and never expire.
> - `POST /workspaces/:id/invites` takes an optional `email` and an optional `expiresInSeconds` (60 seconds to 90 days;
>   no expiry by default), and answers them back as `email` and `expiresAt`.
> - Accept refuses an expired invite (410 `INVITE_EXPIRED`) and an emailed invite whose address is not the caller's
>   email, ignoring case, or whose identity step marked the email unverified (`emailVerified: false`) (403
>   `INVITE_EMAIL_MISMATCH`); `/workspaces/invites/mine` lists nothing for such a caller. It still never changes an existing member's role
>   (409 `ALREADY_MEMBER`).
> - New routes, with the same auth (API keys refused) and rank rules: `GET /workspaces/:id/members`, `PATCH
>   /workspaces/:id` (rename; admin or owner), `PATCH /workspaces/:id/members/:userId` (set a role; the caller must rank
>   strictly above the old and the new role, so no owner is made or unmade), `GET /workspaces/:id/invites` (unused
>   invites, expired ones flagged; admin or owner), `DELETE /workspaces/:id/invites/:token` (admin or owner) and
>   `GET /workspaces/invites/mine` (pending, unexpired invites addressed to the caller's email). Writes on a suspended
>   workspace are refused.
> - Every route takes the caller from `user.uid`, or `user.id` when there is no `uid`.
> - The routes no longer read change counts: accept, member removal and the delete fence read their outcome back. The
>   same SQL then works when `mw_*` are views over an app's own tables (docs/adopting-existing-tables.md).

> **2.0.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> ### Breaking
>
> - A caller refused by a workspace write now gets 403 `{ error: { code: "FORBIDDEN_PERMISSION", message }, permission }`
>   (for example `"multi-workspace/workspace.delete"`). Before: `FORBIDDEN` with a route-specific message. The rank
>   refusals (`Cannot invite at a role above your own`, and so on) keep `FORBIDDEN`. Clients: match both codes.
> - Rename, invite and set-role check the permission before reading the body: a caller without it now gets 403 rather
>   than 400 for a malformed body.
> - New memberships record `joined_at` to the millisecond (`2026-11-29 06:00:00.123`; before, to the second). The
>   layout is otherwise the same, and older rows are unchanged.
>
> ### Added
>
> - Every workspace write checks a declared permission with the sdk's `requirePermission`, from the caller's membership
>   row: `multi-workspace/workspace.delete` (owner), `workspace.rename`, `invites.create`, `invites.revoke`,
>   `members.remove` (removing someone else; leaving is always allowed) and `members.set_role` (owner or admin, not
>   delegable). The defaults are the roles that were allowed before, and the role-rank rules still apply on top.
>   With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
> - Manifest `permissions`, `permissionHelpers` (`checkPermission`) and `permissionExempt` (`POST /workspaces` and invite
>   acceptance, with their reasons and guards).

#### oidc-verify 2.0.0 → 2.1.0

> **2.1.0** — email, explicit issuer, algorithm lists, packable (story 2.8)
>
> - `user.email` is set from the `emailClaim` setting (default `email`) when the claim is a string and the
>   `emailVerifiedClaim` claim (default `email_verified`) is `true`; that boolean is set as `user.emailVerified`.
>   `trustUnverifiedEmail: true` (default false, risky) sets the email without it. `verifyJwt` returns `email` and
>   `emailVerified`.
> - No default issuer: with none configured (setting or `createOidcMiddleware` config) the middleware answers 500
>   `{ error: "oidc_not_configured" }` to every request, instead of checking tokens against a placeholder issuer.
> - The `algorithms` setting is a comma-separated list and may include `HS256` (for example `ES256,HS256`); HS256 still
>   needs the secret named by `hs256SecretName`. Spaces after the commas are allowed.
> - `hs256SecretName` passed to `createOidcMiddleware(config)` is honoured; before, only the env setting was read.
> - The package can be packed and installed outside the monorepo: a `files` list, `license` Apache-2.0 with `LICENSE` and
>   `NOTICE`, and a README with a "Using outside the monorepo" section.

#### omnichannel-outbound 1.0.0 → 2.0.0

> **2.0.0** — real delivery adapters (story 2.4) and the outbox (story 3.3)
>
> Story 2.4's changes were never released on their own; they ship here with story 3.3's, as a major version because of
> the breaking changes below.
>
> ### Breaking
>
> - **Adapters by provider.** The route option `adapter` is replaced by `adapters: Record<provider, DeliveryAdapter>`;
>   a channel's `provider` selects its adapter. `MessageDispatcherService` takes `(db, { adapters, credentialsKey, ... })`
>   and `sendMessage(workspaceId, channel, { recipient, body?, subject?, template? })`.
> - **The adapter contract** (`DeliveryAdapter` in `@poc/sdk`): `send(channel, message, credentials)` returns
>   `{ status: "sent", externalId } | { status: "failed", error, retryable }`; `verifySender`; optional `checkConfig`,
>   `parseStatusWebhook` and `answerWebhookChallenge`. `sent` is recorded only with a provider id.
> - **Unverified channels do not send.** Channels start unverified and send answers 409 `SENDER_NOT_VERIFIED` until the
>   sender is verified (story 2.4, B8; detail under Added).
>
> ### Added
>
> - **Sender ownership (B8).** Channels start unverified; send answers 409 `SENDER_NOT_VERIFIED` until verified by
>   credential or by a one-time code (`POST /messages/channels/:id/verify`).
> - **Credentials (B9).** Sealed with AES-GCM under the new `PX_CHANNEL_CREDENTIALS_KEY` secret (associated data
>   `workspace_id:channel_id`), never returned (`hasCredentials` only). Secret-like keys in `config` are refused.
> - **Input (B10).** CR/LF/NUL in subject or recipient, and more than one recipient, are refused; email and E.164 formats
>   are checked.
> - **Paging (B12).** `/messages/history` `limit` 1..100, `offset` 0..100000; anything else 400.
> - **Retries.** Up to 3 attempts, only for failures the provider says were not processed (429, 503 with Retry-After,
>   throttling codes), with backoff (250 ms, 1 s, Retry-After up to 2 s) and a 20 s budget per send. Network errors,
>   timeouts and thrown adapter errors are recorded `failed` with `UNKNOWN_OUTCOME` and never retried.
> - **Workflow sends** only through channels an owner/admin marked `workflowSendAllowed` (`PATCH /messages/channels/:id`).
> - **Verification limits.** Atomic attempt counting, superseded codes refused, at most 5 codes per channel per fixed hourly window and 20 per workspace per hour; a
>   provider that cannot answer leaves the verified state unchanged (502).
> - **Webhooks.** Unguarded `POST`/`GET /message-webhooks/:channelId` (own route prefix, outside the `/messages` guard): signature checked with the channel's own
>   credentials, forward-only status updates (`delivered`, `read`, `failed`) within that channel's workspace.
> - **Workflow node.** `createSendOutboundMessageExecutor({ adapters })` sends through the same path (for the assembled node
>   and the outbox, see below).
> - **Manifest.** Migration 0002, secret `PX_CHANNEL_CREDENTIALS_KEY` (brick and node), `rateLimits` (including channel
>   create), explicit guard paths (the webhook paths are outside them), `DB` binding on the node.
> - **Outbox provider (story 3.3).** Provider `"outbox"` is always available (email only), with or without host
>   adapters: a send is stored in the app's D1 (`msg_outbox`, migration 0003) and delivered to nobody. The send answer
>   adds `delivery: { delivered: false, note }`; the workflow executor's output adds `delivered: false`. Messages expire
>   after 7 days; at most 200 per workspace. Other providers behave as before.
> - **The workflow node and the outbox (story 3.3).** `executeSendOutboundMessage` (the assembled node) sends through an
>   `"outbox"` channel with no adapter; any other provider still fails `NOT_CONFIGURED`. `createSendOutboundMessageExecutor`
>   accepts an empty `adapters` map.
> - **`transactional-email` capability (story 3.3)** (export `transactionalEmail`, `createTransactionalEmail`,
>   `builtInEmailAdapters`): mail for one person, for other bricks (core-auth's password reset and sign-in links). The
>   outbox by default, in `msg_transactional_outbox` (platform-wide, per user, kept 24 hours, at most 200 rows). A real
>   provider through `PX_EMAIL_PROVIDER` (the built-in `zeptomail`, or a host adapter) with `PX_EMAIL_FROM`,
>   `PX_EMAIL_CONFIG` and `PX_EMAIL_CREDENTIALS` (all optional secrets in the manifest). An unknown or incomplete provider
>   sends nothing, logs an error and reports it; it never falls back to the outbox.
> - **`GET /message-outbox` and `GET /message-outbox/status` (story 3.3)** (route prefix `message-outbox`, outside the
>   workspace guard): the transactional outbox, or a workspace's with `?workspaceId=`; the status answers 503 while a
>   configured provider cannot send. Only with the deployment's access key or as a platform operator, checked before
>   anything else; anyone else gets the app's 404. An allowed reader is limited to 30 reads per minute per IP.
> - **Manifest (story 3.3).** `PX_CHANNEL_CREDENTIALS_KEY` is now optional (without it, channels with credentials answer
>   503 `NOT_CONFIGURED`), so an app that enables the brick deploys without binding it.

#### platform-admin 2.2.0 (new)

> **1.0.0** — initial versioned release (story 2.6)
>
> - Platform operator routes under `/api/platform/*`, for the user ids in `PX_PLATFORM_OPERATORS` only (fail closed);
>   API keys are refused.
> - Credit grants (through credit-wallet's `walletCharger.grant`), workspace suspension (through the sdk's
>   `setWorkspaceSuspended`), per-workspace flag overrides (through feature-flags' `flagOverrides`), and an opt-in user
>   approval gate (`requireUserApproval`).
> - Every change writes an audit row through audit-trail's `auditRecorder`; a change whose audit row cannot be written is
>   not applied.
> - No impersonation of any kind.

> **1.0.1** — usable outside the monorepo (story 2.8)
>
> - README: a "Using outside the monorepo" section; the external-app test packs and installs the package. No behaviour
>   change.

> **1.1.0** — a host's own operator list, and writes through views (story 2.8)
>
> - `isOperator` option: a host's own operator check, in place of `PX_PLATFORM_OPERATORS`. Only `true` admits; a resolver
>   that throws or rejects admits nobody (500 `OPERATOR_CHECK_FAILED`). Without it, nothing changes.
> - `createApprovalGate({ isOperator })`: the approval gate with the same check. `requireApprovedUser` is
>   `createApprovalGate()`, unchanged.
> - Suspension and user decisions work when `mw_workspaces` or `pa_user_approvals` is a view over the host's own table:
>   the audit row is written under the change's own rule (sdk `auditStatementWhen`) instead of after it under
>   `changes() > 0`, and the outcome is read back instead of taken from a change count. A decision and the gate's pending
>   row are inserted with `INSERT ... SELECT ... WHERE NOT EXISTS` (no upsert clause, which SQLite refuses on a view).
>   Same answers and the same rows on plain tables.
> - README: the change-count caveat under "Through views" is gone; the `pa_user_approvals` view contract is documented.

> **2.0.0** — conformance kit (story 3.2)
>
> ### Breaking
>
> - Every error answer has the shared shape `{ error: { code, message } }`; a grant's refusals keep `auditId` beside
>   `error`, and the approval gate's 403 keeps `status`. Before, `error` was a plain string with `code` beside it. The
>   codes are unchanged; a request with no session is now `UNAUTHORIZED`, a gate failure `INTERNAL_ERROR`, and an API key
>   caller still `API_KEY_FORBIDDEN` (now in the same shape). Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
>
> ### Added
>
> - A user decision that changes something answers `changed: true`.
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with tests that a non-operator acting as
>   owner of another workspace is refused on every route and changes nothing, and that racing grants, suspensions and
>   approvals have one effect and one audit row. Tenant isolation is skipped with its reason recorded: every route is the
>   cross-workspace operator console, covered by the non-operator test.
>
> ### Fixed
>
> - Approving an already approved user (or rejecting a rejected one) rewrote the decision and appended a second audit
>   row. It now answers 200 `{ user, changed: false, auditId: null }` and writes nothing, as a repeated suspension or flag
>   override already did.

> **2.1.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> - Manifest `permissionExempt`: every `/platform/*` write is a platform-operator route behind this brick's operator
>   middleware (guard `resolveOperator`), never a workspace role, so it checks no workspace permission. No behaviour change.

> **2.2.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`): every platform route is operator-only (exempt
>   `operator`, or `tool: false` for the reads) and under the internal `/api/platform` prefix, so none is ever an MCP tool.
>   The credit grant's body schema is generated from `GrantSchema`, now exported from the package. No behaviour change.
>
> ### Also in this version (story 3.8)
>
> - Manifest only: each `permissionExempt` entry names its `kind` (`"operator"`), so the app's MCP tools exclude routes by type
>   rather than by reading the guard's text. No route or behaviour change.

#### public-api-keys 1.0.0 → 3.2.0

> **2.0.0** — conformance kit (story 3.2)
>
> ### Breaking
>
> - Every error answer of the routes, `apiKeyIdentity`, `apiKeyMiddleware` and `requireScope` (their 401, 403, 429 and
>   503 included) has the shared shape `{ error: { code, message } }` (`requireScope` keeps `requiredScope` alongside).
>   Before, `error` was a string and the code, when there was one, sat at the top level. The codes are unchanged
>   (`INVALID_API_KEY`, `API_KEY_SCOPE`, `API_KEY_FORBIDDEN`, `API_KEY_AUTH_UNAVAILABLE`, `FORBIDDEN`), plus
>   `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `ROLE_ABOVE_CREATOR`, `NOT_FOUND`, `UNAUTHORIZED`
>   and `RATE_LIMITED` where there was none. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
> - `ApiKeyService.createKey` returns the `CreateKeyResult` union: on success `replayed` tells a new key (`rawKey: string`)
>   from a replay (`rawKey: null`); failures carry `errorCode`. Callers must narrow on `ok` and `replayed` before using
>   `rawKey`.
>
> ### Added
>
> - `POST /api-keys` honours an `Idempotency-Key` header (1 to 200 characters): one key per header value in the
>   workspace. A retry with the same name, scopes, role, expiry and creator answers 200 with the stored key,
>   `rawKey: null` and `replayed: true`; anything else with that header value answers 409 `IDEMPOTENCY_KEY_REUSED`, and a
>   retry after the key it made was revoked answers 409 `IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY` (send a new
>   Idempotency-Key). Racing retries create one key. Without the header nothing changes. `createKey` takes
>   `idempotencyKey`.
> - Migration 0003: `idempotency_key`, `idempotency_request` and a unique index on `(workspace_id, idempotency_key)`.
>   Additive.
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).

> **3.0.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> ### Breaking
>
> - A caller who may not manage keys now gets 403 `FORBIDDEN_PERMISSION` (with `permission`, for example
>   `"public-api-keys/api_keys.create"`) instead of `FORBIDDEN`. Clients: match `FORBIDDEN_PERMISSION`; the status is still 403.
>
> ### Added
>
> - Key management checks `public-api-keys/api_keys.read`, `api_keys.create` and `api_keys.revoke` (owner or admin by
>   default, as before) with the sdk's `requirePermission`. Creating a key still needs the creator to be an owner or admin,
>   whatever a resolver allows: a key never acts above its creator.
>   With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
> - Manifest `permissions` and `permissionHelpers` (`keyManager`).

> **3.1.0** — the app's MCP endpoint (story 3.8)
>
> ### Added
>
> - `apiKeyMcpAuthenticator` (sdk `AppMcpAuthenticator`): authenticates the bearer key of a request to the assembled app's
>   MCP endpoint (`/mcp`) with the same checks as `apiKeyIdentity` (the per-IP key limiter, hash, revocation, expiry, the
>   creator re-check). It answers the key id, its workspace and its scope rule; it sets nothing on the request. Each tool
>   call is sent back into the app with the same `Authorization` header, so `apiKeyIdentity` and the route's own checks
>   decide it.
> - `apiKeyIdentity` does not count a tool call the MCP handler sends back into the app (sdk `isAppMcpSubrequest`, an
>   in-process mark no header can set) against the per-IP key limiter: the MCP request was counted once already, so one
>   tool call costs one.
> - Manifest `worker.mcpAuthenticator` (`export: "apiKeyMcpAuthenticator"`, `auditWith: "audit-logging.auditRecorder"`).
>   With it and an enabled provider of that export (audit-trail), the assembler mounts `/mcp`; without one it mounts
>   nothing and says why. The brick's own key-management routes are never MCP tools (a key can never manage keys).
>
> No route, response or stored row changes.

> **3.2.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`), with their permissions and the `CreateKeySchema` body
>   (now exported from the package). Key management is never an MCP tool: this brick authenticates MCP callers, and an
>   API key can never manage keys. `worker.mcpAuthenticator.keyRoles: ["member", "admin"]` names the roles a key can
>   carry, so a route whose permission neither role holds by default is never offered as a tool. No behaviour change.

#### rbac-policy 1.0.0 → 3.1.0

> **1.0.1** — packable (story 2.8)
>
> - The package can be packed and installed outside the monorepo: a `files` list, `license` Apache-2.0 with `LICENSE` and
>   `NOTICE`, and a README with a "Using outside the monorepo" section. No behaviour change.

> **2.0.0** — conformance kit (story 3.2)
>
> ### Breaking
>
> - Every error answer has the shared shape `{ error: { code, message } }`, with detail fields beside `error`.
>   `requirePermission` answers 403 `{ error: { code: "PERMISSION_DENIED", message: "Permission denied" }, required }`;
>   `GRANT_EXCEEDS_CALLER` keeps `missing`, `INVALID_PERMISSION` / `UNKNOWN_PERMISSION` keep `invalid`. New codes:
>   `UNAUTHORIZED`, `MISSING_WORKSPACE_CONTEXT`, `CUSTOM_ROLES_DISABLED`, `INVALID_JSON`, `VALIDATION_ERROR`,
>   `ROLE_NOT_FOUND`, `MEMBERSHIP_UNAVAILABLE`, `INTERNAL_ERROR`. Before, `error` was a plain string and `code` sat
>   beside it. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
> - `POST /roles/revoke` for a role that does not exist in the caller's workspace answers 404 `ROLE_NOT_FOUND`, as assign
>   does. Before, it answered 200 `{ success: false }` (nothing of the other workspace changed).
> - `RbacService.createRole` writes `rbac_roles.idempotency_key`, so migration 0002 must be applied before this version
>   runs (an assembled app applies it with the rest).
>
> ### Added
>
> - `POST /roles` honours an `Idempotency-Key` header (1 to 200 characters): the role is stored once per key in the
>   caller's workspace. A retry with the same role answers 200 with the stored role (`replayed: true`); the same key for a
>   different role answers 409 `IDEMPOTENCY_KEY_REUSED`. Racing retries store one role. New `RbacService.createRoleOnce`.
> - Migration 0002: `rbac_roles.idempotency_key` and a unique index on `(workspace_id, idempotency_key)`. Additive. The
>   key is never returned by `GET /roles`.
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).
>
> ### Fixed
>
> - Two racing assigns of the same role to the same user failed the second with a 500 (check, then insert).
>   `assignRole` now inserts with `INSERT OR IGNORE` on the primary key: both succeed and one row is stored.
> - `createRole` writes the role and its permissions in one batch, so a failed permission insert no longer leaves a role
>   without its permissions.

> **3.0.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> ### Breaking
>
> - `POST /roles`, `/roles/assign` and `/roles/revoke` are the workspace owner's alone: `rbac-policy/roles.write` and
>   `roles.assign` are owner-only and not delegable. A member holding `roles:write` or `roles:assign` (a delegate) is
>   now refused with 403 `FORBIDDEN_PERMISSION` (before, a delegate could create and assign roles within their own
>   grants). `GET /roles` likewise checks `roles.read` (owner only). Clients: match `FORBIDDEN_PERMISSION`, whose
>   detail field is `permission` (the qualified id), not `required`.
> - Role permissions with a namespaced resource (`<brick>/<resource>`) must have a literal action: `*` there, or a
>   malformed namespaced resource, is 400 `INVALID_PERMISSION`.
> - Migration 0003 must be applied before this version runs (an assembled app applies it with the rest).
>
> ### Added
>
> - Provides the `permission-resolver` capability: `permissionResolverMiddleware` (manifest `worker.permissionResolver`,
>   mounted by the assembler on every API route) sets the resolver every brick's `requirePermission` asks. It decides
>   with `decideBrickPermission`: the caller's workspace role is one of the declared default roles, or the permission
>   is delegable (not owner-only, not `delegable: false`), the request was not made with an API key, and a custom role
>   assigned to the caller grants exactly `<brick>/<resource>:<action>`. Wildcard and unqualified grants never cover a
>   brick permission (they still work for a builder's own `requirePermission(resource, action)`). Grants are read once
>   per request; a database error refuses (503 `PERMISSION_CHECK_FAILED`), never allows.
> - An assignment counts for brick permissions only while the user is a member, and only if it was made during the
>   current membership: migration 0003 adds `rbac_role_assignments.member_since` (the member's `joined_at` when the role
>   was assigned; assigning again refreshes it). Removing a member and inviting them again drops their grants.
> - `GET /policies/check?permission=<brick>/<resource>.<action>` answers with the same decision, for every permission
>   the app's bricks declare (route option `permissions`, from the assembler's `$permissions`); an unknown one is 404
>   `UNKNOWN_PERMISSION`. `?resource=&action=` answers for a builder's own check, as before.
> - New exports `createPermissionResolver`, `permissionResolverMiddleware`, `decideBrickPermission`, `brickGrant` and
>   `RbacService.memberGrants`. `requirePermission(resource, action)` is unchanged.
> - Manifest `permissions`.

> **3.1.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`), with the permission each checks, its query parameters
>   and its body schema (generated from `CreateRoleSchema` and `AssignRoleSchema`, now exported from the package). On an
>   app with an MCP server, `check_permission` is a tool (the HTTP request, with the same checks); the role routes are
>   not, since their permissions are owner-only and no API key can hold them. No behaviour change over HTTP.

#### subscription-plans 1.0.0 → 4.2.0

> **2.0.0** — conformance kit (story 3.2), plan credits (story 1.20)
>
> ### Breaking
>
> - Every error answer has the shared shape `{ error: { code, message } }` (codes `UNAUTHORIZED`, `FORBIDDEN`,
>   `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `PLAN_NOT_FOUND`, `PAYMENT_REQUIRED`,
>   `FEATURE_NOT_AVAILABLE`). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`. `POST /subscriptions/change` keeps its
>   top-level `code` alongside for now, and `requireFeature` its `requiredFeature`.
> - The routes read the workspace from the verified context (`ctx`) only, never the older `workspace` variable: a host
>   that sets only `workspace` gets 400 `MISSING_WORKSPACE_CONTEXT` (multi-workspace's `workspaceMiddleware` sets both).
>   The entitlement middleware and `requireFeature` still fall back to `workspace` when no `ctx` is set.
> - `POST /subscriptions/change` refuses a plan id with no plan row (404 `PLAN_NOT_FOUND`) unless it is the default tier;
>   only a platform operator creates plans. Before, the switch created the plan at price 0. (Story 1.20.)
>
> ### Added
>
> - `POST /subscriptions/cancel` also answers with the subscription as it now stands (`{ success, subscription }`).
> - Story 1.20, plan credits: two settings, `planCredits` (`"free:100,pro:1000"`: a plan id and whole credits, up to 20
>   entries, default `""`) and `creditPeriod` (`month` | `year`, default `month`). With `planCredits` set, a plan grants
>   its credits once per credit period (whole months or years since the subscription's `created_at`, UTC) through
>   credit-wallet's `walletCharger.grant`, which the assembler hands the brick as the `charger` route and schedule option.
>   The ledger key `plan-credits:<plan_id>:<period>` makes each grant happen once; a duplicate or a key used with another
>   amount counts as already granted. `one_time` plans stay in period 0. Grants happen when a subscription is read or
>   created (`getSubscription`, `subscribe`, `changePlan`), and from the per-minute schedule `runPlanCreditSweep` (at
>   most 50 workspaces a run, never-granted first; only real grants are marked). Only `active` and `trialing`
>   subscriptions are granted; nothing is ever taken back on a downgrade or cancel.
> - Migration 0002 adds two nullable columns to `sub_subscriptions`, `credits_granted_period` (the period last granted;
>   a read for that period makes no grant call) and `credits_retry_after` (the sweep retries a failed grant after an
>   hour), and an index. With `planCredits` empty, the only change to an assembled app is that additive migration: no
>   charger, no schedule, no credit-wallet needed, and nothing reads or writes the new columns. With it set, credit-wallet
>   must be enabled; the assembler refuses the blueprint otherwise.
> - Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with racing-write tests.
>
> ### Fixed
>
> - `POST /subscriptions/change` to the plan the workspace already holds (active, not set to cancel, inside its period)
>   is a no-op, so a retried request changes nothing. Before, each retry renewed the period: a retry on the default free
>   plan cut its ten-year period to thirty days, and the plan credit marker was reset.

> **3.0.0** — permissions (story 3.4: rbac-policy on every mutating route)
>
> ### Breaking
>
> - A caller refused on `POST /subscriptions/change` or `/subscriptions/cancel` now gets 403
>   `{ error: { code: "FORBIDDEN_PERMISSION", message }, permission: "subscription-plans/subscriptions.change" }` (or
>   `.cancel`). Before: `FORBIDDEN`. Clients: match `FORBIDDEN_PERMISSION` (the status is still 403). A signed-in caller
>   without a verified workspace context still gets 403, with the new code.
>
> ### Added
>
> - The two routes check `subscription-plans/subscriptions.change` and `subscription-plans/subscriptions.cancel` (owner or
>   admin by default, as before) with the sdk's `requirePermission`.
>   With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
> - Manifest `permissions`, and `permissionExempt` for `POST /plans` (a platform-operator route, guard `platformOperatorRefusal`).

> **4.0.0** — paid plan changes only after a verified payment (story 3.7)
>
> ### Breaking
>
> - A priced plan's credits (`planCredits`) are no longer granted on read, on a plan change or by the sweep. They are
>   granted only when a verified payment applies the plan, once per paid order (ledger key
>   `plan-credits:<plan>:order:<orderId>`). A plan priced 0 is granted per credit period as before
>   (`plan-credits:<plan>:<period>`). Before, a workspace that reached a priced plan by any path got its credits each
>   period, paid or not. This includes a switch to a cheaper priced plan through `POST /subscriptions/change`: it still
>   works for a paid workspace and keeps the period end, but grants no credits.
> - The 402 `PAYMENT_REQUIRED` message of `POST /subscriptions/change` now points at `POST /subscriptions/checkout`. The
>   status and code are unchanged.
> - A priced plan whose paid period has ended falls back to the default tier on the next read. That covers a renewal that
>   was not paid and a plan set to cancel at period end. The row is rewritten (active, ten years) and the lapse is audited
>   as `subscription.plan_lapsed`. Before, a priced plan kept its features after its period ended.
> - A default tier priced above 0 is refused: the routes do not build when `planCatalog` prices it, and provisioning
>   refuses such a plan and inserts nothing.
>
> ### Added
>
> - `POST /subscriptions/checkout { planId, customerPhone? }` (owner or admin: `subscription-plans/subscriptions.change`)
>   records a pending plan order for the plan's price and creates the provider order. Nothing about the subscription
>   changes. 201 `{ order, order_id, payment_session_id }`; 404 `PLAN_NOT_FOUND`; 400 `PLAN_NOT_PRICED` (a free plan:
>   use `/subscriptions/change`); 409 `CHECKOUT_PENDING` (a checkout for that plan has waited less than 30 minutes); 400
>   `CUSTOMER_DETAILS_REQUIRED` (Cashfree without a phone); 503 `NOT_CONFIGURED` or `NOTIFY_URL_UNAVAILABLE`; 502 for a
>   provider error.
> - `POST /plans/webhook`, the provider's notification (outside the workspace guard; manifest `permissionExempt` kind
>   `webhook`, rate limit `plans-webhook`). It switches the plan only when the signature holds and the order re-fetched
>   from the provider is `PAID` with the stored order id, amount, currency and customer. The order is applied at its
>   stored price, even if the plan was repriced since. One D1 batch claims the order and switches the subscription, so a
>   replayed or concurrent delivery switches it once and grants its credits once. A renewal of the plan held extends
>   from the end of its running period; a month is a calendar month, clamped to the month's last day. Answers:
>   - 401: forged, unsigned or stale;
>   - 409 `PAYMENT_NOT_CONFIRMED`: the provider does not show the order paid yet, so it retries;
>   - 200 `verification_mismatch`: a paid order that differs from its row, or whose plan is gone. It is marked
>     `mismatch` once (terminal), audited as `subscription.plan_payment_mismatch`, and never applied;
>   - 502: provider unreachable (it retries);
>   - 200: otherwise.
> - Settings, all empty by default: `planCatalog` (`"free:0:month,pro:100:month"`: plan id, price in the currency's minor
>   unit, interval; declared plans exist with that price and `POST /plans` answers 409 `PLAN_CONFIGURED` for them),
>   `paymentProvider`, `paymentEnvironment`, `paymentCurrency` and `publicOrigin` (as credit-wallet's). Optional Worker
>   secrets `PX_PAYMENT_KEY_ID`, `PX_PAYMENT_SECRET_KEY`, `PX_PAYMENT_WEBHOOK_SECRET` and `PX_PLANS_WEBHOOK_SECRET` (this
>   brick's Stripe endpoint secret).
> - Optional `auditRecorder` (`audit-logging.auditRecorder`): each paid upgrade (`subscription.plan_upgraded`) and each
>   real credit grant (`subscription.plan_credits_granted`) is audited once; every one is also logged.
> - The sweep retries the credits of an applied paid order whose grant failed (`refills` in its result), each failed
>   order waiting an hour (`refill_retry_after`) so stuck ones cannot block newer ones. A grant whose key another operation
>   holds is a failure (logged `plan_refill_key_reused`), never counted as granted.
> - Migration 0003: `sub_plan_orders`. Its `user_id` is anonymized on a user's erasure (manifest privacy `anonymize`), and
>   the rows are kept.
> - README: free-plan credits plus llm-gateway's caps mean free users can use up the global daily AI cap (per-plan caps:
>   story 3.11).
>
> ### Fixed
>
> - The first read of a workspace provisions the default tier by insert only. Before, a read racing another write could
>   overwrite that write with the default tier.

> **4.1.0** — paid refills are marked paid (story 6.9)
>
> - The credit refill of a verified plan payment (`plan-credits:<plan>:order:<orderId>`) is granted with `{ paid: true }`,
>   so credit-wallet 2.1.0 and later records that the workspace has paid (`walletCharger.hasPaid`). llm-gateway uses that
>   to keep such a workspace out of its shared unpaid share of the daily AI cap. A free plan's period grant is not paid.
> - A verified payment for a plan with no `planCredits` grants nothing and is recorded with the wallet's `markPaid`
>   (`plan-order:<orderId>`, `paidPlanMarkKey`) instead. A mark that fails leaves the order unrefilled, so the sweep or a
>   replayed webhook tries again. A wallet without `markPaid` (older than 2.1.0) records nothing.
> - The structural `PlanCreditCharger.grant` takes the optional trailing `metadata` and `options` arguments. A wallet older
>   than 2.1.0 ignores them, and the grant is unchanged.

> **4.2.0** — routes declared one by one (story 6.11)
>
> ### Added
>
> - Declares its routes one by one in the manifest (`httpRoutes`), with the permission or exemption of each and the body
>   schemas (generated from the route schemas, now exported from the package). On an app with an MCP server,
>   `get_current_subscription`, `change_subscription`, `start_subscription_checkout` and `cancel_subscription` are tools
>   (the same permission checks and the same checkout rate-limit bucket as over HTTP); the operator's `POST /plans`, the
>   payment webhook and the public `GET /plans` are not. No behaviour change over HTTP.

## [0.3.0] - 2026-11-24

Phase 0 (trust fixes) is complete. The exit check is recorded in [docs/phase-0-exit.md](docs/phase-0-exit.md).

- 0.2: Apache-2.0 licence, SECURITY.md and secret and dependency scanners.
- 0.3: Threat model and a security sweep of the code the audit had not read.
- 0.4: Every brick uses the verified workspace, never one supplied by the caller.
- 0.5: Cross-tenant attack suite that attacks real sub-routes, with a known-failures registry.
- 0.6: Every admin and mutating route is authorised.
- 0.7: Workspace-scoped unique keys and a tenant lint that parses WHERE clauses.
- 0.8: No fallback secrets in source; SSRF guards on user-supplied URLs.
- 0.9: No fabricated success; the checkout "complete" bypass is removed.
- 0.11: Unsafe and stub bricks are quarantined and hidden from the default catalog.
- 0.15: Per-project scoped MCP tokens replace the shared bearer.
- 0.16: Every studio-api query is scoped to its organisation and project.
- 0.17: Generated apps' entity tables live outside the Studio database.
- 0.18: `poc_graphs` is workspace-scoped; no shared-key graph writes.
- 0.12: Honest README with an evidence-generated "What works today" section, live-evidence integrity record and check, `release:check`, and this changelog.
- 0.14: Hardened auth sessions: secure cookies, hashed session tokens, stricter JWT checks, CSRF, CORS and WebSocket origin checks.
- 0.1: CI green on GitHub Actions and required on `main` (branch protection, admins included).
- 0.22: CI split into parallel jobs behind one required `cp0` check; about 3.5 minutes instead of about 28.
- 0.19: rbac-policy blocks grant escalation: no granting beyond your own permissions, no self-assignment, members only.
- 0.20: cron-alarms starts only Workflow bindings listed in `CRON_WORKFLOW_TARGETS`.
- 0.21: Rate limiting on login, signup, password reset, wallet, checkout and inbound webhooks; cron catch-up capped at 10 per tick.

Public repository:

- The project is public as `tangebricks/tangebricks`, starting from a single import commit of the private proof-of-concept repository. Earlier commits, tags and pull request numbers refer to that private history.
- Frozen evidence that cites private commits is listed in `scripts/pre-public-commits.json`; `evidence:check` accepts those SHAs only for the files listed.
- Retired `docs:stats` and its frozen 2026-10 stats line in the README; the generated "What works today" section replaces it.
- Retired the central task file and the internal planning notes; `stories:gate` skips the task file when it is absent.

## [0.1.0] - 2026-11-21

- Proof of concept merged to `main` in the private pre-public repository (story 0.1): the hypothesis register, its evidence and `PROOF.md`, the bricks, assembler, runtime, deploy tooling, MCP endpoint and studio, with a green CI gate.

[Unreleased]: https://github.com/tangebricks/tangebricks/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/tangebricks/tangebricks/releases/tag/v0.6.0
[0.6.0-rc.3]: https://github.com/tangebricks/tangebricks/releases/tag/v0.6.0-rc.3
[0.6.0-rc.2]: https://github.com/tangebricks/tangebricks/releases/tag/v0.6.0-rc.2
[0.6.0-rc.1]: https://github.com/tangebricks/tangebricks/releases/tag/v0.6.0-rc.1
[0.5.0]: https://github.com/tangebricks/tangebricks/releases/tag/v0.5.0
[0.4.0]: https://github.com/tangebricks/tangebricks/releases/tag/v0.4.0
[0.3.0]: https://github.com/tangebricks/tangebricks/releases/tag/v0.3.0
