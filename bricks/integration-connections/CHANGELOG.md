# Changelog

## 1.1.0 — a connection is used only for the address it is for (story 14.15)

### Added

- Migration `0002_saved_for.sql`: the column `int_connections.saved_for`. The first workflow step of the provider's own API that uses a
  workspace's connection notes the API's address there. A later step of that API at another address fails with
  `CONNECTION_ADDRESS_CHANGED`, and nothing is sent. Another address is another host, port or path, or an API with an extra allowed
  host. Connecting the workspace again clears the note.
- Existing connections keep working: their address is noted at the first use after the update. An app of the shipped catalog may move
  with a new version of the catalog.
- A connection that no step has used since it was made, or since the update, has no address yet: the first use decides.
- The runtime does the check, so upgrade `@tangebricks/runtime` with this brick (`upgrade` does both). A new
  runtime works without this migration, and an older one with it. As always, run the migration before the brick's new code.

### Changed

- A privacy export lists a workspace's connections without `sealed_credentials`, the encrypted key, and a person's
  sign-ins under way (`int_oauth_states`) without `state` and `code_verifier`. It says so under `$omitted_columns` with the reason. An erasure still deletes the whole row.

## 1.0.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.0.0 — initial versioned release
