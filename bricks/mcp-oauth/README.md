# mcp-oauth

People connect an MCP client to the app's own `/mcp` by signing in to the app and allowing it. API keys keep working beside
it. Beta: tested with the official MCP client library, not yet with every client.

## Turn it on

Add `mcp-oauth` to the blueprint's `bricks`. It needs `core-auth` (as the app's identity), `multi-workspace`,
`public-api-keys` and `audit-trail`; assembly says so when one is missing. Set one secret, `MCP_OAUTH_SECRET` (32 random
bytes; the deploy tools generate it). Without it every OAuth route answers 503. A new value ends every connection.

Setting `signInPath` (default `/`): the page of your app where people sign in, which the consent page links to.

An app without the brick is unchanged, down to its generated entry file.

## What a person sees

The client opens `/api/mcp-oauth/authorize`. The page names the client (its own claim, marked as not checked), the address
that receives access, the signed-in email, the workspace, and read, or read and write. Read is preselected. It needs a proven
email and a sign-in from the last 10 minutes, with the second factor when the person has one. An older session is asked to
sign in again. After "Allow", a page of the app goes on to the client by itself, with a link in case the browser does not.

`/api/mcp-oauth/connected` lists a person's own connected apps with a button to end each. For your own settings screen use
`GET /api/mcp-oauth/connections` and `DELETE /api/mcp-oauth/connections/:id`.

## What a connection may do

- It opens `/mcp` of this app and nothing else, for one person in one workspace.
- Its role is the lowest of the person's role now, their role when they allowed it, and admin. It never acts as an owner.
- Inside the app it counts as an API key, so routes for people only refuse it.
- Each call and each refresh reads the person, the membership, the role and the workspace again.
- Access tokens last an hour, refresh tokens 30 days from their last use, a connection 90 days. A person has at most 50.

| What happens | Effect |
|---|---|
| The person leaves the workspace, even if they join again | ends |
| Password, email or two-factor changes; the account is deleted | ends (a sign-in that only renews the stored format of an old password changes nothing) |
| The session it was allowed in is revoked, or all others are signed out | ends |
| A spent refresh token is used again, or a spent code by its own client with the right verifier | ends, for whoever holds a copy |
| The role is lowered | the lower role at once |
| The workspace is suspended, or requires two-factor the person has not set up | refused until that changes; the client keeps its tokens |
| An ordinary sign-out | stays |

A connection ends with the write that makes the change: a code or refresh under way at that moment gets no tokens. A password
reset, a password change that signs the other sessions out, an email change and two-factor turned on or off also remove its row.
After any other of these changes the row stays until its next use: until then it is in the list and counts toward the 50.

The consent page can be answered once, within ten minutes. An answer sent twice makes one connection, and the second one gets a
page that says so. A connection is recorded in the audit trail before its code leaves the app; when that fails, it is taken back.

Two refreshes at the same moment with the same token count as a copy, so a client must not run them in parallel.

The audit trail records `mcp.app_connected` and `mcp.app_disconnected`. When the person did not end it themselves, the second
one has a `reason`: `code_used_again`, `refresh_token_used_again`, `failed_exchange`, `expired`, `no_longer_allowed` (found at its next
use) `ended_by_client` or `not_recorded` (the connection was taken back
at once, because its record failed). Connections that end together with a revoked session, an account or a workspace get no row of their own.

## Request limits

| Bucket | Counts | Limit |
|---|---|---|
| `mcp-oauth-register-ip` | registrations, per address | 600 in 10 minutes |
| `mcp-oauth-authorize-user`, `mcp-oauth-consent-user` | the consent page opened, and answered, per person (per address while signed out) | 300 in 10 minutes, 20 an hour |
| `mcp-oauth-unknown-ip` | token and revoke requests without a client id, code or token of this app, with one of no connection of that client, or for another address or with a malformed verifier; per address | 300 in 10 minutes |
| `mcp-oauth-exchange-connection` | codes, and refreshes, per connection and client | 60 in 10 minutes |
| `mcp-oauth-revoke-token` | requests to end a connection, per token and client | 20 in 10 minutes |
| `mcp-oauth-access-ip` | `/mcp` requests with a made-up token, per address | 600 a minute |
| `mcp-oauth-access-token` | `/mcp` requests, per token | 600 a minute |
| `mcp-key` | `/mcp` requests, per person and workspace | 120 a minute |

A hosted client calls for all its users from a few addresses. So an address counts only for what the app did not issue, which
is refused without a lookup, and for a code or token that belongs to no connection of the client that sends it. A live connection's own correct requests
never count for the address, and go through when the address is used up. A client whose connection has ended then gets 429 for up
to ten minutes before it learns so. Registration stores nothing, so its limit
is high: one new user a second from one address. People behind one address do share it, since nothing tells them apart yet. Change a number with `PX_RATE_LIMITS`, for example
`{"mcp-oauth-register-ip":{"limit":2000,"windowSeconds":600}}`. When a request cannot be counted it is refused (503).

## Limits

- Clients register themselves (RFC 7591). The current MCP version, 2026-07-28, calls that the older way and prefers Client ID
  Metadata Documents, which the app does not read yet; they are planned next. A client that supports only those cannot connect.
- Public clients with PKCE (S256) only. No client secrets, no token introspection.
- A client returns to an https address, or to http on `127.0.0.1`, `[::1]` or `localhost`. Clients that only have a private
  scheme (`cursor://`, for example) cannot connect: use an API key there.
- A redirect address has a plain host name and none of the parameters `code`, `state`, `iss` or `error`.
- The app must be reached over https. Over plain http, except on this computer, the metadata answers 400.
- A client that runs inside a web page of another origin cannot connect: the metadata sends no CORS headers. The consent page and the page of connected apps are never readable or answerable from another origin, listed or not.
- A client that opens the consent page in a pop-up gets no `window.opener` back: the page cuts that link on purpose.
- A browser that still holds a revoked session gets core-auth's plain 401 instead of the consent page until it signs in again.
- Nobody is emailed when an app is connected.

## Storage

`mcpo_grants`, one row per connection. Codes and tokens are stored as SHA-256 hashes; they carry
a signature, so a made-up one is refused without a lookup. Registering a client stores nothing: the
client id is the registration, signed by the app.
