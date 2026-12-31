# Workers Free vs Paid

A Tangebricks app runs on your own Cloudflare account, on the Workers Free plan or on Workers Paid. This page says what
an app uses there, which Free limits it meets first, and why an app with real sign-ups belongs on Paid.

Cloudflare's numbers below were checked on 2026-12-03 against the pages named under [Sources](#sources). They change:
check them there before you rely on them.

## What an app uses

| Cloudflare product | Used by |
|---|---|
| Workers | every app: the app is one Worker |
| Static assets | the landing page of `reference-ai-saas` (`public/`) |
| D1 | every app: one database, named after the app |
| Cron Triggers | `reference-ai-saas` runs a scheduled handler every minute |
| Workers AI | the LLM gateway of `reference-ai-saas` (the `AI` binding) |
| Workflows | apps deployed by Studio: one Workflow class runs the app's stored workflow graphs |
| Durable Objects | Studio itself, not the apps it builds |

Look at your app's `wrangler.jsonc` for exactly what it binds.

### Staging and production count twice

An app made with `npm create` has two environments (see [How changes go live](how-changes-go-live.md#3-deploy-to-staging-check-it-then-deploy-production)),
and each is a Worker with its own D1 database once deployed. Against the account's limits (checked 2026-12-21):

- **Workers and D1 databases.** Each app is two Workers (`<app>` and `<app>-staging`) and two databases. Free allows
  100 Workers and 10 D1 databases per account, so five apps with both environments use every D1 database Free has.
- **Cron Triggers.** Each env's Worker has the app's cron trigger, so `reference-ai-saas` uses two of the account's
  Cron Triggers. Free allows 5 per account, Paid 1,000.
- **Timed jobs.** All of an app's timed jobs share one run a minute, and D1 on Free answers 50 queries in one run (1,000 on
  Paid). A minute with nothing due takes about 8. The first run in an app with 50 workspaces on a free plan with credits, 10 unpaid
  ones and 12 schedules would take about 500. On Free such runs fail part of the way, which Cloudflare shows as failed cron
  runs, and the next minutes finish the rest. Nothing is granted or sent twice. One dunning step takes two
  queries for each person who may manage billing: with more than about 15 of them in a workspace, the last ones may not get it on Free.
  A Worker on Free also makes at most 50 outgoing requests in one run, and a schedule with a web address takes up to three. A
  schedule also takes four queries. When more than about 10 are due in the same minute, the rest may run a minute later, or fail and
  not be repeated: give them different minutes, or use Paid.
- **Timed jobs and CPU time.** A cron run on Free gets 10 ms of CPU, and [real runs go over it](#timed-jobs-belong-on-paid).
- **Workers AI.** Staging's AI calls are billed to the same account as production's, from the same 10,000 free Neurons a
  day.
- **Restore points.** `npm run deploy` takes a D1 Time Travel bookmark before it migrates. Time Travel keeps 7 days on
  Free and 30 days on Paid: a bookmark older than that cannot be restored.

## The Free limits that matter

| Limit | Workers Free | Workers Paid |
|---|---|---|
| CPU time per HTTP request | 10 ms | 30 seconds by default, up to 5 minutes |
| CPU time per cron run | 10 ms | 30 seconds by default, up to 5 minutes; 15 minutes for a cron that runs hourly or less often |
| Requests | 100,000 a day | no daily limit (10 million a month included) |
| Subrequests per request | 50 | 10,000 |
| D1 databases per account | 10 | 1,000,000 (100,000 included) |
| D1 database size | 500 MB | 10 GB |
| D1 storage per account | 5 GB | 1 TB |
| D1 rows read | 5 million a day | 25 billion a month included |
| D1 rows written | 100,000 a day | 50 million a month included |
| Workflows: CPU per step | 10 ms | 30 seconds by default, up to 5 minutes |
| Workflows: concurrent instances | 100 | 50,000 |
| Durable Objects | SQLite-backed only, 5 GB in all | available |

What happens at a limit on Free:

- **Requests.** Past 100,000 a day, Cloudflare answers error 1027 (or skips the Worker, if the route fails open) until
  midnight UTC.
- **D1.** Past the daily reads or writes, queries fail until 00:00 UTC. Every route of the app that uses the database
  fails with them, sign-in included.
- **CPU.** A Worker may go over its CPU time now and then. One that does it all the time is stopped, a request with error 1102.
- **Workers Logs.** Logs are on by default in every app. Free includes 0.5 GB of logs and traces a day per account, kept
  7 days; past that Cloudflare stops ingesting logs until 00:00 UTC, and the app keeps serving. Paid includes 50 GB
  ingested and 10 GB-month stored per billing cycle, then $0.25 per GB and $0.10 per GB-month. To turn logs off or
  sample fewer requests, see the [observability runbook](runbooks/observability.md).

Paid has a minimum charge of $5 a month per account. Usage over what it includes is billed.

D1's other limits (row and statement size, queries per request, the 10 GB ceiling on Paid) and what to do as a database
grows toward them are on [D1 limits and temporary errors](d1-limits.md).

## Why apps with sign-up belong on Paid

Sign-in is the most CPU-hungry thing an app does.

- **Passwords.** A password hash strong enough for OWASP's minimum takes about 155 ms of CPU (core-auth's scrypt). That
  is far over Free's 10 ms. So passwords are off by default: core-auth's `authProfile` is `"free"`, and every password
  route answers 403 `PASSWORDS_DISABLED`. To allow passwords, set `authProfile: "paid"` and use Workers Paid. Its 30
  seconds of CPU per request cover the hash, and its 30 million included CPU-ms a month are about 190,000 password
  sign-ins.
- **Passwordless.** Both templates start with the `free` profile: an emailed code, a sign-in link, passkeys, or GitHub,
  Google, Microsoft and Apple. These measured about 4 to 6.5 ms of CPU each on one developer machine (the GitHub callback once
  reached 7.3 ms). The second step of a [two-factor sign-in](bricks/core-auth.md) is a request of its own, at 1 to 2 ms.
  That is under Free's 10 ms, but not far under it.

So a demo or a trial runs on Free. An app with real users signing up belongs on Paid, with room to spare per request
and no daily request cap. The measurements are in the core-auth README (`bricks/core-auth/README.md`, "Auth profiles").

When you deploy through Studio, its deploy plan reads the account's plan with the deploy token. On Workers Paid it
suggests `authProfile: paid`; it never changes the setting for you.

## Timed jobs belong on Paid

On Workers Free a cron run gets 10 ms of CPU. In a live test on 2026-12-31, with a small app that has one workspace and one
schedule, 8 of 13 successful runs took more: 11.7 ms in the middle, 4.3 at least and 18.8 at most. Cloudflare stopped none. It says that
it allows this now and then, and ends a Worker that goes over all the time. So do not count on it.

- **Where the time goes.** Cloudflare often starts the app anew for a cron run, and the code of the jobs is compiled when it is first used.
  Measured on one developer machine, the first run after a start took about 5 ms with a schedule to run and 2.4 ms with none; when the code was
  warm, 0.3 ms and 0.04 ms. `pnpm cron:cpu-bench` in this repository measures it again. A Worker with only these jobs in it, built once to
  compare, took as long, so a smaller app does not help. The work of the jobs grows with your workspaces and schedules.
- **What a stopped run does.** The jobs after that point wait for the next minute, and no credits are added twice. But a schedule of cron-alarms moves to
  its next time before its address is called. If the run is stopped in between, that call is not made and is not in the history.
- **What to do.** If your app has schedules, plan credits or dunning emails that people rely on, use Workers Paid. On Free, look at the cron
  runs of your Worker in Cloudflare's dashboard for `Exceeded CPU`.

## Workers AI

`reference-ai-saas` calls Workers AI through its LLM gateway, and the calls are billed to your Cloudflare account. The
app's own credits are separate: they are what the app charges its users, not what Cloudflare charges you.

- Every account gets 10,000 Neurons a day free, on Free and on Paid. They reset at 00:00 UTC.
- On Free, calls past that fail until the reset. On Paid, usage past it costs $0.011 per 1,000 Neurons.
- Workers AI has no local version. Under `npm run dev` the AI calls fail. With `npx wrangler login` and
  `npx wrangler dev`, they run on your account and are billed to it, even in local development.

## Sources

Checked 2026-12-03:

- Workers limits: <https://developers.cloudflare.com/workers/platform/limits/> (CPU time, requests, subrequests, error
  1027).
- Workers pricing: <https://developers.cloudflare.com/workers/platform/pricing/> ($5 minimum, included requests and
  CPU-ms).
- D1 limits: <https://developers.cloudflare.com/d1/platform/limits/>; D1 pricing:
  <https://developers.cloudflare.com/d1/platform/pricing/> (rows read and written, what happens at the daily limit).
- Workflows limits: <https://developers.cloudflare.com/workflows/reference/limits/>.
- Durable Objects limits: <https://developers.cloudflare.com/durable-objects/platform/limits/>.
- Workers AI pricing: <https://developers.cloudflare.com/workers-ai/platform/pricing/>; Workers AI in local development:
  <https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/>.
- Observability pricing (checked 2026-12-20, in effect from 2026-12-01):
  <https://developers.cloudflare.com/observability/pricing/>; Workers Logs:
  <https://developers.cloudflare.com/workers/observability/logs/workers-logs/>.
- Checked 2026-12-31: CPU time per Cron Trigger and what happens above it, on the Workers limits page above. The live test is
  described in [live-deploy.md](live-deploy.md#the-timed-jobs-drill---blueprint-timed-jobs).
- Checked 2026-12-21: Workers per account and Cron Triggers per account on the Workers limits page above (updated
  2026-12-17); D1 Time Travel retention: <https://developers.cloudflare.com/d1/reference/time-travel/> (updated
  2026-12-08).
- In this repository: `bricks/core-auth/README.md` (auth profiles, measured CPU, error 1102), the templates'
  `wrangler.jsonc`, and [live-deploy.md](live-deploy.md).
