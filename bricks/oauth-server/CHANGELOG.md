# Changelog

## 1.0.1 — a privacy export without the hash of a client's secret (story 14.15)

### Changed

- A privacy export lists `oauth_clients` without `client_secret_hash`, and says so under `$omitted_columns` with the
  reason. An erasure still deletes the whole row.

## 1.0.0 — initial versioned release
