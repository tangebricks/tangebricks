# Changelog

`@tangebricks/blueprint` stays at 0.0.0. Notable changes are listed here.

## Story 14.5 — retired bricks

- `replayCatalog` rebuilds stored revisions that turned on a brick retired since, and `revertOpsPastRetired` lets a revert
  go past one. A change that turns such a brick on is refused (`UNKNOWN_BRICK`), naming its replacement.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
