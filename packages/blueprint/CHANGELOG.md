# Changelog

`@tangebricks/blueprint` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 14.15 — a step's key ends with the step

- `withEndedStepKeys` adds to a batch the ops that unbind the keys of the steps it removes, and a key an older removal left
  under the id of a step it adds. A key bound to an id that never had a step is kept for the first one (`removedEarlier`,
  `stepsPutBackBy`); after a removal, bind the new key together with the new step or after it. Applying ops works as before, so stored revisions replay as they were made.

## Story 14.33 — the connection a step names

- `stepConnectionName` and `boundStepConnection` say which saved connection a workflow step uses. Readiness and the issues
  list also report a missing one named by a reference (`{ "ref": ... }`) or in an app step's `connection` setting.

## Story 14.5 — retired bricks

- `replayCatalog` rebuilds stored revisions that turned on a brick retired since, and `revertOpsPastRetired` lets a revert
  go past one. A change that turns such a brick on is refused (`UNKNOWN_BRICK`), naming its replacement.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
