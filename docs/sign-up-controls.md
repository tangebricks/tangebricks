# Sign-up controls for a Studio you run for other people

A Studio you run for yourself needs none of this. Everything here is off until you set it, and then a Studio works as before.

Use it when people you do not all know can reach your Studio: it decides who may make an account, asks for a confirmed email address, keeps bots out, limits how much each person can use, lets you suspend a person or an organization, and gives you two switches for a bad day.

How to keep such a Studio running, with alerts, a daily clean-up and a limit on what it costs, is in [Running a Studio for other people](running-a-studio.md).

## Settings

Set these on the `studio-api` Worker.

| Setting | What it does |
| --- | --- |
| `PX_SIGN_UP_MODE=invite-only` | Only an invited address can make an account. Anyone else can join the waiting list and nothing more. Needs a confirmed address too, so it turns that on. |
| `PX_VERIFIED_EMAIL=required` | Anyone may sign up, but only with an address they can read email at. An account made before you set this must confirm its address before it changes, runs or deploys anything, and Studio shows only that step until then. Reading through the API still works. The same holds for its agent tokens. |
| `PX_EMAIL_FROM` and an `EMAIL` binding | Studio sends its codes, and the invitations of its operators, through Cloudflare Email Sending. Set up the domain of the address there, and add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc`. |
| `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (a secret) | A Cloudflare Turnstile bot check on sign-up and the waiting list. Sign-in with GitHub has no bot check of its own. Set it for any Studio that strangers can reach: without it, one person with many network addresses can use up the daily request limit below. |
| `PX_STUDIO_LIMITS` | How much one person, one organization and the whole Studio may use. See [Usage limits](#usage-limits). |
| `PX_STUDIO_CONTACT` | How a suspended person, or one who forgot their password where your Studio can't send email, reaches you: an email address, a link or a short sentence. Studio shows it as text. Not needed: without it Studio only says that the account is suspended. |
| `PX_STUDIO_CLOSED` | Any text but `off` closes Studio for everybody but its operators, for example while you put its database back. See [Close Studio](bad-days.md#close-studio). |
| `PX_TERMS_URL`, `PX_TERMS_VERSION`, `PX_PRIVACY_URL`, `PX_LEAST_AGE` | Your terms and privacy policy. See [Terms and privacy policy](#terms-and-privacy-policy). |
| `PX_PLATFORM_OPERATORS` | The user ids, separated by commas, of the people who may use the operator routes below. |

A value of `PX_SIGN_UP_MODE` that Studio does not know counts as `invite-only`, so a typing mistake does not open your Studio.

Without a way to send email, invite-only and confirmed addresses work only for people who sign in with GitHub, and only when GitHub has confirmed their address. The form then says that this Studio cannot send email yet. People who already have an account with a password cannot confirm it either, so set up email first if you have any.

Make your own account first and put its id in `PX_PLATFORM_OPERATORS`. Then turn on invite-only. The operator routes below work before your own address is confirmed; the rest of Studio asks you to confirm it.

## How a person joins

1. They give their email address, and pass the bot check if you have one.
2. Studio answers the same for every address. An invited address gets a code by email. An address with an account gets a note that it has one. Any other address goes on the waiting list.
3. With the code, they choose a name and a password. The code works once, for 15 minutes, and five wrong tries end it.

With GitHub there is no code: GitHub says that the address is confirmed. A person who is not invited goes on the waiting list and is told so.

Somebody who knows an invited address can ask for codes for it, or use up the five tries, but cannot read the code. If that happens to a person, they ask for a new code an hour later or sign in with GitHub.

Two kinds of invitation work: yours (below), and the one an owner or admin of an organization gives on its members page. Anyone you let in can make an organization and invite others to it. [Usage limits](#usage-limits) say how many.

## A forgotten password

The sign-in page has **Forgot your password?** as soon as Studio can send email (`PX_EMAIL_FROM` and the `EMAIL` binding), also when none of the other settings is on. Without email it tells people to ask you, with `PX_STUDIO_CONTACT` if you set it.

1. The person gives their address, and passes the bot check if you have one. The page answers the same for every address.
2. They get an email. For an account with a password it has a code, which works once, for 15 minutes, and five wrong tries end it. It also ends when the password or the address changes meanwhile. Nobody else can use up these tries: a code works only in the browser page that asked for it. Somebody with several network addresses can use up the requests for one address, though. A code that is already there stays good, and you can raise the limits below. Otherwise the email says why there is no code: the account signs in with GitHub only, or it is suspended. An address without an account gets no email, so nobody can make Studio write to strangers this way.
3. With the code they set a new password, then sign in with it.

It is a code and not a link, as when somebody joins: nothing secret stands in an address or in the history of a browser, and a mail scanner that opens links uses nothing up.

**A new password ends every sign-in of the person**, and turns off notifications on their devices. Their agent tokens go on working, because agents would otherwise stop without a reason for most people. If somebody else was in the account, end the tokens on the page of the organization. An email tells the person that the password was changed and what to do if it was not them.

**An address that was never confirmed** can belong to somebody else than the person who made the account. The code shows who has the mailbox. So for such an account the new password also ends its agent tokens, its sign-in with GitHub and the invitations it sent, and the address counts as confirmed from then on. The email says so before and after. Members and connections of its organizations stay: the person should look at them.

A new password is not a new account, so it works while new accounts are stopped, and before somebody accepted your terms. It does not work while Studio is closed.

Signed in, people change their password under **Your account**. They give the present one, and every other browser is signed out. Both ways send the email about the change.

## Terms and privacy policy

Studio comes with no terms and no privacy policy. If you run it for other people, write your own and put them on a web page. Then set:

| Setting | What it is |
| --- | --- |
| `PX_TERMS_URL` | The address of your terms. It starts with `https://`. |
| `PX_TERMS_VERSION` | Which terms they are, for example `2027-01-15`. Up to 60 letters, digits, spaces and `. _ : + -`. |
| `PX_PRIVACY_URL` | The address of your privacy policy. It starts with `https://`. Studio shows the link. Nobody has to accept it. It works without the others too. |
| `PX_LEAST_AGE` | The least age in years, for example `16`. It becomes part of the sentence people accept. Not needed. |

The sign-in page then links both. Whoever makes an account ticks one box: "I am at least 16 and I accept the terms". Studio refuses a sign-up without it, also when it does not come from the page. A sign-up without the page sends the version in the header `x-terms-accepted`.

**People who sign in with GitHub are asked after GitHub.** Before that, Studio does not know who they are. Their account exists then, but it can't change anything until they accept.

**A new version asks everybody once more.** Change `PX_TERMS_VERSION` when your terms change, and when you set or change `PX_LEAST_AGE`. People who made their account before you had terms are asked in the same way. Studio asks at their next visit. Until they accept, they can:

- look at their projects and download their data;
- delete projects, organizations and their account, and take away what belongs to an organization, such as members, agent tokens and Cloudflare accounts, if their role allows it;
- change the role of a member, so that somebody else can be the owner, and decline an invitation;
- sign in and out, change their password, set a new one when they forgot it, and end their other sessions.

Everything else is refused with `TERMS_NOT_ACCEPTED`, also a deploy plan. Their agents and apps go on as before. Suspend a person if you want to stop those too.

Operators (`PX_PLATFORM_OPERATORS`) are not asked, so a mistake here never locks you out. When you sign up yourself, you tick the box like everybody else.

**If a value can't be used**, for example an address without `https://`, or terms without a version, Studio takes no new accounts until you correct it. People who have an account go on as before and are not asked. `settings.terms` in the answer of `GET /api/admin/sign-up` says `on`, `off` or `wrong`: look there after you change something.

Studio writes down who accepted which version and when, and nothing else about it. Keep each version of your text yourself: Studio stores only its name.

## Operator routes

You use these as a signed-in person in `PX_PLATFORM_OPERATORS`. An agent token cannot use them.

| Route | What it does |
| --- | --- |
| `GET /api/admin/sign-up` | Shows the settings that are on, the switches, the waiting list, the open invitations, the last 100 operator actions, and the use against each usage limit (`usage`). |
| `POST /api/admin/deletions/finish` | Goes on with deletions that could not be finished at once. See [When an organization is deleted](#when-an-organization-is-deleted) and [When a person deletes their account](#when-a-person-deletes-their-account). |
| `POST /api/admin/sign-up/invite` with `{"email": "person@example.com"}` | Invites an address for 30 days, and emails it when Studio can send email (`emailed` in the answer says whether it did). |
| `POST /api/admin/sign-up/remove` with `{"email": "person@example.com"}` | Takes an address off the waiting list, or withdraws its invitation. |
| `GET /api/admin/restore/access-list`, and `POST` to `/api/admin/restore/end-access`, `/close-connections` and `/check` | For going back to an earlier moment of the database, and for signing everybody out. See [When something goes wrong](bad-days.md#go-back-to-an-earlier-moment). |
| `GET /api/admin/suspensions` | Shows who and what is suspended, with the reason, and the last suspensions and undos. See [Suspend a person or an organization](#suspend-a-person-or-an-organization). |
| `POST /api/admin/suspensions` with `{"person": {"email": "person@example.com"}, "reason": "Sends spam"}` | Suspends a person. `{"person": {"id": "..."}}` works too, and `{"organization": {"id": "..."}}` suspends an organization. |
| `POST /api/admin/suspensions/undo` with the same `person` or `organization` | Ends the suspension. When the account or organization was deleted meanwhile, name it by its `id`. |
| `PUT /api/admin/switches/sign_ups` with `{"stopped": true}` | Stops new accounts at once, in every mode. People who have one still sign in. |
| `PUT /api/admin/switches/deploys` with `{"stopped": true}` | Stops new sandboxes, deploys, promotions and rollbacks at once, for people and agents. A deploy that has begun goes on. |

Send `{"stopped": false}` to undo a switch. Sandboxes and apps that are already running are left alone. Each action except the read is written to the audit log in the same step, with who did it and never with the address it was about.

## Suspend a person or an organization

A suspension works from the next request on, and deletes nothing. The undo gives everything back. The reason is for operators only: Studio never shows it to the person. It stays in the operator log for good, so write no names or addresses in it.

A suspended person:

- can sign in and out, and sees one page that says their account is suspended and, with `PX_STUDIO_CONTACT`, how to ask about it. Everything else is refused, on the pages, through the API and for their agents;
- loses their live connections at once;
- can't change their password or set a new one;
- cannot use a token they made for somebody else, bring people in with an invitation they sent, or have something run that they approved. Another member can make a new token, send the invitation again or approve again;
- cannot make a new account with the same address, also when the old one was deleted. With another address they can, unless your Studio is invite-only. This rests on `BETTER_AUTH_SECRET`: when you change that secret, addresses of accounts deleted before are free again. For an account that still exists, [suspend the person once more](running-a-studio.md#the-other-keys).

They cannot read or export their data while suspended, because a suspension is also what you use when somebody else got into the account. The data is still there. In many countries people have a right to a copy of their data, suspended or not. If someone asks you for it, check who they are, and end the suspension or give them the copy yourself.

A suspended organization refuses its projects, settings and agents to all its members, and takes no reports from its apps. Its members keep their accounts and their other organizations. Somebody who has no other one gets their personal organization. If the personal one is what you suspend, its owner can still make or join another: to stop a person, suspend the person.

Organizations of a suspended person:

- One with other members goes on without them. If the suspended person is its only owner, the others keep working, but nobody can change owners or delete it. The answer of `POST /api/admin/suspensions` names each organization, with `onlyOwner` and `otherMembers`. Suspend it too if you want it to stop.
- One where everybody is suspended, such as their personal one, stops: nobody can open it, and its sandboxes stop.

Sandboxes of what is stopped answer every visitor that the preview is stopped. They keep their data, and their 7 days go on. After the undo they answer again, if their time is not over. The answer says how many `sandboxes` were `stopped`, and how many could not be told (`failed`). If `failed` or `failedProjects` is not 0, send the same request again. For a very large organization a request may not reach everything however often you send it; what it misses keeps running until its 7 days are over.

Apps in a person's own Cloudflare account are left alone: they run and are paid for there, and Studio cannot suspend them. A deploy to such an account that had already begun goes on to its end, so the app is not left half changed.

You cannot suspend an operator, or yourself. Take the person out of `PX_PLATFORM_OPERATORS` first. The other way round, undo a suspension before you make the person an operator: they could sign in and work, but their agents would stay refused.

## Usage limits

`PX_STUDIO_LIMITS` is one setting for all of them:

- not set, or `off`: no limits;
- `on`: every limit below, with the suggested number;
- a JSON object, for example `{"projectsPerPerson": 10, "newSandboxesPerDay": "none"}`: as `on`, with your numbers for the limits you name. `"none"` switches one off, and `0` allows no new ones.

A mistake never switches a limit off. If Studio cannot read a value, or a name is wrong, it uses the suggested number, writes the mistake to the log, and shows it to operators under `usage.problems`. Look there after you change the setting. If the name `PX_STUDIO_LIMITS` itself is wrong, Studio cannot know: `usage` is then `null`.

| Name | Suggested | What counts |
| --- | --- | --- |
| `organizationsPerPerson` | 3 | Organizations the person made, also after they left them. Of an organization older than the limits: its owners. The personal organization does not count. Someone who left one cannot delete it any more, so that place stays taken. |
| `projectsPerPerson` | 5 | Projects the person made, in organizations they are still in |
| `projectsPerOrganization` | 10 | All projects of the organization |
| `sandboxesPerPerson` | 2 | Running sandboxes that the person deployed first |
| `sandboxesPerOrganization` | 5 | All running sandboxes of the organization |
| `sandboxDeploysPerPersonPerDay` | 30 | Sandbox deploys that began, also those that failed. A deploy by an agent counts for the person it acts for. |
| `sandboxDeploysPerOrganizationPerDay` | 60 | The same, for the organization |
| `newSandboxesPerDay` | 100 | New sandboxes in the whole Studio. A deploy to a sandbox that is running is not a new one. |
| `agentTokensPerOrganization` | 10 | Agent tokens that are not revoked |
| `invitationsPerPersonPerDay` | 10 | Addresses the person invited to organizations |
| `invitationsPerOrganizationPerDay` | 20 | The same, for the organization |

The numbers are a careful start for a Studio that is free to use. A sandbox costs you most: it runs in your Cloudflare account until 7 days after the last deploy to it, with its own database (at most 25 MB) and up to 10,000 requests a day. So 100 new ones a day is about 700 at a time when nobody deploys again. A sandbox somebody keeps deploying to keeps running, and keeps its place in `sandboxesPerPerson` and `sandboxesPerOrganization`: those two numbers bound how many can stay. Start low, look at `usage` each week, and raise what stops real people.

How they work:

- Only new things are refused. A person who is over a limit, also because you lowered it, keeps everything they have.
- Deleting makes room again for what is counted at a time. It gives nothing back for what is counted a day, so making and deleting in a loop does not help. A day is a day in UTC.
- The limits hold for the pages, the API and agents alike.
- Each refusal says which limit it is, how many there are, and what the person can do.
- A first deploy that fails can leave a sandbox behind that does not count as running. It still counts for the day, and ends after about a week.
- What was made before you set the limits counts for its organization. It does not count for a person, because Studio did not write down who made it.

Not limited here, because it costs you little: deploys to a person's own Cloudflare account, builds without a deploy, the test data of a project (one small database, gone 3 days after its last use), and connected projects. The switch `deploys` stops all deploys.

`GET /api/admin/sign-up` shows for each limit its number (`max`, `null` when it is off) and the 20 people or organizations that use most of it.

## Request limits

`PX_RATE_LIMITS` changes these numbers.

| Name | Limit |
| --- | --- |
| `sign-up-start-ip` | 10 requests for a code an hour from one network address |
| `sign-up-start-address` | 5 an hour for one email address |
| `sign-up-start-all` | 1000 a day for the whole Studio |
| `confirm-email-account` | 5 an hour for one account, to confirm its address |
| `confirm-email-ip` | 10 an hour from one network address, to confirm the address of an account |
| `forgot-password-ip` | 10 requests for a new password an hour from one network address |
| `forgot-password-address` and `forgot-password-address-day` | 6 an hour and 12 a day for one email address |
| `forgot-password-asker` | 3 an hour for one email address from one network address |
| `forgot-password-all` | 1000 a day for the whole Studio |
| `reset-password-ip` | 20 tries with a code an hour from one network address |
| `change-password` | 10 tries an hour for one person, to change their password |
| `export` | 30 an hour for one person, to [download what Studio keeps](export-your-data.md) |
| `export-part` | 300 an hour for one person, for one list or one project that did not fit into a file |
| `delete-account` | 10 tries an hour for one person, to delete their account |

## What is stored about people

People download what Studio keeps about them themselves: [Export your data](export-your-data.md) says what is in the file. [What Studio stores](what-studio-stores.md) is the list of every table. The table here has more about signing up and the operators.

| What | Where | How long |
| --- | --- | --- |
| Email address on the waiting list | `studio_sign_up_list` | 90 days after the person last asked, or until they have an account or you remove it |
| Email address you invited | `studio_sign_up_list` | 30 days, or until the person has an account or you remove it |
| Email address invited to an organization | `studio_org_invites`, and the audit log of that organization | In the first, until 30 days after the invitation was answered, was withdrawn or ran out. In both, until the organization is deleted, or the person with that address deletes their account, with or without these settings. The activity log shows it to owners and admins only. |
| A code, made for every address somebody asks with: a keyed digest of the address and of the code, and how many wrong tries | `studio_sign_up_codes` | Until it is used, or 15 minutes |
| Operator actions: who, what, when, and a code for the network address | `studio_audit_logs` | For good. It never holds the invited address. |
| Who accepted which version of your terms, and when | `studio_terms_acceptances` | Until the person deletes their account |
| Who threw a switch and when | `studio_switches` | Until it is undone |
| What was deleted: the id of the organization or project, when, or of the person, and for an organization the id of the person who deleted it and how many sign-ins Cloudflare did not confirm as ended. No email address. A project's id is the name in its address. | `studio_deletions` | For good. It refuses what a request that was still running would write. |
| What was done in an organization: who (by id), what, when, and a code for the network address | `studio_audit_logs`, `studio_audit_log` | For good, also when the organization is deleted. Nobody can open it in Studio then. |
| Who is suspended: the id of the person or organization, the reason, which operator, when, a keyed digest of the person's address, and the ids of agent tokens they made | `studio_suspensions` | Until it is undone, also when the account is deleted |
| Suspensions and undos: who did it, about which id, the reason | `studio_audit_logs` | For good |
| Counters for the request limits, by digest. For network and email addresses it is made with Studio's own secret | `px_rate_limits` | Until the daily clean-up after two days. Without it, a day or so after the window ends, while Studio is in use. |
| With usage limits: which person made an organization, project or sandbox, for which organization and when | `studio_limit_uses` | Until the organization is deleted, or the daily clean-up after the project or sandbox is gone. That a person made an organization that goes on after they deleted their account is kept under a keyed digest of their address, and counts for a new account with it. |
| With usage limits: which person deployed to a sandbox or invited somebody (not whom), for which organization and when | `studio_limit_uses` | Two days, then until the daily clean-up. Deleting the organization does not shorten this. After the person deleted their account, these rows are kept under a keyed digest of their address, so that a new account with it starts with what was used. |

An entry whose time is over has no effect from that moment. The [daily clean-up](running-a-studio.md#daily-clean-up) deletes it within a day. Turn that on if you promise people a date.

Without the daily clean-up, such an entry goes only when somebody does something: the list and the codes when somebody asks for a code, or signs in while these settings are on, the usage limits' rows of a day at the next counted action, and all of them when an operator calls `GET /api/admin/sign-up`.

### When an organization is deleted

An owner deletes it on the organization's page (account menu, **Your account**, then the organization), or with `DELETE /api/orgs/<id>`. The page asks for the organization's name first. At once, nobody can use it: its members, its agents, its live connections and its sandboxes. Members keep their accounts. Somebody who has no other organization gets their personal one. Everything in it is deleted, except what the table above says stays. A name of a project can be used again, and starts empty.

- **Apps in the organization's own Cloudflare account keep running and are not deleted.** Studio deletes only its own copy of the tokens. Delete the apps, and the tokens, in Cloudflare if you don't want them any more. The answer lists the environments under `environmentsKept`.
- **Sign-ins with Cloudflare end there too.** Studio asks Cloudflare once. If Cloudflare does not confirm it, the deletion goes on, and the answer says so (`cloudflareNotConfirmed`), also when the request is sent again: revoke Studio yourself under [Manage OAuth authorizations](https://dash.cloudflare.com/?to=/profile/access-management/authorization).
- While a deploy or rollback of one of its projects runs, the answer is 409 and nothing is deleted. Try again when it has ended.
- The answer says how many other members lose access (`membersWithoutAccess`).
- A 202 with `"finished": false` means that the contents of the projects under `pendingPurges` must still be removed. The person who deleted the organization sends the same request again.
- As an operator you can finish it too. `openDeletions` in the answer of `GET /api/admin/sign-up` says how many deletions still have something left, and `POST /api/admin/deletions/finish` goes on with them. Send it again while it answers 202.
- A suspended organization can't be deleted by its owner.
- Studio versions before this one left Cloudflare tokens (encrypted), connected apps and open invitations in the database when an organization was deleted. This version does not look for them.

### When a person deletes their account

A signed-in person deletes their own account in Studio: account menu, **Your account**, **Delete your account**. The page sends `POST /api/me/delete`, with the id of the account it shows as `account`: when the browser is signed in to another one meanwhile, the answer is 409 (`ACCOUNT_OTHER`) and nothing is deleted. It also sends the ids of the organizations it named as `organizations`: when another one would go too, the answer is 409 (`ACCOUNT_ORGANIZATIONS_CHANGED`). Without the page, send `{"password": "..."}`. Somebody who has no password, because they sign in with GitHub, sends `{}` within ten minutes after signing in. An agent token can't do it, and neither can an operator for somebody else. Somebody who forgot their password [sets a new one](#a-forgotten-password) first. Where Studio can't send email, the page tells them to ask you, with `PX_STUDIO_CONTACT` if you set it.

- **Organizations they are alone in are deleted too**, as described above.
- **Where other people are in an organization and they are its only owner, the answer is 409 and nothing is deleted.** The answer lists these organizations. They make somebody else an owner there, or delete the organization, and try again.
- **In every other organization they are taken out like a removed member.** Their agent tokens end, also those they made for others, and so do their connections that were not finished. What the organization works with stays: secrets, connections, connected apps, deploys and the Cloudflare accounts they connected (`cloudflareAccountsKept` in the answer). If such an account is their own, they disconnect it in Studio first, or take Studio's access away in Cloudflare.
- Their name, address, picture, password and sign-in methods are deleted at once. Invitations to their address and its place on the waiting list go, and it is taken out of audit logs, in all organizations. In the organizations they were in it is also taken out of the names of Cloudflare accounts, because Cloudflare names an account after its owner's address. A personal organization that goes on is renamed to "Shared organization" when it still has the name Studio gave it. What stays names them only by a random id. A text that somebody typed, such as the name of a project or a secret, stays as it is.
- Apps in their own Cloudflare account keep running. The answer lists the environments of the deleted organizations under `environmentsKept`.
- A suspended person can't delete their account, and nobody can whose own organization is suspended: undo the suspension first. While a deploy or rollback runs in an organization that would go too, the answer is 409.
- A 202 with `"finished": false` means that contents of deleted projects, or a connection, must still be removed, or that a live connection of theirs may still be open. The account itself is gone, so the person can't go on with it: your `POST /api/admin/deletions/finish` does, or the [daily clean-up](running-a-studio.md#daily-clean-up). Without either, they can stay.
- The same address can sign up again and gets a new, empty account. With usage limits on, organizations its earlier account made and that go on still take up places. Turn on `PX_VERIFIED_EMAIL` with usage limits: otherwise somebody can sign up with an address that is not theirs and use up its places. In an invite-only Studio it needs a new invitation.

Email goes through Cloudflare. The bot check sends the visitor's network address to Cloudflare Turnstile.
