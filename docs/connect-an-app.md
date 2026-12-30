# Connect an app by signing in to it

Studio can sign in to Discord, GitHub, Google, Slack and Stripe for your project, so your steps can use the account. The app
only accepts a sign-in from a program it knows, so you register one with it first and give Studio the client id and secret it
hands out. You do this once per app for your whole organization.

This has been tested against a stand-in for a provider, not yet with a real one. If a provider refuses the sign-in, tell us in
an issue what it says, without the secret.

## Set it up (an owner or admin)

1. In Studio, open **Connections**, choose **Connect an app**, and then **Set up** next to the app.
2. Copy the **callback address** it shows. It is the address you have Studio open at, so do this at the address your team uses.
3. In the app's developer settings, create an OAuth app (some call it an OAuth client or a web application). Paste the
   callback address where it asks for a redirect or callback address. Where it asks for scopes or permissions, allow the ones your steps need.
4. Copy the client id and the client secret into Studio and choose **Save client**. Stripe has no separate client secret: it
   takes the secret API key of the account that owns the client, so use a test key while you try it.

Studio seals the secret. Nobody sees it again, and it is sent only to the app's own token address from Studio's catalog. Agents
can't read, add or change it, and an API you import can't use it.

## Sign in (an owner, admin or builder)

Choose **Connect** next to the app, continue to the app in the new tab, and agree there. Then come back and choose **Check again**.

When the access runs out, Studio renews it with the same client the next time a step needs it.

## Change or remove a client

| You | What happens to connections made with it |
|---|---|
| save a new secret for the same client id | they go on working |
| save another client id | they work until their access runs out; then sign in again with **Re-authorize** |
| delete the client | they work until their access runs out; then somebody has to add a client and sign in again |
| move the project to another organization | the same as deleting: the new organization needs its own client |

A sign-in that somebody began before the change is refused, and nothing is connected.

## Without a client

Studio does not offer the sign-in. Save a key from the app instead: **Save a key instead** opens the form.

## Deployed apps

A sign-in made in Studio is used by Test Step and by runs in Studio. It is not copied to your deployed app, and neither is the
client. An app that keeps its own connections in `px_connections` renews them with the `clientId` and `clientSecret` stored in
that connection. To let the users of your app connect their own accounts, see
[integration-connections](bricks/integration-connections.md).
