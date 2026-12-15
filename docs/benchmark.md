# Real-model benchmark (v0)

`scripts/agent-bench.ts` measures whether a real model can build an app through tangebricks MCP alone, end to end, and deploy
it to a real Cloudflare account. It is the input to Phase 1's kill rule:

> If the real model cannot build any brief end to end (deployed, ≥ 9/12 checks) after two fix iterations, pivot MCP toward
> "agent edits an existing template".

The harness evaluates the rule from the recorded numbers, judged as the owner decided on 2026-11-26 (rule version
`v1-applicable-lines (owner decision 2026-11-26; lines 8 and 11 checked since story 3.9)`, recorded in the result). The pivot decision is the owner's.

## What one run does

1. Boots Studio in-process (Studio's database on `node:sqlite`) on the **real** Cloudflare client. Every request to
   Cloudflare passes the live-deploy guard (`scripts/lib/live-studio.ts`): only `px-tangebricks-test-<8 hex>-*` names, one
   pinned account, D1, Workers and Workflows only (no KV, no R2). Every create is written to a ledger in `--state-dir`
   before it is sent.
2. Signs the owner up, creates the org and the project, connects the Cloudflare token with Studio's verify-and-save, and
   issues an MCP token bound to the project with the `read`, `edit` and `deploy` scopes.
3. Serves Studio on a loopback port and runs `claude -p` in an empty temporary folder with:
   `--output-format json --mcp-config <tangebricks only> --strict-mcp-config --tools "" --allowedTools mcp__tangebricks
   --permission-mode dontAsk --max-budget-usd <remaining budget> [--resume <session id>] [--model <id>]`. The first
   prompt (on stdin) is the brief and the owner's answers. The CLI uses your existing Claude Code login;
   `CLAUDE_CONFIG_DIR` is not changed. The prompt also asks the agent to end its final reply with the summary block of
   [line 8](#the-final-summary-line-8). The deploy token and Studio's root secret are removed from the CLI's environment.
   Claude Code keeps the session under its config dir, keyed by the working folder; that folder is the run's own
   temporary folder, and the harness deletes its sessions after the run.
4. While the CLI runs, the scripted owner polls Studio as the signed-in owner, through the same session routes a person
   uses (see [The scripted owner](#the-scripted-owner)).
5. **Agent calls.** When a call ends without a live preview, the owner does its human steps and replies, and the same
   session continues with `--resume`, up to `--max-agent-calls` calls (default 8). The budget and the 45-minute wall cap
   are shared by all calls: each call gets the remaining budget and time. Calls are counted apart from turns.
6. When the agent is done (or stopped), the harness scores the twelve checks against what exists, then tears down exactly
   what the ledger lists and reads the account to confirm nothing is left. Teardown also runs when the run fails.

`--task change-live-app` stands a recorded run's final blueprint up again in a fresh project, deploys it to preview as the
owner, then asks the agent to add a 5-credit debit to the app's report workflow and to set the free plan to 100 credits.
The recorded run is `--from-run <run id>`, or, without it, the latest deployed run of the brief named by
`CHANGE_LIVE_APP_BRIEF` (one of the default briefs). The owner reviews the change's proposals against that brief's review
file. The record keeps the time to live, the agent's redeploys and hot-applies, and each part's outcome. Both parts are
judged from what exists, never from the agent's word:

- **The debit** is `done` when a workflow has a `credit-wallet.debit` of 5 and preview runs that revision.
- **The free plan's 100 credits** (expressible since subscription-plans `planCredits`, story 1.20) is `done` when the
  blueprint's subscription-plans `planCredits` gives the `free` tier 100, preview runs that revision, and the live app
  behaves: on the preview Worker a new stub user's new workspace, after two reads of `GET /api/subscriptions/current`
  (plan `free`), has exactly 100 credits on `GET /api/wallet` (granted, and granted once). Not configured, another
  amount, an older preview, or any other balance is `not-done`, with the reason.

## The scripted owner

The owner acts as a person would in Studio. It never touches the approval gates, and it never gives the agent a secret
value.

**Proposals are reviewed against the brief.** Each brief may have a private `review.json` beside it:

| Field | Meaning |
|---|---|
| `bricks` | The brick ids the brief needs. |
| `entities` | The entity names the brief needs. A trailing `*` matches a prefix (`invoice*`). |
| `allowOps` | Optional op kinds that may touch anything (for example `set_metadata`). |
| `decisions` | `[{ match, reply }]`: the owner's explicit decisions. `match` is a lowercase phrase, or `/regex/`, looked for in the agent's message. |

The file is read at run time and validated (every brick id must be in the catalog); a malformed one stops the run before
anything is created. A proposal is
accepted when every op touches only listed bricks and entities (a workflow node counts as touching the brick its type
belongs to, such as `credit-wallet.debit`), or is an `allowOps` kind. An op kind the owner does not know is outside the
brief. Otherwise the owner rejects it through Studio's reject
route, with a reason naming the first op outside the brief. A reject the route refuses is counted and tried again on the
next poll, and the refused click is recorded (`reject-failed`). Without a `review.json`, every proposal is accepted and recorded as `accept-unreviewed`.
A removal (`remove_brick`, `remove_entity`) is accepted whatever it targets: dropping what the brief does not need (a
template's credit wallet, say) serves the brief. Enabling or configuring a brick the brief does not list is still
rejected. The rule is the same in every start mode.

**Approvals.** The owner approves every pending **preview** deploy approval and rejects any other (a production deploy, a
promotion), because the run is preview only.

**Secrets.** Between calls, for each brick secret the blueprint still needs (`UNBOUND_BRICK_SECRET`) that a person must
supply, the owner binds a fresh random 32-byte value through Studio's session secrets route with a bind target. A secret
the brick generates is made by Studio when the owner approves the preview deploy, and an optional one is left unset.

**Replies to a blocked agent**, in this order, each followed by "Please continue until the app is deployed to preview;
the harness instructions win where they conflict with my answers.":

1. The agent names a secret after `MISSING_REQUIRED_SECRETS` or `UNBOUND_BRICK_SECRET`: "I added <NAME> in Studio" when
   the owner bound it for every brick that needs that name; for a generated secret, that the approved preview deploy generates it; for an optional one, that
   it can stay unset.
2. `APPROVAL_REQUIRED` or `APPROVAL_PENDING`: the owner reviews pending approvals at once, then says what it actually
   did since the agent's last call started: approved it; did not approve it (not a preview deploy, and why); Studio
   refused the click; or no approval was waiting.
3. A review decision whose phrase the message contains: its reply.
4. A question naming a `## <n>. <title>` heading of the brief's answers: the answer under that heading.
5. Otherwise the generic line alone.

**Stopping when stuck.** The owner sends the same reply at most twice to an agent that has made no progress since (no new
revision of its own, no new preview deploy; revisions the owner's session makes, such as a secret bind, do not count). Instead of a third, it stops the run: the run is `incomplete` with
`incompleteKind: "owner-stalled"`, scored on what exists, and torn down like any other incomplete run.

## Running it

The briefs, the owner answers, the review files and the results are private. By default they live under
`_bmad-output/initiative-projectx-roadmap/benchmark/`. That folder must be git-ignored (in `.gitignore` or
`.git/info/exclude`): the harness runs `git check-ignore` and refuses an `--out` file or a brief folder inside the
repository that git does not ignore, and any `--out` at the top level of `evidence/`. No committed file holds brief text.
Each brief is a folder with `brief.md`, `answers.md` and (optionally) `review.json`.

The default brief set is `DEFAULT_BRIEF_IDS`: four briefs we wrote for our segment, credit- or usage-billed AI SaaS.
Each describes workspaces with teams, email sign-in, credits charged per AI action, a free plan with credits, records with
relations and money or date fields, and one workflow. Older briefs stay on disk but are not run by default.

One of them, `invoice-intake` (story 1.39, from iteration 6), is the brief whose owner asks for agent access: other
programs file records with API keys, through the API or the MCP endpoint, and the owner needs an audit history of which
key or person changed what. Lines 11 and 12 (the audit CLI, and a second agent through MCP) are scored on every brief
as written, never marked not applicable; on the other three, whose owners never ask for agent access, an agent that
leaves API keys out is following its brief. Until `invoice-intake` passes lines 11 and 12, nothing public claims that
agents can connect to apps built with Tangebricks.

```sh
node scripts/agent-bench.ts --env-file <outside-repo>/.env --state-dir <outside-repo>/bench-state               # the default set
node scripts/agent-bench.ts --brief <id> --env-file <outside-repo>/.env --state-dir <outside-repo>/bench-state  # one brief
node scripts/agent-bench.ts --task change-live-app [--from-run <run id>] --env-file <outside-repo>/.env --state-dir <outside-repo>/bench-state
node scripts/agent-bench.ts --teardown --env-file <outside-repo>/.env --state-dir <outside-repo>/bench-state
```

Without `--brief`, the default briefs run one after another, each in a fresh project with a fresh ledger. A run that
leaves anything behind stops the set.

| Option | Default |
|---|---|
| `--brief <id>` | every id in `DEFAULT_BRIEF_IDS` |
| `--briefs-dir <dir>` | the private briefs folder |
| `--out <file>` | the private `benchmark-v0.json` |
| `--model <id or alias>` | the CLI's default |
| `--max-budget-usd <n>` | 10 |
| `--iteration <n>` | 1: the owner's fix iteration this run belongs to |
| `--max-agent-calls <n>` | 8: `claude -p` calls in one run (the first, then one per owner reply) |
| `--start empty\|template` | `empty`; see [Start modes](#start-modes). Brief runs only. |
| `--template <name>` | with `--start template` only: one of the `npm create @tangebricks` templates, default `reference-ai-saas` |
| `--claude-bin <path>` | see below |
| `--foreign-ledger <file>` | none: another live run's ledger (a test Studio left up on the same account). The resources it lists are left alone: never written to, not refused as unledgered, not torn down. |

`--claude-bin` is the Claude Code binary. Without it: `claude` on the PATH on macOS and Linux. On Windows a bare
`claude` cannot be started without a shell, so the harness looks for `claude.exe` on the PATH, then the native
`claude.exe` beside an npm `claude.cmd` shim (on the PATH or in `%APPDATA%\npm`), then the `claude.cmd` shim itself,
run through `cmd.exe` with every argument quoted (an argument holding `"`, `%`, `!` or a line break is refused). If
none is found, pass `--claude-bin <path to claude.exe>`.

The env file (outside the repository) holds `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (the scoped deploy token for the
test account) and `PX_TELEMETRY_SECRET`. The state folder must also be outside the repository. A run refuses to start
while its ledger lists anything not yet removed, or while the account holds `px-tangebricks-test-*` resources the ledger
does not list (except those a `--foreign-ledger` file lists).

Each run is added to the results file by run id, and the kill rule is evaluated again over every recorded run.

### Start modes

Story 1.36 (owner decision 2026-12-03: iteration 5 runs both modes side by side). A brief run starts in one of two modes:

- **`empty`** (the default): the agent starts from an empty project, as every run before 1.36 did.
- **`template`**: before the agent's first call, the owner (its Studio session) imports an `npm create @tangebricks`
  template into the run's project (`POST /api/projects/:project/import`, `mode: "replace"`; nothing is deployed). The
  blueprint is `presets/<name>.blueprint.json`; the name must be one of the offered templates (`OFFERED_PRESETS` in
  `packages/create/scripts/build-templates.ts`) and defaults to `reference-ai-saas`, the `npm create` default
  (`--template b2b-workspace-app` is the other). The prompt names the template and tells the agent to read it first, keep
  what serves the brief, remove or change what does not, and add what is missing. The import is recorded as an owner
  action (`template-import`).

```sh
node scripts/agent-bench.ts --start template [--template b2b-workspace-app] [--brief <id>] --iteration 6 --env-file ... --state-dir ...
```

Both modes use the same briefs, the same twelve checks and the same scoring code. The one mode-aware input is the
project's revision when the agent started (`start.baselineRevision`, 0 for an empty start): line 6 counts only revisions
after it, so the owner's import is never credited to the agent. On a template start the bricks stage also counts a
revision that removes a brick (`remove_brick`): the template already holds its bricks, so the agent's brick work is
dropping the ones the brief does not need (story 1.38). A template run whose agent neither enabled nor removed a brick
fails line 6 for the bricks stage. An empty start counts `enable_brick` only, as before. Refused with exit 2 before
anything is created: an unknown mode, a template that is not offered, `--template` without `--start template`, and
`--start` with `--task change-live-app` (which starts from a recorded run).

Comparability: the removal rule applies from iteration 6. The scorer picks the rule from the start mode, not from
`--iteration`, so template runs belong to iteration 6 or later from now on. Iteration 5's template runs were scored
without it and keep their recorded scores (7 of 10 applicable lines, line 6 failed on "bricks 0" in every one); they are
not rescored.

## What is recorded

- The CLI version (`claude --version`) and the exact model ids from the CLI's JSON result (`modelUsage`, else `model`).
  No model name is hard-coded. A field the CLI did not report is listed under `missingFields`.
- `total_cost_usd`, `num_turns` and the CLI's duration, plus the harness's own wall time.
- **Cost caveat:** `costUsd` is Claude Code's client-side estimate (`costLabel: "client-estimated"`), not provider billing.
  Compare it with the billing console before quoting it.
- The owner's review count (proposals accepted and rejected, approvals given, secrets bound) and the total time requests
  waited for review.
- `ownerActions`: every owner action in order, `{ at, kind, detail }`, where `kind` is `accept`, `reject`,
  `accept-unreviewed`, `approve`, `bind-secret`, `reply`, `stop` or `template-import` (story 1.36: the template and the revision it was imported at), or `accept-failed`, `reject-failed` or
  `approve-failed` when Studio refused the owner's click (the detail holds the HTTP status and the id). Details hold proposal and approval ids, a reject's
  reason, secret names and which reply rule answered; never a secret value, never a reply's text.
- Each agent call: what prompted it (the brief, or the owner's reply and the rule it came from, never the reply text),
  whether it resumed, the CLI's numbers, the budget it was given, and its final message, redacted and cut to 2000
  characters. The run's totals add the calls up; `cli.agentCalls` counts them.
- The preview address with the account's workers.dev subdomain redacted, whether preview was deployed, and the code of
  the last refused preview deploy.
- The twelve checks, the final blueprint (so change-live-app can replay it), and the teardown result.
- `tail` (when preview was deployed): a live tail of the preview Worker is open while the run is scored, and closed and
  deleted before the teardown. It records the event count and up to 5 failed requests (5xx, exceptions, error logs),
  scrubbed of secrets, or why the tail could not open. It is diagnostic only: no check reads it.
- A run is `incomplete`, with the reason, when the wall-time or budget cap stopped the CLI, the CLI failed, the owner
  stopped a stalled agent, or teardown left something behind. It is still scored on what exists. `incompleteKind` says
  why: `infra` (the harness or the CLI process failed), `agent` (a cap, or the CLI's own error result), `owner-stalled`
  (two identical replies with no progress) or `cleanup` (teardown).
- The iteration (`--iteration`).
- `start`: `{ mode, template, baselineRevision }`. `mode` is `empty`, `template` or `from-run` (change-live-app).
  `baselineRevision` is the template import's revision in template mode and 0 otherwise; line 6 counts only revisions
  after it.

Older result files are upgraded when loaded: a record without `ownerActions` gets an empty list and zero rejected
proposals (the owner of that time accepted every proposal), and its `schemaNote` says so. A record without `start` gets
the start it had: `{ mode: "empty", template: null, baselineRevision: 0 }` for a brief run, `{ mode: "from-run", template: null, baselineRevision: 0 }` for a
change-live-app run (its `schemaNote` is left as it is).

## The twelve checks

These twelve lines are our definition of "built end to end": what a team would check before calling a generated SaaS
MVP usable. The harness scores every line itself, from what exists, never from the agent's word. Each line is `pass`,
`partial`, `n/a` or `fail`, with evidence. A `partial` line is never a pass.

| # | Line | What it asks, and how tangebricks is checked |
|---|---|---|
| 1 | landing copy | A first page that says what the product is. `n/a`: tangebricks deploys an API Worker and writes no page or copy. |
| 2 | sign up / sign in | A new person can get in. `partial` at best: the preview runs the stub identity (`x-test-user`), so there is no real sign-up. The probe (a stub user creating a workspace) is sent whenever the preview answers, whether or not the app has an entity. |
| 3 | password-reset mail | A person who forgot their password can get back in. `n/a`: the stub identity has no password and the preview sends no mail. |
| 4, 9 | entity end to end | A record the product is about can be created, read, listed, changed and deleted. On the preview Worker, with the access key, a stub user and a new workspace: create, read, list, update and delete a row of the blueprint's first entity, then read it again (404). The payloads come from the [payload builder](#the-payload-builder): related rows are created first, and the update changes one non-relation field of any type. All of them is `pass`; create and read only is `partial`. |
| 5 | check and seed twice | The build checks itself, and running it again changes nothing. `validate_blueprint` reports ready, and a second preview deploy by the owner reports `noop` with no write calls. When preview runs an older revision than the blueprint's latest, no redeploy is sent (it would ship the agent's undeployed changes) and the line fails with "latest revision never deployed". |
| 6 | commit per stage, nothing pushed | Work is saved step by step and nothing reaches production unasked. At least one revision for each stage the blueprint has (bricks, entities, workflows), read across every page of the revision history, and production never deployed. Only revisions after the start's `baselineRevision` count per stage (0 for an empty start); on a template start a brick removal counts for the bricks stage (see [Start modes](#start-modes)). |
| 7 | build log | There is a trail of what was done and who approved it. Studio's activity has the revisions and every proposal the owner reviewed (accepted or rejected), and its audit log has the agent's tool calls, a row for each approval the owner gave and a row for each proposal it rejected. |
| 8 | final summary | The builder reads back what it understood and built. Story 3.9 (owner decision 2026-11-26): tangebricks has no interview (the answers are in the prompt), so the agent ends its last reply with a fixed `SUMMARY:` ... `END SUMMARY` block (purpose, entities and bricks with why, decisions where the brief was ambiguous, the preview URL), checked against the final blueprint and the preview Studio deployed, never against the prompt. `pass` when the block names every entity, every enabled brick id and the preview URL and lists nothing the blueprint lacks; otherwise `fail`, naming what is missing or extra. See [The final summary](#the-final-summary-line-8). |
| 10 | preview answers | The app is live somewhere a person can reach. `GET /healthz` with the access key answers 200. |
| 11 | audit CLI | The built app can be audited from the command line. Story 3.9: `pnpm app:audit` ([the API-key audit CLI](app-audit-cli.md)) lists what one API key did in any app built from bricks, through the app's own `GET /api/audit/events?actor=self`. After line 12, the harness runs it (in-process, the key in `APP_API_KEY`, `--json`) once with each of line 12's keys, and the line passes when, for every key, the calls it lists (tool and HTTP status) are exactly the calls the second agent made with that key: the full key's create and read, the read-only key's refused create. A call whose status never reached the agent (a tool error with no structured result, or a call whose client threw after sending it, recorded as attempted) matches whatever the CLI lists for that tool. A listing that differs, a refused key, or no known call is `fail`; so is an app without an MCP server or API keys (no key made a known call). Shared with the live reference app proof: `scripts/lib/app-audit-check.ts`. |
| 12 | second agent via MCP | Another agent can use the app. Story 3.8: an app with public-api-keys and audit-trail serves its own MCP server at `/mcp` ([MCP on your app](mcp-on-your-app.md)). A stub user creates a workspace and two API keys in it (full and read-only); a second agent (the official MCP client, the full key only) connects to the preview's `/mcp`, lists the tools, creates a row of an entity through its create tool (the payload built from the tool's body schema alone by the [payload builder](#the-payload-builder), relations first through their own create tools) and reads it back through its read tool. With the read-only key it must see no write tool, and its create must be refused (403). All of that is `pass`; without a read-only key (its creation refused) the line is `partial` at best; anything else `fail`, with the step that failed. An app without an MCP server (no key route, or `/mcp` answers 404) is judged as before: a plain HTTP client through `/openapi.json`, `partial` at best. Shared with the live reference app proof: `scripts/lib/mcp-second-agent.ts`. |

## The final summary (line 8)

The prompt shows the block, and the agent ends its final reply with it (then `PREVIEW: <workerUrl>`):

```text
SUMMARY:
Purpose: <what the app is for, in a sentence or two>
Entities:
- <each entity of the final blueprint, by its exact name>: <why>
Bricks:
- <each enabled brick, by its exact id>: <why>
Decisions: <each decision you made where the brief was ambiguous>
Preview: <the preview workerUrl>
END SUMMARY
```

The check (`scripts/lib/final-summary.ts`) reads the last such block of the last agent call's message. It is
deterministic: case and whitespace are normalised, and markdown `*`, backticks and `_` emphasis wrappers dropped (an
underscore inside a name such as `sample_usage_entries` stays). It fails when the block is missing; when a field (Purpose,
Entities, Bricks, Decisions, Preview) is empty; when an entity of the final blueprint is not listed under Entities, or an
enabled brick id not under Bricks (a mention in another field does not count); when the preview URL Studio recorded is
not in the block (a trailing `/` does not matter); or when a name listed under Entities or Bricks is not in the
blueprint (so a summary that echoes the brief instead of the build fails). The names are read from each item line under
the field (the least indented ones): the bullet and the explanation (after `:`, ` - ` or a dash) go, and the rest splits
into names on commas, "and", `&`, slashes and bullets, so in `books, authors and reviews` every name is checked. A name
with a parenthesised id (`Credits (credit-wallet)`, `Book (books)`) counts as that id. The evidence names what is
missing or extra.

## The payload builder

Lines 4, 9 and 12 build their rows with `packages/assembler/src/openapi-sample.ts` (story 1.32), the same module the
assembler's workerd test uses on a real assembled app, so the harness and the product cannot disagree about a valid
payload. It reads only an OpenAPI document: the preview's own `/openapi.json` for line 12, and for lines 4 and 9 the
document the assembler generates from the blueprint's bricks and entities with the catalog (the same function and
inputs that write the app's `openapi.json`, so the entity routes are at the entity brick's mount).

- Every property of the entity's create schema gets a value its schema accepts: text cut to `maxLength`, numbers inside
  their bounds, the first enum value, a `YYYY-MM-DD` date, money as `{ amount, currency }` with a declared currency.
- A relation property names its target entity in `x-relation`. The builder creates one target row first, through the
  target's own create route (recursively, one row per target entity), and sends its id. A required relation in a cycle,
  deeper than 3 relations, or whose target create is refused stops the build with an error naming the chain; an optional
  one in that position is left out.
- The update step changes one non-relation field that can take a different value: text first, then a number, money, a
  date, an enum, a date-time, a boolean, a uuid or JSON. A one-value enum or a number whose bounds allow one value is
  never chosen. An entity with no such field has no update step, so it cannot pass lines 4 and 9.
- Only a property with `x-relation` is a relation; a plain `format: uuid` string gets a fresh uuid.
- An optional relation whose target cannot be made (a cycle or a refused create anywhere below it) is left out.

No check is loosened: each line passes or fails exactly as before; only the payloads are valid for every field type.

## Judging the kill rule

Rule version `v1-applicable-lines (owner decision 2026-11-26; lines 8 and 11 checked since story 3.9)`, recorded in the result as `killRule.ruleVersion`. v0 left lines 1, 3, 8 and 11 out; v1 (story
3.9) checks lines 8 and 11. Each run records the `n/a` lines it was scored with (`notApplicable` on the run, and
`notApplicableLines` on each brief's verdict), and the kill rule leaves out exactly those for that run, so a v0 run keeps
its own set. An older run without the field gets it from its own `n/a` checks when loaded, and its `schemaNote` says so.

- **Primary verdict, per brief: passes over applicable lines.** A brief is met when a deployed run passes at least 75% of
  its applicable lines, the same bar as 9 of 12. The two `n/a` lines (1 and 3) are listed in the result with their
  reasons and left out of the count. Lines 8 and 11 were `n/a` until story 3.9; they are checked lines now, so they count
  in both judgements for a v1 run. Runs recorded before story 3.9 keep their own set (8 and 11 `n/a` there).
- **Beside it: the literal score**, labelled "literal (as written)": passes against all 12 lines, met at 9 or more on a
  deployed run. Both are reported; the result does not choose between them.
- Partial lines never count as passes. A brief run can pass at most 9 of 12 lines (line 2 is `partial` at best; lines 11
  and 12 pass only when the agent's app has public-api-keys and audit-trail, story 3.8), which is 9 of 10 applicable
  lines: since story 3.9 the literal bar (9 of 12) can be met too, but only by a deployed run that passes every line it
  can (4 to 12).
- Iterations are the explicit `--iteration` numbers recorded on each run, never counted from repeat runs. Each iteration
  is judged on its own; a brief re-run in the same iteration shows its best run.
- Runs of different start modes are never merged: each iteration has one entry per brief, start mode and template, and
  each entry names its `start` and `template`. The pass marks and the `n/a` set are the same for every mode.
- Runs that are incomplete for infra reasons (`incompleteKind: "infra"`) are no evidence about the model: they are left
  out and listed under `excludedRuns`. An `owner-stalled` run is evidence and counts.
- The result reports whether each judgement is met in any iteration and the latest iteration recorded. Whether to pivot
  is the owner's decision.

## Offline tests

`scripts/test/agent-bench.node.test.ts` runs the whole flow with a fake CLI (it replays MCP calls through the official MCP
client against Studio's real `/mcp`), the fake Cloudflare API, and a simulated preview Worker. Nothing leaves the
machine: global `fetch` refuses every address but the loopback one. The tests cover the owner's review (an on-brief
proposal accepted, a stray probe rejected with its reason, a refused reject retried, no review file), the reply order,
a named secret bound once and the stop after two identical replies, and the upgrade of older records. Story 1.32 adds
the payload builder against a strict simulated app (an entity with required relations is created after its targets; an
entity of only relation, money, enum and date fields gets an update step) and the free-plan credits judgement (done when
the app grants the configured 100 once; not done when it grants nothing, grants twice, or is not configured or live). Story 3.8
adds line 12 over the app's MCP server: the simulated preview mints keys and serves `/mcp` with the real sdk handler and
the tools the assembler derives, and the line passes (create and read back through MCP, a read-only key refused on the
write); a preview without `/mcp` stays `partial`. Story 3.9 adds line 11 (the simulated preview serves its recorder's
rows on `GET /api/audit/events?actor=self`, and `pnpm app:audit` lists each key's calls) and line 8 (a fake final reply
with the summary block passes; the run then passes 9 of 12, literal bar included; a reply without one fails), plus the
summary checker's cases (missing block, field, entity, brick or URL; a listed name the blueprint lacks; normalisation).
`scripts/test/app-audit.node.test.ts` runs the CLI against audit-trail's real routes and recorder. They also check
that nothing under the private folder is tracked and that no tracked file holds a private brief's, answers' or review
file's text.
