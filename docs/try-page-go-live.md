# Putting the Try page live

For whoever runs the Try page. It has two Workers in one Cloudflare account: the page
([apps/trial-web](../apps/trial-web/README.md), static files) at `try.tangebricks.com`, and its backend
([apps/trial-api](../apps/trial-api/README.md)) at `try-api.tangebricks.com`. Follow the steps in order. Nobody can start a trial
before step 7.

You need Workers Paid and the domain `tangebricks.com` in the same account. To use other addresses, change `routes` in both
`wrangler.jsonc` files and `ALLOWED_ORIGINS` in the backend's.

Run every command in the root of this repository, on an up-to-date `main` with Node.js 24 or later and the
packages installed (`pnpm install`). On Windows, use Command Prompt: PowerShell may refuse `npx` and `pnpm`, and its `curl` is another
program. Values in
`<...>` are yours. Never commit them.

## 1. Sign in

```sh
npx wrangler login
npx wrangler whoami
```

If `whoami` lists more than one account, set `CLOUDFLARE_ACCOUNT_ID` to the right one in this terminal before you go on.

## 2. Make the bot check

In the dashboard, open Turnstile and add a widget:

- Name: `tangebricks-try`
- Hostname: `try.tangebricks.com`, and no other
- Mode: Managed
- Pre-clearance: no

Keep its site key (public) and its secret key (secret).

## 3. Deploy the backend, switched off

```sh
pnpm --filter @tangebricks/trial-api run deploy
```

It builds the template app, makes the Worker `tangebricks-trial-api` with its two Durable Object classes, and makes the DNS record
and certificate of `try-api.tangebricks.com`. Add `--dry-run` at the end to see what it would upload and change nothing.

## 4. Set the two secrets

```sh
node -p "require('crypto').randomBytes(32).toString('hex')"
npx wrangler secret put TRIAL_SEAL_KEY --config apps/trial-api/wrangler.jsonc
npx wrangler secret put TURNSTILE_SECRET_KEY --config apps/trial-api/wrangler.jsonc
```

Paste the random value for `TRIAL_SEAL_KEY` and the widget's secret key for `TURNSTILE_SECRET_KEY`. Nobody needs the random value again.
A new `TRIAL_SEAL_KEY` makes ready trials unreadable, so before you change it, switch trials off and wait an hour.

## 5. Add the rate limiting rule

The backend limits new trials itself. This rule stops floods of other requests. In the dashboard, open the domain
`tangebricks.com`, then Security, then Security rules, and create a rate limiting rule:

| Field | Value |
| --- | --- |
| Name | `Try page backend` |
| When incoming requests match | URI Path starts with `/v1/` |
| Counted by | IP address |
| Requests | `60` |
| Period | 10 seconds |
| Action | Block |
| Duration | 10 seconds |

A page with a running trial asks about once a second, so 60 leaves room for several people behind one address. These values fit the
Free plan for domains, which allows one such rule, no longer times, and the path but not the host name. So the rule also covers `/v1/` on
your other sites on this domain. On a paid plan, add the host name `try-api.tangebricks.com` to the match.

## 6. Build and deploy the page

Make the file `apps/trial-web/.env.live.local`. Git ignores it.

```sh
VITE_TRIAL_API=https://try-api.tangebricks.com
VITE_TRIAL_OPERATOR_NAME=<name of the person or company responsible>
VITE_TRIAL_OPERATOR_CONTACT=<email address or https address>
VITE_TRIAL_OPERATOR_COUNTRY=<country>
```

These three appear on every screen, in the terms and in the privacy notice. Without them the build stops.

```sh
pnpm --filter @tangebricks/trial-web run deploy
```

It makes the Worker `tangebricks-try`, which holds only static files, and the DNS record and certificate of `try.tangebricks.com`.
`--dry-run` works here too.

Open `https://try.tangebricks.com`. It must say "Trials are switched off right now". Read `/terms` and `/privacy`: your name, contact and country must
be right. Look at the source of `/privacy` in the browser too: your contact must be there in plain text, and no script. If Cloudflare
hid it, switch off Email Address Obfuscation for the domain, and Web Analytics for this host if it added a script.

The page sets its own Content-Security-Policy from `VITE_TRIAL_API`: it may load its own files and Cloudflare's bot check, and talk to
the backend. The backend answers only the origins in `ALLOWED_ORIGINS`, which is `https://try.tangebricks.com`. You set neither by hand.

Search engines are told not to list the page. When you want them to, add `VITE_TRIAL_SEARCH=allow` and deploy the page again.

## 7. Switch trials on

```sh
pnpm --filter @tangebricks/trial-api run deploy --var TURNSTILE_SITE_KEY:<site key> --var TRIALS_ENABLED:true
```

Give both values on every later deploy. A deploy without them switches trials off. Do not deploy while somebody's trial is being
set up: it can end that trial as "interrupted".

## 8. Check it

```sh
curl https://try-api.tangebricks.com/v1/config
curl -i -H "Origin: https://example.com" https://try-api.tangebricks.com/v1/config
```

The first must say `"enabled":true` and show the site key. The second must answer 403.

Then start one trial in the browser. It makes one real temporary account, which Cloudflare deletes after an hour.

1. The eight steps finish. The last one can take a few minutes.
2. The app opens, and a sign-in code appears on the page.
3. Do not claim it, unless you want to keep it. An hour later the page says that the trial has ended, and the app's address no longer
   answers.

`npx wrangler tail --config apps/trial-api/wrangler.jsonc` shows the log lines while you do this.

## Limits

`TRIALS_PER_HOUR` (10) and `TRIALS_PER_ADDRESS_PER_HOUR` (2) are in `apps/trial-api/wrangler.jsonc`. Cloudflare does not publish how many
temporary accounts one service may make, so raise them slowly. Many trials that end as `busy` mean Cloudflare refuses accounts.

## Switch it off

The fastest way: in the dashboard, open `tangebricks-trial-api`, then Settings, then the variables, set `TRIALS_ENABLED` to `false` and
deploy. Or run step 3 again. New trials stop at once. Both ways deploy the Worker, so a trial that is being set up at that moment
can end as "interrupted". Trials that are ready stay readable until their hour is over.

## Update it

1. Switch trials off (step 3) and wait 15 minutes, so that nobody's setup is running.
2. Deploy the page (the last command of step 6).
3. Switch trials on (step 7), which also deploys the new backend.

Always deploy both. When the terms have changed and only one side is new, every start is refused with "Our terms have changed".

## Remove everything

1. Switch trials off and wait an hour, so that no visitor loses a trial.
2. Delete both Workers. This also deletes the Durable Objects with the records of accepted terms. Cloudflare keeps its recovery
   history for up to 30 days.

   ```sh
   npx wrangler delete --config apps/trial-web/wrangler.jsonc
   npx wrangler delete --config apps/trial-api/wrangler.jsonc
   ```

3. In the domain's DNS records, check that `try` and `try-api` are gone, and delete them if not. Their certificates stay under
   SSL/TLS, then Edge Certificates, until you delete them.
4. Delete the rate limiting rule and the Turnstile widget.

Claimed apps are in other people's accounts and are not touched.

## What it costs

| What | Cost |
| --- | --- |
| Workers Paid | The plan's monthly price, if the account does not have it yet |
| Backend: requests, CPU time, Durable Objects | Inside what Workers Paid includes at these limits. A trial uses about 2 seconds of CPU time, and a few minutes of one Durable Object |
| Page: static files | Free |
| Two custom domains with certificates | Free |
| Turnstile widget | Free |
| One rate limiting rule | Free |
| The temporary accounts | Free. They belong to Cloudflare, then to whoever claims them |
