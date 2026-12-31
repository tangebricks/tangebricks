# Contributing

Thanks for your interest in Tangebricks. This page is for working on Tangebricks itself. To build an app with it, you
need no checkout: see the [quick start](docs/quick-start.md).

## Start here

- **Questions and ideas** go to [GitHub Discussions](https://github.com/tangebricks/tangebricks/discussions): how
  something works, whether a change would be welcome, an idea for a new brick. Open an issue for a bug or a concrete
  feature request; the issue form offers both.
- **A first change**: the issues labelled
  [`good first issue`](https://github.com/tangebricks/tangebricks/labels/good%20first%20issue) are small, checked gaps,
  each with the files to look at and what "done" means. Say in the issue that you are taking it.
- **Vulnerabilities** never go in a public issue, pull request or discussion: see [Security issues](#security-issues).
- **Conduct**: everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). Report problems to
  [conduct@tangebricks.com](mailto:conduct@tangebricks.com).

### Set up

You need Node.js 24 or later (`engines` in `package.json`) and pnpm 10.18.0 (`packageManager`). Then, from a clone:

```sh
pnpm install --frozen-lockfile
pnpm test            # the complete test suite
pnpm typecheck       # every package and client
pnpm check:changed   # local gate before a pull request: typecheck plus the tests your change affects
```

Two TypeScript versions are installed. `pnpm typecheck` uses TypeScript 7 (the command `tsc7`, from
`tools/typescript-7`). `tsc` and `import ts from "typescript"` are 5.9: TypeScript 7 no longer has the compiler API that
the command line and some gates import, and the published packages are built with 5.9.

`pnpm install` also installs the git hooks (see [Git hooks](#git-hooks)). `pnpm check:changed` is what you run before
a pull request.

### Where things live

- `bricks/<id>/`: the bricks, one package each (manifest, routes, D1 migrations, tests). Writing or changing one:
  [brick authoring](docs/brick-authoring.md).
- `packages/`: the platform. `sdk` (what bricks import), `assembler` (manifest schema, assembling an app from bricks),
  `harness` (the conformance kit), `mcp-server`, `deploy`, `runtime`, `create` (`npm create @tangebricks`) and others.
- `apps/`: Studio (`studio-api`, `studio-web`).
- `scripts/`: the gates and generators behind the `pnpm` scripts in `package.json`, with their tests in `scripts/test/`.
- `docs/`: the guides. `docs/bricks/` is generated; do not edit it by hand.
- `evidence/`: measured results that scripts write. Never edit a file there by hand (see
  [Tests and the working tree](#tests-and-the-working-tree)).

The full layout is under [Repository layout](#repository-layout).

## Working on this repository

[Set up](#set-up) has the everyday commands. This section covers running Studio, the evidence, the live scripts and the
layout.

### Running Studio locally

```sh
pnpm --filter @tangebricks/studio-api dev   # the Studio API on http://localhost:8787 (wrangler dev)
pnpm --filter @tangebricks/studio-web dev   # in a second terminal: Studio on http://localhost:5173
```

The first run creates `apps/studio-api/.dev.vars` (git-ignored) from `.dev.vars.example`, with a random value for each
of Studio's own secrets, and names them in the terminal. Later runs leave the file alone. The optional provider settings
(GitHub sign-in, web push, platform operators) stay commented out until you fill them in. Sign up in Studio with any
email and a password of 8 or more characters. If wrangler says the compatibility date is newer than it supports, an
older wrangler is installed globally: update it (`npm i -g wrangler@latest`) or remove it so `npx` fetches a current one.

### Evidence and proof commands

The README's "What works today" section, `PROOF.md` and the brick reference pages are generated from `evidence/`. These
commands measure, generate and check them:

```sh
pnpm poc:verify            # measure every hypothesis and write evidence/verdicts.json
pnpm poc:verdict           # print the register's decision
pnpm proof:check           # re-measure offline, check PROOF.md, live-evidence integrity and the README section
pnpm readme:generate       # rewrite the "What works today" section from evidence
pnpm readme:check          # fail if that section differs from the evidence
pnpm docs:bricks           # rewrite the brick reference pages (docs/bricks) from manifests and evidence
pnpm docs:bricks:check     # fail if a brick reference page differs from what they generate
pnpm evidence:check        # check evidence provenance stamps
pnpm evidence:record-live  # record a genuine live re-run in evidence/deployed/integrity.json
pnpm evidence:refresh      # regenerate local evidence, PROOF.md and the README section on a clean tree, then check
pnpm release:check         # fail if live evidence older than the release's day is not labelled stale
```

How the checks fit together:

- **Thresholds.** No pass or kill threshold in `proof/hypotheses.json` has changed since it was committed. For H0–H3 the
  thresholds and the code arrived in the same commit, so they were not set in advance. H4 was retired
  ([docs/retired-hypotheses.md](docs/retired-hypotheses.md)).
- **Offline re-measurement.** `pnpm proof:check` re-runs the offline hypotheses into a temporary directory and compares
  them with `evidence/verdicts.json`, checks the hash of the inputs, compares `PROOF.md` with what `pnpm proof:generate`
  would write, and checks the README's generated section.
- **Live results are recorded, not re-run.** H10, H11, H12, the hosted half of H5 and the deployed half of H9 rest on
  recorded live runs in `evidence/deployed/`. The verifier only re-reads those files.
- **Live evidence integrity.** `evidence/deployed/integrity.json` holds the sha256 and run timestamp of every live result
  file. `pnpm proof:check` fails when a result file changes while its run timestamp does not (an edit without a re-run),
  or when a result file has no entry. After a genuine live re-run, record it with `pnpm evidence:record-live`, then run
  `pnpm readme:generate`. One past hand edit is recorded rather than hidden: two H12 result files were edited on
  2026-10-28 without a re-run. `integrity.json` keeps both pinned as "hand-edited, unverified" (they now sit in
  `evidence/deployed/attempts/`), and the README's live-evidence table would carry that label if either became H12's
  current result again. H12's current result is the re-run of 2026-12-03.
- **Releases.** `pnpm release:check --ref <commit>` fails when live evidence started before the day of the newest release
  in that commit's CHANGELOG.md and the README does not label it stale. See [Cutting a release](#cutting-a-release).
- **Refreshing evidence.** `pnpm evidence:refresh` never touches `evidence/deployed/`. On pull requests from this
  repository, CI runs it for you and commits the result
  ([evidence provenance](docs/evidence-provenance.md#refreshed-by-ci-on-pull-requests)). When only generated files
  conflict with `main`, `pnpm merge:main` merges it and settles them.

### Live deploy and teardown

The live scripts (`pnpm poc:deploy`, `pnpm poc:graphs`, `pnpm poc:h5-hosted`, `pnpm poc:deploy:mcp`) need a Cloudflare
API token for your own account in an env file outside the repository. To remove what they created:

```sh
# Dry run: lists the resources in the deployment ledger
node "--env-file=path/to/.env" scripts/poc-teardown.ts --state-dir path/to/poc-state

# Remove every resource listed in the ledger
node "--env-file=path/to/.env" scripts/poc-teardown.ts --state-dir path/to/poc-state --yes
```

### Repository layout

```text
tangebricks/
├── bricks/          # the bricks: one folder per brick (manifest, src, migrations, tests); e.g. bricks/credit-wallet
├── packages/
│   ├── assembler/   # blueprint -> Worker project (deterministic, offline)
│   ├── blueprint/   # blueprint operations, revisions, revert
│   ├── runtime/     # graph interpreter (no code generation)
│   ├── sdk/         # tenant context, route contracts, graph validator
│   ├── mcp-server/  # MCP endpoint (Streamable HTTP) over the blueprint
│   ├── deploy/      # Cloudflare REST provisioner, bundler, Workflow runner
│   ├── create/      # npm create @tangebricks
│   ├── cli/         # the tangebricks command line tool (eject and more)
│   ├── integrations/# OpenAPI importer and integration packs
│   ├── telemetry/   # events and redaction
│   ├── core-nodes/  # first-party workflow nodes: triggers, logic, transforms, batch, HTTP
│   ├── gateway-adapters/ # provider adapters: payments (Stripe, Cashfree), email and WhatsApp delivery
│   └── harness/     # hypothesis register, verdict rules, evidence recorder
├── apps/
│   ├── studio-api/  # studio backend
│   └── studio-web/  # studio frontend (React Flow)
├── scripts/         # verification, evidence, deploy and check scripts
├── evidence/        # measured evidence; evidence/deployed holds recorded live runs
├── proof/           # what the evidence is judged by: hypotheses.json (the register), test lists, API spec corpus
└── PROOF.md         # generated from evidence/verdicts.json
```

The credit wallet keeps a **single-entry** ledger: one `credit_ledger` row per change, with the balance after it.

## Before you open a pull request

1. Install dependencies: `pnpm install --frozen-lockfile` (Node 24, pnpm 10.18.0).
2. Run the local gate: `pnpm check:changed`. It typechecks the workspace and runs the tests affected by your change. It must exit 0.
3. Sign off every commit (`git commit -s`; see [Sign your commits (DCO)](#sign-your-commits-dco)).
4. Read your own diff against [REVIEW.md](REVIEW.md), the rules every review checks, most important first.
5. If you changed a brick, raise its version and add its notes as the [versioning policy](docs/versioning.md) says. For
   a package under `packages/`, add notes only: the release sets its version.
6. Open the pull request against `main` and fill in the template. CI and the `Security` workflow run on every pull
   request into `main`.

## Tests and the working tree

A test run leaves tracked files alone. Tests that seed files into the repository or run a whole-repo gate (knip,
dependency-cruiser, oxlint and the like) are listed in `vitest.node-serial.config.ts`: they run one at a time, after
every other test, so they never collide with each other or with a test that reads the same tree. Add a new test of
that kind to the list, and remove anything it writes in a `finally`.

### Browser tests

`pnpm exec playwright test apps/studio-web/e2e` runs them, one worker at a time; `--workers=2` is faster if your machine has
the memory. Start a spec file with `const test = studioTest();` from `e2e/studio-test.ts`. Playwright then gives the file a
worker process with a Studio of its own: its own ports, and the seeded data of `e2e/studio-server.ts` and nothing else. A
file can't rely on what another one made. Relative URLs go to that Studio; for a full address use `WEB` or `API` from
`e2e/addresses.ts`, never a fixed port.

### Evidence generators

The evidence generators that also run as gates (`pnpm mcp:budget` in `ci:gates`, `pnpm catalog:tiers` in `ci:tiers`)
only check by default. Pass `--write` to update their file under `evidence/`; `pnpm evidence:refresh` writes them all.
`pnpm catalog:tiers` also fails when `evidence/brick-tiers.json` does not match the tiers it derives, unless the evidence
is stale (`pnpm evidence:stale`), in which case the evidence-refresh workflow regenerates the evidence and the catalog
on the pull request. In CI, `pnpm evidence:check` refuses committed evidence stamped from a dirty tree
(`gitDirty: true`); such a file also makes the evidence stale, so the refresh replaces it.

## Coverage of the money and auth code

`pnpm coverage:money` runs the tests of the money and auth bricks (credit-wallet, metered-usage,
checkout-gateway, subscription-plans, core-auth, llm-gateway) and `packages/gateway-adapters` with V8
coverage, prints a per-file table and writes `coverage/coverage-summary.json`. It fails when any brick falls
below its thresholds in `vitest.coverage.config.ts`. CI runs it in the `coverage` job, where the thresholds
are never rewritten.

Locally, `autoUpdate` raises a brick's thresholds (to whole percents) when your change adds coverage, by
editing `vitest.coverage.config.ts`. Commit that change with your pull request, so the floor moves up with
the code. Do not lower a threshold to make a run pass; add the missing tests. `pnpm coverage:proof` shows
that a run below a threshold fails.

## Formatting

The code is formatted with [Prettier](https://prettier.io/) (pinned in `package.json`, settings in
`.prettierrc.json`). Format the whole repository with:

```sh
pnpm format          # rewrites files in place
pnpm format:check    # changes nothing; fails if any file is not formatted (CI runs this)
```

`.prettierignore` lists what Prettier never touches: generated and recorded files (`evidence/`,
`catalog.json`, fixtures and so on), JSON (scripts write it and check it byte for byte), Markdown, and
the five H12 "no glue code" files whose sha256 the recorded live H12 run pinned. Do not format those by hand
either.

The repository was formatted in one mechanical commit, listed in `.git-blame-ignore-revs`. To keep
`git blame` pointing at the commits that really changed each line, run once in your clone:

```sh
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

## Import boundaries

`pnpm lint:deps` ([dependency-cruiser](https://github.com/sverweij/dependency-cruiser), settings in
`.dependency-cruiser.cjs`) checks what bricks, packages and apps may import. CI runs it in the `gates` job.

- A brick (`bricks/<id>/src`, `test`, `client`) imports its own files by relative path, and anything else only
  as a package: `@tangebricks/sdk`, node built-ins, `cloudflare:*`, and packages its own `package.json` declares,
  through their entry point and `exports` (`@tangebricks/credit-wallet`, not `@tangebricks/credit-wallet/src/wallet.ts`).
- No brick imports a file in another brick's folder (`../../credit-wallet/src/...`), and no package does either.
- `packages/*` never import `apps/*`.

To use another package from a brick, declare it in that brick's `package.json`: `dependencies` when `src`
imports it at runtime, `devDependencies` when only tests or client code that is not shipped do. A client entry the
brick exports and ships (for example integration-connections' `"./client"`) declares `react` as a
`peerDependency`, plus a `devDependency` for its tests; only client code that is not exported or shipped may keep
`react` dev-only. Use `workspace:*` for `@tangebricks/*`
packages and the exact version the root `package.json` pins for anything else (for example
`"vitest": "5.1.2"`), then run `pnpm install`. If the other brick does not export what you need, export it
from its entry point rather than importing the file.

`docs/import-boundaries.md` explains the rules and lists every existing exception. Do not add an exception
to get a change through; an exception names one file and the exact files it may import, with a reason.

## Unused code

`pnpm lint:unused` ([knip](https://knip.dev), settings in `knip.ts`) fails on unused files, exports, exported types,
duplicate exports and dependencies, and on dependencies a file imports without declaring them. CI runs it in the
`gates` job; it takes about 10 seconds.

When it names something:

- Delete it if nothing uses it: the file, the dependency (`pnpm remove`), or the `export` keyword when only its own
  file uses the symbol.
- If code reaches a file by path rather than by import (a spawned script, an esbuild entry, a generated import
  string), add the file to that workspace's `entry` in `knip.ts`, with a comment saying who loads it.
- Exports a brick manifest names (route factories, executors, capability exports, guards, handlers) are safe without
  any of this: they must be exported by the brick's package entry, and knip never reports an entry's exports.
- Only if it must stay anyway, add an entry to `scripts/lint-unused-allowlist.ts`: the file, the kind of finding and
  the exact names, with a reason that says why it stays (public API kept on purpose, used by name at run time, a proof
  input left as recorded). No globs and no whole-file entries. An entry that no longer matches a finding fails the
  gate, so delete it once the code is cleaned up.

## Sign your commits (DCO)

This project uses the [Developer Certificate of Origin 1.1](https://developercertificate.org/).
Every commit must carry a `Signed-off-by` line, which certifies that you wrote the change
or otherwise have the right to submit it under this project's licence. Add it with:

```sh
git commit -s
```

The `DCO` workflow checks this on every pull request into `main`. It fails when any commit in the
pull request (merge commits and `[bot]` authors excepted) lacks a `Signed-off-by: <Name> <email>`
line matching that commit's author name and email. Commits already on `main` are not checked.

The sign-off must name the commit's **author**. The commands below sign as the committer (your
`user.name` / `user.email`), so they fix only commits you authored. If a commit's author and
committer differ, the author must sign it off, or the commit must be re-authored
(`git commit --amend --reset-author -s --no-edit`). To fix your own commits and force-push:

```sh
git commit --amend -s --no-edit      # only the last commit
git rebase --signoff origin/main     # every commit on the branch
git push --force-with-lease
```

You can run the same check locally: `node scripts/check-dco.ts origin/main HEAD`.

Maintainers: add the `dco` check (shown as "DCO / dco") to the required status checks in the
`main` branch protection rule, so an unsigned pull request cannot be merged.

## Git hooks

`pnpm install` installs local git hooks with [lefthook](https://github.com/evilmartians/lefthook)
(`lefthook.yml`), through the `prepare` script (`scripts/install-hooks.mjs`). The script does nothing
when `CI` is set to a true value (anything but empty, `0` or `false`) or outside a git work tree, and never fails the install. To install the hooks again
by hand, run `pnpm exec lefthook install`.

- **pre-commit** runs, in this order:
  - `prettier --write` on the staged files, with `.prettierrc.json` and `.prettierignore`. The
    formatted files are re-staged.
  - `oxlint --fix` on the staged `.ts`, `.tsx`, `.js` and `.mjs` files, with the rules and ignore
    patterns in `.oxlintrc.json`. Its autofixes are re-staged; anything it cannot fix stops the commit.
  - `gitleaks` on the staged changes, with `.gitleaks.toml`. It uses `GITLEAKS_BIN` if set, otherwise
    `gitleaks` on your `PATH`. If gitleaks is not installed, the hook prints a warning and passes.
    The `Security` workflow's gitleaks job scans every pull request either way.
- **commit-msg** refuses a message without a `Signed-off-by` trailer naming the commit's author
  (`scripts/check-commit-msg.ts`, using the same rules as the `DCO` workflow). Fix it with `git commit -s`.
  Merge commits and `fixup!` / `squash!` / `amend!` commits are skipped locally, but the `DCO` check
  on the pull request still requires a sign-off on any `fixup!` / `squash!` / `amend!` commit you push
  without squashing it first.

Do not bypass the hooks with `--no-verify` (or `LEFTHOOK=0`). CI runs the same checks on every pull
request and is the real gate, so a skipped hook only moves the failure to CI.

## Cutting a release

Releases are `v0.x.y` tags (or `v0.x.y-rc.N` release candidates), cut by the owner from a clean, up-to-date `main` in
two steps. Neither step pushes or publishes anything. Pushing the tag publishes the packages to npm, after the owner's
approval: see [RELEASING.md](RELEASING.md).

1. **Prepare.** `pnpm release:prepare -- 0.4.0` (or `--bump patch`, or `--bump minor`, the default). Add `--dry-run` to
   print the result and write nothing. It writes these files and commits none of them:
   - `CHANGELOG.md`: the `## [Unreleased]` content moves into a new `## [0.4.0] - YYYY-MM-DD` section, and a fresh, empty
     Unreleased is left above it. The new section gets a **Bricks** subsection: each brick whose version changed since the
     previous release (from that release's `releases/v0.x.y.json`, or from the brick manifests at the tag when the tag has
     no snapshot), `from → to`, quoting the brick's own `CHANGELOG.md` for every version it gained.
   - `README.md`: the generated "What works today" section, regenerated. Its staleness reference is the newest release
     in `CHANGELOG.md`, which is now this one.
   - `releases/v0.4.0.evidence.json`: the verdicts and `inputsHash` of `evidence/verdicts.json`; the live evidence index
     of `evidence/deployed/integrity.json` (each live result file, its sha256, its `commandStartedAt` and its label); and
     the `release:check` result at preparation time. The cut-off is the release's day: a run that started before it is
     stale and must be labelled so, which is the same rule the README generator labels by. A run from the release day
     itself is current. Stale runs are listed with the README's label for each, and a failing check is recorded as
     failing. The file is deterministic apart from its date.
   - The `package.json` of each release-version package (the publish list's packages under `packages/`: sdk, telemetry,
     cli, create, mcp-server, assembler, blueprint, runtime, core-nodes, gateway-adapters): a version of `0.0.0` or of
     the previous release becomes the release's version (`0.6.0-rc.1` for `v0.6.0-rc.1`). Any other version is
     refused. Bricks keep their own versions.

   If `CHANGELOG.md` has a `[Unreleased]: …/compare/vOLD...HEAD` link reference, it moves on to `v0.4.0`, and a
   `[0.4.0]: …/releases/tag/v0.4.0` reference is added. The evidence snapshot is written first, so an interrupted run
   always leaves it behind, and the next `release:prepare` says how to discard it.
2. **Review** the prepared files. Wording in the notes can be edited, but not the section's date: it must equal the
   evidence snapshot's. The evidence snapshot cannot be edited at all: it is checked byte for byte.
3. **Cut.** `pnpm release -- 0.4.0` writes `releases/v0.4.0.json` (the catalog snapshot), commits it with the
   prepared files in one signed-off commit, and tags `v0.4.0` locally. It refuses in these cases:
   - `release:prepare` was not run for that version: there is no evidence snapshot, or `CHANGELOG.md` has no section for
     the version;
   - the prepared files are stale: HEAD moved, the evidence changed, the README section no longer matches, the evidence
     snapshot was edited, or its date differs from the CHANGELOG section's;
   - the evidence snapshot records integrity errors in the live evidence, or no verdicts;
   - a release-version package is not at the release's version;
   - the tree has any other uncommitted change.

   A failed `release:check` result in the snapshot does not refuse the release, but it is printed as a loud warning.

   To prepare again, discard the prepared files first: `git checkout -- CHANGELOG.md README.md packages/*/package.json` and delete
   `releases/v0.4.0.evidence.json`. If you committed the prepared files yourself, `git reset HEAD~1` puts them back
   uncommitted, and `pnpm release` can then commit them.
4. **Publish** (the owner, by hand): `git push origin v0.4.0`. The tag starts the release workflow, which waits for the
   owner's approval and then publishes every package on the publish list to npm with provenance; see
   [RELEASING.md](RELEASING.md). Running the benchmark is a separate step.

To rehearse the publish of a version without releasing it, run `pnpm release -- 0.6.0-rc.1 --publish-dry-run`: it
packs every package and publishes it to a throwaway local registry. On an unprepared version it only warns, and the
release-version packages go out at `0.0.0`. To rehearse the stamped versions, prepare the version in a throwaway
worktree first and run the dry run and `pnpm create:check` there; never commit those prepared files.

The first npm publish, trusted publishing and how packages depend on each other (first-party peers) are in
[RELEASING.md](RELEASING.md): first the bootstrap token, then trusted publishing on every package, then each package set
to "Require two-factor authentication and disallow tokens".

## Licence of contributions

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE), the same licence as the rest of the project.

## Security issues

Do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).
