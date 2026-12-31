# Export your data

You can download what Studio keeps about you, and an owner can download what it keeps of an organization. Each is one JSON file. [What Studio stores](what-studio-stores.md) lists every table and how long it is kept. The file explains itself: it says what each part is, what is not in it and why, and whether it is complete.

For your own file, open the account menu, choose **Your account**, then **Download your data**. For an organization's file, choose the organization there, then **Download the organization**. You can also open the address in the same browser:

| Address | What you get | Who |
| --- | --- | --- |
| `/api/me/export` | What Studio keeps about you | You |
| `/api/orgs/<id>/export` | What Studio keeps of the organization | An owner of it |

Download it within ten minutes after you sign in. Later, Studio asks you to sign out and in again (`EXPORT_SIGN_IN_AGAIN`). The file holds everything at once, so somebody who got hold of an open session must not get it. Agent tokens can't download it.

## What is in it

**Your file:** your profile, how you sign in, where you are signed in (with network address and browser), your organizations and roles, invitations to you, your agent tokens (name, scopes and dates), your devices for notifications, what counts for you against the usage limits, and what you did in Studio. What your agents did is in the activity log of the organization. Of an organization you can no longer open, it says only what you did and when.

If you are the only member of an organization, everything the organization's file has is in yours too. An organization with other members belongs to all of them. An owner downloads it in the organization's own file.

**An organization's file:** each project with its blueprint, revisions, proposals, deploys, sandboxes, settings and approvals; the names of connections and secrets; connected Cloudflare accounts and apps; agent tokens; members by name and role; invitations; and the activity log.

## What is not in it

- **Values of secrets, passwords, tokens and keys, and hints of them.** Only names. Studio does not show the values to anybody.
- **Email addresses of other people.** Studio shows them to owners and admins on the members page. A file gets passed on, so there they are replaced by `(email address)`. This holds for the activity log, labels and account names too. Text in a blueprint stays as you wrote it, so look through it before you pass the file on.
- **Network addresses of other people**, also in unreadable form.
- **Runs, logs and test data.** They hold data of the people who use your app. You see them in Studio. Test data goes by itself. Runs and logs go after the days set for the project, if whoever runs the Studio turned the [daily clean-up](running-a-studio.md#how-long-run-data-is-kept) on.
- **What the people who run this Studio write down about a beta.** Ask them for it.
- **Built files.** Studio makes them again from the blueprint.
- **Your apps, their databases and their files.** They are in your own Cloudflare account, not in Studio. Export a database there, for example with `npx wrangler d1 export <name> --remote --output data.sql`.

The file is for reading and keeping. To take one project to another Studio, use the project's own export.

## Is the file complete?

The last entry is `end`. If it is not there, the download was cut off, and most programs refuse to open the file: download it again.

- `"complete": true` means that nothing is missing.
- `"complete": false` means that something did not fit or could not be read. `missing` says what and why, and `get` is the address that gives you the rest. Open it in the same way, also within ten minutes after you sign in. It gives a file of the same kind, with its own `end`.

One file holds up to 200 projects or about 64 MB. For each project it has the newest 200 revisions, proposals and deploys, and for each organization the newest 5,000 entries of the activity log.

Studio asks again before each project whether you may still see it. If you sign out, lose the role, or the organization is suspended or deleted while the file is made, nothing more is read, and `end` says so. A project that is deleted meanwhile is named under `projectsDeletedMeanwhile`.

## Limits

One person can download 30 files an hour, and 300 parts of files that did not fit. A part with the projects that did not fit counts as a file. An operator changes this with `export` and `export-part` in `PX_RATE_LIMITS`. Each download is in the activity log of each organization whose contents are in it, as `org.export`: who, when and which part. The download of your own file is in the audit log as `person.export`.

A suspended person can't download anything. [Suspend a person or an organization](sign-up-controls.md#suspend-a-person-or-an-organization) says what the operator does when somebody asks for a copy. If your Studio wants confirmed email addresses, confirm yours first.

## For operators: what a download takes

Studio reads one project at a time and sends it on before it reads the next, so a large organization needs no more memory than its largest project. A project takes one database query and one call to its own store. One file stops before 900 of the 1,000 queries that Cloudflare allows a request on its free plan.

Measured on a developer's computer, not on Cloudflare: 20 projects with 200 revisions each and 5,000 log entries, 12.7 MB, took 36 queries, about 24,000 rows read and 0.3 seconds, of which about 0.1 seconds was work of Studio itself. That is more than the 10 milliseconds of computing time a request has on the free plan, so there only a small file is sure to work. A file that Cloudflare stops has no `end`. On the paid plan the limit is far away.
