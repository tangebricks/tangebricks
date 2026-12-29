# Versioning and deprecation

What a version number of a `@tangebricks/*` package promises, how long a deprecated feature stays, and where to read what
changed. To move an app to newer versions, see [Upgrading an app](upgrading-an-app.md). How a release is made is in
[RELEASING.md](../RELEASING.md).

## Two kinds of version

- **Each brick has its own version** (`credit-wallet` 2.1.2, `core-auth` 2.7.2). It moves only when that brick changes,
  whatever the release is called.
- **The platform packages share the release's version**: `sdk`, `runtime`, `assembler`, `cli`, `create` and the others
  under `packages/` that are published. Release `v0.6.0` published all of them as `0.6.0`.

A release candidate of the platform packages (`0.6.0-rc.1`) goes out under npm's `next` tag, a release under `latest`.
Bricks normally go out under `latest`; [RELEASING.md](../RELEASING.md#what-is-published) has the exceptions.

## What each part means for a brick

| Change | Version | Examples |
|---|---|---|
| Something you use stops working as it did | **major** | a route, setting, MCP tool or exported function is removed or renamed; an answer's shape or error code changes; a route needs a role it did not need; a stored column is renamed or changes meaning |
| Something is added and what you use still works | **minor** | a new route, optional setting, tool or export; a migration that only adds a table or column |
| Nothing you use changes | **patch** | a fix, a README or licence notice, an internal change |

A fix that has to break something, a security fix included, is still a major version. Putting an answer back to the
shape the brick's notes already promised is a patch.

A brick also runs platform code, so a new `sdk` can change an answer that bricks send while their own versions stay the
same. The release notes then name the bricks it affects.

**Before 1.0, a minor version can break.** The platform packages are at 0.x, so read a minor move of one (0.6 to 0.7) as
you would a major. It also moves every brick at once, because each brick is built for one minor of the sdk
([Moves that go together](upgrading-an-app.md#moves-that-go-together)). Experimental bricks are not published, so nothing is promised about their versions.

Two tools hold you to this. The upgrade command leaves out a major, a 0.x minor and any prerelease move until you accept
it by name ([Majors](upgrading-an-app.md#majors)). Studio refuses to deploy a major brick upgrade until someone
acknowledges it.

## Database changes

A migration that has been released is never edited; a change is a new migration file. A migration that drops or narrows
something is refused by the repository's checks unless it names the earlier migration that made it safe
([the migration linter](manifest-review.md#migration-linter--expandcontract-safety-gates-uc84)).

## Deprecation

A deprecated feature keeps working until the next major version of its package at the earliest (for a 0.x package, the
next minor). There is no fixed number of months. When something is deprecated:

- the release notes list it under **Deprecated**, with what to use instead;
- the old and new forms both work until the removal. For example, outbound webhooks send the old `X-ProjectX-*` headers
  next to the new `X-Tangebricks-*` ones;
- a deprecated brick setting is marked `deprecated` in the brick's manifest, with its replacement. No brick has one
  today, and neither Studio nor the upgrade command shows the mark yet, so read the notes.

The removal is listed under **Breaking** in the version that makes it.

## Where the notes are

- **A brick or package:** the `CHANGELOG.md` in its folder, which is also in the npm package. Breaking changes in a brick
  are marked "Breaking" and say what to change in your code.
- **A release:** the repository's [CHANGELOG.md](../CHANGELOG.md), which quotes the notes of every brick that moved, and
  the same text on the tag's [GitHub Release](https://github.com/tangebricks/tangebricks/releases).
- **Your app:** `npx @tangebricks/cli@latest upgrade` prints the notes between your versions and the newest ones, and
  changes nothing.

## Which versions get fixes

Only the newest. A fix lands on `main` and reaches npm in the next release; older versions are not patched. See
[SECURITY.md](../SECURITY.md) for security problems.
