# Changelog

## 1.0.1 — a privacy export without tokens, codes and the hash of a client's secret (story 14.15)

### Changed

- A privacy export lists `oauth_clients` without `client_secret_hash`, `oauth_auth_codes` without `code`, and `oauth_tokens`
  without `access_token` and `refresh_token`. It says so under `$omitted_columns` with the reason. An erasure still deletes the whole row.

## 1.0.0 — initial versioned release
