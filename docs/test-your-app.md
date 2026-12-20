# Test your app

Every app made with `npm create @tangebricks` (or `tangebricks eject`) comes with tests: a test setup, one example
test to copy, and a `test` script. The deploy workflow (`.github/workflows/deploy.yml`) runs them before it deploys, so
a failing test stops that deploy. `npm run deploy` from your machine does not run them: run `npm test` first.

## Run the tests

```sh
npm test
```

The tests run inside the Workers runtime (workerd, through [vitest](https://vitest.dev/) and
`@cloudflare/vitest-plugin`), on the app's own `wrangler.jsonc`. Each run starts from an empty local D1 database, and
`test/apply-migrations.ts` applies the app's `migrations/` to it before the tests. Nothing reaches Cloudflare: remote
bindings are off, so no login is needed, and a Workers AI call fails in a test as it does under `npm run dev`.

The tests never use `.dev.vars` or a real secret. `vitest.config.ts` gives every setting `.dev.vars.example` names a
blank value, and the secrets the app needs a fake, test-only one (wrangler would otherwise read `.dev.vars`). A setting
you set under `vars` in `wrangler.jsonc` keeps that value in the tests, as it has in the deployed app.

## What the example test checks

`test/app.test.ts`:

1. `GET /readyz` answers 200 with `ok: true` once the migrations are applied.
2. A user signs in by emailed code, creates a workspace and mints an API key. A request with no credential to one of the
   app's tables (`GET /api/<table>`: the first table in `src/entities.json` with a route in `openapi.json` whose
   required fields the example can fill, so not one that needs a row of another table) answers 401. With only the key, a
   row is created and listed back.

An app without sign-in, workspaces, API keys or a table gets the first test only.

No mail is sent: with no mail provider set, the app keeps its mail in its outbox, and the test reads the sign-in code
from there with a fake access key (`POC_ACCESS_KEY` in `vitest.config.ts`). The helpers it uses are in `test/helpers.ts`:
`appFetch` (one request to the app, which also waits for the work the app does after answering), `signIn`,
`createWorkspace` and `mintApiKey`.

## Add a test for a new route

Copy the second test of `test/app.test.ts` into a new file under `test/` (any `*.test.ts`), and call your route with
`appFetch`:

```ts
import { expect, test } from "vitest";
import { appFetch, createWorkspace, expectJson, mintApiKey, signIn } from "./helpers.ts";

test("a note is read back by its id, with the key only", async () => {
  const user = await signIn("notes-owner@example.test");
  const workspaceId = await createWorkspace(user, "Notes");
  const key = await mintApiKey(user, workspaceId);
  const { item } = await expectJson<{ item: { id: string } }>(
    await appFetch("/api/notes", { method: "POST", key, body: { title: "Draft" } }),
    201,
    "POST /api/notes",
  );
  expect((await appFetch(`/api/notes/${item.id}`)).status).toBe(401);
  const read = await expectJson<{ item: { title: string } }>(await appFetch(`/api/notes/${item.id}`, { key }), 200, "GET one note");
  expect(read.item.title).toBe("Draft");
});
```

A table added with `npm run add-entity` has its migration in `migrations/`, so the tests see it with no other step.

Each test file has its own database; the tests inside one file share it. Use a different email (or workspace) in each
test that needs its own, and remember that the app's sign-in rate limits apply in tests too: a few sign-ins per file
are fine, dozens with one email are not.

## Limits of the Workers test pool

From the plugin's [known issues](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)
(checked 2026-12-20, for `@cloudflare/vitest-plugin` 1.9.0):

- **Durable Object alarms** do not fire when fake time is advanced. Run one explicitly with `runDurableObjectAlarm()`
  from `cloudflare:test`.
- **Durable Object WebSockets** work with per-file storage isolation in this plugin; to share their state across test
  files, the plugin's isolation page describes running with `--max-workers=1 --no-isolate`.
- **Fake timers** change `Date.now()` but not SQLite's `CURRENT_TIMESTAMP`, and do not expire KV keys.
- **Dynamic `import()`** does not work inside the Worker's handlers in a test; use static imports.
- **Coverage**: V8 coverage is not supported; use Istanbul.
- The plugin turns on `nodejs_compat` for the tests, so a Node-only API can pass a test and still fail once deployed
  if the app does not set that flag itself.

## On GitHub

`.github/workflows/deploy.yml` runs `npm test` after it builds and before any step that sees the Cloudflare secrets.
It runs on pushes to main only, as the deploy does.
