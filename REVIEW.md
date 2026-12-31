# Reviewing a pull request

For anyone, person or AI, who reviews a pull request here. Read the diff against these rules in this order, and stop to
ask when a rule is broken rather than when the style differs. Setup and commands are in
[CONTRIBUTING.md](CONTRIBUTING.md); the risks behind the rules are in the [threat model](docs/threat-model.md).

Each rule ends with what enforces it. **Not checked** means no lint or test catches a violation, so the reviewer is the
only guard: spend your time there.

## Priorities

1. One tenant can never read or change another's data.
2. Every write checks who the caller is and what they may do.
3. Credits and money are never lost, doubled or made up.
4. An AI agent cannot approve its own risky change.
5. No secret reaches a log, a response, telemetry or git.
6. A migration never breaks or loses data in a deployed app.
7. MCP is never a way around a rule that HTTP enforces.
8. Everything else: correctness, tests, docs, size.

## For every change

- No test, threshold or lint is loosened to get green. An allowlist, exemption or `skip` entry added in the diff needs
  a reason that is true; read the code it excuses. The lists are named under each rule below. **Not checked:** the
  lints require a reason, not a good one.
- A behaviour change has a test that fails without it. **Not checked**, except that `pnpm coverage:money` holds coverage
  floors for the money and auth bricks (`vitest.coverage.config.ts`).
- A claim in docs, a manifest or the UI matches the code. `scripts/check-brick-claims.ts` and
  `scripts/check-no-simulated-success.ts` catch known fakes only.
- Files under `evidence/` and generated files come from their script, not by hand. `pnpm evidence:check`,
  `pnpm proof:check` and `pnpm docs:bricks:check`.

## 1. Tenant isolation

- A brick handler takes the workspace from the verified context, `c.get("ctx").workspaceId`, set by
  `workspaceMiddleware` (`bricks/multi-workspace/src/middleware.ts`), never from the query or body.
  `pnpm lint:workspace-id` (`EXEMPTIONS` in `scripts/lint-workspace-id-source.ts`). It matches known spellings, so a
  renamed field or a path parameter used as a workspace gets past it.
- Every query on a table with a `workspace_id` column binds it: use `scoped` (`packages/sdk/src/scoped.ts`), or write
  `workspace_id = ?` in the SQL. `pnpm lint:tenant` (`scripts/lint-tenant-queries.ts`), also run by
  `pnpm catalog:conformance`. Exemptions are in `scripts/tenant-lint-allowlist.json` or a `tenant-lint: allow` comment.
- `global` and `systemScope` (`packages/sdk/src/scoped.ts`) appear only where no tenant request can choose the row, with
  a true reason. The same lint reads their queries; the reason itself is **not checked**.
- SQL in `packages/` and `apps/studio-api/src` filters by the org and project that `authorizeProjectAccess`
  (`apps/studio-api/src/auth.ts`) returned. The tenant lint reads `bricks/*/src` only. The attack suite in
  `apps/studio-api/test/control-plane-attack.test.ts` covers the routes; the SQL itself is **not checked**.
- In a brick, an unknown id and another tenant's id both answer 404, so a caller cannot tell which exist. **Not
  checked:** the attack suite (`packages/assembler/test/cross-tenant.fuzz.test.ts`) and the conformance kit also accept 400 and 403.
- `packages/assembler/test/attack-suite.known-failures.json` and
  `apps/studio-api/test/control-plane-attack.known-failures.json` stay empty. Fix the route instead of adding an entry.
- Unique keys on tenant data include `workspace_id`, idempotency keys too. **Not checked** in general;
  `bricks/credit-wallet/test/workspace-scoped-keys.test.ts` covers the wallet.

## 2. Permissions

- A mutating brick route calls `requirePermission` (`packages/sdk/src/permission.ts`) and returns its refusal before it
  reads the body or writes. `pnpm lint:route-permissions` fails production-tier bricks. For beta and experimental bricks
  it only prints a report, so there the rule is **not checked**.
- A route in the manifest's `permissionExempt` names the guard that protects it and a true reason. The same lint
  (`scripts/lint-route-permissions.ts`) checks the guard is present, not that it is enough.
- A Studio API route keeps its checks and its place: a diff of `apps/studio-api/route-inventory.txt` is a change to who may
  call what, so read it line by line. `apps/studio-api/test/route-inventory.node.test.ts` fails when the list is out of
  date (`pnpm studio:routes` writes it). It lists checks of who is calling, not whether they are enough,
  and its limits are at the top of `scripts/lib/studio-route-inventory.ts`;
  `apps/studio-api/test/control-plane-attack.test.ts` sends the requests. `pnpm lint:route-permissions` reads bricks only.
- A new Studio API route checks who calls, or stands on one of the two short lists in
  `apps/studio-api/test/route-guards.node.test.ts` with the reason. A line added there is a decision: ask why. What the test
  cannot see is written at its top.
- A changed default role is deliberate. `test/route-permission-defaults.test.ts` pins the roles of every mutating route
  of the production bricks.
- A `GET` that returns admin-only data checks a role or permission. **Not checked:** the lint
  (`scripts/lint-route-permissions.ts`) reads mutating routes, and for bricks with `httpRoutes` only compares a `GET`
  with its declaration.
- A new admin-only route in a brick is added to `ADMIN_CLASS` in `packages/assembler/test/cross-tenant.fuzz.test.ts`, or
  no plain member is tried on it. **Not checked.** A new public route goes in `PUBLIC_ROUTES` there, with a reason; the
  suite fails until it does.
- Writes to all-tenant tables need `platformOperatorRefusal` (`packages/sdk/src/authorise.ts`), not a workspace role.
  `packages/assembler/test/cross-tenant.fuzz.test.ts` fails when a `platform-admin` route is missing from its
  `OPERATOR_CLASS` list; an operator route in another brick is **not checked**.
- A Studio project route calls `authorizeProjectAccess` (`apps/studio-api/src/auth.ts`) with the right mode (`read` or `mutate`) and scope. The route
  matrix in `apps/studio-api/test/control-plane-attack.test.ts` enumerates every registered route.
- A new public, sign-in, money or fan-out route has a `rateLimit` rule (`packages/sdk/src/rate-limit.ts`).
  **Not checked;** `packages/assembler/test/rate-limit.attack.test.ts` tests the limiter on chosen routes.

## 3. Credits and money

- Amounts are integers: credits in thousandths (`toMilli`, `packages/sdk/src/credits.ts`; names end in `Milli`), money
  in minor units (`toMinorUnits`, `packages/sdk/src/payment-gateway.ts`). No float arithmetic, no silent rounding.
  **Not checked** by a lint; `bricks/credit-wallet/test/milli-credits.test.ts` covers the wallet.
- A balance change and its ledger row are one `db.batch`. The balance is never read, changed in JavaScript and written
  back. `createWallet` in `bricks/credit-wallet/src/wallet.ts` is the pattern; `bricks/credit-wallet/test/H5.wallet.test.ts`
  tests it under concurrency. For a new money path: **not checked**.
- An `UPDATE` that matches no row raises nothing and does not undo the batch. Look for a check of `meta.changes`, or a
  constraint that makes the batch fail. **Not checked.**
- Other bricks move credits through `walletCharger` (`bricks/credit-wallet/src/charger.ts`), never by writing the
  wallet's tables. `pnpm lint:deps` stops an import by path; SQL on another brick's table is **not checked**.
- Every charge, grant, refund and transfer takes an idempotency key. A reused key with other content is refused, not
  answered as a success. `CONF_IDEMPOTENT_WRITE` in the conformance kit (`packages/harness/src/conformance/index.ts`)
  checks a replay adds no row, unless the brick skips it. Two requests at the same time: **not checked** by the kit.
- A payment is credited only after the webhook signature holds and `checkGatewayOrder`
  (`packages/sdk/src/payment-gateway.ts`) matches order, exact amount, currency and customer. Tests:
  `bricks/credit-wallet/test/H5.payment-routes.test.ts`, `bricks/checkout-gateway/test/checkout-webhook.test.ts`,
  `bricks/subscription-plans/test/plan-payments.test.ts`.
- With no provider configured, a route answers `NOT_CONFIGURED` (`NotConfiguredError`,
  `packages/sdk/src/not-configured.ts`). It never reports a success it did not have.
  `apps/studio-api/test/no-fake-default-wiring.test.ts` and `packages/runtime/test/no-placeholder-default.test.ts` cover the
  default wiring; a new brick is **not checked**.
- Promises are awaited. `pnpm lint:types` checks the paths its script lists in `package.json`: a new money brick must be
  added to that list and to `coverage:money`. **Not checked.**

## 4. Approvals

- An agent's risky edit becomes a proposal. `classifyApplyRisk` (`packages/blueprint/src/risk.ts`) alone decides; no
  route makes its own rule. Tests: `packages/blueprint/test/risk.test.ts`,
  `packages/mcp-server/test/proposals-default.test.ts`.
- A new op that deletes, or serves code, is added to `DESTRUCTIVE_OP_KINDS`, and a new brick that moves money to
  `MONEY_AFFECTING_BRICKS` (same file). The compiler makes `OP_SAFETY_METADATA` (`packages/mcp-server/src/tools.ts`)
  name every op; that the two lists are complete is **not checked**.
- A Studio route that deploys, promotes, rolls back, reverts or imports calls `gateDestructiveAction`, which uses
  `requireApproval` (`apps/studio-api/src/approvals.ts`), and is listed in `APPROVAL_GATED_ROUTES`
  (`apps/studio-api/src/approval-gate.ts`), so a failed action gives the approval back. Existing routes:
  `apps/studio-api/test/approvals.test.ts`. A new route without the gate: **not checked**.
- An approval is bound to everything that changes the outcome. A new option on a gated route goes into the target or
  `computePlanFingerprint` (`apps/studio-api/src/approvals.ts`). **Not checked** for a new option.
- Approving, rejecting and accepting need a signed-in person: `sessionReviewerRefusal`
  (`apps/studio-api/src/approvals.ts`). Decide on the verified caller's `kind`, never on a header, body field or tool
  argument. `apps/studio-api/test/approvals.test.ts`.

## 5. Secrets and logs

- A log line carries ids, codes and error names; never a header, token, email, request body or provider response.
  **Not checked:** no lint reads `console` calls. `packages/sdk/test/request-id.node.test.ts` covers the shared
  request-failure line only.
- An error answer never carries a database or provider message. **Not checked:** `CONF_ERROR_CONTRACT`
  (`packages/harness/src/conformance/index.ts`) checks the shape of an error, not its text.
- Run data, step previews and structured logs pass through `redactTelemetryPayload` (`packages/telemetry/src/index.ts`).
  Tests: `packages/telemetry/test/e2e-secret-scan.test.ts`, `packages/runtime/test/connection-secret-scan.test.ts`.
- Stored credentials are sealed (`sealJson`, `packages/sdk/src/sealed-json.ts`; `encryptSecretValue`,
  `apps/studio-api/src/secrets-vault.ts`) and never returned. `apps/studio-api/test/secret-leak-scan.test.ts` covers
  Studio; a new brick column holding a credential is **not checked**.
- A missing secret fails closed. No fallback constant in source. **Not checked** by a lint of ours; the `gitleaks` job
  in `.github/workflows/security.yml` finds strings that look like real keys, except in the paths `.gitleaks.toml` allows.
- A brick declares each secret and binding it reads. `pnpm catalog:conformance` finds `env.NAME` in the source;
  `CONF_SECRET_SCOPE` (`packages/harness/src/conformance/index.ts`) watches `c.env` while the kit runs.
- A URL a tenant can choose is fetched with `createPublicUrlFetch` (`packages/sdk/src/egress-guard.ts`), never plain
  `fetch`. **Not checked** by a lint; `packages/sdk/test/egress-guard.test.ts` tests the guard.

## 6. Migrations

- A released migration file is never edited, renamed or removed: add a new one. **Not checked** in a pull request:
  look for a modified file under `migrations/`. The provisioner refuses an edited one at deploy (`MIGRATION_EDITED`,
  `packages/deploy/src/provisioner/plan-core.ts`), but Studio's plan compares names only.
- A migration only adds. A drop, a narrower type or a `NOT NULL` column with no default needs the expand/contract
  header. `lintMigration` (`packages/assembler/src/migration-lint.ts`), run by `pnpm catalog:conformance`. It reads brick
  migrations; `apps/studio-api/migrations` is **not checked**.
- The old code still works on the new schema, because migrations run before the new code is live. **Not checked.**
- A new table has `workspace_id`, or is in the manifest's `globalTables` with a reason (`CONF_MIGRATIONS_UP`,
  `packages/harness/src/conformance/index.ts`), and has a privacy rule for erase and export (`pnpm catalog:conformance`).
- A changed brick gets a new version in `brick.manifest.json` and `package.json`, and a `CHANGELOG.md` section
  ([versioning](docs/versioning.md)). `pnpm catalog:conformance` checks that the two versions match and the
  changelog mentions it. That the version moved is **not checked** until the release, where `scripts/npm-publish.ts` refuses it.

## 7. MCP

- Studio's tools act on the token's own project, and the author is the verified token, never a header or argument.
  `apps/studio-api/test/control-plane-attack.test.ts` runs its attacks once per tool.
- A new tool gets the right scope from `requiredScopeForTool` (`packages/mcp-server/src/auth.ts`). Any
  new write tool gets `edit` unless it is named there, and a tool marked `readOnly` needs only `read`. That the scope
  fits what the tool does is **not checked**: read its code.
- A new Studio route has a rule in `STUDIO_ROUTE_PARITY_RULES` (`scripts/mcp-parity.ts`): an MCP tool, or a reason it is
  for people only. `pnpm mcp:parity`. Routes that `isHumanCustodyPrefixRoute` matches pass without a rule.
- In an app, a tool call is the HTTP request, sent through the same guards (`createAppMcpHandler`,
  `packages/sdk/src/app-mcp.ts`). No tool gets its own path to the data.
  `packages/assembler/test/app-mcp.attack.test.ts` and `packages/assembler/test/brick-tools.attack.test.ts`.
- Auth, operator and internal routes are never tools: `MCP_TOOL_DENYLIST` (`packages/sdk/src/entity-mcp-tools.ts`). A new
  internal prefix must be added there. **Not checked.**
- Tool definitions and answers stay small. `pnpm mcp:budget` caps every definition, but the answers of a fixed set of
  calls only: a new tool's answer is **not checked**.

## 8. Everything else

- Imports respect the boundaries in [import boundaries](docs/import-boundaries.md). `pnpm lint:deps`.
- `apps/studio-api/src/index.ts` does not grow: a new route goes in `apps/studio-api/src/routes/`, new logic in its own module.
  **Not checked.**
- `packages/deploy/src/target.ts` only re-exports: deploy code goes in a module under `packages/deploy/src/target/`.
  `scripts/test/refactor-sweep-uc8.node.test.ts`.
- A changed route, setting, table or tool follows the [versioning policy](docs/versioning.md): a break is a major
  version with a "Breaking" note. **Not checked.**
- Every commit is signed off. The `DCO` workflow (`scripts/check-dco.ts`).

## Writing the review

Lead with the findings, worst first. For each, give the file and line, what goes wrong and for whom, and the rule it
breaks. Say which rules you could not check. A suspected vulnerability in code already on `main` goes to
[SECURITY.md](SECURITY.md), not into a public comment.
