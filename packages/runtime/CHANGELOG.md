# Changelog

`@tangebricks/runtime` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## The connection a step names

- **Breaking:** a step that names a connection (`connectionRef` or `connection` in its settings, a string or a reference with a
  `ref`) uses that one or fails with `INTEGRATION_CONNECTION_MISSING`, naming the step and the connection, before anything is
  sent. It no longer falls back to another connection of the same app; `ctx.connection("name")` and `resolveCaseAConnection`
  neither. A step that names none, or only the app, is unchanged. Save the connection under the name the step uses, or clear
  the setting. A workspace reference with a `ref` must name that workspace's connection (its id, account or label).
- **Breaking:** only the step's settings name its connection. A `connectionRef` or `connection` in the data that reaches it is not
  used; write an expression in the settings to take the name from the data. A name whose expression comes out empty fails.
- `prepareSealedConnection` gives the write of `upsertSealedConnection` as a statement for the caller's own batch.
- `separateProduction`, for a host whose connection table serves several environments: a run outside production is refused a
  connection saved for production. Off by default, so an app's own runs are unchanged.

- `oauthClients`, for a host that keeps OAuth clients: a connection that names one (`oauthClientId`) is renewed with it, at the
  address the host gives. The secret is never part of the connection a step gets. When the host has that client no more, nothing
  is sent and the connection expires.
- A refresh that a provider answers with an `error` and HTTP 200 is a failed one. Before, the old token was kept as if renewed.
- Runs share a refresh under way only when they read the same stored credential, not only the same project and reference.

- A workspace's connection (`int_connections`) keeps the address of the API it is for, when integration-connections 1.1.0 is in the app.
  The provider's own API notes it at its first use; at another address the step fails with `CONNECTION_ADDRESS_CHANGED`. Without the
  brick's new column nothing is checked.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
- `zod` is a runtime dependency (`src/rehearse.ts` imports it); it was a dev dependency.
