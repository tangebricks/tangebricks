# Let people connect Cloudflare by signing in

People connect their own Cloudflare account to Studio so that it can deploy their apps there. By default they paste an API token. If you run a Studio for other people, you can also let them sign in at Cloudflare and choose an account. For that, your Studio needs its own OAuth client at Cloudflare.

Without the two settings below nothing changes: Studio offers the API token only. With them, **Connect Cloudflare** in Studio opens with **Sign in with Cloudflare**, and pasting a token is the second way.

We have tested this against a stand-in for Cloudflare, not yet against the real one. What we could not check is listed under [Not tried yet](#not-tried-yet). Try it on your own account before you offer it to anyone.

## Register the client

You need the role Super Administrator, Administrator or OAuth Client Write on the Cloudflare account that will own the client.

1. In the Cloudflare dashboard, select the account, then **Manage Account** > **OAuth clients** > **Create client**.
2. Fill in the form:

   | Field | Value |
   | --- | --- |
   | Client name | The name of your Studio. People see it when they are asked to give access. |
   | Grant type | Authorization code. If the form also offers a refresh token, choose that too. |
   | Token authentication method | `client_secret_post`. Studio sends the secret in the body of its request. |
   | Redirect URL | `https://<your Studio's address>/api/cloudflare/sign-in/callback` |

   Use the address people have in their browser when they use Studio. Add one redirect URL for each address.
3. Select the scopes in the next section and leave all of them required.
4. Create the client. Save its id and its secret now: Cloudflare does not show the secret again.

Studio needs the refresh token. When Cloudflare gives none, Studio ends the sign-in and says that it is not set up correctly.

**Keep the client private at first.** Only members of the account that owns it can then use it, which is enough to try everything on your own account. For people with other accounts it must be public. Cloudflare then asks for a logo, a client URL and proof that the domain of that URL is yours. **Making a client public cannot be undone.**

## The scopes

Studio asks for these and for nothing else. The first four are the rights an API token for Studio needs too.

| Scope | Why |
| --- | --- |
| `account-settings.read` | To show which account is connected. |
| `workers-scripts.write` | To upload an app, and to set its secrets, schedules, workflows and address. |
| `d1.write` | To make the app's database, change its tables and go back to an earlier state of it. |
| `queues.write` | To make and remove the app's queues. |
| `offline_access` | To renew the access when it ends, so people do not have to sign in for each deploy. |

If the dashboard does not offer one of them, a client can also be made or changed through Cloudflare's API. `GET https://api.cloudflare.com/client/v4/oauth/scopes` lists every scope.

## The two settings

Set both on the `studio-api` Worker:

```sh
wrangler secret put PX_CLOUDFLARE_OAUTH_CLIENT_ID
wrangler secret put PX_CLOUDFLARE_OAUTH_CLIENT_SECRET
```

With only one of them, the sign-in stays off.

To change the secret, use **Rotate client secret** in the client's menu. A client can have two secrets, so set the new one in Studio first and then delete the old one at Cloudflare.

## Turn it off

Remove either setting. Nobody can start a new sign-in then. Accounts that are connected already keep working only until their access ends, because Studio cannot renew it. People then see a sentence that asks them to connect Cloudflare again, with an API token.

Studio needs the settings to tell Cloudflare that an access has ended. So ask people to disconnect before you remove them, or to revoke the access at Cloudflare. A new client id has the same effect as turning the sign-in off for everyone who connected with the old one.

## What Studio stores

- The access token and the refresh token, encrypted in the same way as a pasted API token, with a key of their own that `PX_TOKEN_KEK` protects. They are in no answer, log or audit entry.
- The account the person chose, the rights they gave, who connected it and when, when the access ends, and the client id.
- For a sign-in that has begun: who began it, in which session and for what, until it is finished. It can be used once, within ten minutes. Studio deletes an unused one when the next sign-in begins, or in the [daily clean-up](running-a-studio.md#daily-clean-up) when that is on.
- Until the person chooses an account: the names and ids of the accounts they let Studio into. The page ends the sign-in when the person stops or goes to another page. A reload keeps it, and so does closing the tab. A sign-in without a choice can no longer be used after an hour. Studio ends it, here and at Cloudflare, in the daily clean-up or the next time someone in the organization opens its Cloudflare connections or begins a sign-in.

A sign-in works for the chosen account only, even when the person let Studio into more.

## Take the access away

- **In Studio:** disconnect the account. Studio deletes the tokens and tells Cloudflare. If Cloudflare does not confirm it, Studio says so and links to the page where you end it yourself.
- **At Cloudflare:** open [Manage OAuth authorizations](https://dash.cloudflare.com/?to=/profile/access-management/authorization) in your profile and revoke Studio. Studio notices it at its next request, deletes the tokens and asks to connect again. An app that is already deployed keeps running.

An administrator of a Cloudflare account can keep public apps out of it under **Manage Account** > **Members** > **Settings** > **Public OAuth App access**. This stops new sign-ins, not the ones that exist.

## Not tried yet

Cloudflare's guides do not say these things, and we have not seen them on a real account:

- How long an access token and a refresh token last. Studio reads the time from Cloudflare's answer.
- Whether the dashboard's form offers the refresh token and every scope above.
- Whether listing the person's accounts needs no other scope than `account-settings.read`.
- Whether a renewal ends the old access token. Studio works either way.
- Whether revoking one sign-in leaves another sign-in of the same person alive.
- What happens to existing sign-ins when a client is deleted.

Cloudflare's own pages: [create a client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/), [how the sign-in works](https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/), [what people see and can take back](https://developers.cloudflare.com/fundamentals/oauth/authorizing-an-application/).
