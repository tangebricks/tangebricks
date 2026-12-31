# Changelog

`@tangebricks/telemetry` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 4.1 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports` point
  there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving `src/index.ts`.
- The tarball now carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
