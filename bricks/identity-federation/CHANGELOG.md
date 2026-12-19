# Changelog

## 1.0.2 — SCIM tokens stored as hashes

### Security

- A connection's SCIM bearer token is stored as `sha256:<hex>` of the token, never as the token itself, so reading
  the database no longer yields working SCIM tokens (issue #152).
- SCIM sync compares the presented token in constant time.

### Changed

- A token saved by 1.0.1 or earlier is still accepted and is rewritten as its hash on its first successful SCIM call.
  To hash an idle connection's token now, save the connection again with a new token.
- `createConnection` returns the stored hash in `scim_token`. The routes still show only `has_scim_token`.
- `scimSyncUser` trims the presented token before checking it, as the SCIM route already did.
- New export `hashScimToken(token)`.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.0.0 — initial versioned release
