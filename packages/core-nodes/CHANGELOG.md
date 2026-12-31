# Changelog

`@tangebricks/core-nodes` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 14.52 — what a trigger step is

- The summaries of the webhook, schedule and brick event triggers say what the step is. They no longer say that it starts a
  workflow, which it does not do in a deployed app yet.
- `core.if` with the operator `exists` answers no for a `field` that is not in the input. It answered yes.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
