<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-horizontal.svg" />
    <img src="docs/brand/lockup-horizontal-on-light.svg" alt="Tangebricks" width="320" />
  </picture>
</h1>

<p align="center">
  <strong>Build a multi-tenant SaaS backend from bricks, on your own Cloudflare account, with AI agents built in.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@tangebricks/create"><img src="https://img.shields.io/npm/v/@tangebricks/create?label=npm%20create%20%40tangebricks&labelColor=111111&color=9aa1ab" alt="npm version of @tangebricks/create" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-9aa1ab?labelColor=111111" alt="Licence: Apache-2.0" /></a>
  <a href="https://github.com/tangebricks/tangebricks/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/tangebricks/tangebricks/ci.yml?branch=main&label=CI&labelColor=111111" alt="CI status" /></a>
</p>

<p align="center">
  Pre-1.0 beta. Not production-ready yet, and payments run in test mode only. See <a href="#status-honestly">Status, honestly</a>.
</p>

<p align="center">
  <img src="docs/readme/hero.gif" alt="A blueprint checks off auth, workspaces and wallet while Tuck, the mascot, lays the matching bricks; then Tuck carries the finished app over a hill to a flag that says your account." width="960" />
</p>

<p align="center">
  <a href="docs/quick-start.md">Quick start</a> ·
  <a href="docs/bricks/README.md">Bricks</a> ·
  <a href="docs/mcp-on-your-app.md">Agents</a> ·
  <a href="https://tangebricks.com">tangebricks.com</a>
</p>

> **Tell your agent:** "Read https://tangebricks.com/start.txt and build me a SaaS backend with Tangebricks."
> ([start.txt](docs/start.txt) is one page of steps and rules an AI coding agent follows, from nothing to a deployed app.)

## Why tangebricks

<img src="docs/readme/tuck-wave.svg" alt="Tuck, the tangebricks mascot, waving" width="124" align="right" />

**Bricks, not boilerplate.** Sign-in, workspaces, a credit wallet, webhooks and an audit trail are each a brick with its
own routes, D1 migrations and tests. A cross-tenant attack suite checks that one workspace cannot reach another's rows.
You pick bricks, and the assembler turns them into a Cloudflare Worker project. The same blueprint always gives the same
files.

**Your account, your code.** The app deploys with `wrangler` to your Cloudflare account and bills there. There is no
tangebricks server in the middle. The generated project is plain TypeScript (a Hono app) that you can read, change, or
eject and keep.

**Agents can use it and build it.** An app made from either template serves its own MCP server, so an agent with an
API key can call its routes under the same checks a person gets. Studio has an MCP endpoint too, so Claude Code or Cursor can edit your
blueprint. Changes that touch money or delete things, and every deploy, wait for you.

## Start in 60 seconds

You need **Node.js 22.12 or later** and a **Cloudflare account** (to deploy, and for Workers AI calls, which have no local
version). No checkout of this repository is needed.

```sh
npm create @tangebricks@latest my-app
cd my-app
npm run dev          # local D1 + wrangler dev on http://localhost:8787
```

<p align="center">
  <img src="docs/readme/terminal.gif" alt="A terminal runs npm create @tangebricks@latest my-app, which installs 106 packages and prints the next steps; then npm run dev applies 31 migrations to a local D1 database and wrangler answers GET /readyz with 200." width="960" />
</p>

When you are ready to put it online:

```sh
npx wrangler login   # once
npm run deploy       # creates the D1 database, applies migrations, sets secrets, deploys the Worker
```

The [quick start](docs/quick-start.md) walks through each step, the two templates, and the app's settings. If something
goes wrong, see [troubleshooting](docs/troubleshooting.md).

## What you can build

`npm create` starts from one of two templates. Pick one with `-- --preset <name>`.

| Template | What you get |
| :-- | :-- |
| `reference-ai-saas` (default) | An AI SaaS on credits: sign-in, workspaces, an LLM gateway billed in credits, plans, usage metering, API keys, an audit trail and a landing page. |
| `b2b-workspace-app` | A B2B workspace app: sign-in, workspaces, roles, API keys, an audit trail, feature flags, in-app notifications and outbound webhooks. |

From there, add your own tables with `npm run add-entity` and the bricks you need. Some apps the published bricks
already cover:

| App | Bricks it leans on |
| :-- | :-- |
| Expense tracker for a team | an `expenses` table, [binary-assets](docs/bricks/binary-assets.md) for receipt files, [tabular-engine](docs/bricks/tabular-engine.md) for CSV imports, [rbac-policy](docs/bricks/rbac-policy.md) for approvers, [audit-trail](docs/bricks/audit-trail.md) |
| Parts inventory | a `parts` table, [search-faceted](docs/bricks/search-faceted.md), [tabular-engine](docs/bricks/tabular-engine.md) for CSV imports, [in-app-notifications](docs/bricks/in-app-notifications.md) |
| Digital-goods store | [checkout-gateway](docs/bricks/checkout-gateway.md) (test mode), [binary-assets](docs/bricks/binary-assets.md) for the files, [outbound-webhooks](docs/bricks/outbound-webhooks.md) |
| Internal tools | [platform-admin](docs/bricks/platform-admin.md), [feature-flags](docs/bricks/feature-flags.md), [rbac-policy](docs/bricks/rbac-policy.md), [audit-trail](docs/bricks/audit-trail.md) |

These are combinations, not shipped examples. You write the tables and screens. Money moves in test mode only during
the beta.

## Bricks

34 published bricks on npm as `@tangebricks/<brick>`. **Bold** bricks are in the production tier (11); the rest are beta
(23). "Production" is a tier inside this beta project, not a promise about your production.
[Maturity tiers](docs/maturity-tiers.md) explains how a brick earns its tier. Each brick's page lists its routes, tables and attack-test results.

| Group | Bricks |
| :-- | :-- |
| Identity and access | **[core-auth](docs/bricks/core-auth.md)** · **[multi-workspace](docs/bricks/multi-workspace.md)** · **[rbac-policy](docs/bricks/rbac-policy.md)** · **[public-api-keys](docs/bricks/public-api-keys.md)** · [identity-federation](docs/bricks/identity-federation.md) · [oidc-verify](docs/bricks/oidc-verify.md) · [user-profile](docs/bricks/user-profile.md) · [user-onboarding](docs/bricks/user-onboarding.md) |
| Money | **[subscription-plans](docs/bricks/subscription-plans.md)** · **[metered-usage](docs/bricks/metered-usage.md)** · [credit-wallet](docs/bricks/credit-wallet.md) · [checkout-gateway](docs/bricks/checkout-gateway.md) |
| Data and AI | **[dynamic-entities](docs/bricks/dynamic-entities.md)** · [tabular-engine](docs/bricks/tabular-engine.md) · [search-faceted](docs/bricks/search-faceted.md) · [vector-memory](docs/bricks/vector-memory.md) · [document-parsing](docs/bricks/document-parsing.md) · [binary-assets](docs/bricks/binary-assets.md) · [llm-gateway](docs/bricks/llm-gateway.md) · [product-analytics](docs/bricks/product-analytics.md) |
| Messaging and integrations | **[in-app-notifications](docs/bricks/in-app-notifications.md)** · [omnichannel-outbound](docs/bricks/omnichannel-outbound.md) · [live-chat](docs/bricks/live-chat.md) · [threaded-discussions](docs/bricks/threaded-discussions.md) · [outbound-webhooks](docs/bricks/outbound-webhooks.md) · [webhook-gateway](docs/bricks/webhook-gateway.md) · [integration-connections](docs/bricks/integration-connections.md) |
| Operations and security | **[audit-trail](docs/bricks/audit-trail.md)** · **[platform-admin](docs/bricks/platform-admin.md)** · **[edge-traffic-armor](docs/bricks/edge-traffic-armor.md)** · [feature-flags](docs/bricks/feature-flags.md) · [data-privacy-gdpr](docs/bricks/data-privacy-gdpr.md) · [cron-alarms](docs/bricks/cron-alarms.md) · [queue-jobs](docs/bricks/queue-jobs.md) |

Experimental bricks are not published, and the unsafe ones are hidden from the default catalog (listed under
[Proof, not promises](#proof-not-promises)). To use a brick in a Worker you already have, see
[using bricks outside the monorepo](docs/using-bricks-outside-the-monorepo.md).

## Agents built in

**Your app is an MCP server.** Both templates include API keys and the audit trail, so the app serves MCP at `/mcp`. An
agent connects with a workspace API key; each tool is one of the app's own routes, called with that key's workspace and
scopes, and every call is written to the audit log. See [MCP on your app](docs/mcp-on-your-app.md) and
[MCP setup for Claude Code and Cursor](docs/mcp-setup.md).

**New tables come with tools.** `npm run add-entity notes title:text! done:boolean` adds the table's declaration,
migration, routes and privacy rule, bound to the caller's workspace. Its MCP tools appear when the app restarts. See
[add a table](docs/add-a-table.md).

**Agents can build the app, and you stay in charge.** In this clip from the demo, Claude Code proposes a change
that touches money. It arrives in Studio's Inbox marked risky, and nothing changes until a person accepts it.

<!-- DEMO-VIDEO: replace the teaser link with the user-attachments URL -->
<p align="center">
  <img src="docs/readme/demo-teaser.gif" alt="Real run, sped up: Claude Code works through Studio's MCP tools on the left while Studio's Inbox on the right receives its proposal; the proposal opens, marked risky because it adds a workflow that moves money, with the note that nothing changes until you accept." width="960" />
</p>

<p align="center">
  <img src="docs/readme/tuck-cheer.svg" alt="Tuck, the tangebricks mascot, cheering" width="140" /><br />
  <sub>Accepted, approved, deployed to preview. Each accepted change is a blueprint revision you can revert.</sub>
</p>

## Studio

Studio is a visual editor for the blueprint. People and agents edit the same blueprint through the same operations and
the same checks. An agent's change arrives in your Inbox as a suggestion; a risky change always waits for you, and a
deploy waits for your approval. Every change lands in History, where you can undo it.

<p align="center">
  <img src="docs/readme/studio.gif" alt="Studio: a person turns on the feature-flags brick; Claude Code suggests adding an invoices table; the suggestion opens in the Inbox with its risk and revision, the person accepts it, and History shows who suggested and who accepted the change." width="900" />
</p>

There is no hosted Studio yet. It runs from a checkout of this repository.
[How changes go live](docs/how-changes-go-live.md#an-app-built-in-studio-or-over-mcp) follows an edit in Studio or over
MCP to your deployed app.

## Own it

- **Your Cloudflare account.** The app is one Worker and one D1 database there.
  [Workers Free vs Paid](docs/workers-free-vs-paid.md) says which limits matter on each plan.
- **Your code.** An app made with `npm create` is an ordinary Workers project from day one. `tangebricks eject` writes any
  blueprint as a folder that builds with plain `npm` and `wrangler`, and an app already running can take over its own
  database. See [eject](docs/eject.md).
- **Open source.** Apache-2.0, no hosted service, no lock-in.

## Proof, not promises

The numbers on this page come from evidence committed in this repository. The project began as a measured proof of
concept, and each architectural claim is a hypothesis in [`hypotheses.json`](hypotheses.json) with pass and kill thresholds, and
`pnpm poc:verify` measures them. A cross-tenant attack suite signs in as one workspace and goes after another's rows.

<details>
<summary><strong>What works today.</strong> Hypotheses, live evidence, brick tiers and attack-suite results, generated from the evidence.</summary>

Everything in this section is generated from the committed evidence by `pnpm readme:generate`, and `pnpm readme:check` (also run by `pnpm proof:check`) fails if it drifts. Do not edit it by hand.

<!-- generated:what-works:start -->
<!-- Generated by `pnpm readme:generate` from evidence/verdicts.json, hypotheses.json, evidence/brick-tiers.json, evidence/cross-tenant-fuzz.json and evidence/deployed/. Do not edit by hand: `pnpm readme:check` (part of `pnpm proof:check`) fails on any difference. -->

### Hypotheses

12 of 12 hypotheses pass, 0 fail, 0 kill (from `evidence/verdicts.json`; full report in [PROOF.md](PROOF.md)).

| Id | Claim | Verdict | Measured | Pass | Kill | Must-hold checks | Evidence |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| H0 | Infrastructure: tests run inside workerd | pass | 1/1 checks | — | — | 1 | local re-measure 2026-12-20 |
| H1 | A graph validator is small and catches eight error classes | pass | 111 lines | ≤ 120 lines | ≥ 201 lines | 2 | local re-measure 2026-12-20 |
| H2 | The runtime interprets graphs with no code generation and runs branches concurrently | pass | 0.499 ratio | < 1 ratio | — | 3 | local re-measure 2026-12-20 |
| H3 | Executors cannot read secrets their manifest does not declare | pass | 4/4 checks | — | — | 4 | local re-measure 2026-12-20 |
| H5 | The extracted wallet stays correct under concurrency | pass | 0 runs of 20 | ≤ 0 runs of 20 | ≥ 1 runs of 20 | 5 | local re-measure 2026-12-20; hosted D1 half: live run, **stale (run 2026-12-03)** |
| H6 | Bricks compose from a blueprint without hand edits | pass | 5/5 checks | — | — | 5 | local re-measure 2026-12-20 |
| H7 | Assembly is deterministic, offline and fast | pass | 0.322 seconds | < 5 seconds | > 30 seconds | 2 | local re-measure 2026-12-20 |
| H8 | An entity declaration yields tenant-safe CRUD | pass | 7/7 checks | — | — | 7 | local re-measure 2026-12-20 |
| H9 | An MCP session builds the project at a fraction of the source tokens | pass | 5.4 percent | ≤ 15 percent | > 40 percent | 3 | local re-measure 2026-12-20; deployed MCP Worker half: live run, **stale (run 2026-10-21)** |
| H10 | The project deploys to the owner's Cloudflare account over REST, idempotently | pass | 29.911 seconds | ≤ 120 seconds | > 600 seconds | 7 | live run, **stale (run 2026-12-03)** |
| H11 | One Workflow class runs any graph stored in D1; edits need no re-upload | pass | 9/9 checks | — | — | 9 | live run, **stale (run 2026-12-03)** |
| H12 | A brick's client layer works against its deployed API | pass | 4/4 checks | — | — | 4 | live run, **stale (run 2026-12-03)** |

### Live evidence

A live run is labelled **stale** when it started before the newest released version in [CHANGELOG.md](CHANGELOG.md) (0.6.0, 2026-12-15). Integrity is checked against `evidence/deployed/integrity.json` by `pnpm proof:check`.

| Evidence | Backs | Run started | Status | Integrity |
| :-- | :-- | :-- | :-- | :-- |
| H5 (hosted) | H5, hosted D1 half | 2026-12-03T10:16:08.739Z | **stale (run 2026-12-03)** | recorded, sha256 `2c44b8fd3552` |
| H9 (deployed) | H9, deployed MCP Worker half | 2026-10-21T09:40:14.207Z | **stale (run 2026-10-21)** | recorded, sha256 `fceaeee02da1` |
| H10 | H10, whole hypothesis | 2026-12-03T10:13:34.220Z | **stale (run 2026-12-03)** | recorded, sha256 `abed8cf02c2f` |
| H11 | H11, whole hypothesis | 2026-12-03T10:15:16.207Z | **stale (run 2026-12-03)** | recorded, sha256 `2771d2ef9f3e` |
| H12 | H12, whole hypothesis | 2026-12-03T10:34:37.867Z | **stale (run 2026-12-03)** | recorded, sha256 `8a21b0c22126` |

### Bricks

43 bricks in `evidence/brick-tiers.json`: production 11, beta 23, experimental 9.

Quarantined (8): hidden from the default catalog listing and from `list_bricks`; listed only when experimental bricks are asked for.

- `admin-console`: impersonation verify/end routes have no workspace-role check, so any member reaches them (attack suite ROLE_ESCALATION); super-admin powers sit inside a tenant app (risk 4)
- `agent-sandbox`: stub; only four built-in handlers run, inline_js, http_webhook and workflow_call tools fail NOT_CONFIGURED, and there is no isolate sandbox
- `custom-domains`: stub; verifyDomain() reports DNS verified and SSL active without any DNS-over-HTTPS or Cloudflare Custom Hostnames call (fabricated success)
- `document-pdf`: stub; writes template text, HTML tags included, as plain lines on a single PDF page with no layout or pagination, and conflicts with document-parsing
- `marketplace-splits`: payouts can double-spend (threat-model risk 6) and contracts/balances answer 200 for any vendor id from another workspace (attack suite ID_GUESS)
- `oauth-server`: stub; issues access tokens that no other brick accepts (only its own introspect route reads them); its authorize route issued codes for any user named in the body until 0.6 (risk 13)
- `realtime-presence`: room and user lookups answer 200 for a room name or user id from another workspace (attack suite ID_GUESS); HTTP polling in D1, no WebSocket push
- `workflow-dag`: overlaps blueprint workflows (architecture Open question 12) and runs in-process with toy executors rather than durable Cloudflare Workflows

### Cross-tenant attack suite

From `evidence/cross-tenant-fuzz.json`: 1945 cases over 217 mounted routes (64 OpenAPI paths); by attack: HEADER_B 1032, QUERY_B 258, BODY_B 134, ID_GUESS 206, ROLE_ESCALATION 25, UNAUTH 224, NOT_OPERATOR 66.
Violations 0, failures 0; known failures matched 0; known-failures registry (`packages/assembler/test/attack-suite.known-failures.json`): 0 entries; route/attack pairs not attacked (no fitting row): 290.

### Tests

Test counts are not part of the committed evidence, so none is shown here; run `pnpm test` to see them.
<!-- generated:what-works:end -->

</details>

**How the evidence works.** `pnpm proof:check` re-measures the offline hypotheses and compares them with
`evidence/verdicts.json`, checks [`PROOF.md`](PROOF.md) and the section above, and checks the sha256 of every recorded
live run in `evidence/deployed/`. Live runs are recorded, not re-run, and are labelled **stale** once a newer release
ships. No pass or kill threshold has changed since it was committed; for H0–H3 the thresholds and the code arrived in
the same commit, so they were not set in advance. The full method, including one past hand edit that is recorded rather
than hidden, is in [CONTRIBUTING.md](CONTRIBUTING.md#evidence-and-proof-commands), with the results in
[PROOF.md](PROOF.md) and the stamps explained in [evidence provenance](docs/evidence-provenance.md).

## Status, honestly

Tangebricks is **pre-1.0 beta** and **not production-ready**. Do not put real customers' data or money on it yet.

- **Payments are test mode only.** The wallet has no default payment gateway: until one is configured its payment routes
  answer 503 `NOT_CONFIGURED`. Stripe and Cashfree adapters exist in `packages/gateway-adapters`; no live payment has been
  taken. See [payments (beta)](docs/payments-beta.md).
- **Quarantined bricks** (listed in the evidence above) are unsafe or stubs. They are hidden from the default catalog and
  from the MCP `list_bricks` answer, and must not be used.
- **Studio deploys** use the real Cloudflare REST client ([live deploy](docs/live-deploy.md)) but have been proved only by
  scripted live runs on a test account. There is no hosted Studio.
- **Restore** of a D1 database has only been drilled against a fake Cloudflare.
- **The MCP endpoint:** the committed MCP evidence (`evidence/mcp-self-correction-eval.json`,
  `evidence/mcp-token-budget.json`) comes from scripted sessions. A real model has driven it only in the
  [agent benchmark](docs/benchmark.md), on a test account with a few private briefs; its results are not published here.
- **Live evidence** comes from single runs on one day; the live-evidence table shows dates and staleness.

The [threat model](docs/threat-model.md) lists known risks and the stories that fix them.

**Name.** The project was renamed to Tangebricks. Packages are `@tangebricks/*`; the command line tool is
`tangebricks` (`projectx`, its old name, still works). Storage names that deployed apps rely on, such as the
`_projectx_migrations` table and the `projectx-poc-` resource prefix, keep the old internal name on purpose.

## Beta terms and support

Tangebricks is pre-1.0 beta software provided **as is**, without warranty of any kind, under the
[Apache License 2.0](LICENSE) (sections 7 and 8). There is no hosted service and no SLA. It deploys into your own
Cloudflare account, and you own your code and data.

- **Questions and ideas:** [GitHub Discussions](https://github.com/tangebricks/tangebricks/discussions)
- **Bugs and feature requests:** [GitHub issues](https://github.com/tangebricks/tangebricks/issues/new/choose)
- **Security problems:** report privately, as [SECURITY.md](SECURITY.md) describes
- **Private beta:** a small group of builders tries bricks on real features. Ask in
  [Discussions](https://github.com/tangebricks/tangebricks/discussions) if you'd like to join.

## Security

Report vulnerabilities privately as [SECURITY.md](SECURITY.md) describes, never in a public issue. The
[security model](docs/security-model.md) covers integration egress and fetcher rules.

## Contributing

Working on Tangebricks itself (setup, tests, evidence commands, releases, repository layout) is in
[CONTRIBUTING.md](CONTRIBUTING.md). Commits need a DCO `Signed-off-by` line, and `pnpm check:changed` must pass. Small,
checked first tasks are labelled
[`good first issue`](https://github.com/tangebricks/tangebricks/labels/good%20first%20issue). Reviewers follow
[REVIEW.md](REVIEW.md), and everyone the [code of conduct](CODE_OF_CONDUCT.md). What a version number promises, and how
long a deprecated feature stays, is in the [versioning policy](docs/versioning.md).

## Licence

Apache License 2.0. See [LICENSE](LICENSE).

---

<p align="center">
  <img src="docs/readme/tuck-rest.svg" alt="Tuck, the tangebricks mascot, asleep on a finished brick wall under a sky of check marks" width="560" />
</p>

<p align="center">
  <a href="https://tangebricks.com">tangebricks.com</a> · <a href="docs/quick-start.md">Quick start</a> · <a href="https://github.com/tangebricks/tangebricks/discussions">Discussions</a>
</p>
