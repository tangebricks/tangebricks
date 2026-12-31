# Running a Studio for other people

A Studio you run for yourself needs none of this. Nothing here is on until you turn it on.

Use it when other people depend on your Studio. Who may join and how much they may use is in [Sign-up controls](sign-up-controls.md).

**Something is wrong right now?** Go to [When something goes wrong](bad-days.md).

Cloudflare's part was read in its documentation on 2026-12-31 and changes often. The links go to the current text. Each step that needs a real Cloudflare account is one you try yourself before you rely on it.

## In short

| Do this once | So that |
| --- | --- |
| Turn on the [daily clean-up](#daily-clean-up) | what has ended is deleted every day |
| Let something outside ask [`/healthz`](#is-studio-up) | you hear within minutes that Studio is down |
| Turn on [Issues with an automation](#errors) | you hear about new errors, once each |
| Set a [budget alert and spending limits](#spending) | a bad day has a known price |
| Read [Moving to a newer version](#moving-to-a-newer-version) before each update | nothing is deleted or refused that you did not expect |
| Read [When something goes wrong](bad-days.md), and practise it once | a bad day is a list of steps |
| Put the text of every [key](#keys) in a password manager | you can replace a key without anybody losing a secret |

## Moving to a newer version

Studio brings its database up to date by itself when the new version is first used. There is no command to run, and opening
it again changes nothing. This was tried with databases that 0.4.0 and 0.6.0 had filled: people, projects, saved keys, agent tokens,
deployments and the activity log were all still there and worked.

1. Keep the same [keys](#keys). With other ones, saved keys and tokens can't be opened.
2. Read **Breaking** in the [changelog](../CHANGELOG.md). When you come from 0.6 or older with the [daily clean-up](#daily-clean-up) on, set
   [how long runs and logs are kept](#how-long-run-data-is-kept) first: the first clean-up deletes what is older.
3. Deploy Studio and open it.
4. In each project, look at **Upgrades** on the Deploys page and read what changes. The new brick versions come with the next
   change to the project: make one, deploy Preview, confirm the bricks with a breaking change, and promote. The apps keep running
   as they are until then.

A project that has not changed since its last deploy can't be deployed again before that. The answer is
`BUILD_SOURCE_MISMATCH` and nothing is uploaded: its stored build is for the older bricks. Any change to the project is
enough, such as the name of a workflow step.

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
| Invitations to an organization that were answered, withdrawn or ran out | 30 days after that. For those that restoring the database withdrew: 30 days after the restore |
| Counts of a day for the usage limits | After two days |
| Who made an organization, project or sandbox that is gone | The next day |
| Counters of the request limits | Two days after they began |
| Sessions, and the marks of a sign-in or a sign-in at another service that was not finished | A day after their end |
| Connections to Cloudflare that nobody finished: the sealed token, and the sign-in at Cloudflare too | Once they are an hour old, for up to 20 organizations and 20 sign-ins a day |
| Sign-ins with Cloudflare that were begun and not used | At their end |
| Browsers that no longer take notifications, by the date they gave, and marks of what was sent | At their end, and after a day |
| The claim of a deploy that was cut off, unless it may have changed the app | A day after its end |
| Runs with their steps, logs, and request and queue counts that are older than the project's settings | See [How long run data is kept](#how-long-run-data-is-kept) |
| What is left of a deleted project, organization or account when that could not be finished at once: the contents of projects, Studio's sign-ins at Cloudflare, live connections | It is tried again, up to five projects, and five organizations and accounts of each kind, a day |

**Deletions without this job.** From the moment somebody deletes a project, an organization or their account, nobody can sign in to it or change anything in it, and what identifies a deleted person is gone. What may be left is the contents of its projects (the blueprint, runs, the database and encrypted secrets of its sandbox), when a part of Studio did not answer or there was too much for one request. For the same reason a live connection of a deleted person or their agents may still be open and get news of a project, and Studio may still be allowed at Cloudflare. The next deletion of an organization or project removes the contents of a few projects, and you can finish everything with `POST /api/admin/deletions/finish` (see [Sign-up controls](sign-up-controls.md#when-a-person-deletes-their-account)). If neither happens and this job is off, they stay. Somebody who deleted their account can't sign in to finish it, so if you run a Studio for other people, turn this job on.

It never touches the audit logs and suspensions: those are kept on purpose. [What Studio stores](what-studio-stores.md) lists every table and how long it is kept.

While you [replace a key](#replace-an-encryption-key), it also encrypts up to 1,000 saved values a day with the new one.

It works in small steps. What is too much for one day goes the next, and running it twice does no harm. Each run writes one line, `{"event":"daily_clean_up", ...}`, with how many rows went. When a part fails, the others are still done and the run counts as failed, under **Cron Events** of the Worker in the Cloudflare dashboard.

If the log says that Cloudflare did not confirm the end of an unfinished sign-in, Studio has deleted its own copy but may still be allowed at Cloudflare. Only the person who began it can take that away, in their Cloudflare account.

### How long run data is kept

Each project has settings for this on its page Settings, Data retention. **If nobody changed them, runs go after 14 days and logs after 7.** So the first clean-up of a Studio that was in use before deletes everything older than that, in every project. If somebody needs more, let them set it first: up to 90 days for runs and 30 for logs. You can't get deleted runs back, except by restoring the whole database.

- The days count from the end of a run. Its steps, with their input and output, go with it.
- The days for logs also count for request counts and queue counts.
- A run that has not ended stays until Studio has heard nothing of it for 90 days. If such a run goes on later, its next report makes a new record.
- A deleted run can't be opened or run again from a step. Studio says that it no longer exists. What was pinned from it stays.
- The API can set other days for `preview` and `production`. Studio does not know the environment of older runs, or of runs an app reports without saying it. For those the longest of the project's settings counts.
- Without the clean-up nothing of this is deleted. The settings page says when old data of the project was last deleted, or that it was not.
- One run of the clean-up does up to 150 projects, those that waited longest first, and fewer when there is a lot to delete.
- If a workspace of an app is known to Studio only from its runs, Studio stops accepting its name for new runs and tests once they are gone, until the app reports a run again.

The same page has a switch for the input and output of steps in production, and a list of extra keys to hide. Both count for everything Studio stores from then on: runs in Studio, tests of a step, pinned outputs, reports of deployed apps, what Studio reads from them, and logs. What was stored before stays as it is until its days are over.

- An extra key hides the value of every field with that name, also in error texts and in data that was shortened. In a text Studio can't always see where a value ends, so it leaves out the rest of the line, or of the text. It knows `"name": value`, `name: value`, `name = value` and `name => value`, and no other form.
- A run whose step data was left out can't be run again from a later step. Run the whole workflow instead.
- If the app that reports a run does not say whether it is preview or production, Studio treats it as production. Its logs then count as preview for how long they are kept. An app that Studio deploys says it from its next deploy on; another app says it with a variable `PX_ENV`.

**These settings do not reach a deployed app.** It keeps its runs in its own database, in its owner's Cloudflare account, and Studio deletes nothing there. An app with scheduled jobs deletes its own runs after 14 days, or after the days in its variable `PX_RUN_RETENTION_DAYS` (7 or more), counted from the end of the run. A run that never ended, because it crashed, goes after 90 days without a new step. The app does this once an hour and in pieces: 250 step events, because D1 on the Free plan writes 100,000 rows a day, or twice what the app wrote in the last hour when that is more, up to 5,000. So old data from before the first clean-up can take days to go. An app without scheduled jobs deletes none. To leave step data and keys out there too, set `PX_CAPTURE_STEP_IO_IN_PROD` to `false`, with `PX_ENV` set to `production`, and `PX_ADDITIONAL_REDACT_KEYS` to the keys with commas between them.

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
   "observability": { "enabled": true, "logs": { "enabled": true, "invocation_logs": false }, "issues": { "enabled": true } }
   ```

2. In the dashboard open **Issues**, then **Automations**, then **Add automation**. Choose **Occurrence threshold** and a number, for example 5. Choose where it goes: a chat, a webhook or an incident tool.
3. Add a second automation with **Recurrence after inactivity**, for example one day.

The first tells you once for each issue, when it has happened that many times, and not again for each later one. The second tells you when an issue comes back. So the same trouble does not send a hundred messages.

It counts exceptions, answers of 500 and above, and errors Studio writes to its log. Studio writes no email address, key or message of a person there on purpose. An error's own text can still hold more, for example the name of a project, so send alerts only to a place that your operators alone can read.

**Keep `"invocation_logs": false`.** Otherwise Cloudflare writes one log entry for each request and keeps it for up to 7 days, with the page address, the browser and the full network address of the person. It is on unless you switch it off. Without it you lose the list of all requests with their answers, so you can't look up one request that went well. What Studio writes to its log and errors that nobody caught are not request logs. Cloudflare does not say in its documentation whether an error keeps the details of its request, so look at one of your own. The logs that remain are kept some days too: name them in your privacy notice.

Try it before you rely on it: make an automation with the threshold 1, and run it by hand from an issue.

## Keys

Studio has a few keys of its own. Everything your people save, such as tokens, passwords and API keys, is stored encrypted with them.

**Keep the text of each key in a password manager from the day you make it.** Cloudflare never shows a secret again. Without the text of the old key you cannot replace it: everybody would have to save their secrets again.

| Key | What it is for |
| --- | --- |
| `PX_VAULT_KEY` | Encrypts saved secrets, the OAuth clients of organizations and the status keys of connected projects |
| `PX_CONN_KEY` | Encrypts the connections of projects to other services |
| `PX_TOKEN_KEK` | Encrypts the Cloudflare tokens and Cloudflare sign-ins |
| `PX_TELEMETRY_SECRET` | Makes the secrets that Studio and each deployed app know each other by |
| `BETTER_AUTH_SECRET` | Signs the sign-in cookies |
| `VAPID_PRIVATE_KEY` | Signs notifications. See [Push keys](push-vapid-keys.md#rotation) |

If `PX_CONN_KEY` was not set, connections were encrypted with `PX_VAULT_KEY`. If that was not set either, `BETTER_AUTH_SECRET` was used, for saved secrets too. When you set the own key later, nothing becomes unreadable, but the older values still need the other key until you do step 3 below.

### Replace an encryption key

This is for `PX_VAULT_KEY`, `PX_CONN_KEY` and `PX_TOKEN_KEK`. Studio keeps working, and nothing is lost at any point. Do one after the other, and finish one before you replace the same key again.

1. Set the old key under a second name: the same name with `_OLD` at the end. Only then set the new key. The other way round, saved values cannot be read in the time between. In `apps/studio-api`:

   ```sh
   pnpm exec wrangler secret put PX_VAULT_KEY_OLD   # paste the text of the key you have now
   pnpm exec wrangler secret put PX_VAULT_KEY       # paste a new one, for example from: openssl rand -base64 32
   ```

   From now on new values are encrypted with the new key, and old ones can be read with either. `PX_TOKEN_KEK_VERSION` can stay as it is.

2. **Wait an hour.** A deploy or a run that began before the change knows only the old key. If its values are encrypted with the new one while it works, it fails and has to be started again. Then see what is left: `GET /api/admin/keys`, signed in as an operator (`PX_PLATFORM_OPERATORS`). It changes nothing. `notReplacedYet` names an `_OLD` key whose text is still what new values are encrypted with: the new key is not set yet.

3. Encrypt the old values again with the new key: `POST /api/admin/keys/reseal`. One call does up to 1,000 values. Repeat it until `left` is 0. You can stop at any time and go on later, and calling it twice at once does no harm. The [daily clean-up](#daily-clean-up) does the same each day while an `_OLD` key is set, so do not begin just before it runs. Each call is in the operator log.

4. **Do step 3 once more the next day.** Work that began before the change may have saved a value with the old key after you looked.

5. When the answer names the `_OLD` key under `notNeeded`, take it away: `pnpm exec wrangler secret delete PX_VAULT_KEY_OLD`.

The answer in full:

| Field | Meaning |
| --- | --- |
| `moved` | Values this call encrypted again |
| `left` | Values that still need an older key |
| `stillNeeded` | The settings with those older keys. Do not change or delete them yet |
| `notNeeded` | `_OLD` keys that are set and that nothing uses any more |
| `unreadable` | Values that no key you have set can open. They were not changed. If you still have the key they were saved with, set it as the `_OLD` key. If not, their owners have to save them again |
| `tables` | The same numbers for each table |

Keep the text of the old key in your password manager for as long as you may go back to an older copy of the database (7 days on a free Cloudflare plan, 30 on a paid one): that copy still needs it. If you do go back, start again at step 1. Rolling the Worker back to a version from before the change brings its old keys back too, so deploy again instead.

If a key is wrong or missing, Studio never deletes or changes a value because of it, and with the right key everything is there again. Until then:

- a deploy to a Cloudflare account that needs a saved secret is refused with `SECRET_UNREADABLE`. A sandbox and a run go on without the secret, and the step that needs it fails;
- a Cloudflare token gives `TOKEN_TAMPERED`, `KEK_VERSION_NOT_FOUND` or "Missing required secret PX_TOKEN_KEK";
- Studio writes a line with `SECRET_UNREADABLE` to its log for saved secrets, connections and status keys.

Tell people not to save their secrets again before you have looked for the key. A connection that somebody checked in the meantime shows an error until it is checked once more.

### The other keys

**`PX_TELEMETRY_SECRET`.** Each deployed app holds secrets that were made from it. When you replace it, apps keep working for the people who use them. But until an app is deployed again, Studio refuses the reports of its runs and cannot fetch them.

To avoid that, set the old one as `PX_TELEMETRY_SECRET_OLD` first, as in step 1 above. Studio then accepts both. Ask your people to deploy each app again, in preview and in production. `appsToDeploy` in `GET /api/admin/keys` says how many environments may still hold the old secrets. An environment counts until Studio has a record that says otherwise, also after a deploy that failed halfway. An app left behind in a Cloudflare account that its project no longer uses is not counted, and Studio cannot deploy it again. The next deploy sends the app its new secrets by itself. When the number is 0, delete `PX_TELEMETRY_SECRET_OLD`.

**`BETTER_AUTH_SECRET`.** There is no second key for it. When you replace it:

- everybody signed in with a browser has to sign in again. A program that sends its session token in the `Authorization` header can go on until that session ends, a day at most. To end these at once too: `pnpm exec wrangler d1 execute studio-db --remote --command 'DELETE FROM "session"'`. Agent tokens are not affected;
- codes sent by email in the last minutes stop working. People ask for a new one;
- a suspended person whose account was deleted can make a new account with the same address. For somebody whose account still exists, suspend them once more after the change: that keeps their address out again;
- with usage limits on, what somebody used before they deleted their account no longer counts for a new account with the same address;
- the code for a network address in the activity log changes, so entries from before and after can't be compared by it;
- **if `PX_VAULT_KEY` was not set, saved secrets were encrypted with it.** Look at `GET /api/admin/keys` first. If `stillNeeded` names `BETTER_AUTH_SECRET`, do step 3 before you replace it. If `PX_VAULT_KEY` is not set at all, set a new one now, and the old text of `BETTER_AUTH_SECRET` as `PX_VAULT_KEY_OLD`. Then go on with step 2.

### When a key leaked

An encryption key alone opens nothing: somebody also needs a copy of the database. Whoever had both has the secrets themselves, and no new key changes that.

1. **Stop the leak first.** Take away the access it came from: a Cloudflare API token, a person's account, a file or a log. Otherwise the new key leaks too.
2. **Replace the key**, as described above. Do it for every key that was in the same place. Do not leave out the old key to be faster: without it nobody's secrets can be read, and it protects nothing, because the values in a stolen copy stay as they are.
3. **Decide whether the database may have been copied too.** Somebody who could read the key in your Cloudflare account could read the database as well. If you cannot rule it out, treat every value as known:
   - `PX_TOKEN_KEK`: everybody makes a new Cloudflare token and deletes the old one at Cloudflare, or disconnects a Cloudflare sign-in and signs in again;
   - `PX_CONN_KEY`: every connected service gets a new key, or its access is ended there and connected again;
   - `PX_VAULT_KEY`: every saved secret is replaced at the service it is for, and saved again. Apps get the new values with their next deploy. The OAuth clients and the status keys too.

   Only the owners can do this. Tell them what happened, what to replace and by when. In many countries you must also tell an authority within a few days.
4. **`PX_TELEMETRY_SECRET`**: whoever has it may be able to act as Studio towards an app, which includes reading its data, and may send Studio false reports. A new key helps an app only from its next deploy, so have them all deployed again quickly, production first. While `PX_TELEMETRY_SECRET_OLD` is set, false reports are still taken. If that is worse for you than missing reports, do not set it, or delete it early.
5. **`BETTER_AUTH_SECRET`**: replace it at once and end all sessions, as described above.
6. Do the steps to the end: finish step 4 and 5 of "Replace an encryption key", so that the leaked key is nowhere in use.

What replacing a key at once costs:

| Key | Cost |
| --- | --- |
| An encryption key, with the old one as `_OLD` | Nothing stops. If you do not wait in step 2, a deploy or run that is under way may fail |
| An encryption key, without the old one | Every value it encrypted is unreadable until you set the old one |
| `PX_TELEMETRY_SECRET`, with the old one as `_OLD` | Nothing stops, but each app has to be deployed again |
| `PX_TELEMETRY_SECRET`, without the old one | Studio gets no reports from an app until it is deployed again |
| `BETTER_AUTH_SECRET` | Everybody signs in again |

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
