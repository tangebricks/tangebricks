# Identity Federation & Enterprise SSO (`@tangebricks/identity-federation`)

Enterprise SSO, SAML/OIDC login, and SCIM directory sync.

- Tier: beta (`evidence/brick-tiers.json`).
- Routes: `/api/sso` (the prefixes in `brick.manifest.json`).
- Migrations: 2 files in `migrations/`, listed in `brick.manifest.json`.

## Install

```sh
npm install @tangebricks/identity-federation
```

The published package exports built JavaScript and type declarations from `dist/`; `src/` ships beside it for
reading. See [Using bricks outside the monorepo](../../docs/using-bricks-outside-the-monorepo.md) for mounting a brick
in your own Worker and applying its migrations.

## SCIM tokens

A connection's SCIM bearer token is set with `scimToken` when the connection is saved. The brick stores only
`sha256:` and the hex SHA-256 of the trimmed token in `sso_connections.scim_token`, and SCIM sync hashes the presented
token and compares the two in constant time. A wrong, empty or missing token gets the same `Invalid SCIM bearer token`
error.

- Use a random token of at least 32 bytes, for example `openssl rand -base64 32`. Such a token cannot be guessed, so a
  plain hash is enough; a salt or a slow password hash would only cost time on every SCIM call.
- The token cannot be read back. Responses show only `has_scim_token`.
- To rotate, save the connection again with a new token. The new hash replaces the old one and the old token stops
  working at once.
- A token saved by version 1.0.1 or earlier is stored as plain text. It still works and is rewritten as its hash on
  its first successful SCIM call. To hash an idle connection's token now, save the connection again with a new token.

Apache-2.0: see `LICENSE` and `NOTICE`.
