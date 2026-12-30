# Changelog

`@tangebricks/mcp-server` stays at 0.0.0. Notable changes are listed here.

## Story 14.15 — production is a promotion

- `deploy_apply` for production promotes what preview runs, as `deploy_plan` shows it; with nothing on preview it deploys the
  draft directly. While something is on preview, a `rev` other than its revision is refused. `deploy_plan` lists `secretsFromPreview`.
- The in-memory store unbinds a removed step's key, as Studio does.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
- `gpt-tokenizer` is a runtime dependency (`src/token-budget.ts` imports it).
