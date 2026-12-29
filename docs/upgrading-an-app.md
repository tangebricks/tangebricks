# Upgrading an app

An app made with `npm create @tangebricks` pins every `@tangebricks/*` package to an exact version. The upgrade command
moves those pins to newer releases, keeps the app's own `hono` in step with them, copies the database migrations the new
releases add, and tells you what it could not do for you.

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
- `project.json`: each moved brick's version and the versions of the capabilities it provides;
- `migrations/`: each new brick migration, numbered after the highest number in the folder (after your own
  migrations and the tables `npm run add-entity` added), bricks in `project.json` order;
- `src/index.ts`: the new migrations added to the `MIGRATIONS` list with their sha256, as `npm run add-entity` does.
  Nothing else in the file changes.

Migrations already in the app are never renumbered: wrangler records them by name, and `/readyz` compares names
without the number. A migration the app already has with the same SQL is skipped. If the app's copy differs, that
brick is held back.

Then it runs `npm install` (and `npm update hono` when only the lockfile holds an older one), applies the migrations to the local D1 database (`wrangler d1 migrations apply <binding>
--local`, as `npm run dev` does) and `npm run typecheck`.

- If `npm install` or the local migrations fail, every file the command wrote is put back as it was (and
  `package-lock.json` too), and it exits 1. After a failed local apply it runs `npm install` again, so `node_modules`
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

## A brick held back

The command never rewrites the code the app was generated with: the routes and wiring in `src/index.ts`,
`wrangler.jsonc`, `.dev.vars.example`, `openapi.json`, `mcp-tools.json` and `scripts/`. So it holds a brick back,
with the reason, when its new release needs something there:

- new or changed bindings or secrets, required capabilities (`requires`, `provides`), route prefixes, scheduled or
  queue triggers, global tables, the routes it mounts (`worker`), its permissions, its adapters or workflow nodes, or
  its privacy and workspace-data rules;
- a setting the app has stored that the new release no longer accepts, or a new setting with no valid default;
- a migration the linter calls destructive;
- a migration the app has with different SQL.

There is no flag to force it. Take such a release by hand: make the newer release in another folder
(`npm create @tangebricks@latest scratch -- --no-install`, or `tangebricks eject` with your blueprint), compare its
`src/index.ts`, `wrangler.jsonc` and `.dev.vars.example` with yours, copy what changed, raise the pin in `package.json`
and add the brick's new migrations after your highest number. Then `npm install`, `npm run dev` and `npm run typecheck`.

## Follow-ups

Some changes apply, but leave something for you:

- a brick that adds or changes rate limits, routes or MCP tools: `openapi.json` and `mcp-tools.json` are not
  regenerated, so the API description and the tools list stay as they were until you update them (compare with a
  fresh app as above);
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
