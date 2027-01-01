# Changelog

## 1.3.0 — daily spend caps in money (story 14.6)

### Added

- Daily caps in money, off by default: `dailySpendCapMicro` for the app, `workspaceDailySpendCapMicro` for each workspace
  and `planDailySpendCaps` per subscription-plans plan, with costs worked out from tokens and the new `modelPrices` table.
  Amounts are whole micro-units (migration 0004). The call caps are unchanged.
- The most a call can cost is reserved before the provider is called and settled after, so parallel calls cannot pass a
  cap. A call that failed, timed out or reported no usage keeps its reservation.
- `429 DAILY_CAP_REACHED` says which limit was reached and until when: `scope` (`app`, `workspace` or `unpaid`) and `resetAt`.
- New answers: `429 SPEND_CAP_REACHED` with `scope` and `resetAt`, `503 SPEND_CAP_UNAVAILABLE`, and `503
  MODEL_PRICE_UNKNOWN` for a model without a price while a cap is set.
- Alerts `spend_cap_near` (80%) and `spend_cap_reached`, once per counter and day, as log lines and, with audit-trail, in
  the workspace's audit log.
- `ai_generation_logs.cost_micro`: the estimated cost of a call whose model has a price. It is the app owner's cost, so
  the manifest leaves it out of privacy exports (`exportOmit`, story 14.17), which name the column and the reason. The
  audit rows of the alerts have no amounts either; the log lines do.

## 1.2.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.2.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.2.0 — the unpaid share of the daily cap (story 6.9)

- New setting **`unpaidDailyCallCap`**: model calls per UTC day shared by every workspace that has never paid. Default
  `-1`: 20% of `dailyCallCap`, rounded down, at least 1, and 0 when `dailyCallCap` is 0. Otherwise 0 to 5000; a value
  above `dailyCallCap` is clamped to it with a warning logged once (it does not stop the Worker).
- A call from a workspace that never paid takes a slot of the shared `unpaid` counter between its workspace slot and the
  app slot (same atomic upsert, same give-back rules); over it the call answers `429 DAILY_CAP_REACHED`. Paid
  workspaces use only the app-wide pool.
- "Paid" comes from credit-wallet's `walletCharger.hasPaid` (credit-wallet 2.1.0), read through the `charger` the
  assembler wires with `billingMode` `wallet`. New host-only route option `paidLookup` (not in the manifest) for a host
  that mounts the routes with billing `none` and still wants the split.
- **No lookup, no split:** with no wallet (billing `none` in an assembled app, or no credit-wallet), a host charger
  without `hasPaid` or a wallet older than credit-wallet 2.1.0, every workspace keeps the whole `dailyCallCap`, as before,
  and a warning is logged once. **Fail closed** only when a configured lookup throws or answers something that is not a
  boolean: the workspace is then held to the unpaid pool.
- Any verified payment counts as paid, sandbox (test mode) payments included.
- Existing projects take the new setting at its default on their next assembly. The assembled entry passes the new
  option, so its hash changes.

## 1.1.0 — Workers AI provider and hard cost caps (story 3.5)

- **Workers AI adapter** (`WorkersAiAdapter`, provider `workers-ai`): generation through the Worker's `AI` binding, no
  key and no external account. The routes register it whenever the binding is present; without it, generate still
  answers `503 NOT_CONFIGURED`. The brick declares the binding (`bindings: { "AI": "ai" }`), so every assembled app with
  llm-gateway gets `"ai": { "binding": "AI" }` in its wrangler.jsonc and Studio attaches it on deploy. Each call has a
  30-second time limit (`504 PROVIDER_TIMEOUT`).
- **Daily call caps** (migration 0003, table `ai_daily_call_counters`): `dailyCallCap` (whole app, default 200 per UTC
  day) and `workspaceDailyCallCap` (per workspace, default 50). A slot is taken atomically before the model is called;
  over the cap answers `429 DAILY_CAP_REACHED`, a counter error refuses the call (`503 DAILY_CAP_UNAVAILABLE`), and 0
  turns generation off.
- **Defaults are cheap**: `models` is `@cf/ibm-granite/granite-4.0-h-micro:0.1:0.5` and `maxTokens` 256 (was
  `gpt-4o-mini:1:2` and 4096).
- **maxTokens is clamped**: a request asking for more than the ceiling gets the ceiling instead of `400`. A value that is
  not a whole number of 1 or more is still `400`.
- **Idempotency-Key**: a repeated key in the same workspace answers `409 IDEMPOTENCY_KEY_REUSED` and never reaches the
  model or the wallet (table `ai_request_keys`).
- **Usage**: a provider that reports no token usage is billed the whole reservation.
- **The account's cost is covered**: a call whose Workers AI attempt timed out or came back empty is charged the whole
  reservation, not refunded. Each provider attempt takes its own daily slot, and nothing falls back after a timeout.
- **Hard maxima**: `dailyCallCap` and `workspaceDailyCallCap` at most 5000, `maxTokens` at most 4096. The global cap is
  per app database, so per environment. A cheap balance read comes before the slots; the workspace slot is taken first.
- **Idempotency keys** store the user, return the first call's `logId` on a replay, and expire (24 hours used, 10
  minutes pending).
- **Workers AI errors** are logged as class, code and a short hash only.
- The `ai` binding may only be declared by a first-party brick with isolation `none`, under a name nothing else uses.

## 1.0.0 — initial versioned release
