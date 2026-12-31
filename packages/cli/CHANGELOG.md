# Changelog

`@tangebricks/cli` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 14.15 — field changes, `/readyz` and the hand-over

- `tangebricks upgrade` gives an app made before the new readiness check, which judges your own tables by their columns
  (`withEntityReadiness` of the assembler). A `/readyz` you changed is left alone.
- `adopt-database` no longer refuses a database on which Studio ran a field change, when the table has every column it needs.
- It no longer refuses after a whole table was removed in Studio, when the migrations that ran explain the table that is still
  there, or that it is gone. The table is left as it is and named. In an app created from this release on, the check in
  `npm run deploy` follows the same rules for your own tables.

## An app of 0.6.0 moves to this release

- `tangebricks upgrade` no longer holds a brick back for a new secret that is optional (`src/app-upgrade-plan.ts`). It is a
  follow-up with the names and how to set one. core-auth 3.0.0 adds seven of them, which kept every app with sign-in from
  moving. A secret the release needs, changes or no longer reads still holds it back.
- It no longer holds a brick back when a workflow step only became safe to retry (`idempotent`), or uses the app's database or
  a binding the brick already asks for. That is a follow-up. dynamic-entities 1.2.0 and in-app-notifications 3.2.0 change
  their steps this way. Any other change of a step still holds the brick back.
- In an app whose `npm run deploy` is `wrangler deploy`, as `eject` writes it, the command ends with the migrations command to
  run first. It said that the deploy applies them.
- `test/app-upgrade-from-0.6.0.node.test.ts` upgrades an app made with the published 0.6.0.

## Story 15.12 — ready-made account screens

- `tangebricks account` adds sign-in and account pages to an app that has core-auth (`src/add-account.ts`, the pages are in
  `screens/`). They become files of the app; a file that is there is kept, and when the app cannot have them nothing is written.
- `npm run account` (`src/account-screens.ts`) builds them with the app's own TypeScript. wrangler runs it before `dev` and
  `deploy`; `--check` is part of `npm run typecheck`.
- `eject` and `upgrade` write what they wrote before: an app gets the screens only from this command.
- An app with multi-workspace also gets screens for workspaces, their people and invites; with public-api-keys for API keys;
  with subscription-plans for its plan. Run again, the command adds the groups of bricks added since. `screens/groups.json`
  can name a group another one needs (`with`) and settings of the brick to write into its files (`fill`).
- After a sign-in that leads back to a screen of the same page, the page is not loaded again, so an invite waits in memory.

## Story 15.11 — a typed client for the app's API

- Eject writes `client/api.ts`, `client/api.types.ts` and `npm run client` (`src/api-client.ts`), and puts its `--check` in
  front of `tsc` in `npm run typecheck`. `add-entity` writes the types again.
- `tangebricks client` adds them to an app made before, and describes its tables in `openapi.json` as the SDK does now.
- `tangebricks upgrade` merges the operations a release changes into `openapi.json` (`src/app-openapi.ts`), then writes
  the client's types. What the user changed stays; an operation both changed in the same part is kept and listed.

## Story 14.11 — a schedule that stays off holds nothing back

- `tangebricks upgrade` no longer holds a brick back because its new release adds a schedule that is off under the app's
  recorded settings (`src/app-triggers.ts`). The schedule is listed as a follow-up, with the setting that turns it on. A
  schedule that runs, or whose setting is not known, still holds the brick back, as do queue triggers.

## Story 14.18 — an upgrade across a platform minor

- The moves are one set npm can install (`src/app-peers.ts`): each package's peers, and its `@tangebricks` dependencies,
  are checked against the versions the app will have. A move that does not fit `waits`, with the reason. Other packages
  in the lockfile that name a `@tangebricks` package as a peer count too.
- A brick whose manifest changes `worker`, `provides`, `privacy`, `globalTables`, `workspaceData` or `rateLimits`, or adds
  migrations or permissions, has its wiring worked out (`src/app-wiring.ts`, `src/generated-merge.ts`). The app is assembled with the old and the new
  manifests, and the difference is merged three ways into `src/index.ts` and `src/privacy.generated.ts`. It is held back
  when the merge meets the user's own change or is in any doubt about it, or when the difference reaches any other
  generated file. A table of the app itself that the wiring needs is added as a migration. Changed rate limits that do not
  merge now hold the brick back; before, it moved without them.
- A permission a release adds is a follow-up with its default roles. One it changes or removes holds the brick back, and so
  does an existing route that asks another permission.
- An app whose `package.json` and `project.json` name different versions of a brick, or that lacks a migration of one, is
  told so and not upgraded.
- A write that fails, a step that throws and Ctrl+C put every file back (`src/app-upgrade-files.ts`). A killed run is found
  by the next one.
- `src/index.ts` and `project.json` keep Windows line ends, in `add-entity` too.
- Still held back: an existing route whose permission exemption changes, and MCP tools a release takes back while
  `mcp-tools.json` lists them. Routes a release adds without a permission are a follow-up.
- The dry run ends with the command that shows, and with `--apply` takes, the set, with every `--accept-major` it needs, or with what is in the way.
- `Next: npm test` is only said to an app that has the script.

## Story 14.16 — the upgrade keeps the app's hono in step

- `tangebricks upgrade` (`src/app-hono.ts`) raises an older `hono` in the app's `package.json` to the version the
  `@tangebricks` packages will be built with, keeping `^` or `~`. When a package stays on another version of the same
  major it adds `"overrides": { "hono": "$hono" }`, and it runs `npm update hono` when the app's range already takes the
  version but its lockfile holds an older one. Each change is in the preview; the rest of `package.json` keeps its text.
- An older major is raised only with `--accept-major hono`. A newer version, a tag, a `>=` or complex range (which can take
  the next major), and the user's own `hono` override stay as they are. The override is not added when another package in
  the lockfile does not take the app's hono; the preview then names it.
- The follow-up about a brick's changed npm dependencies names them.
- A brick the app only installs because another package names it as a peer (credit-wallet in `b2b-workspace-app`) is
  raised like a library. It was always held back with "project.json has no brick credit-wallet".

## Story 4.31 — an upgrade command for created apps

- New `tangebricks upgrade` (`src/app-upgrade.ts`, `src/app-upgrade-plan.ts`), run in an app's folder as
  `npx @tangebricks/cli@latest upgrade`. A dry run by default: each `@tangebricks/*` dependency with its pinned version,
  the registry's `latest`, the kind of move, the CHANGELOG sections in between, the migrations a brick adds (destructive
  ones flagged) and what holds a brick back. `--apply` writes the pins, `project.json`'s versions, the new migrations
  (after the app's highest number) and their `MIGRATIONS` entries, then runs `npm install`, the local migrations and
  `npm run typecheck`; a failed install or local apply puts every file back. Majors, 0.x minors and prerelease moves
  need `--accept-major <brick>`; a brick whose manifest changes wiring, or that adds a destructive migration, is held
  back. It never writes `wrangler.jsonc`, `.dev.vars*`, `openapi.json`, `mcp-tools.json` or `scripts/`.
- The registry is asked through npm (`npm view`, `npm pack`; `src/npm-registry.ts`). The tarball reader moved here from
  the repository's registry checks (`src/tarball.ts`), and add-entity's migration numbering and `MIGRATIONS` writer are
  exported for the upgrade to share.
- The registry-mode README's Upgrades paragraph names the command.

## Story 4.30 — staging and production for created apps

- New `withEnvironments`, `withStagedDeploy` and `stagedDeployWorkflow` (`src/app-environments.ts`), used by
  `npm create`'s template build: the env blocks of a created app's `wrangler.jsonc` (a key the module does not know
  fails the build), the AGENTS.md lines for a staged deploy, and the workflow that deploys staging on push and
  production by hand. Plain `tangebricks eject` output does not change.

## Story 4.28 — request IDs

- The ejected app's example test checks that `/readyz` answers with an `x-request-id`.
- The generated AGENTS.md says, under "When something fails", that every response carries `x-request-id` to look up in
  Workers Logs, and that secrets, tokens, codes, emails and bodies are never logged.

## Story 4.18 — add a table with one command

- A registry-mode eject of an app with entity routes writes `scripts/add-entity.mjs` (its code, `src/add-entity.ts` as
  JavaScript, in `scripts/add-entity.lib.mjs`) and `npm run add-entity <name> [field:type ...]`. It checks everything
  first, then writes the table's declaration, migration (registered in `MIGRATIONS` with its sha256), OpenAPI
  description and privacy rule; a refusal changes no file. A `--vendor` eject has no such command (its SDK is source).
- The package now depends on `@tangebricks/sdk` (the entity rules the command uses).

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
- `projectx --help` (also `-h` and `help`) prints the usage and exits 0. The installed `bin` runs through a
  `node_modules/.bin` link.
