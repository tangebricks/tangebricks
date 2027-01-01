# Upgrading an app

An app made with `npm create @tangebricks` pins every `@tangebricks/*` package to an exact version. The upgrade command
moves those pins to newer releases, keeps the app's own `hono` in step with them, copies the database migrations the new
releases add, merges in the wiring they need, and tells you what it could not do for you.

Run it in the app's folder:

```sh
npx @tangebricks/cli@latest upgrade
```

An app created since the command came in also has `npm run upgrade`, which runs the same thing. Both use the newest
`@tangebricks/cli`, so an older app gets the newest upgrade logic. The app does not install the cli; `npx tangebricks`
without the scope would fetch a different package. Write `@latest`: the cli of 0.6 has no upgrade command and answers
`unknown command "upgrade"`.

An app from 0.6 moves to 0.7 as one set, and some things work differently afterwards: read
[From 0.6 to 0.7](#from-06-to-07) first.

The command works in an app made with `npm create`, and in one ejected with `tangebricks eject` in its default
(registry) mode. A `--vendor` app copies the packages into the folder, so it refuses one: eject the newer release to
another folder and compare.

## What a dry run shows

With no flag the command changes nothing. For each `@tangebricks/*` dependency it asks the registry for the version
the `latest` tag names (never `next`) and prints:

- the version the app pins and the newer one, and the kind of move: patch, minor, MAJOR, 0.x MINOR or a prerelease move;
- the CHANGELOG sections between the two, read from the new release's package;
- for a brick, the migrations the new release adds, with any the migration linter calls destructive (a dropped
  table or column, a narrower type, ...) marked;
- the lines it would merge into your code for a brick whose wiring changed ([below](#new-wiring-in-your-code));
- which moves wait for another one, and why ([below](#moves-that-go-together));
- the change to the app's own `hono`, if it needs one ([below](#the-apps-hono));
- anything that holds a brick back, and changes you have to follow up yourself (below).

Packages already at `latest` are listed as up to date. The command asks the registry through npm (`npm view` and
`npm pack`), so your `.npmrc` registry, token and proxy apply. If npm cannot reach the registry, or a package is not on
it, the command names the package, changes nothing and exits 1.

## Applying

```sh
npx @tangebricks/cli@latest upgrade --apply
# or, in a new app
npm run upgrade -- --apply
```

`--apply` checks first, then writes, and writes only these files:

- `package.json`: the pinned `@tangebricks/*` versions and, when needed, `hono` and its override ([below](#the-apps-hono)).
  Nothing else in it changes;
- `project.json`: each moved brick's version and the versions of the capabilities it provides. When its wiring is merged
  in, also the capabilities it adds and the settings it runs with;
- `migrations/`: each new brick migration, numbered after the highest number in the folder (after your own
  migrations and the tables `npm run add-entity` added), bricks in `project.json` order;
- `src/index.ts`: the new migrations added to the `MIGRATIONS` list with their sha256, as `npm run add-entity` does, and
  the wiring a moved brick needs. `src/privacy.generated.ts` gets the same wiring. In an app made before 0.7.0, `/readyz`
  also gets the lines that look at the columns of your tables, unless you changed that part. Nothing else in them changes.

It never writes in `public/`: your page stays as you made it, and a new page that comes with a release is only in apps made
with that release.

Migrations already in the app are never renumbered: wrangler records them by name, and `/readyz` compares names
without the number. A migration the app already has with the same SQL is skipped. If the app's copy differs, that
brick is held back.

Then it runs `npm install` (and `npm update hono` when only the lockfile holds an older one), applies the migrations to the local D1 database (`wrangler d1 migrations apply <binding>
--local`, as `npm run dev` does) and `npm run typecheck`.

- If a file cannot be written, or `npm install` or the local migrations fail or are stopped with Ctrl+C, every file the
  command wrote is put back as it was (and `package-lock.json` too), and it exits 1. Until then the old files are in
  `.tangebricks-upgrade/`: if the run is killed, the next one says so, and `--apply` puts them back before it goes on. It
  does not overwrite a file you changed in between; it names it instead. After a failed local apply it runs `npm install` again, so `node_modules`
  matches the restored pins; migrations that ran before the failure stay in the local D1 (delete `.wrangler/state` to
  start it afresh).
- If the typecheck fails, which can happen after a major, the files stay written. The command lists the errors and
  the changed files and exits 1. Fix the code, or undo the upgrade with git.

In a git repository, the command refuses to start if any file it would write (or `package-lock.json`) has uncommitted
changes: commit or
stash them first, so `git diff` shows exactly what the upgrade did.

It ends by saying how the migrations reach your Cloudflare databases: `npm run deploy` (staging), then
`npm run deploy -- --env production`. The command itself never touches a remote database.

In an app from `tangebricks eject`, `npm run deploy` is `wrangler deploy`, which applies no migrations. There, apply them
first, then deploy: the new code needs the new tables.

```sh
npx wrangler d1 migrations apply DB --remote
npm run deploy
```

## The app's hono

Your app mounts the bricks' [Hono](https://hono.dev) apps inside its own, so all of them have to use the same copy of
`hono`. With two copies in `node_modules` the type check fails. The upgrade therefore looks at the `hono` each
`@tangebricks/*` package will be built with after it, takes the highest, and:

- raises the app's `hono` in `package.json` if it is older, keeping a `^` or `~` in front of it;
- leaves a version or range that is already new enough. If the range takes the version but `package-lock.json` holds an
  older one, it runs `npm update hono`;
- adds `"overrides": { "hono": "$hono" }` when a package is built with another version (for example a brick that was held
  back), or when your `hono` is a range, which can move past the bricks' exact version later. This tells npm to give
  every package in the app your copy, not only the bricks. It is not added when some other package in
  `package-lock.json` does not take that version; the command then names it.

If your packages are up to date and only `hono` is behind, it is raised on its own.

It never lowers `hono`. It reports these and leaves them for you:

- `hono` on an older major: a new major can break your own routes. Read hono's migration guide, then add
  `--accept-major hono`;
- a `>=` range, because it also takes the next major. Write it as `^` with the version the command names;
- `hono` on a newer major than the bricks are built with;
- a tag, a URL or a range with several parts (`latest`, `^4 || ^5`);
- your own `overrides` entry for `hono`, when the app's `hono` is too old: set both yourself.

In an npm workspace, npm reads `overrides` only from the root `package.json` and keeps the lockfile there, so put the
override there yourself. The command is made for an app in its own folder.

## Majors

A major move, a minor move of a 0.x package (such as `@tangebricks/sdk` from 0.6 to 0.7), and any move from or to a
prerelease can break the app. `--apply` leaves them out and says so, naming the flag. Read the notes the dry run
printed, then accept each one by name:

```sh
npx @tangebricks/cli@latest upgrade --apply --accept-major core-auth
```

The flag can be repeated, and takes the brick's name, the package name or `<brick>@<major>`. The other moves still
apply when one is refused. If nothing else could be applied, the command exits 1.

## Moves that go together

Every brick names the `@tangebricks/sdk` it is built for as a peer, and npm refuses an app in which one of them does not
fit. So a new minor of the platform packages (0.6 to 0.7) moves as one set: the sdk, the other platform packages and
every brick, or none of them. The command works out which moves npm can install together:

- a brick that needs a newer sdk waits until the sdk moves, and the sdk waits while any package in the app, one of your
  own included, needs the older one. The dry run says `waits` with the package and range;
- the dry run ends with the whole command, with an `--accept-major` for each breaking move in the set. Read their notes
  first, then run it: it is a dry run too, and shows everything it would write. Add `--apply` to take them;
- if the set cannot be completed even then, it says so, names what is in the way and what clears each one, and `--apply`
  changes nothing across that minor. Moves that do not depend on it still apply.

## New wiring in your code

`src/index.ts` was generated from the bricks' manifests, and a new release can need a change there: a new option on a
route, a rate limit, a table in the workspace purge. The command generates the file for the versions you have and for the
new ones, and merges the difference into yours, as git merges a branch. The dry run prints the lines as they will be
written. Your own changes stay. If the wiring needs a table of the app itself (the first rate limit needs the limiter's
counters), its migration is added too.

It is careful with your lines. A value you changed on a line the release changes too is kept, and the new option goes in
beside it. Anything less clear holds the brick back, with the lines it needs, and nothing is written: a line you commented
out, put behind a condition, wrapped, moved or repeated; new lines next to one you changed; a place inside a comment or a
block of your own. It compares line by line, so keep `src/index.ts` and `src/privacy.generated.ts` out of a formatter
such as Prettier: in a reformatted file most new wiring has to be done by hand. Write the lines into the file by hand, commit, and run the upgrade again; it sees that they are there.
If your code does the same in another way, with your own value for an option the release adds, or you want
that line off, it cannot see that: take the release by hand, as
below.

## A brick held back

The command never writes `wrangler.jsonc`, `.dev.vars.example`, `mcp-tools.json` or `scripts/`, and it
does not decide who may do what. So it holds a brick back, with the reason, when its new release has:

- new or changed bindings, a secret it needs, changes or no longer reads, required capabilities (`requires`), route
  prefixes, scheduled or queue triggers, isolation, adapters or workflow nodes, or a capability it no longer provides. A
  new secret the brick can do without holds nothing: it is a follow-up. A schedule that is off under the app's
  settings, before and after, holds nothing; one it adds that way is listed as a follow-up;
- wiring that does not merge into your code (above), or a generated source file you deleted that has to change;
- a permission the app has with other default roles, or without it, or an existing route that asks another permission. One
  it adds is a follow-up with its default roles: nobody gets it another way, and no other right changes;
- another answer to which of the app's existing routes need no permission. Routes it adds are listed as a follow-up;
- MCP tools it no longer offers that `mcp-tools.json` still lists: take them out of the file, then run it again;
- a setting the app has stored that the new release no longer accepts, or a new setting with no valid default;
- a migration the linter calls destructive;
- a migration the app has with different SQL.

There is no flag to force it. Take such a release by hand: make the newer release in another folder
(`npm create @tangebricks@latest scratch -- --no-install`, or `tangebricks eject` with your blueprint), compare its
`src/index.ts`, `wrangler.jsonc` and `.dev.vars.example` with yours, copy what changed, raise the pin in `package.json`
and the brick's version in `project.json`, and add the brick's new migrations after your highest number, each with its
entry in `MIGRATIONS`. With only the pin raised the app would miss its new tables and wiring, so the next upgrade stops when
the two files name different versions or a migration is missing. Then
`npm install`, `npm run dev` and `npm run typecheck`.

If other packages wait for that brick, npm cannot install it on its own either. Make the same changes, skip
`npm install`, commit, and run the upgrade: it moves the rest to fit, installs and checks everything.

## Follow-ups

Some changes apply, but leave something for you:

- a brick that adds or changes routes: the upgrade writes them into `openapi.json` and then the types of the
  [typed client](typed-client.md). What you changed there stays, such as your description of an answer. When you and the
  release changed the same part of a route, the route is left as it is and listed;
- a brick that adds or changes MCP tools: `mcp-tools.json` is not regenerated, so the tools list stays as it was until
  you update it (compare with a fresh app as above);
- a permission a brick adds, with the roles that have it by default;
- a new setting that has a default: the app runs with the default;
- new secrets that are optional, such as the ones for signing in with another service: without them nothing changes. To use
  one, put it in `.dev.vars` and run `npx wrangler secret put <NAME>`. The command does not add them to
  `.dev.vars.example`. If your app already has a secret of that name for something else, the brick will read it: rename
  yours first;
- a brick whose own npm dependencies changed, other than `hono`: npm installs them for the brick, but the app's own pins
  of the same packages in `package.json` stay as they are. The command names the packages;
- a brick whose workflow steps run differently, such as a step that may now be retried or that uses the app's database: read
  its notes before you deploy workflows that use them.

## From 0.6 to 0.7

Every 0.7 brick needs the 0.7 sdk, so all your `@tangebricks/*` packages move together. Run the command without a flag, read
the notes, and use the longer command it ends with. The migrations add tables and columns. They change two things in the
rows you have: stored tokens of GitHub and Google are cleared, and when a person has the same link to a sign-in service
twice, one is kept.

What stays: passwords, sessions, members and their roles, plans and what is left of them, credits, and your own tables.
Nobody has to sign in again.

What your users may notice, and what to do. It applies to the bricks your app has.

| What | What to do |
| --- | --- |
| An invite sent to an email address is accepted only once that address is proven (core-auth, multi-workspace) | Tell the person to use "forgotten password" once. Proving an address for the first time removes the passkeys and linked sign-in services from before and ends the other sessions. A code by email proves it too, but then the old password goes as well. If your app sends no emails, make a new invite without an address |
| Members no longer read invoices, or payments that others started (checkout-gateway) | To keep it, give their custom role `checkout-gateway/invoices.read` and `checkout-gateway/sessions.read` |
| Members see only their own entries in the credit history (credit-wallet) | To keep it, give their custom role `credit-wallet/ledger.read` |
| An API key follows its own role in both: a `member` key no longer reads invoices or the whole history | Make an `admin` key for a backend that needs them |
| Keys made by somebody who left the workspace and joined again stop (public-api-keys) | Look for `stopped_reason` in `GET /api/api-keys` and make new ones |
| Custom roles of somebody who left and joined again no longer count (rbac-policy) | Assign them again |
| A switch between a monthly and a yearly paid plan needs a payment (subscription-plans) | On a 402, send the customer to the checkout |
| An open invite stops when the person who made it left and joined again (multi-workspace) | Make a new one |
| A second member who sends the same `Idempotency-Key` for a charge gets 409 `IDEMPOTENCY_KEY_REUSED` (credit-wallet) | Use a key of its own for each charge |
| Somebody whose role is too low gets another 403. It was `{ "error": "Forbidden" }`. Now `error` is an object with a `code`: `FORBIDDEN_ROLE`, or `FORBIDDEN_PERMISSION` in credit-wallet (also binary-assets, cron-alarms, data-privacy-gdpr, feature-flags, identity-federation, integration-connections, llm-gateway, omnichannel-outbound, webhook-gateway) | If your pages compare or show `error`, read `error.code` and `error.message` |
| The raw texts `metadata_json`, `billing_details_json` and an invoice's `line_items_json` are gone from the answers (checkout-gateway) | Read `metadata`, `billing_details` and `line_items` |
| An `owner` invite in the list has `token: null` for an admin (multi-workspace) | Leave out the link when there is no token |
| The workflow steps Create Entity Record and Send In-App Notification now write (dynamic-entities, in-app-notifications). In a deployed app they failed until now | Look at the workflows that have them before you deploy: their runs start to store records and to notify members. If your app runs workflows itself, wire `createEntityRecordExecutor({ entities })` |
| A workflow step that names a connection uses that one, or fails with `INTEGRATION_CONNECTION_MISSING`. It no longer takes another account of the same app | Look at the app steps with a `connectionRef`. Save a connection under exactly that name in `px_connections`, or clear the setting |
| An If step with `exists` answers no for a field that is not there. It answered yes | Look at the workflows that have one |
| A schedule with an hour, day, month or weekday runs only then, in UTC (cron-alarms). Until now only the minute counted | Look at such schedules. One that was meant to run every hour needs `0 * * * *` |
| A webhook's event id comes from its body, and no longer from a header such as `X-Request-Id` (webhook-gateway). A body is at most 256 KB, and `runId` is `null` when no workflow started | If a sender has its id only in a header, set the subscription's `eventIdPath` to a field that is different for each event |
| A webhook subscription finds its secret only in a connection of its own workspace, or in a shared one (webhook-gateway) | Look at the subscriptions with a `connection_ref`: the row in `px_connections` needs that `workspace_id`, or `default`. In an app that Studio deployed, its `project_id` must be the app's `PX_PROJECT_ID` |
| An app that Studio deploys calls addresses on its own domain as a visitor does, through your firewall, Access and Worker routes | Look at it only if the app is on your own domain and calls another address there. In an app from `npm create`, `wrangler.jsonc` stays as it is: add `global_fetch_strictly_public` to `compatibility_flags` if a schedule or webhook has to call the app's own address |

If you wrote your own sign-in page, it has to handle `TWO_FACTOR_REQUIRED` before your users turn on two-factor sign-in. If
your app calls GitHub's or Google's API for its users, set `providerTokens`. Both are in core-auth's notes, which the
command prints.

If people sign in with GitHub or Google, run the `UPDATE` under
[Calling a provider's API](../bricks/core-auth/README.md#calling-a-providers-api) in core-auth's README once after the deploy: a sign-in between
the migration and the deploy can still store a token. If your app keeps its members behind SQL views, check `joined_at`
first, as the notes of public-api-keys and rbac-policy say.

These you do by hand, when you want them: the new MCP tools in `mcp-tools.json`, the new optional secrets, and
[staging and production](#an-app-created-before-staging-and-production).

### Timed jobs in an app that Studio deployed

This is about apps that Studio or an agent deployed, not about apps made with `npm create`. Up to 0.6 the timed jobs of such an app
never ran. From 0.7 on they do, once somebody confirmed the list that the next deploy shows. Before you say yes, look at
what each does in an app that has been used for a while:

| Job | On its first runs |
| --- | --- |
| Plan credits (subscription-plans) | Free plans that have credits get those of the current period, once. Paid orders whose credits never arrived get them, however old |
| Dunning emails (subscription-plans) | Whoever manages billing gets at most one email for each unpaid plan, the one that is due now. Plans whose extra days are over end, without an email when that was more than three days ago |
| Subscription starts (subscription-plans, beta) | Asks the payment provider about checkouts without a result. A completed one turns on the plan when its payment was received. Nobody is charged |
| Schedules (cron-alarms) | Each waits for its next time. What was missed before the first run is not made up for, whatever the catch-up setting |
| Clean-up of runs | Deletes runs that ended more than 14 days ago, or the days in `PX_RUN_RETENTION_DAYS` |

To leave one off, turn it off in the brick's settings before you deploy (`dunningEmails`, `planCredits`), or pause the schedule. The
confirmation is for all jobs in the list. A brick or setting that brings another timed job later is asked about when it comes.

The same holds for an app you eject: with the 0.7 packages its jobs run from its first `wrangler deploy`, and nobody asks.

## An app created before staging and production

If `wrangler.jsonc` has no `env` blocks, the app was made before staging and production came in. The command says
so and still upgrades the bricks; it does not add the env blocks. Add them by hand:
[How changes go live](how-changes-go-live.md#an-app-created-before-staging).

## What it does not do

- Upgrade an app built in Studio: Studio has its own upgrade review.
- Apply migrations to a remote database: `npm run deploy` does that.
- Change anything with no `--apply`.
