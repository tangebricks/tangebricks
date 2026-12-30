# Sign-up controls for a Studio you run for other people

A Studio you run for yourself needs none of this. Everything here is off until you set it, and then a Studio works as before.

Use it when people you do not all know can reach your Studio: it decides who may make an account, asks for a confirmed email address, keeps bots out, and gives you two switches for a bad day.

## Settings

Set these on the `studio-api` Worker.

| Setting | What it does |
| --- | --- |
| `PX_SIGN_UP_MODE=invite-only` | Only an invited address can make an account. Anyone else can join the waiting list and nothing more. Needs a confirmed address too, so it turns that on. |
| `PX_VERIFIED_EMAIL=required` | Anyone may sign up, but only with an address they can read email at. An account made before you set this must confirm its address before it changes, runs or deploys anything, and Studio shows only that step until then. Reading through the API still works. The same holds for its agent tokens. |
| `PX_EMAIL_FROM` and an `EMAIL` binding | Studio sends its codes, and the invitations of its operators, through Cloudflare Email Sending. Set up the domain of the address there, and add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc`. |
| `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (a secret) | A Cloudflare Turnstile bot check on sign-up and the waiting list. Sign-in with GitHub has no bot check of its own. Set it for any Studio that strangers can reach: without it, one person with many network addresses can use up the daily limit below. |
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

Two kinds of invitation work: yours (below), and the one an owner or admin of an organization gives on its members page. Anyone you let in can make an organization and invite others to it.

## Operator routes

You use these as a signed-in person in `PX_PLATFORM_OPERATORS`. An agent token cannot use them.

| Route | What it does |
| --- | --- |
| `GET /api/admin/sign-up` | Shows the settings that are on, the switches, the waiting list, the open invitations and the last 100 operator actions. |
| `POST /api/admin/sign-up/invite` with `{"email": "person@example.com"}` | Invites an address for 30 days, and emails it when Studio can send email (`emailed` in the answer says whether it did). |
| `POST /api/admin/sign-up/remove` with `{"email": "person@example.com"}` | Takes an address off the waiting list, or withdraws its invitation. |
| `PUT /api/admin/switches/sign_ups` with `{"stopped": true}` | Stops new accounts at once, in every mode. People who have one still sign in. |
| `PUT /api/admin/switches/deploys` with `{"stopped": true}` | Stops new sandboxes, deploys, promotions and rollbacks at once, for people and agents. A deploy that has begun goes on. |

Send `{"stopped": false}` to undo a switch. Sandboxes and apps that are already running are left alone. Each action except the read is written to the audit log in the same step, with who did it and never with the address it was about.

## Limits

`PX_RATE_LIMITS` changes these numbers.

| Name | Limit |
| --- | --- |
| `sign-up-start-ip` | 10 requests for a code an hour from one network address |
| `sign-up-start-address` | 5 an hour for one email address |
| `sign-up-start-all` | 1000 a day for the whole Studio |
| `confirm-email-account` | 5 an hour for one account, to confirm its address |
| `confirm-email-ip` | 10 an hour from one network address, to confirm the address of an account |

## What is stored about people

| What | Where | How long |
| --- | --- | --- |
| Email address on the waiting list | `studio_sign_up_list` | 90 days after the person last asked, or until they have an account or you remove it |
| Email address you invited | `studio_sign_up_list` | 30 days, or until the person has an account or you remove it |
| Email address invited to an organization | `studio_org_invites`, and the audit log of that organization | For good. This is so with or without these settings. |
| A code, made for every address somebody asks with: a keyed digest of the address and of the code, and how many wrong tries | `studio_sign_up_codes` | Until it is used, or 15 minutes |
| Operator actions: who, what, when, and a digest of the network address | `studio_audit_logs` | For good. It never holds the invited address. |
| Who threw a switch and when | `studio_switches` | Until it is undone |
| Counters for the limits, by digest | `px_rate_limits` | A day or so after the window ends |

An entry whose time is over has no effect from that moment. It is deleted the next time somebody asks for a code or signs in while these settings are on, or an operator reads the list. If you turn the settings off, entries stay until their time is over and an operator reads the list. A Studio nobody uses deletes nothing by itself: call `GET /api/admin/sign-up` once a day if you promise people a date.

Email goes through Cloudflare. The bot check sends the visitor's network address to Cloudflare Turnstile.
