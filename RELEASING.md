# Releasing

How a release reaches npm. Preparing and cutting the release tag is in
["Cutting a release" in CONTRIBUTING.md](CONTRIBUTING.md#cutting-a-release); this page starts where that ends, with the
owner's tag push. Only the owner pushes release tags, approves publishes and changes npm or GitHub settings.

## What is published

The 45 packages on the publish list (`scripts/lib/publish-list.ts`): every production- and beta-tier brick, and the
packages under `packages/` that apps and people use (sdk, telemetry, cli, create, mcp-server) with the ones they need
at run time (assembler, blueprint, runtime, core-nodes, gateway-adapters).

- **Release-version packages** (the ten under `packages/`) carry the release's version. `pnpm release:prepare` stamps
  it, and the release commit holds it. A release candidate (`v0.6.0-rc.1`) publishes them as `0.6.0-rc.1` under the
  `next` dist-tag; a release (`v0.6.0`) publishes them under `latest`.
- **Bricks** keep their own versions, whatever the tag. A brick publishes under `latest`, unless one of its packed
  first-party peers names a pre-release (`^0.6.0-rc.1`): then under `next`, so a default install never resolves a brick
  whose peer has no `latest`. A brick version that npm already has is skipped when its files are identical. If its
  content changed but its version did not, the publish fails, naming the brick: bump its version.
- **A package's first publish** also points `latest` at it, whatever dist-tag it is published under: npm gives every
  package a `latest`. So after `v0.6.0-rc.1`, `latest` names the candidate on every package until `v0.6.0`.

### How packages depend on each other

- A brick names every first-party package it needs at run time (sdk, runtime, assembler, gateway-adapters, other
  bricks) as a **peer**, written `workspace:^` and packed as `^<version>`, and lists it again in `devDependencies` as
  `workspace:*` so pnpm links it for the brick's own build and tests. An app then holds exactly one copy of each
  package, and a version mismatch fails loudly at install.
- A release-version package names a brick as a peer too (gateway-adapters -> credit-wallet). Release-version packages
  depend on each other with normal, exact dependencies (they are released together). The tools (cli, create,
  mcp-server) keep normal dependencies.
- Apps made by `tangebricks eject` and `npm create @tangebricks` pin the SDK and every first-party peer of what they use,
  so npm never installs a peer on its own.
- The published `package.json` has no `devDependencies`: consumers never install them.

### Same version, different `package.json`

A brick published once is frozen at that version, but its packed peers move with the release (`^0.6.0-rc.1`, then
`^0.6.0`). So a same-version package whose only difference from npm is in `package.json`, and only in `@tangebricks/*`
ranges in `dependencies` or `peerDependencies`, counts as unchanged and is skipped, provided each published range still
accepts the version of that package in this run (`^0.6.0-rc.1` accepts `0.6.0`). A range that no longer accepts it (an
sdk `0.7.0` against `^0.6.0-rc.1`), or any other difference, in any file, fails the run before anything is published:
bump the brick's version.

### A version stuck under `next`

A version that went out under `next` (a brick whose peer named a pre-release) is not promoted to `latest` later: the
workflow never moves dist-tags. So when a run would publish a version npm already has under `latest`, but npm's
`latest` for that package is missing or an older version, the run refuses it as "on npm but not under latest" before
anything is published.

- **The fix:** bump the brick's patch version and release again. The new version publishes under `latest`.
- **In an emergency:** the owner, logged in to npm with 2FA, runs `npm dist-tag add <package>@<version> latest`.
- **A possible later change, not used now:** npm's opt-in "Allow npm dist-tag" trusted-publishing permission
  (set per package on the website, npm 11.21.0 or later) would let the workflow move the tag itself.

## The release workflow

`.github/workflows/release.yml` runs on a `v*` tag push and nothing else. Its job runs in the `npm-publish`
environment, which accepts only `v*` tags and waits for the owner's approval. `id-token: write` (what npm trusted
publishing needs) is granted to that job only, and the job uses no shared cache. Then it:

1. installs with the frozen lockfile, on Node 24 with npm 11 (trusted publishing needs npm 11.5.1 or later);
2. runs `pnpm release:check --ref $GITHUB_SHA` on the tagged commit;
3. runs `pnpm release:publish --tag $GITHUB_REF_NAME --registry https://registry.npmjs.org/` (`scripts/npm-publish.ts`):
   - it refuses a tag whose version differs from the release-version packages before anything is packed;
   - it packs and checks every package as `pnpm registry:check` does;
   - it looks every package up on npm and fails before publishing anything if a version is there with other content
     (beyond first-party ranges that still accept this run's versions, above);
   - it publishes in dependency order (peers count) with `--provenance --access public`, skipping versions npm already
     has with identical files;
   - once everything is uploaded, it checks each version is on npm with a provenance attestation and that npm's
     tarball holds exactly the local files, waiting up to 20 minutes in all: npm can take minutes to list a new
     version (a brand-new package name took about 5 minutes on v0.6.0-rc.1).

   The first failure stops the run. Re-running the workflow resumes: what was published is skipped. If the run stopped
   because npm had not listed an upload yet, wait until it does before re-running (`npm view <name>@<version>`).
4. once every package is on npm, a second job (`github-release`, the only one with `contents: write`) creates the tag's
   GitHub Release under an install line: `releases/v0.x.y.notes.md` when the tagged commit has that file (short notes in
   plain words, for a release whose changelog is long; put it on `main` before `release:prepare`), else its `CHANGELOG.md`
   section. Relative links point at the tag. GitHub takes at most 125,000 characters, so a longer text is cut and ends
   with a link to the changelog. A candidate (`v0.6.0-rc.1`) becomes a pre-release, a release (`v0.6.0`) the Latest release. It fails if
   `CHANGELOG.md` has no section for the version, and a re-run leaves an existing Release alone.

`scripts/npm-publish.ts` publishes to the real registry only when it is named exactly (`https://registry.npmjs.org/`)
and only under `GITHUB_ACTIONS=true`. Without `--registry` it rehearses on a throwaway local Verdaccio, and nothing
leaves the machine.

## The first publish: a bootstrap token, then trusted publishing

npm sets up trusted publishing per package, and only on a package that already exists. The first publish therefore
uses a short-lived token, once:

1. **Bootstrap token.** On npmjs.com, create a granular access token that expires in 7 days, with read and write
   access to the `@tangebricks` scope and "bypass two-factor authentication" allowed. Save it as the repository secret
   `NPM_BOOTSTRAP_TOKEN`. The workflow passes it as `NODE_AUTH_TOKEN`; the run's npm user config refers to
   `${NODE_AUTH_TOKEN}` and never holds the token itself.
2. **Push the first tag** (`git push origin v0.6.0-rc.1`) and approve the `npm-publish` deployment. Check that every
   package is on npm at its version, with provenance.
3. **Within 2 days, set up trusted publishing** on all 45 packages, logged in to npm as the owner with 2FA (npm 11.15.0
   or later):

   ```sh
   pnpm npm:trust            # prints the 45 commands, runs nothing
   pnpm npm:trust -- --apply # runs them 2 s apart, then checks each with npm trust list
   ```

   Each command is `npm trust github <package> --file release.yml --repo tangebricks/tangebricks --env npm-publish
   --allow-publish -y`. The helper never takes a token, and it removes any npm token from npm's environment.
4. **Delete the token and the secret.** Revoke the token on npmjs.com and delete `NPM_BOOTSTRAP_TOKEN` from the
   repository. Without it, `NODE_AUTH_TOKEN` is empty and npm uses trusted publishing (OIDC).
5. **Lock the packages down.** In each package's settings on npmjs.com, set publishing access to "Require two-factor
   authentication and disallow tokens". From then on, only the release workflow can publish them.

Every later tag publishes through trusted publishing only, except for a package that is not on npm yet, such as a new
brick: trusted publishing cannot be set up for it before it exists. Before that tag the owner repeats steps 1 to 5 for the
new package alone (`pnpm npm:trust -- --only <package> --apply` in step 3).

### Trusted publishing expires unless a publish validates it

npm shows a new trusted publisher as "Pending validation" and expires it if no publish from the workflow uses it within
about 48 hours ("Publish once before <date> to validate this configuration" on the package's access page). An expired
one can only be deleted on that page, then set up again. What happened on the first publish:

- `v0.6.0-rc.2` published all 44 packages with the bootstrap token; trusted publishing was set up the next day.
- `v0.6.0-rc.3` was released inside the 48 hours, with no token, so the ten release-version packages are validated.
- The bricks keep their versions, so `v0.6.0-rc.3` skipped them and their trusted publishers expire unused. Nobody can
  publish them meanwhile: tokens are disallowed and there is no trusted publisher.

So before a release that publishes a brick (a new brick version), set up that brick within the 48 hours before the tag,
logged in to npm with 2FA. If its old trusted publisher expired, first delete it on
`https://www.npmjs.com/package/@tangebricks/<brick>/access`:

```sh
pnpm npm:trust -- --apply --only core-auth,feature-flags
```

A package that already has this trusted publisher (npm answers 409) is not a failure: `npm trust list` checks it. That does
not show whether it has expired, so the helper names these packages at the end: look at their access pages before the tag.

## The GitHub environment

The `npm-publish` environment holds the approval gate: the owner is its required reviewer, and only `v*` tags may
deploy to it. It was created with `gh api`:

```sh
gh api -X PUT repos/tangebricks/tangebricks/environments/npm-publish --input environment.json
gh api -X POST repos/tangebricks/tangebricks/environments/npm-publish/deployment-branch-policies -f name='v*' -f type=tag
```

where `environment.json` names the owner as a `User` reviewer and sets `custom_branch_policies: true`.

## After a publish: the create drill from npm

The `npm create @tangebricks` live drill can run against the real registry instead of a local one. Nothing is
published, and it uses the usual rules for live runs: the approved test account, `px-tangebricks-test-*` names, a ledger
and env file outside the repository, teardown in every case, and redacted evidence.

```sh
node scripts/create-live.ts --env-file <outside the repo>/.env --state-dir <outside the repo>/create-4.5 --from-npm 0.6.0-rc.1
```

It runs `npm create @tangebricks@0.6.0-rc.1` (pinned to the version just published: a candidate is under `next`, and
under `latest` only while it is the first publish), deploys the app twice with its own `npm run deploy`, checks
`/readyz` and the landing page, and tears everything down. Its evidence goes to
`evidence/deployed/create-live-npm-result.json`; the 4.4 drill's `create-live-result.json` is left as it is.

## Rehearsing

- `pnpm release -- 0.6.0-rc.1 --publish-dry-run` packs every package and publishes it to a throwaway local registry.
  On an unprepared version it only warns, and the release-version packages go out at `0.0.0`. To rehearse the stamped
  versions, run it in a throwaway worktree after `pnpm release:prepare -- 0.6.0-rc.1 --allow-branch` (stamping does
  not change the lockfile), then `pnpm create:check` there: once the packages are stamped it also fails an app that
  pins `0.0.0`, and every run checks the app pins the SDK and each first-party peer and installs exactly one copy.
  Never commit the prepared files from the worktree.
- `pnpm release:publish -- --tag v0.6.0-rc.1` runs the release workflow's publish against a throwaway local Verdaccio,
  without provenance.
