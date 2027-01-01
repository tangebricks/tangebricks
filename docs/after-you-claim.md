# After you claim your trial app

You started an app on the tangebricks [Try page](../apps/trial-web/README.md) and moved it into your own Cloudflare account. This is what to do next. The
page shows the same steps, but only until you close its tab.

You have to claim within 60 minutes of the start. Opening Cloudflare's page is not enough: finish every step there, up to the
Claim button and its answer.

## Find the app

- It keeps its address and its data.
- It sits in an account of its own in your Cloudflare login, with a random two-word name, on the Free plan.
  [What the Free plan allows](workers-free-vs-paid.md).
- In the [Cloudflare dashboard](https://dash.cloudflare.com), choose that account. Open Workers & Pages, then
  `tangebricks-trial`. You see the app's address there too.
- If the dashboard says "No access. You don't have permission to view this page", wait a minute and refresh.

## Replace its two secrets

We made two secrets when we set the app up. Replace both, so that only you hold them. Keep this order: replacing the
sign-in secret signs everyone out, and the next sign-in needs a code that only the codes key can read.

1. `POC_ACCESS_KEY` opens the list of sign-in codes.
2. `BETTER_AUTH_SECRET` protects the sign-ins.

If you turned on two-factor sign-in in the app, turn it off before you replace `BETTER_AUTH_SECRET` and on again after it. The
new secret makes your authenticator's codes stop working.

### In a terminal

You need [Node.js](https://nodejs.org) 22.19 or later. On Windows, use Command Prompt: PowerShell may refuse these commands. Work in
an empty folder.

1. Sign in with the Cloudflare login you claimed the app with. If a later command asks which account, pick the one with the
   two-word name.

   ```sh
   npx wrangler login
   ```

2. Make two random values: run this twice. Save the first in a password manager.

   ```sh
   node -p "crypto.randomUUID()+crypto.randomUUID()"
   ```

3. Replace the codes key. Paste the first value when it asks.

   ```sh
   npx wrangler secret put POC_ACCESS_KEY --name tangebricks-trial
   ```

4. Replace the sign-in secret. Paste the second value.

   ```sh
   npx wrangler secret put BETTER_AUTH_SECRET --name tangebricks-trial
   ```

### In the dashboard

1. Open the app, then Settings, and find "Runtime variables and secrets".
2. Both secrets are already in the list. That is right: they hold the values we made. You give them new ones.
3. Click the pencil beside `POC_ACCESS_KEY`, not the red bin: the bin deletes it. Put in a long random value, such as one from a
   password manager. Keep a copy, and save or deploy the change. Until then the old key still works.
4. Do the same with `BETTER_AUTH_SECRET` and a different value.

## Sign in again

The app still cannot send email. Ask it for a code, then read the code with your own key. Put your app's address and your first
value in this command, without the `<` and `>`:

```sh
curl "https://YOUR-APP-ADDRESS/api/message-outbox?limit=5" -H "x-poc-key: <your POC_ACCESS_KEY>"
```

## Turn on what the trial left out

- **Email.** Set it up before you invite anyone. This app has no project folder on your computer, so of the two ways in the
  [email guide](email.md) only ZeptoMail fits. Set its four values with `npx wrangler secret put` and add
  `--name tangebricks-trial` each time.
- **The scheduled job.** The app has one. It gives workspaces their plan's monthly credits on time, even when nobody opens the
  app. In the app's Settings, far down the page, under "Trigger events", find "Cron triggers". Click Add and enter `* * * * *`
  (every minute).

## Change how it works

The claimed app has no source project. To change the code, [make your own project](quick-start.md). It starts empty, without what
you typed in the trial.
