# Changelog

## 1.0.0 — OAuth sign-in for an app's MCP server, beta (story 14.10)

- New brick. People connect an MCP client to the app's `/mcp` by signing in and allowing it, without an API key.
- A connection ends with the write that changes the password, email, two-factor or membership, also for a request under way.
  A sign-in that only renews the stored format of a password leaves it alone (needs core-auth 3.0.0).
- A consent page can be answered once. A connection is in the audit trail before its code leaves the app.
