# Running a Studio for other people

A Studio you run for yourself needs none of this. Nothing here is on until you turn it on.

Use it when other people depend on your Studio. Who may join and how much they may use is in [Sign-up controls](sign-up-controls.md).

Cloudflare's part was read in its documentation on 2026-12-31 and changes often. The links go to the current text. Each step that needs a real Cloudflare account is one you try yourself before you rely on it.

## In short

| Do this once | So that |
| --- | --- |
| Turn on the [daily clean-up](#daily-clean-up) | what has ended is deleted every day |
| Let something outside ask [`/healthz`](#is-studio-up) | you hear within minutes that Studio is down |
| Turn on [Issues with an automation](#errors) | you hear about new errors, once each |
| Set a [budget alert and spending limits](#spending) | a bad day has a known price |

## Daily clean-up

Some rows have an end: a code, a place on the waiting list, a session. From that moment they have no effect, but without this job many are deleted only when somebody happens to do something.

Add a cron trigger to `apps/studio-api/wrangler.jsonc` and deploy Studio:

```jsonc
"triggers": { "crons": ["17 3 * * *"] }
```

It then runs each day at 03:17 UTC. To turn it off again, set `"crons": []` and deploy: Cloudflare keeps the trigger when you only take the line out. A free Cloudflare account can have only a few cron triggers, which is why Studio does not take one by itself.

| What it deletes | When |
| --- | --- |
| Sign-up codes, places on the waiting list, your invitations | At their end |
| Counts of a day for the usage limits | After two days |
| Who made an organization, project or sandbox that is gone | The next day |
| Counters of the request limits | Two days after they began |
| Sessions, and the marks of a sign-in or a sign-in at another service that was not finished | A day after their end |
| Connections to Cloudflare that nobody finished: the sealed token, and the sign-in at Cloudflare too | Once they are an hour old, for up to 20 organizations and 20 sign-ins a day |
| Sign-ins with Cloudflare that were begun and not used | At their end |
| Browsers that no longer take notifications, by the date they gave, and marks of what was sent | At their end, and after a day |
| The claim of a deploy that was cut off, unless it may have changed the app | A day after its end |
| What is left of a deleted project, organization or account when that could not be finished at once: the contents of projects, Studio's sign-ins at Cloudflare, live connections | It is tried again, up to five projects, and five organizations and accounts of each kind, a day |

**Deletions without this job.** From the moment somebody deletes a project, an organization or their account, nobody can sign in to it or change anything in it, and what identifies a deleted person is gone. What may be left is the contents of its projects (the blueprint, runs, the database and encrypted secrets of its sandbox), when a part of Studio did not answer or there was too much for one request. For the same reason a live connection of a deleted person or their agents may still be open and get news of a project, and Studio may still be allowed at Cloudflare. The next deletion of an organization or project removes the contents of a few projects, and you can finish everything with `POST /api/admin/deletions/finish` (see [Sign-up controls](sign-up-controls.md#when-a-person-deletes-their-account)). If neither happens and this job is off, they stay. Somebody who deleted their account can't sign in to finish it, so if you run a Studio for other people, turn this job on.

It never touches the audit logs, invitations to an organization and suspensions: those are kept on purpose.

It works in small steps. What is too much for one day goes the next, and running it twice does no harm. Each run writes one line, `{"event":"daily_clean_up", ...}`, with how many rows went. When a part fails, the others are still done and the run counts as failed, under **Cron Events** of the Worker in the Cloudflare dashboard.

If the log says that Cloudflare did not confirm the end of an unfinished sign-in, Studio has deleted its own copy but may still be allowed at Cloudflare. Only the person who began it can take that away, in their Cloudflare account.

## Is Studio up?

`GET /healthz` on the `studio-api` Worker answers:

- `200` with `{"status":"ok"}` when Studio runs and its database answers;
- `503` with `{"status":"failing"}` when the database fails or takes more than 5 seconds.

Anybody can open it. It says nothing more, and it asks the database with one very small query about once in 5 seconds for each running copy of the Worker, however often it is called. Only a copy that has no recent answer yet asks for every request until it has one.

It cannot tell you by itself that Studio is down, so something outside has to ask it, once a minute:

- **Cloudflare Health Checks**, when your Studio has its own domain on a Pro plan or higher. Point one at `/healthz`, expect `200`, and add the "Health Checks status notification". See [Health Checks](https://developers.cloudflare.com/health-checks/).
- **Any uptime service** otherwise. One that is not on Cloudflare also notices when Cloudflare itself has trouble. It needs only the address, no key.

Let it tell you after two failed checks in a row, and again when Studio is back. Then one short hiccup wakes nobody, and one outage is two messages.

Add Cloudflare's own "Incident Alerts" notification too. It is on every plan, and tells you when the trouble is not yours.

## Errors

Cloudflare's [Issues](https://developers.cloudflare.com/workers/observability/issues/) finds errors of a Worker and puts the same ones together. Studio needs no code for it. It is a beta, free for now.

1. In `apps/studio-api/wrangler.jsonc` add this and deploy. It needs wrangler 4.134.0 or later. The setting has to stay in the file: a deploy without it turns Issues off.

   ```jsonc
   "observability": { "enabled": true, "issues": { "enabled": true } }
   ```

2. In the dashboard open **Issues**, then **Automations**, then **Add automation**. Choose **Occurrence threshold** and a number, for example 5. Choose where it goes: a chat, a webhook or an incident tool.
3. Add a second automation with **Recurrence after inactivity**, for example one day.

The first tells you once for each issue, when it has happened that many times, and not again for each later one. The second tells you when an issue comes back. So the same trouble does not send a hundred messages.

It counts exceptions, answers of 500 and above, and errors Studio writes to its log. Studio writes no email address, key or message of a person there on purpose. An error's own text can still hold more, for example the name of a project, so send alerts only to a place that your operators alone can read. The logs themselves hold the address of each request and are kept some days, so name them in your privacy notice.

Try it before you rely on it: make an automation with the threshold 1, and run it by hand from an issue.

## Spending

What costs you money in a hosted Studio:

| What | Why |
| --- | --- |
| Workers | Each request to Studio, to a sandbox, and to an open sandbox app |
| Durable Objects | Each project and each sandbox is one: requests, the time it is awake, rows, stored data |
| D1 | Studio's own database: rows read and written, stored data |
| Logs | Above what your plan includes |
| Email | Sign-up codes and invitations, when you turned them on |

Apps that people deploy to their own Cloudflare account are paid for there.

Look at **Billing**, then **Billable Usage**, once a week, and at `usage` in `GET /api/admin/sign-up`, which names who uses most.

**A warning.** On **Billable Usage** choose **Create budget alert** and give an amount and an address. Cloudflare sends one email in a billing period when the account's usage passes it. It stops nothing, and it can come some time after the usage. It is for pay-as-you-go accounts, not for a contract. See [Budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/).

**A stop.** Under **Billing**, **Spend Management**, set a monthly limit for Workers and one for Durable Objects. See [Spending limits](https://developers.cloudflare.com/billing/manage/spend-management/). Know what it does:

- It is for the whole account, not only Studio. **Everything** on Workers in that account stops, your other Workers too. Give Studio an account of its own.
- Studio is then down until the next billing period, or until you raise the limit or turn it off. Visitors see Cloudflare's error 1103. Nothing is deleted.
- Set it well above a normal month, and the budget alert well below it, so that you hear first.
- A limit made in the dashboard has no address for its warnings at 80 % and 100 %. The page above says how to add one.

**What Cloudflare cannot cap.** The limits cover only Workers and Durable Objects. D1, stored data, logs, email and the plan itself go on. The limits are not exact either: counting and stopping take time, so a bill can be higher than the limit.

**What Studio stops by itself:** a sandbox ends 7 days after its last deploy, takes at most 10,000 requests a day and holds at most 25 MB. With `PX_STUDIO_LIMITS`, the [usage limits](sign-up-controls.md#usage-limits) bound how many there are.

**What you stop by hand,** from mild to strong:

1. Lower the numbers in `PX_STUDIO_LIMITS`. Only new things are refused.
2. [Suspend](sign-up-controls.md#suspend-a-person-or-an-organization) the person or organization that uses most. Their sandboxes stop too.
3. `PUT /api/admin/switches/sign_ups` with `{"stopped": true}`: no new accounts.
4. `PUT /api/admin/switches/deploys` with `{"stopped": true}`: no new sandboxes and deploys. Running ones go on until their 7 days are over.
