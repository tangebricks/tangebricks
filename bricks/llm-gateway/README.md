# LLM Gateway & Prompt Router (`@tangebricks/llm-gateway`)

Prompt templates, text generation through a provider adapter, and per-workspace token usage logs, under `/api/ai`.

## Workers AI (story 3.5)

The one built-in provider is **Workers AI**, through the Worker's `AI` binding: no key, no external account. The model
runs on the Cloudflare account the app is deployed to, and **that account pays for every call**. The brick declares the
binding (`bindings: { "AI": "ai" }`), so every assembled app with llm-gateway gets `"ai": { "binding": "AI" }` in its
`wrangler.jsonc` and Studio attaches it on deploy. Only a first-party brick running in the app's own Worker
(`isolation: "none"`) may declare an `ai` binding, and its name may not be one the platform reserves (`DB`, `ASSETS`,
`GRAPH_RUNNER`, `POC_ACCESS_KEY`, any `PX_*` or `BRICK_*` name) or one another binding uses. When the binding is there, the routes register the adapter as provider
`workers-ai` (the default `defaultProvider`). Without it, `POST /api/ai/generate` answers `503 NOT_CONFIGURED`, as
before (story 0.9).

- Each call has a 30-second time limit; a call that runs out of time answers `504 PROVIDER_TIMEOUT`.
- **The account pays for calls that reached Workers AI.** A call that timed out or came back with no text may still
  have been billed to the account, so the caller is charged the whole reservation (the row says `charged`, the answer
  carries `chargedCredits`), not refunded. Other provider errors are refunded in full.
- Every provider attempt uses its own daily slot: a fallback provider is tried only if a slot is left, and nothing is
  tried after a timeout (the timed-out call may still be running).
- The call always carries `max_tokens` (the gateway's clamped value). A call without one is never sent.
- Neither prompts nor outputs are logged. A Workers AI error is logged only as its class, its code and a short hash of
  its message, with a correlation id; never the message text.
- The cost is set by the token usage Workers AI reports. If it reports none, the call is billed its whole reservation.
- No Cloudflare AI Gateway and no other paid add-on is used.

## Cost caps (story 3.5)

Three limits keep the deploying account from running up a large bill. Each is a setting of the brick; change it in the
blueprint (`bricks: [{ "id": "llm-gateway", "config": { ... } }]`, or `configure_brick` in Studio) and redeploy.

| Setting                 | Meaning                                                      | Values    | Default |
| ----------------------- | ------------------------------------------------------------ | --------- | ------- |
| `dailyCallCap`          | Model calls per UTC day for the whole app (per environment)  | 0 to 5000 | 200     |
| `workspaceDailyCallCap` | Model calls per UTC day for one workspace                    | 0 to 5000 | 50      |
| `unpaidDailyCallCap`    | Model calls per UTC day shared by every workspace that never paid (story 6.9; see below) | -1 to 5000 | -1 (20% of `dailyCallCap`) |
| `maxTokens`             | Hard ceiling on a call's completion tokens (see below)       | 1 to 4096 | 256     |

**These are cost decisions for the app's owner.** Raising a cap or `maxTokens`, adding a pricier model to `models`, or
setting `billingMode` to `none` raises what the deploying account can be billed. The caps apply whatever the billing mode
is: with `none`, nothing is charged to wallets, but every Workers AI call is still counted and capped.

- **"Global" means per app database.** The `dailyCallCap` counter lives in the app's own D1, and each deployed
  environment (preview, production) has its own D1, so each environment has its own global cap. Two environments can
  together make twice `dailyCallCap` calls a day.
- With billing `wallet`, the wallet's balance is read first: a wallet that cannot cover the call's maximum cost gets
  `402` without using a slot. The atomic reservation below stays the real check.
- A call then takes one slot from its workspace's counter and then one from today's app-wide counter **before** the
  model is called (table `ai_daily_call_counters`, one row per scope and UTC day). Taking a slot is a single conditional
  upsert (`calls = calls + 1 WHERE calls < cap`), so parallel calls can never go past a cap.
- Over a cap the call answers `429 { code: "DAILY_CAP_REACHED", scope, resetAt }`: nothing is charged and the model is not
  called. `scope` says which limit it was: `workspace`, `unpaid` (the share of all workspaces that have never paid, below) or
  `app`. `resetAt` is when the counters start again, 00:00 UTC.
- A cap of `0` turns generation off completely: every call answers `429`.
- **Fail closed:** if the counter cannot be read or updated, the call is refused (`503 DAILY_CAP_UNAVAILABLE`).
- A call refused before it reaches the model (for example `402 INSUFFICIENT_CREDITS`) gives its slots back. A call that
  reached the model keeps them, even if the model failed, because the account may have paid for it.

The worst daily cost for the account is about `dailyCallCap` calls at the model's price for a 65536-character prompt
plus `maxTokens` output tokens. With the defaults (Granite 4.0 H Micro, 200 calls, 256 tokens) that is a few cents.

## Spend caps in money (story 14.6)

The call caps bound how many calls run, not what they cost. These settings bound the money. They are off by default: with
none set, nothing changes.

| Setting | Meaning | Values | Default |
| --- | --- | --- | --- |
| `modelPrices` | What each model costs you: `id:promptMicroPerMillion:completionMicroPerMillion`, comma-separated | whole numbers, up to 999999999 | (none) |
| `dailySpendCapMicro` | Spend per UTC day for the whole app (per environment) | -1 to 1000000000000 | -1 (no cap) |
| `workspaceDailySpendCapMicro` | Spend per UTC day for one workspace | -1 to 1000000000000 | -1 (no cap) |
| `planDailySpendCaps` | Spend per UTC day for a workspace on each plan: `plan:capMicro`, comma-separated, at most 20 | 0 to 999999999999 each | (none) |

**Units.** Every amount is a whole number of micro-units: 1000000 is one unit of the currency your provider's prices are
in. A price is per million tokens, as providers list them. Workers AI listed Granite 4.0 H Micro at $0.017 and $0.112 per
million tokens in December 2026, which is `17000` and `112000`. Check the
[current prices](https://developers.cloudflare.com/workers-ai/platform/pricing/): the brick knows no price of its own.

```json
{
  "id": "llm-gateway",
  "config": {
    "modelPrices": "@cf/ibm-granite/granite-4.0-h-micro:17000:112000",
    "dailySpendCapMicro": 5000000,
    "planDailySpendCaps": "free:50000,pro:2000000"
  }
}
```

This allows $5 a day for the app, $0.05 for each workspace on `free` and $2 for each on `pro`.

- **Reserve.** Before each provider attempt, the most it can cost (the prompt's upper token estimate plus `maxTokens`, at
  the model's price, rounded up) is added to the workspace's and the app's counters in one database batch, only if both
  have room for all of it. Calls that start together cannot pass a cap together. A call is therefore refused when its
  maximum does not fit in what is left, even if it would have cost less.
- **Settle.** When the text arrives, the reservation is replaced by the cost of the reported tokens. If a provider reports
  more than was reserved, all of it is counted: the money is spent.
- **Kept in full.** A call that failed, timed out, was cut off, or reported no usable token count keeps its whole
  reservation, because the account may have paid for it. So does a call whose Worker was stopped, and one whose settlement
  could not be written. A call that never reached a provider (for example `402`) gives it back.
- **Refused.** `429 { code: "SPEND_CAP_REACHED", scope, resetAt }`: `scope` is `app`, `workspace` or `plan`, and `resetAt`
  is the next 00:00 UTC. The model is not called and nothing is charged. A cap of `0`, or one below what a
  single call can cost, refuses every call.
- **No price, no call.** While any cap is set, a model that is not in `modelPrices` answers `503 MODEL_PRICE_UNKNOWN`. A
  price of `0` is a price. If the counters cannot be written, the call answers `503 SPEND_CAP_UNAVAILABLE`.
- **Plans** need subscription-plans in the app (assembly is refused without it). The plan cap and
  `workspaceDailySpendCapMicro` both apply, so the lower one decides. A workspace with no plan in force counts as on
  subscription-plans' `defaultTier`. A plan that is not listed, or one that cannot be read, gets the lowest cap listed. A
  plan change counts at once, against what the workspace has already spent that day.
- **Alerts.** `spend_cap_near` fires when a call's reservation brings a counter to 80% of its cap, and `spend_cap_reached`
  at the first refusal. Reservations of running calls count, so a burst of calls can fire the first one early, and with a
  cap of only a few calls the second can come first. Each fires at most once per counter and UTC day, and again only if
  the cap was raised (a plan upgrade). A cap of `0` fires none. Both are JSON log lines (`console.warn`) with `scope`, `spentMicro`,
  `capMicro` and `resetAt`. With audit-trail in the app, a workspace's or plan's alert is also in that workspace's audit
  log, without the two amounts, because its members can read it. Nothing is emailed: point a log alert at `spend_cap_near`.
- **What is stored.** `ai_daily_spend_counters` holds the day's totals and `ai_spend_reservations` the calls that are
  running. `ai_generation_logs.cost_micro` is a call's estimated cost, for every model with a price, capped or not.
  It is your cost, not your customer's data, so a privacy export leaves it out and says so (`$omitted_columns`); an erasure
  still deletes the whole row.
  With billing `none` a call that got no text has no log row, so the rows can add up to less than the counters.
- A price belongs to a model id, not a provider. If a fallback provider charges more for the same model, list the higher price.
- Counting starts when a cap is first set: spend earlier that day is not in the counters.
- This is an estimate from tokens and your price table, not your provider's bill. It ignores free allowances, discounts
  and taxes. The wallet's credits are separate and unchanged.

## The unpaid share of the daily cap (story 6.9)

Free workspaces could otherwise use up the whole `dailyCallCap` and leave paying workspaces without AI for the rest of
the day. So workspaces that have **never paid** share one smaller pool, `unpaidDailyCallCap`. This is about fairness;
the account's bill is still bounded by `dailyCallCap`.

- **Default.** `-1` means 20% of `dailyCallCap`, rounded down, at least 1, and 0 when `dailyCallCap` is 0 (200 gives
  40). Any other value is 0 to 5000 (anything else stops the routes from being created, like any other bad cap). A
  value above `dailyCallCap` is clamped to it, with a warning logged once, rather than stopping the Worker: the
  assembler cannot compare two settings. A pool as large as `dailyCallCap` turns the split off.
- **Who has paid.** The gateway asks `hasPaid(db, workspaceId)` of credit-wallet's `walletCharger` (2.1.0 and later):
  true once a verified payment has been applied to the workspace (a verified top-up order, or a verified plan payment,
  with or without plan credits). Free-plan credits and operator grants do not count. **Any verified payment counts,
  sandbox (test mode) payments included**: one test payment lifts a workspace out of the unpaid pool. Payments taken
  through checkout-gateway do not reach the wallet, so they do not count. In an assembled app it is the `charger` the assembler
  wires with `billingMode` `wallet`. A host mounting the routes itself may pass a separate `paidLookup` route option
  (credit-wallet's `walletCharger`), for example with billing `none`; it wins over the charger.
- **Slots.** An unpaid call takes, in this order, a slot of its workspace's counter, of the shared `unpaid` counter and
  of the app's counter, each with the same atomic conditional upsert. A refused step gives back what was taken before
  it, so an unpaid workspace never holds an app-wide slot when the pool is full. A paid call never touches the `unpaid`
  counter: it is held back only by its workspace cap and `dailyCallCap`. Every provider attempt (a fallback too) takes
  its slots by the same rule.
- **Over the pool** the call answers `429 DAILY_CAP_REACHED` ("The daily limit on AI calls for workspaces that have not
  paid is reached"): nothing is charged and the model is not called.
- **No lookup, no split.** With nothing to ask (billing `none` in an assembled app, no credit-wallet, a host charger
  without `hasPaid`, or a wallet older than credit-wallet 2.1.0), the split is off: every workspace uses the app's whole
  `dailyCallCap`, as before this story, and a warning is logged once.
- **Fail closed.** A configured lookup that throws (logged) or answers anything but `true` or `false` counts the
  workspace as never paid, so it is held to the unpaid pool.

## Idempotency-Key (story 3.5)

`POST /api/ai/generate` accepts an `Idempotency-Key` header (1 to 128 letters, digits, `_`, `.`, `:` or `-`). The key is
claimed for the workspace (with the caller's user id) before anything is counted, charged or generated. The same key
again answers `409 IDEMPOTENCY_KEY_REUSED` with the first call's `logId`, and never reaches the model or the wallet. A
call that ends without text (refused, or the provider failed) releases its key, so it can be retried with the same key.
Generated text is not stored, so a repeat does not get the first answer back. A used key expires after 24 hours; a claim
left by a call that crashed expires after 10 minutes. Expired keys are deleted when the workspace next claims one.

## Billing (story 1.13)

Every generation is paid for from the caller's workspace wallet, unless the app turns billing off.

| Setting       | Values             | Default  |
| ------------- | ------------------ | -------- |
| `billingMode` | `wallet` or `none` | `wallet` |

The setting is passed to the routes as the option `billing`.

- **`wallet`:** the assembler wires the route option `charger` to credit-wallet's `walletCharger` export
  (`{ "$capability": "credit-wallet.walletCharger" }`; credit-wallet lists it in `worker.capabilityExports`).
  llm-gateway never imports credit-wallet. A blueprint that enables llm-gateway with billing `wallet` but not
  credit-wallet **fails to assemble**, with a message that names both fixes (enable credit-wallet, or set `billingMode`
  to `none`). If the routes are mounted by hand without a charger, `POST /api/ai/generate` answers
  `503 BILLING_NOT_CONFIGURED`.
- **`none`:** nothing is charged, and every successful response says `"billed": false`. Choose this only for an app
  whose operator pays for generation some other way.

What a call does, in order:

1. The model must be on the allowlist (`models`), or the call gets `400 MODEL_NOT_ALLOWED`.
2. `maxTokens` must be a whole number of 1 or more (`400`; above the ceiling it is clamped), and the prompt, typed or hydrated from a template, at most 65536 characters
   (`400 PROMPT_TOO_LONG`).
3. One of the app's providers (`provider`, then its configured `fallbackProviders`) must be connected, or the call gets
   `503 NOT_CONFIGURED`.
3a. Story 3.5: an `Idempotency-Key` is claimed (`409` on a repeat), then one slot of today's app and workspace call caps
   is taken (`429 DAILY_CAP_REACHED`; see "Cost caps"). Story 6.9: a workspace that never paid also takes a slot of the
   unpaid pool. Story 14.6: with a money cap set, the attempt's maximum cost is reserved too (`429 SPEND_CAP_REACHED`).
4. **Reserve.** The most the call can cost is worked out from an upper estimate of the prompt's tokens (its UTF-8
   length in bytes plus 16 for the provider's framing; a byte-level BPE token covers at least one byte) plus
   `maxTokens`, at the model's rates. That amount is debited from the wallet in one atomic step, with the idempotency
   key `ai:<log id>`. If the wallet cannot cover it, the call gets `402 INSUFFICIENT_CREDITS` and nothing is generated.
   Because the debit is the balance check, parallel calls cannot all pass on one balance: only those the balance covers
   go on to generate.
5. A log row is written with the status `reserved` before generating, so a call that is cancelled or crashes from here
   on leaves a record of the credits it holds.
6. The text is generated. If every provider fails, the whole reservation is refunded (key `ai:<log id>:refund`), the
   row becomes `refunded`, and the call gets `502 PROVIDER_ERROR`.
7. **Settle.** The billed cost is capped at the reservation: prompt tokens are billed up to the reservation's estimate
   and completion tokens up to `maxTokens`. Tokens a provider reports beyond those caps are not billed. The rest of the
   reservation is refunded with the key `ai:<log id>:refund`, and the row is updated.

| `billing_status` | Meaning                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `reserved`       | The call's maximum is held and the call has not finished (see below).                                      |
| `charged`        | The text was returned; the wallet paid the actual cost (`cost_credits`) and got the rest back.             |
| `refund_failed`  | The text was returned, but refunding the unused part failed; `cost_credits` is the whole reservation.       |
| `refunded`       | Every provider failed and the whole reservation was refunded; `cost_credits` is 0.                         |
| `billing_failed` | No text, and credits may still be held: the refund failed, or the reservation's outcome was unknown. `cost_credits` is what is held as far as is known. |
| `not_billed`     | Billing `none`, and every row written before 1.13.                                                         |

**Reconciling.** A row still `reserved` well after the request time limit is a call that was cancelled or crashed
between its reservation and its settlement: its `cost_credits` are held in the wallet (ledger key `ai:<log id>`) and
were never refunded. Rows with `refund_failed` or a non-zero `billing_failed` are held credits too. Return them with a
refund under `ai:<log id>:refund`, which pays back at most what the reservation took and never twice.

**Failures around the money.**

- **The reservation debit errors.** It is retried once with the same key. The wallet checks the balance before the
  key, so a retry whose first attempt did commit can be refused for the balance; the charger then finds the
  reservation on the ledger and answers "duplicate", so nothing is taken twice and the call goes on. If the outcome is
  still unknown (two errors), the call answers `500 INTERNAL_ERROR` without generating: it refunds under
  `ai:<log id>:refund` (which returns only what was actually taken, so it is safe when nothing committed), writes a
  `billing_failed` row, and logs the log id, the workspace and the amount with the correlation id.
- **A refund errors.** It is retried once with the same key. If it errors again, the ledger is checked for the refund
  key to tell whether it happened. Only if it did not does the row say `refund_failed` (or `billing_failed` after a
  provider failure). The text is returned either way, and the error is logged with a correlation id.
- **Writing the log row fails.** The text the caller paid for is still returned, and the error is logged with a
  correlation id.

`GET /api/ai/usage` counts delivered generations only: `charged`, `refund_failed` and `not_billed` rows. `reserved`,
`refunded` and `billing_failed` rows are left out of the totals and the count.

## Models and cost

| Setting  | Format                                                         | Default           |
| -------- | -------------------------------------------------------------- | ----------------- |
| `models` | comma-separated `id:promptCreditsPer1k:completionCreditsPer1k` | `@cf/ibm-granite/granite-4.0-h-micro:0.1:0.5` |

The default is exactly one small, cheap Workers AI text model: IBM Granite 4.0 H Micro, the cheapest current Workers AI
text-generation model (the small Llama 3.x models are deprecated on Workers AI). For example,
`@cf/ibm-granite/granite-4.0-h-micro:0.1:0.5,@cf/qwen/qwen3-30b-a3b-fp8:0.1:0.5`. Each entry is read from the right: the last two
fields are the rates and the rest is the id, so an id may contain `:`. Rates are 0 to 999999 and may have up to six
decimals. **The first model is the default**, both for a call that names no model and for a template created without
one. A model listed twice keeps its first price. The cost of a call is

```
ceil(promptTokens * promptCreditsPer1k / 1000 + completionTokens * completionCreditsPer1k / 1000)
```

and at least 1 credit for every successful call. It is priced at the model the caller asked for, whatever name the
provider reports back. A request for a model that is not listed gets `400 MODEL_NOT_ALLOWED`. So does a template whose
`default_model` is not listed, both when the template is created and when it is used. A malformed `models` value is
refused when the blueprint is assembled (the setting declares a pattern).

## maxTokens

| Setting     | Values      | Default |
| ----------- | ----------- | ------- |
| `maxTokens` | 1 to 131072 | 256     |

The setting is a hard ceiling. A request may send `maxTokens`, a whole number of 1 or more; more than the ceiling is
clamped to the ceiling (story 3.5), and anything that is not a whole number of 1 or more gets `400`. A request without
it uses the ceiling. The value is passed to the provider adapter:
`adapter.generate(prompt, model, { temperature, maxTokens })`.

## Providers

| Setting             | Format                                     | Default |
| ------------------- | ------------------------------------------ | ------- |
| `defaultProvider`   | `workers-ai`, `openai`, `anthropic`, `gemini` | `workers-ai` |
| `fallbackProviders` | up to three comma-separated provider names | (none)  |

Only the app chooses providers: the primary one, then its fallbacks in order, without repeats. A request body cannot
name a provider or add a fallback; such fields are ignored.

## Templates

A template's text is at most 65536 characters with at most 256 `{{placeholders}}` (`400 TOO_MANY_PLACEHOLDERS`), and
the prompt after they are filled in is at most 65536 characters (`400 PROMPT_TOO_LONG`). Filling stops as soon as the
prompt passes that limit, so a template with many placeholders and a large variable never builds the long string. A request may send at most 64 variables, each value at most 16384 characters.

## Errors

- **Provider timeout** (story 3.5, the last provider ran out of time): `504 { code: "PROVIDER_TIMEOUT", error: "The AI
  provider did not answer in time", correlationId }`. Refunded like a provider failure.
- **Daily cap reached:** `429 { code: "DAILY_CAP_REACHED", scope, resetAt }`; counter unavailable: `503 { code: "DAILY_CAP_UNAVAILABLE",
  correlationId }`.
- **Spend cap reached:** `429 { code: "SPEND_CAP_REACHED", scope, resetAt }`; spend counters unavailable: `503 { code:
  "SPEND_CAP_UNAVAILABLE", correlationId }`; no price for the model while a cap is set: `503 { code: "MODEL_PRICE_UNKNOWN" }`.
- **Provider failure** (every provider in the chain failed): `502 { code: "PROVIDER_ERROR", error: "The AI provider
  could not complete the request", correlationId }`. The provider's own message is written only to `console.error`,
  with the same correlation id. It never reaches the caller.
- **Unexpected failure:** `500 { code: "INTERNAL_ERROR", error: "Internal error", correlationId }`, with the details
  in the log only.
