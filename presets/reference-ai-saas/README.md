# Reference AI SaaS (`reference-ai-saas`)

A starter for an AI SaaS that strangers can sign up to on day one. It is the AI Credits SaaS starter with a real identity
and a public landing page:

- **Identity:** core-auth (email sign-up and sign-in, cookie sessions, password reset and email sign-in links). Studio
  generates `BETTER_AUTH_SECRET` on the first approved preview deploy; GitHub sign-in is optional.
- **Bricks:** multi-workspace, core-auth, audit-trail, omnichannel-outbound, credit-wallet, subscription-plans,
  metered-usage, vector-memory, public-api-keys, edge-traffic-armor, dynamic-entities and llm-gateway, each at production or beta tier.
- **MCP:** another AI agent can operate the app through its own MCP server at `/mcp`, with a scoped API key (below).
- **First screen:** `public/`. Signed out, it says what the app is and lets a person sign in. Signed in, a person creates a
  workspace, asks the AI a question, sees the credits before and after the answer, and can create a read-only API key that
  works for one day, with the `curl` command that uses it. With several workspaces they choose one at the top.
  - `index.html`: the text and the forms.
  - `app.js`: signing in and out, two-factor and passkeys.
  - `workspace.js`: everything a signed-in person sees. Start here to build your own screen.
  - `common.js`: the API call and the messages that both scripts use.
  - `styles.css`: the accent colour is at the top, once for light and once for dark.

  Plain HTML, CSS and JavaScript modules, with no build step. Some parts are written for you and not for your customers: the
  introduction, "What is already built", the notes under "Enter your code" and "Make it yours". Comments in `index.html` mark
  them; change or remove them before you show the app to people.

## Plans and credits

subscription-plans declares two plans by configuration (`planCatalog`): `free` (price 0) and `pro` (price 100 in the
payment currency's minor unit: ₹1 when the currency is INR). A new workspace is on `free` and gets 100 credits once
(`planCredits`: `free:100,pro:1000`), then 100 more each month. AI generation is still bounded by llm-gateway's daily
call caps, whatever the credits: 200 calls a day for the app (`dailyCallCap`), 50 for each workspace
(`workspaceDailyCallCap`), and 40 shared by all workspaces that have never paid (`unpaidDailyCallCap`, by default 20% of
the app's). When the 40 are used, every free workspace waits until 00:00 UTC, also one that has asked nothing yet; the
page tells people so. Raise the caps before you invite more people than that.

A new workspace's 100 credits are there once its plan has been read: `GET /api/subscriptions/current`. The page does that
first. Code of yours that creates a workspace and then asks the AI without the page should do the same, or the first
question answers `402 INSUFFICIENT_CREDITS`.

When a `pro` workspace's paid month ends without a renewal (or after it was set to cancel), it is back on `free` from
its next request; its credits stay.

Moving to `pro` needs a verified payment. Nothing takes payments by default: set subscription-plans' `paymentProvider`,
`paymentEnvironment` and `paymentCurrency` (and the provider's Worker secrets, see subscription-plans' README), then
`POST /api/subscriptions/checkout {"planId":"pro"}` starts a payment. The plan changes, and its 1000 credits are added,
only when the provider's signed webhook confirms the payment; a direct `POST /api/subscriptions/change` to `pro` answers
402.

## Email: the outbox

omnichannel-outbound provides core-auth's email. With nothing configured, every reset and sign-in mail goes to its
**outbox**: stored in the app's own database for 24 hours and **delivered to nobody**. Read it with the deployment's access
key (or as a platform operator):

```
curl "$APP/api/message-outbox?recipient=ada@example.com" -H "x-poc-key: $POC_ACCESS_KEY"
```

To reach real inboxes, set a real provider (`PX_EMAIL_PROVIDER=zeptomail` with `PX_EMAIL_FROM`, `PX_EMAIL_CONFIG` and
`PX_EMAIL_CREDENTIALS`; see omnichannel-outbound's README, "Transactional email").

Links point at the app's own origin, `PX_APP_BASE_URL`, which Studio sets to the Worker's workers.dev address on deploy
(on a custom domain, set it yourself). The token is in the link's fragment, which the browser never sends to a server:
a reset link opens `/#reset-token=...`, where the page asks for the new password and posts the token in the body; a
sign-in link opens `/#magic-token=...`, where the page asks "Finish signing in" and signs in only when the user
confirms (it posts the token to `/api/auth/magic-link/confirm`).

## MCP: a second agent operates the app

public-api-keys and audit-trail are enabled, so the app serves an MCP server at `/mcp` (Streamable HTTP, JSON answers).
Its tools are the app's own API operations (`mcp-tools.json`, derived from `openapi.json` when the app is assembled): for
the `sample_usage_entries` entity, `create_sample_usage_entries`, `get_sample_usage_entries`,
`list_sample_usage_entries`, `update_sample_usage_entries` and `delete_sample_usage_entries`, plus the bricks' workspace
routes. A workspace owner or admin creates a key, then gives it to the agent:

```
curl -X POST "$APP/api/api-keys" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" -H "Content-Type: application/json" -d '{"name":"agent","scopes":["*"]}'
# MCP client config: url "$APP/mcp", header "Authorization: Bearer sk_live_…"
```

The key acts in its own workspace only, at its own role; a `["read"]` key lists and calls read tools only. Every tool call
is the same request as over HTTP (same status, same body, same checks) and is written to the audit log as
`mcp.tool_call` with the tool's name, the status and the key id. Cookies are never accepted on `/mcp`. See
`docs/mcp-on-your-app.md`.

## Using it

1. In Studio, create a project from the **Reference AI SaaS** template (or apply `reference-ai-saas.blueprint.json`).
2. Deploy preview. Studio generates `BETTER_AUTH_SECRET` and uploads the landing page with the Worker.
3. Open the preview's workers.dev address. The page loads without any access key: sign in with an emailed code, create a
   workspace and ask the AI.
4. Change the page by editing the files under `public/`, then copy them into the blueprint:

   ```
   node scripts/check-templates.ts --sync-assets --no-workerd
   pnpm format
   ```

   `pnpm studio:templates:check` fails while the blueprint's `assets` and `public/` differ. In a Studio project, the page is
   the project's `assets` (the `set_assets` op).

Because the identity is core-auth, the app is deployed in public mode: `/api/*`, `GET /healthz` and the page need no key,
and every `/api` route that needs a user answers 401 to a caller with no session. The control-plane routes (`/__px/*`, the
graph Workflow trigger), the proof routes and `/readyz` keep the access key. See "Public app mode" in `docs/live-deploy.md`.

The page talks only to its own origin, and the session lives in core-auth's `HttpOnly` cookie. core-auth also returns the
session token in the sign-up and sign-in JSON (for bearer clients); `common.js` deletes it from each parsed answer and never
keeps or stores it. Every asset is served with `Content-Security-Policy` (own origin only, `frame-ancestors 'none'`),
`X-Content-Type-Options: nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`, so keep script and styles in
files (no inline code).

A Studio project holds at most 50 asset files and 512 KiB of text (its blueprint state is one stored row); the deploy
tool's own limits (25 MiB per file, 50 MiB in all) apply to sites deployed from files.
