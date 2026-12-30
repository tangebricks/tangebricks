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
without the scope would fetch a different package.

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
  the wiring a moved brick needs. `src/privacy.generated.ts` gets the same wiring. Nothing else in them changes.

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

- new or changed bindings or secrets, required capabilities (`requires`), route prefixes, scheduled or queue triggers,
  isolation, adapters or workflow nodes, or a capability it no longer provides. A schedule that is off under the app's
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
- a brick whose own npm dependencies changed, other than `hono`: npm installs them for the brick, but the app's own pins
  of the same packages in `package.json` stay as they are. The command names the packages.

## An app created before staging and production

If `wrangler.jsonc` has no `env` blocks, the app was made before staging and production came in. The command says
so and still upgrades the bricks; it does not add the env blocks. Add them by hand:
[How changes go live](how-changes-go-live.md#an-app-created-before-staging).

## What it does not do

- Upgrade an app built in Studio: Studio has its own upgrade review.
- Apply migrations to a remote database: `npm run deploy` does that.
- Change anything with no `--apply`.
