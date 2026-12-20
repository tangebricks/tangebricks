# Email: sign-in mail that reaches real inboxes

Sign-in codes, sign-in links and password-reset links are email. An app made with `npm create @tangebricks` sends them
through the `omnichannel-outbound` brick, and out of the box that brick has no email provider: every mail is stored in
the app's own D1 database (the **outbox**) and delivered to nobody. That is fine on your machine, where
`npm run dev` prints each sign-in code in its terminal. A deployed app in that state cannot sign anyone in by emailed
code. Set up a provider before real users try to sign in.

## Is mail being delivered?

Open your app's `/readyz` (locally `http://localhost:8787/readyz`, deployed `<your workers.dev address>/readyz`). Its
`email` field says how mail goes out:

| `email` | What it means |
|---|---|
| `{ "provider": "outbox", "delivered": false, "warning": "sign-in email is stored in the outbox, not delivered; set PX_EMAIL_PROVIDER" }` | No provider: mail is stored, not sent. |
| `{ "provider": "cloudflare", "delivered": true }` | A provider is set up and mail is sent through it. |
| `{ "provider": "cloudflare", "delivered": false, "problem": "EMAIL_BINDING_MISSING" }` | A provider is chosen but cannot send; nothing is sent (it never falls back to the outbox). |

The `email` field never changes `/readyz`'s status code or its `ok` and `checks` fields: the outbox is a valid state
for local work and previews. It holds no secret and no address. `delivered: true` means the app hands mail to the
provider; whether it lands in the inbox also depends on your sender domain (below).

## Choose a provider

| Provider | `PX_EMAIL_PROVIDER` | What you need | Cost |
|---|---|---|---|
| Outbox (the default) | unset or `outbox` | nothing | free; delivers nothing |
| Cloudflare Email Sending | `cloudflare` | a domain on Cloudflare DNS, onboarded to Email Sending, and a `send_email` binding | see [Cost](#cost) |
| ZeptoMail | `zeptomail` | a ZeptoMail account, a verified sender domain there, and its Send Mail token | ZeptoMail's pricing |

Cloudflare Email Sending is the shortest path: the app already runs on Cloudflare, the binding needs no API key, and
there is no third-party account. Use ZeptoMail if your domain's DNS is not on Cloudflare.

## Set up Cloudflare Email Sending

1. **Onboard a sender domain.** The domain's DNS must be on Cloudflare, in the same account as the app. In the
   Cloudflare dashboard, go to **Compute** > **Email Service** > **Email Sending**, select **Onboard Domain**, pick the
   domain and let Cloudflare add the DNS records (see [the sender domain](#the-sender-domain-spf-dkim-and-dmarc)). The
   records usually take 5 to 15 minutes to work, and up to 24 hours. Use a subdomain such as `mail.example.com` if the
   main domain already sends mail through another service.
2. **Add the binding.** Add one line to the app's `wrangler.jsonc`, at the top level beside `"d1_databases"`:

   ```jsonc
   "send_email": [{ "name": "EMAIL" }],
   ```

   The name must be `EMAIL`. The templates do not have this line yet, because we have not confirmed that a Worker
   with the binding still deploys on an account where Email Sending was never turned on. Cloudflare's docs say the
   deploy checks neither the sender domain nor an Email Sending permission on the API token, but they do not say what
   happens on such an account.
3. **Set the two settings** on the deployed Worker (in the app's folder):

   ```sh
   npx wrangler secret put PX_EMAIL_PROVIDER   # type: cloudflare
   npx wrangler secret put PX_EMAIL_FROM       # type an address on the onboarded domain, e.g. noreply@mail.example.com
   ```

   No `PX_EMAIL_CREDENTIALS` is needed. To show a sender name, also set `PX_EMAIL_CONFIG` to `{"fromName":"Acme"}`.
   They are not secret, so you may put them under `"vars"` in `wrangler.jsonc` instead.
4. **Deploy** (`npm run deploy`) and open `/readyz`: `email` should be `{ "provider": "cloudflare", "delivered": true }`.
5. **Sign in** with a real address you can read. On Workers Free, that address must be a verified destination
   address first (see [Cost](#cost)).

If a send fails, the Worker's log line names the binding's error code, prefixed with `CLOUDFLARE_`, for example
`CLOUDFLARE_E_SENDER_DOMAIN_NOT_AVAILABLE` (the domain is not onboarded in this account),
`CLOUDFLARE_E_EMAIL_SENDING_NOT_READY` (onboarding is not finished; try again later) or
`CLOUDFLARE_E_RECIPIENT_PLAN_RESTRICTED` (Workers Free, and the recipient is not a verified address). The full list is
in Cloudflare's [Workers API reference](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/).

## Set up ZeptoMail

1. Create a ZeptoMail account, add and verify your sender domain there (ZeptoMail shows the DNS records to add), and
   create a Send Mail token for a mail agent.
2. Set four settings on the Worker:

   | Name | Value |
   |---|---|
   | `PX_EMAIL_PROVIDER` | `zeptomail` |
   | `PX_EMAIL_FROM` | an address on the verified domain |
   | `PX_EMAIL_CONFIG` | `{"region":"com"}`: the end of your ZeptoMail API domain (`com`, `in`, `eu`, ...) |
   | `PX_EMAIL_CREDENTIALS` | `{"apiKey":"<Send Mail token>"}`, with `npx wrangler secret put` (it is a secret) |

3. Deploy and check `/readyz`: `{ "provider": "zeptomail", "delivered": true }`.

## The sender domain: SPF, DKIM and DMARC

Mail providers such as Gmail and Outlook check three DNS records before they trust mail from your domain. Without them,
sign-in mail goes to spam or is rejected.

- **SPF** (a TXT record) lists the servers allowed to send mail for the domain.
- **DKIM** (a TXT or CNAME record) publishes a public key; the sending service signs each mail with the matching
  private key, so the receiver can tell the mail was not changed and really came from a sender you allowed.
- **DMARC** (a TXT record at `_dmarc.<domain>`) tells receivers what to do with mail that fails SPF and DKIM (nothing,
  quarantine, or reject) and where to send reports.

When you onboard a domain to Cloudflare Email Sending, Cloudflare adds the SPF and DKIM records for it (on the
`cf-bounce` subdomain, for example `cf-bounce.example.com` and `cf-bounce._domainkey.example.com`), plus a DMARC
record with `p=reject` if the domain has none. If other services already send mail for the domain, check that a strict
DMARC policy does not block them. ZeptoMail shows the records to add when you add the domain there.

To check the records, look them up from any computer:

```sh
nslookup -type=txt _dmarc.example.com
nslookup -type=txt cf-bounce.example.com
```

or open a received mail in Gmail, choose **Show original**, and look for `SPF: PASS`, `DKIM: PASS` and `DMARC: PASS`.

## Cost

Cloudflare Email Sending (from Cloudflare's pricing page, December 2026):

- **Workers Free**: sending is free, but only to verified destination addresses in your account. Add one under
  **Email Routing** > **Destination addresses** in the dashboard (Cloudflare mails it a link to confirm). That is
  enough to try sign-in yourself, not for real users.
- **Workers Paid**: sends to any address. 3,000 emails a month are included per account, then $0.35 per 1,000.

An app with sign-up already belongs on Workers Paid (see [Workers Free vs Paid](workers-free-vs-paid.md)), so real
sign-in mail needs no other paid product. Check [Cloudflare's pricing page](https://developers.cloudflare.com/email-service/platform/pricing/)
for the current numbers.

## Test locally with the outbox

Locally you do not need a provider. An app made by `npm create @tangebricks` has `PX_DEV_PRINT_SIGNIN_CODES=true` in
`.dev.vars`, so `npm run dev` prints each sign-in code in its terminal
(`Sign-in code for you@example.com: 123456`). Every mail, links included, is also in the outbox: read it with the
`POC_ACCESS_KEY` from `.dev.vars`, as [Where is my sign-in code?](troubleshooting.md#where-is-my-sign-in-code) shows.

Keep `PX_EMAIL_PROVIDER` out of `.dev.vars` so local mail stays in the outbox. Under `npm run dev`, wrangler only
simulates a `send_email` binding (Cloudflare's docs say it logs the mail and writes it to local files, not sends it);
we have not checked how the simulated binding answers the app, so the outbox is the tested local path. Cloudflare's
`"remote": true` option on the binding sends real mail during local development; leave it off unless you mean to.

## When users don't get the email

See [Users don't get the sign-in email](troubleshooting.md#users-dont-get-the-sign-in-email).
