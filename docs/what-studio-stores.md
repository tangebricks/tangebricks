# What Studio stores

This is every table and Durable Object of Studio, for people who use a Studio and for whoever runs one. Apps you make with tangebricks are not in it: they keep their data in your own Cloudflare account.

Everything here is in the Cloudflare account of whoever runs the Studio. To see your own data, [download it](export-your-data.md).

- **At once** means in the same step as the deletion.
- **With the project** means right after the project, or its organization, is deleted. What can't be finished at once goes with the next daily clean-up.
- **Clean-up** is the [daily clean-up](running-a-studio.md#daily-clean-up). Whoever runs the Studio has to turn it on. Without it, much of what is over stays until somebody happens to do something, and some of it stays for good.
- When a person deletes their account, organizations with other members go on. What stays there names the person only by a random id.
- Cloudflare can restore an older state of the database for up to 30 days (7 on its free plan), so deleted data is in that history until then.

| What | Where | How long | When it is deleted |
| --- | --- | --- | --- |
| **You and signing in** | | | |
| Your name, email address and picture | `user` | While you have the account | At once with your account |
| How you sign in: a hash of your password, or GitHub's id for you. The tokens GitHub gives are not stored | `account` | While you have the account | At once with your account |
| Where you are signed in: network address, browser, a digest of the session token | `session` | Until you sign out, or a day after it ended (clean-up) | At once with your account |
| A sign-in with GitHub that was begun | `verification` | Minutes. The row goes a day later (clean-up) | At once with your account |
| Your address on the waiting list, or invited to this Studio | `studio_sign_up_list` | 90 days waiting, 30 days invited | At once with your account |
| Digests of codes sent by email | `studio_sign_up_codes` | 15 minutes | By itself |
| Which version of the terms of this Studio you accepted, and when | `studio_terms_acceptances` | While you have the account | At once with your account |
| Counters against too many requests, under a digest. For network and email addresses it is made with Studio's own secret | `px_rate_limits` | About two days | By itself |
| Who used what of the [usage limits](sign-up-controls.md#usage-limits) | `studio_limit_uses` | Uses of a day: two days (clean-up). The rest: while the organization, project or sandbox is there | When your account goes, uses of a day and organizations that go on are kept under a digest of your address. Projects and sandboxes that go on keep your random id. When an organization goes, its uses of a day stay until their two days are over |
| Who and what is suspended, why, and a digest of the person's address | `studio_suspensions` | Until it is undone | Not with an organization. A suspended person can't delete their account |
| **Organizations** | | | |
| The name of an organization, its members and their roles | `studio_orgs`, `studio_org_members` | While it is there | At once with the organization. Your membership with your account |
| Invited email addresses, and who invited them | `studio_org_invites` | Until 30 days after the invitation was answered, was withdrawn or ran out (clean-up) | At once with the organization, or with the account of the invited person |
| The activity log: who did what and when, with a code for the network address, which no page or file shows | `studio_audit_logs`, `studio_audit_log` | No end | It stays. Invited addresses, and addresses in names of Cloudflare accounts, are taken out |
| First steps in Studio and in connecting Cloudflare | `studio_onboarding_events`, `onboarding_funnel_events` | While the organization is there | At once with the organization |
| Partners in a beta, with the owner's email address | `studio_beta_cohort_partners` | While the organization is there | At once with the organization. The address with the person's account |
| Tokens of your agents: name, rights, a digest | `studio_mcp_tokens` | While the project they are for is there | At once with the organization or your account. With the project |
| Browsers that get notifications, and when they last got one | `studio_push_subscriptions`, `studio_push_sends` | Until you turn them off, the browser no longer takes them, or it was not seen for 60 days and somebody in the organization uses notifications. When they last got one: a day (clean-up) | At once with the organization or your account |
| What was deleted and when, so that a request that was still running saves nothing: ids of people and organizations, and names of projects, because a project's name is its id | `studio_deletions` | No end | It stays. No email address is in it |
| Deleted projects and people that something is left of | `studio_project_purges`, `studio_person_closings` | Until it is done | By itself |
| Who used one of the operators' switches | `studio_switches` | Until it is undone | By itself |
| **Cloudflare and other services** | | | |
| Your Cloudflare accounts: name, id, the last characters of a token, and the tokens, encrypted | `deploy_tokens` | Tokens until you disconnect, the name while the organization is there | At once with the organization. An address in the name goes with the person's account |
| A sign-in with Cloudflare that was begun | `cloudflare_sign_ins` | Until its end (clean-up) | At once with the organization or your account |
| Each use of a Cloudflare token | `deploy_token_audit_log` | While the organization is there | At once with the organization |
| Apps connected by their address, their status key, encrypted, and which parts run on bricks | `connected_projects`, `connected_project_groups` | Until you disconnect them | At once with the organization |
| Secrets, keys of connections and your own OAuth clients, encrypted, with a short hint of a key and the address a connection's key is for | `studio_secret_vault`, `px_connections`, `studio_oauth_clients` | Until you delete them | With the project or the organization |
| Connections by name, those an agent asked for, and a sign-in at another service that was begun | `studio_connections_metadata`, `studio_connection_requests`, `studio_oauth_states` | While the project is there. A sign-in: a day after its end (clean-up) | With the project |
| **Projects** | | | |
| A project's name, its organization and its template | `projects`, `studio_project_templates` | While it is there | With the project |
| The blueprint, its revisions, proposals, pinned outputs and test runs | `BlueprintDO` | While the project is there. Copies of runs go as the runs below | With the project |
| A sandbox: its database, files and secrets, and test data | `SandboxDO` | Seven days after its last deploy, and a day to clear it. Test data 72 hours after its last use | With the project |
| Built files | `studio_builds`, `builds`, `mcp_files`, `mcp_builds` | While the project is there | With the project |
| Where a project runs, its deploys and their steps, points to go back to, and its sandboxes | `project_environments`, `project_deployments`, `deployments`, `deployment_steps`, `deploy_restore_points`, `environment_deploy_claims`, `studio_sandboxes`, `sandbox_deploys` | While the project is there | With the project |
| Approvals that were asked for and given | `studio_approval_requests` | While the project is there | With the project |
| Changes made in the data browser, with the row before and after | `data_browser_audit_log` | While the project is there | With the project |
| Runs and their steps with input and output, as the [project's settings](running-a-studio.md#how-long-run-data-is-kept) allow | `px_runs`, `px_step_events` | 14 days, or as set, up to 90 (clean-up) | With the project |
| Logs, request counts and queue counts | `px_logs`, `px_http_rollups`, `px_queue_metrics` | 7 days, or as set, up to 30 (clean-up) | With the project |
| How long runs are kept, and when old ones were last deleted | `project_retention_settings`, `studio_data_sweeps` | While the project is there | With the project |
| Ids of signed requests that were used | `px_control_requests` | An hour or more, until a later request clears it | By itself. It names nobody |

Not in the database: Cloudflare can keep [logs of Studio](running-a-studio.md#errors) for some days, if whoever runs it turned them on.
