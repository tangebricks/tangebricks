# Trial backend

A small Worker that lets a person try a real tangebricks app without an account. It makes a temporary Cloudflare account,
deploys one fixed template (`reference-ai-saas`) into it, and gives the visitor the address and a link to keep the app.
The app never runs in our account. Unclaimed, Cloudflare deletes it after 60 minutes.

**It is off.** New trials are refused until `TRIALS_ENABLED` is exactly `true` and both secrets, the page's origin and both
limits are set. Turning the switch off stops new trials, and no account is made for one that has not got that far. Trials
that are ready can still be read until they expire.

## HTTP interface

Every answer is JSON with `cache-control: no-store`. A browser's `Origin` must be in `ALLOWED_ORIGINS`.

The page makes a **session key** for each trial: 32 random bytes from `crypto.getRandomValues`, in base64url (43 characters).
It sends it as `Authorization: Bearer <key>` on every `/v1/trial` request. The key is the only way to the trial, and it
cannot be recovered: keep it in `sessionStorage`, never in an address. A new trial needs a new key.

| Request | Answer |
| --- | --- |
| `GET /v1/config` | `{ enabled, templates, cloudflareTerms: { termsOfService, privacyPolicy }, turnstile: { siteKey, action } }` |
| `POST /v1/trial` with `{ template, turnstileToken, acceptCloudflareTerms: true, acceptTrialTerms: "<version>" }` | `202` and the trial. Sent again with the same key, it answers the trial that is there |
| `GET /v1/trial` | The trial. Ask about once a second while `state` is `working` |
| `GET /v1/trial/codes` | `{ codes: [{ email, code, sentAt }] }`, newest first. The app allows about 30 reads a minute, so ask every 3 seconds at most |
| `POST /v1/trial/forget` | The person has claimed the app, or is done with it: our copies of its link and key are deleted now. The trial then answers `claimed` |

The trial:

```jsonc
{
  "state": "ready", // working, ready, failed, expired or claimed
  "template": "reference-ai-saas",
  "createdAt": "2026-12-29T10:00:00.000Z",
  // Always these eight, in this order. `waiting`, `running`, `done` or `failed`:
  // a step changes only when that work really began or ended.
  "steps": [{ "id": "solve_challenge", "status": "done", "startedAt": "...", "finishedAt": "..." }],
  // create_account, create_database, add_tables, upload_files, upload_app, publish_address, check_address
  "expiresAt": "2026-12-29T11:00:00.000Z", // ready only, as are the three below
  "secondsLeft": 3540,
  "app": { "url": "https://...", "aiAvailable": true },
  "claim": { "url": "https://..." },
  "error": { "code": "busy", "message": "..." } // failed only
}
```

`error.code` is `trials_off`, `busy`, `deploy_failed`, `address_not_ready` or `interrupted`. A refused request answers
`{ error: { code, message } }`: `bad_request` and `terms_not_accepted` (400), `origin_not_allowed` and `bot_check_failed`
(403), `not_found` (404, also for a wrong key), `not_ready`, `terms_changed` and `key_used` (409: that trial is over, make a new key), `address_limit` and `hourly_limit` (429),
`app_unreachable` (502), `trials_off` and `unavailable` (503).

The page must link both of Cloudflare's documents from `/v1/config` and send `acceptCloudflareTerms: true` only after the
visitor accepts them. `acceptTrialTerms` is the version of our own terms that the page showed (`src/legal.ts` in the
[Try page](../trial-web/README.md)); any other than `TRIAL_TERMS_VERSION` is refused. The Turnstile widget must use the given `action`.

Cloudflare does not tell us when an app is claimed. The page must call `/v1/trial/forget` when the visitor says they have
claimed it; otherwise our copies stay, sealed, until the hour is over.

**Anyone with the claim link can take the app.** The page must show it only to the visitor and never send it to analytics.

## How it keeps its promises

- **One account a trial.** The deploy is one run in the trial's Durable Object and is never resumed. A run found half done
  has died, and the trial ends as `interrupted`. The request that makes the account is sent once, whatever it answers.
- **The account token is never stored.** It and the app's sign-in secret exist only in that run's memory.
- **The claim link and outbox key** are written once, when the app is ready, together with the alarm that deletes them. They
  are sealed with `TRIAL_SEAL_KEY` and the visitor's session key together, and only that key's hash is kept, so a stolen
  copy of the storage does not open them. They are deleted at expiry, at `forget`, and after a failure nothing was written.
- **Limits.** One Durable Object counts trials for the last hour, in all and per address (an IPv6 /48 counts as one), in one
  synchronous transaction. It stores a keyed hash of the address, for an hour. If it cannot answer, the trial is refused.
- **Acceptance.** The same transaction records when the visitor accepted, for which trial, the version of our terms and
  the addresses of Cloudflare's two documents. It is kept for 90 days.
- **Logs** hold fixed words, step names, status numbers and Cloudflare's error numbers. Request logging is off.
- **Ready** means the address answered for 10 seconds without one miss. A new address can refuse TLS for more than a minute,
  then alternates with 404s. It is given up after five minutes, and the whole run after ten.

## Deploying

It needs **Workers Paid**. The proof of work takes about 2 seconds of CPU at today's difficulty and up to about 35 at
Cloudflare's ceiling; the Free plan allows 10 ms. `limits.cpu_ms` is set to 300000.

[Putting the Try page live](../../docs/try-page-go-live.md) has every step: the secrets, the bot check, the rate limiting rule
(nothing in the code limits reads with made-up keys), the switch, a check, and how to remove it all. The switch and the site key are
given with `--var`, so a plain `pnpm run deploy`, which builds the template from this commit first, always leaves trials off.

`test/` runs it in workerd against a fake of Cloudflare's API. It has not been run against the real one from a Worker.
