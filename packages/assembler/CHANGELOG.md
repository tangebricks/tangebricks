# Changelog

`@tangebricks/assembler` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 14.15 — a rate limit that the brick counts itself

- An entry of a manifest's `rateLimits` may have `"countedBy": "brick"`: the brick's route counts after it has checked the caller,
  so the entry mounts no limiter for it. The app still gets the `px_rate_limits` table. webhook-gateway 2.0.0 uses it.

## Story 14.15 — a webhook signature covers the body

- `WebhookSignatureSchemeSchema` refuses a `signedPayload` without `{body}`.

## Story 14.15 — `/readyz` after a field change

- The generated `/readyz` judges the migration of an entity by the columns of its table, not by its sha256
  (`src/readyz-entities.ts`). `withEntityReadiness` puts the same lines into an app made before. An app without entities has
  the same entry.

## Story 15.11 — answers in `openapi.json`

- A declared brick route has a `2XX` answer and a `default` error answer; before, one `default` stood for both. The
  placeholder of a brick that does not declare its routes says that it is one. `X-Workspace-Id` is not required.

## Story 14.10 — OAuth sign-in at `/mcp`

- New brick `mcp-oauth`, off unless a blueprint lists it.
- A first-party manifest may name `worker.mcpOAuth`: the entry then passes that export to the MCP handler and serves its two
  metadata documents under `/.well-known`. Refused in an app without `/mcp`. An app without such a brick has the same entry.

## Story 14.5 — retired bricks

- `Catalog.retired` lists bricks taken out for good, from `bricks/retired-bricks.json`, each with its replacement. It is
  not part of `catalogVersion`. `retiredBrick` looks one up and `missingBrickMessage` words the `UNKNOWN_BRICK` error.

## Story 14.17 — columns a privacy export leaves out

- A manifest's `privacy.tables.<table>.exportOmit` is a list of `{ column, reason }`. The generated `exportTenant` drops
  those columns from every row, whole-workspace and per-user, and lists them with their reasons under `$omitted_columns`.
- Refused: a column the brick's migrations do not create (by `assemble()` and `pnpm catalog:conformance`),
  `workspace_id`, the `userColumn`, an `anonymize` column, a reason under 20 characters, and a table that is not exported.
- `src/privacy.generated.ts` is byte-identical for an app with no such column.

## Story 4.28 — request IDs and structured error logs, Workers Logs on by default

- The generated entry registers `requestIds()` first, before `/mcp` and every brick route, and sets
  `app.onError(handleRequestError)` (new module `request-logs.ts`; it names no brick).
- `wrangler.jsonc` turns Workers Logs on unless the blueprint says `observability.logs: false`:
  `observability: { enabled: true, head_sampling_rate: 1 }`. Before, logs were on only with `logs: true`. Logpush and
  alerts stay opt-in.

## Story 4.18 — add a table with one command

- `reservedRouteNames(catalog)` (the route names a table may not take) and `entityApiContextOf(bricks)` (where the entity
  routes are and how they are guarded), used by assembly and by eject's `npm run add-entity`. The per-table OpenAPI
  block and privacy rule now come from the SDK (`entityOpenApi`, `entityPrivacyTable`); assembled output is unchanged.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
- The migration lint and the static-assets rules moved here from `@tangebricks/deploy` (`./migration-lint` and
  `./assets`), so the assembler no longer imports another package's sources by path. Behaviour is unchanged.
