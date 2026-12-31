# When something goes wrong with your Studio

For the people who run a Studio for others. Find your case, do the steps in order, and stop when "It is over when" is true.

| What happened | Go to |
| --- | --- |
| Nobody can open Studio | [Studio is down](#studio-is-down) |
| Data is wrong or gone for many people | [Go back to an earlier moment](#go-back-to-an-earlier-moment) |
| Somebody else has a person's account or token | [A stolen account or token](#a-stolen-account-or-token) |
| One of Studio's own keys got out | [A key leaked](#a-key-leaked) |
| Somebody uses sandboxes for spam, phishing or mining | [Misuse of sandboxes](#misuse-of-sandboxes) |
| The bill climbs | [The bill climbs](#the-bill-climbs) |

Write down from the first minute what you see and do, with times. You need it for [telling people](#whom-to-tell).

## Before the first bad day

- Be two operators, both in `PX_PLATFORM_OPERATORS`, with accounts made on the first day. An account that is younger than the moment you go back to is gone afterwards.
- Keep the text of every key in a password manager. See [Keys](running-a-studio.md#keys).
- Have the Cloudflare sign-in of the account at hand, and a copy of the repository with your `apps/studio-api/wrangler.jsonc`.
- [Practise](#practise) once.
- Have a status page that does not run on Cloudflare. Most uptime services include one, and it is enough. Put its address where people find it when Studio is down.

## How to send the requests

**A command** runs in `apps/studio-api`.

**A request** such as `POST /api/admin/...` needs you signed in to Studio as an operator. Open Studio in a browser at the address that also serves its API, sign in, open the console of the developer tools (F12) and paste this once:

```js
send = async (method, path, body) => {
  const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await res.text();
  const answer = text.startsWith("{") ? JSON.parse(text) : text;
  console.log(res.status, answer);
  return answer;
};
```

Then for example: `await send("GET", "/api/admin/sign-up")`. After you load the page again, paste it again.

## Close Studio

Closed, Studio answers only `/healthz`, signing in and out, and the operator routes. Everybody else gets "closed for a short time". Sandboxes answer nobody. Nothing is deleted. Apps in people's own Cloudflare accounts keep running.

```sh
pnpm exec wrangler secret put PX_STUDIO_CLOSED      # type: on
pnpm exec wrangler secret delete PX_STUDIO_CLOSED   # opens it again
```

It works within about a minute. It is a setting and not a switch in the database, so it stays closed when you go back to an earlier moment. Do not use `wrangler rollback` while Studio is closed: an older version was not closed.

## Studio is down

1. Open `/healthz` on Studio's address.
   - No answer, or a page from Cloudflare: look at [Cloudflare's status](https://www.cloudflarestatus.com/). If the trouble is theirs, tell people and wait. Error 1103 is your own [spending limit](running-a-studio.md#spending): raise it.
   - `503` and `failing`: the database does not answer. Look at Cloudflare's status, then at the database `studio-db` in the dashboard.
   - `200` and `ok`: Studio runs. Go to step 2.
2. Do people see "closed for a short time"? Somebody set `PX_STUDIO_CLOSED`. Find out why before you take it away.
3. Did you deploy or change a setting just before? See `pnpm exec wrangler deployments list`, and go back with `pnpm exec wrangler rollback`. This changes the code and the settings, not the data. Do not go back past a [key you replaced](running-a-studio.md#replace-an-encryption-key), and not past a version that added a kind of Durable Object: Cloudflare refuses that.
4. Otherwise look at **Issues** or **Logs** of the Worker in the dashboard, or run `pnpm exec wrangler tail`.

**It is over when** `/healthz` answers `ok`, and you can sign in and open a project.

## Go back to an earlier moment

This puts **all of Studio's database** back: for everybody, not for one organization. What people did since then is lost. Use it only when the damage is worse than that. If one project's blueprint is wrong, its people go back to an earlier version in the project's history instead.

You can go back 7 days on a free Cloudflare plan and 30 on a paid one.

**Do not open Studio before step 8.** Going back gives everybody back what they had then: tokens that were revoked work again, removed members are members again, suspended people are not suspended, old passwords work, and people who deleted their account are in the database again. Steps 2 and 5 take that away again.

1. **[Close Studio](#close-studio).** Wait 5 minutes, so that deploys that run now can end.
2. **Save who has access now.** Take the last moment when all was well, in UTC, and use it in all steps:

   ```js
   list = await send("GET", "/api/admin/restore/access-list?since=2026-12-31T09:00:00Z");
   copy(JSON.stringify(list));
   ```

   Paste it into a file and save it. It holds ids and the hashes of passwords changed since then. Keep it to yourself, do not change it, and delete it when all is over. It is good for one day, and only for the moment you gave or a later one. To go back further, undo step 3 first and take a new list. If this does not work because the database is too damaged, read [When the list is wrong](#when-the-list-is-wrong).
3. **Go back:**

   ```sh
   pnpm exec wrangler d1 time-travel restore studio-db --timestamp=2026-12-31T09:00:00Z
   ```

   **Write down the bookmark it prints as the previous one.** With it you can undo this step: `pnpm exec wrangler d1 time-travel restore studio-db --bookmark=<previous bookmark>`.
4. **Sign in again,** with the password you had at that moment, and load the page again. If you replaced one of Studio's keys after that moment, set the old one as its `_OLD` key now. See [Replace an encryption key](running-a-studio.md#replace-an-encryption-key).
5. **End all access.** Paste the helper again, then put the saved text in place of the dots. The first request only shows what would happen, under `would`:

   ```js
   list = ...;
   await send("POST", "/api/admin/restore/end-access", { list });
   ended = await send("POST", "/api/admin/restore/end-access", { list, confirm: "end all access" });
   ```

   Look at `would` before you send the second one: are these the people and connections you expect to lose access? If far too many, read [When the list is wrong](#when-the-list-is-wrong). While it answers `202`, keep the answer and send it again. When it says `finished: true`, everybody is signed out, you too. **Copy the answer into a file.** [What it did](#what-ending-all-access-does) is below.
6. **Sign in again,** with your newest password. For each project under `projectsMadeSince` that somebody needs, [put it back](#projects-made-since) now. Then close the live connections: `await send("POST", "/api/admin/restore/close-connections", {})`. While `next` is not null, send it again with `{ after: "<next>" }`. If `failedProjects` was not 0, begin again with `{}`.
7. **See what does not fit:** `await send("POST", "/api/admin/restore/check", {})`. While `finished` is false, send it again with `{ after: "<next>" }`. It changes nothing. Each finding says what to do. It knows only projects that are in the database, and no list of findings is a promise that all is well.

   Then finish the deletions: `await send("POST", "/api/admin/deletions/finish")`, again while it answers `202`. This deletes for good what had been deleted before. **Do it only after you put back the projects in step 6.**
8. **[Open Studio](#close-studio)** and [tell people](#whom-to-tell). They sign in again. Agents need new tokens. Invitations have to be sent again.

**It is over when** the check gives only findings you know about, and somebody who is no operator can sign in and open a project.

### What ending all access does

Without a list, `{ confirm: "end all access" }` signs everybody out and ends every agent token, open invitation, approval, sign-up code and sign-in that has begun. People you had invited are on the waiting list again. You can use it at any time, also when Studio is open. Send `close-connections` after it.

With the list it also:

- takes out members who had been removed, and gives the others the role they had when you took the list;
- removes ways to sign in that had been removed, and puts changed passwords back;
- disconnects Cloudflare accounts that had been disconnected;
- suspends again who was suspended, and sets the switches again;
- deletes again the accounts, organizations and projects that had been deleted (`peopleDeleted`, `organizationsDeleted`, `projectsDeleted`), as the people themselves had asked for. An operator can delete an account in no other way;
- takes out a project whose name another one has now (`projectNamesUsedAgain`). The later one is under `projectsMadeSince`;
- marks each app that was deployed since, so that the next deploy sends everything again.

With the list as you saved it, it never gives access to somebody who did not have it. `look` names what you decide about:

| Field | What to do |
| --- | --- |
| `suspendedOnlyInRestored` | You had ended these suspensions. End them again |
| `membersToInviteAgain` | They joined since. Ask an owner to invite them again. If their account is new too, they sign up again |
| `organizationsWithoutOwner` | Nobody can manage them. The saved list says under `members` who was an owner. [Make that person one](#an-organization-without-an-owner) |
| `projectsMadeSince` | See below |
| `organizationsMadeSince` | They are gone, and their projects can't be opened. Their people make them again. See [What cannot be brought back](#what-cannot-be-brought-back) |

### Projects made since

Their contents are still there, but the database does not know them. **They are deleted as soon as somebody makes a project with that name.** To put one back, take the three values from `projectsMadeSince`:

```sh
pnpm exec wrangler d1 execute studio-db --remote --command "INSERT INTO projects (project_id, org_id, unique_id, current_revision, semantic_hash, updated_at) VALUES ('<project>', '<organization>', '<uniqueId>', 0, '', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
```

Do this only when the organization is still there, so not for one under `organizationsMadeSince`. Its people then save their secrets, connect their services and deploy again.

### An organization without an owner

Take the organization and the person from the list you saved: only somebody who is `owner` there. The person needs an account in the database.

```sh
pnpm exec wrangler d1 execute studio-db --remote --command "INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES ('<organization>', '<person>', 'owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT DO UPDATE SET role = 'owner'"
```

### What is not as it was

- Secrets and connections that were changed since have their old value, and those that were deleted are back. Ask people to look at theirs. A sign-in with Cloudflare or another service may have to be done again.
- Apps in people's own Cloudflare accounts were not touched. If one was deployed since, Studio's history does not show it. Ask people to deploy again.
- Logs of what was done since are gone, also the operator log.
- The waiting list and your own invitations are as they were then. If somebody asked you to remove them, remove them again.
- A Studio that you updated since then brings the database up to date by itself at the first request.

### What cannot be brought back

The contents of a project (its blueprint, versions and proposals) and its sandbox are not in this database. Going back does not change them, and cannot bring them back:

- A project that was deleted is lost, also when its name is back.
- An organization made since is lost with its projects: nobody can reach them any more.
- A sandbox that ended is lost with its data. A deploy makes a new, empty one.
- Contents of a project that broke: its people can go back to an earlier version in its history. Cloudflare keeps 30 days of such an object, but only the program itself could ask for them, and Studio does not do that.

### When the list is wrong

- **The accident deleted memberships, ways to sign in or Cloudflare connections.** Then the list has the hole too, and would take them away again. `would` in step 5 shows it. Studio asks once more when it is more than half (`ACCESS_LIST_DOUBTFUL`): add `removals` with the number it names only when that is right. If the list is wrong, send `end-access` without it.
- **`ACCESS_LIST_NOT_FITTING`:** the list is older than a day, or you went back further than the moment you gave for it. Undo with the previous bookmark, take a new list, and go back again. If a new list for the right moment is refused too, send `end-access` without it.
- **You could not take a list.** Send `end-access` without it.
- **The database has been put back already.** Undo it with the previous bookmark, take the list, and go back again. It is worth it.

Without the list Studio cannot know who had lost access. Everybody is signed out and every token is ended, but **removed members, old roles, old passwords and disconnected Cloudflare accounts are back, suspensions are gone, and deleted accounts, organizations and projects are there again.** Before you open: suspend again who you remember. When you open: ask every owner to look at their members at once, and everybody who changed a password since to change it again. Projects made since are named nowhere, and are deleted when somebody uses their name.

If the database can still be read at all, save at least who was deleted before you go back:

```sh
pnpm exec wrangler d1 execute studio-db --remote --json --command "SELECT kind, id, at FROM studio_deletions" > deleted.json
```

Without the full list an operator cannot delete an account for somebody. Those people sign in and delete it once more, so write to them: they have a right to it, and you have to see that it is done. Until then you can suspend the account, but end that before they sign in to delete it.

## A stolen account or token

**An agent token:** its owner, or an owner or admin of the organization, revokes it in Studio under the agent tokens. It ends at once. Then they look at the project's history for changes that are not theirs.

**An account:**

1. Suspend it: `await send("POST", "/api/admin/suspensions", { person: { email: "person@example.com" }, reason: "Account taken over" })`. It ends their access, their tokens and their live connections at once. Nothing is deleted.
2. Talk to the person another way than by the email address of the account. Make sure that it is them, and that their email or GitHub account is theirs again.
3. **Before you end the suspension,** end what is signed in and all agent tokens of the person. Ending the suspension would make them work again. Take the person's `id` from the answer of step 1:

   ```sh
   pnpm exec wrangler d1 execute studio-db --remote --command "DELETE FROM \"session\" WHERE \"userId\" = '<id>'"
   pnpm exec wrangler d1 execute studio-db --remote --command "UPDATE studio_mcp_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE revoked_at IS NULL AND (user_id = '<id>' OR id IN (SELECT id FROM studio_suspensions WHERE kind = 'token' AND person = '<id>'))"
   ```

   Then look for a way to sign in that somebody else added:

   ```sh
   pnpm exec wrangler d1 execute studio-db --remote --command "SELECT \"id\", \"providerId\", \"accountId\", \"createdAt\" FROM \"account\" WHERE \"userId\" = '<id>'"
   ```

   Ask the person about each. `credential` is the password. Delete one that is not theirs: `DELETE FROM \"account\" WHERE \"id\" = '<id of the row>'`, sent the same way.
4. While you talk to them, end the suspension (`POST /api/admin/suspensions/undo` with the same `person`). They sign in and at once change the password, in the console with the helper above:

   ```js
   await send("POST", "/api/auth/change-password", { currentPassword: "...", newPassword: "...", revokeOtherSessions: true });
   ```

   Until they have done it, somebody who knows the old password can sign in too, so do it together and look at the sessions once more after it. If they do not know it and nobody else reads their mail, they set a new one with **Forgot your password?** on the sign-in page, which works only after the suspension has ended. Whoever signs in only with GitHub has none here, and secures the GitHub account.
5. They make new agent tokens, look at the members of their organizations, and replace at the service itself every secret and Cloudflare token the account could use.

**An operator's account:** take the id out of `PX_PLATFORM_OPERATORS` and deploy, before all else. An operator cannot be suspended while the id is there. Then look at `log` in `GET /api/admin/sign-up`, and at the suspensions and switches.

**You do not know which accounts:** [close Studio](#close-studio), send `end-access` without a list, then `close-connections`, then open it. Everybody signs in again.

**It is over when** the person works again, and nothing new in the history is not theirs.

## A key leaked

Do the steps under [When a key leaked](running-a-studio.md#when-a-key-leaked). If you must gain time first, [close Studio](#close-studio).

**It is over when** the leaked key is nowhere in use any more, and those whose secrets may be known have replaced them.

## Misuse of sandboxes

1. Find out whose it is. `usage` in `GET /api/admin/sign-up` names who uses most, when you have set `PX_STUDIO_LIMITS`. For the address of a sandbox app, look for its id (`sbx-...`):

   ```sh
   pnpm exec wrangler d1 execute studio-db --remote --command "SELECT org_id, project_id FROM studio_sandboxes WHERE sandbox_id = '<id>'"
   ```

2. Suspend the organization: `await send("POST", "/api/admin/suspensions", { organization: { id: "<org_id>" }, reason: "Phishing in a sandbox" })`. Its sandboxes stop. If `failed` or `failedProjects` in the answer is not 0, send it again.
3. Suspend the person too, or they make another organization.
4. If more keep coming: stop new accounts with `await send("PUT", "/api/admin/switches/sign_ups", { stopped: true })`, and new sandboxes with `await send("PUT", "/api/admin/switches/deploys", { stopped: true })`. The second stops everybody's deploys.
5. To stop every sandbox at once, [close Studio](#close-studio).
6. Keep what you need as proof before anything is deleted. A sandbox deletes itself after its 7 days, also when it is suspended.

**It is over when** the address answers that the preview is stopped, and nothing new appears for a day. Undo the switches with `{ stopped: false }`.

## The bill climbs

1. Look at **Billing**, **Billable Usage** in Cloudflare: which product, since when?
2. Look at `usage` in `GET /api/admin/sign-up`: who? It is `null` when `PX_STUDIO_LIMITS` is not set.
3. Stop it, from mild to strong, with the list under [What you stop by hand](running-a-studio.md#spending). The strongest is to [close Studio](#close-studio): then a request costs next to nothing.
4. If you have no spending limit yet, [set one](running-a-studio.md#spending).

**It is over when** the usage of a full day is normal again. The numbers come late, so look again the next day.

## Whom to tell

| Who | When |
| --- | --- |
| The other operator | At once |
| Everybody, on the status page | When Studio is down or closed for more than a few minutes, and again when it is over |
| The people concerned, by email | When somebody else may have seen or changed their data, when data is lost, or when they have to do something. As soon as you know what they should do; do not wait for the full story |
| A lawyer, or your data protection authority | At once when somebody else may have seen personal data |

**You may have a duty to report, and the time for it can be very short**: in many countries a few days from the moment you noticed. Whether you have to, whom, and what to say is for a lawyer or the authority to decide, not this page. Ask early.

```text
Subject: Tangebricks Studio on <date>: what happened, and what to do

On <date>, from <time> to <time> (UTC), <what people noticed, in one sentence>.

What it means for you: <what is lost, or what somebody may have seen. If you don't know yet, say so.>

What you should do: <for example: sign in again, make new agent tokens, replace the key of ..., deploy your app again.>

What we did: <one or two sentences.> We will write again by <date and time>.

Questions: <address>
```

## Practise

Do this once before other people depend on your Studio, and again after bigger changes. Never on the Studio people use.

1. Deploy a second Studio with another name and another database. Give the database a name that ends in `-staging`, for example `studio-db-staging`.
2. See that Cloudflare's restore works, and how long it takes, from the repository's root:

   ```sh
   pnpm ops:restore-drill --target-db <database id> --expect-name studio-db-staging --env-file <file outside the repository> --label studio-staging
   ```

   It makes a table of its own, goes back, checks that everything is as before and removes the table. It writes its result into `evidence/`: do not commit that. The [runbook](runbooks/d1-restore.md#automated-restore-drill-opsrestore-drill) says what the file must hold.
3. Make an operator and four more people. Make an organization with two of them as members, two projects with a few changes, an agent token, and deploy one project to the sandbox. Write down the time in UTC. Wait two minutes.
4. Now remove a member, revoke the token, suspend a person, let another delete their account, delete one project, make a new one, and deploy again.
5. Start a clock. Do the steps under [Go back to an earlier moment](#go-back-to-an-earlier-moment), with the name of this database.
6. Check: the removed member cannot open the organization, the token does not work, the suspended person is suspended, the deleted account and project are gone, the new one opens after you put it back.
7. Stop the clock. Write down how long it took, and what was unclear. Then delete the second Studio and its database.

The same drill runs without Cloudflare, as a test: `pnpm exec vitest run apps/studio-api/test/restore.test.ts`.
