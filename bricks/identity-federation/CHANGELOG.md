# Changelog

## 1.0.2 — SCIM tokens stored as hashes

### Security

- hono 4.13.26 (from 4.13.20), which fixes GHSA-fchq-xxfc-3c5m. The flaw is in Hono's AWS Lambda adapters, which this
  brick does not use; no code change. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.
- A connection's SCIM bearer token is stored as `sha256:<hex>` of the token, never as the token itself, so reading
  the database no longer yields working SCIM tokens (issue #152).
- SCIM sync compares the presented token in constant time.

### Changed

- A privacy export lists `sso_connections` without `client_secret` and `scim_token` (the hash of the SCIM token), and
  says so under `$omitted_columns` with the reason. An erasure still deletes the whole row.
- A token saved by 1.0.1 or earlier is still accepted and is rewritten as its hash on its first successful SCIM call.
  To hash an idle connection's token now, save the connection again with a new token.
- `createConnection` returns the stored hash in `scim_token`. The routes still show only `has_scim_token`.
- `scimSyncUser` trims the presented token before checking it, as the SCIM route already did.
- New export `hashScimToken(token)`.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.0.0 — initial versioned release
