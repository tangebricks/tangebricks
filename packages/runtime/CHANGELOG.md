# Changelog

`@tangebricks/runtime` stays at 0.0.0. Notable changes are listed here.

## Unreleased

- `prepareSealedConnection` gives the write of `upsertSealedConnection` as a statement for the caller's own batch.
- `separateProduction`, for a host whose connection table serves several environments: a run outside production is refused a
  connection saved for production. Off by default, so an app's own runs are unchanged.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
- `zod` is a runtime dependency (`src/rehearse.ts` imports it); it was a dev dependency.
