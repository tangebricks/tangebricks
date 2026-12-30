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
sign in again.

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
| Password, email or two-factor changes; the account is deleted | ends |
| The session it was allowed in is revoked, or all others are signed out | ends |
| A spent code or refresh token is used again | ends, for whoever holds a copy |
| The role is lowered | the lower role at once |
| The workspace is suspended, or requires two-factor the person has not set up | refused until that changes |
| An ordinary sign-out | stays |

Two refreshes at the same moment with the same token count as a copy, so a client must not run them in parallel.

## Limits

- Public clients with PKCE (S256) only. No client secrets, no client metadata documents, no token introspection.
- A client returns to an https address, or to http on `127.0.0.1`, `[::1]` or `localhost`. Clients that only have a private
  scheme (`cursor://`, for example) cannot connect: use an API key there.
- A client that runs inside a web page of another origin cannot use the endpoints: they send no CORS headers.
- A browser that still holds a revoked session gets core-auth's plain 401 instead of the consent page until it signs in again.
- Nobody is emailed when an app is connected. The audit trail records `mcp.app_connected` and `mcp.app_disconnected`.

## Storage

`mcpo_grants`, one row per connection. Codes and tokens are stored as SHA-256 hashes. Registering a client stores nothing: the
client id is the registration, signed by the app.
