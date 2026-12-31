# Call your app's API with types

A created app has a typed client for its own API in `client/`. A frontend, another Worker or a script calls the routes
with it, and TypeScript checks the path, the input and what you read from the answer.

- `client/api.ts`: the client. It needs only `fetch` and has no dependency. It is yours to edit.
- `client/api.types.ts`: the types, written from the app's `openapi.json`. Do not edit it.

Ready-made sign-in and account pages that use this client: [account screens](account-screens.md).

## Example

The app has a table `notes`, made with `npm run add-entity notes title:text! done:boolean`:

```ts
import { createClient } from "./client/api";
import type { Notes } from "./client/api.types";

const api = createClient({ workspaceId });

export async function addNote(title: string): Promise<Notes> {
  const answer = await api.post("/api/notes", { body: { title } });
  if (!answer.ok) throw new Error(`${answer.error.code}: ${answer.error.message}`);
  return answer.data.item;
}

const open = await api.get("/api/notes", { query: { limit: 20 } });
await api.patch("/api/notes/{id}", { path: { id }, body: { done: true } });
```

`body: { titel: "x" }` does not compile, and neither does `answer.data` before you checked `answer.ok`.

Every call answers `{ ok: true, status, data, headers }` or `{ ok: false, status, error, headers }`. `error` has a `code`
and a `message`; when the app answered only a text, the code is `HTTP_<status>`. `error.body` is the whole answer. A call
throws only when no answer came (no network, an abort), or when a value for the path is missing.

## Who calls, and in which workspace

| You are | Options |
|---|---|
| A page on the app's own address | `{ workspaceId }`: the browser sends the session cookie |
| A page on another address of the same site (`app.example.com` and `api.example.com`) | `{ baseUrl, workspaceId, credentials: "include" }`, and that address in the app's `PX_ALLOWED_ORIGINS` |
| A server or a script | `{ baseUrl, apiKey }`: the key has its own workspace |
| A Worker with a service binding | `{ baseUrl: "https://app", apiKey, fetch: (url, init) => env.APP.fetch(url, init) }` |
| A Worker acting for a signed-in user | `{ baseUrl, workspaceId, headers: { cookie, origin } }`, both from that user's request |

A browser does not send the session cookie to another site (`SameSite=Lax`), so a page on a site of its own calls the app through
a server or a Worker.

Never put an API key in code that a browser runs: everyone who opens the page can read it.

`workspaceId` can be a function, `() => currentWorkspace`, for a page where the user switches workspace. One call can name
another: `api.get("/api/notes", { workspaceId: other })`.

### Sign in, switch workspace, make an API key

A page on the app's own address, in an app with core-auth, multi-workspace and public-api-keys. The browser keeps the session.
`/api/auth/login` needs core-auth's setting `authProfile` on `paid`; with the default, people sign in with a code by email, and that
route answers `PASSWORDS_DISABLED`.

```ts
import { createClient } from "./client/api";

let workspaceId = "";
const api = createClient({ workspaceId: () => workspaceId });

export async function signIn(email: string, password: string): Promise<string | undefined> {
  const answer = await api.post("/api/auth/login", { body: { email, password } });
  if (!answer.ok && answer.error.code === "TWO_FACTOR_REQUIRED") {
    // Ask for the code, then POST /api/auth/two-factor/verify with it and this challenge.
    return (answer.error.body as { twoFactor: { challenge: string } }).twoFactor.challenge;
  }
  if (!answer.ok) throw new Error(answer.error.message);
  const mine = await api.get("/api/workspaces");
  if (mine.ok) workspaceId = mine.data.workspaces[0]?.id ?? "";
}

/** From here on every call is about the other workspace. */
export function switchWorkspace(id: string): void {
  workspaceId = id;
}

/** The key is shown once: `rawKey` is null when a request with the same Idempotency-Key is repeated. */
export async function makeKey(name: string): Promise<string | null> {
  const made = await api.post("/api/api-keys", { body: { name, role: "member", scopes: ["read"] } });
  if (!made.ok) throw new Error(made.error.message);
  return made.data.rawKey;
}
```

A script on a server then uses that key, which has its own workspace:
`createClient({ baseUrl: "https://app.example.com", apiKey: process.env.APP_API_KEY })`.

## Keep the types up to date

`npm run add-entity` and `npm run upgrade -- --apply` write the types again. After you change `openapi.json` yourself, run:

```sh
npm run client
```

`npm run typecheck` fails when `client/api.types.ts` is older than `openapi.json`, and says to run it. Commit both files.

## Routes without types

The types are as good as `openapi.json`:

- **A route you add** is not in it. Describe it there (path, input, answers), then run `npm run client`.
- **These bricks describe all of it**, what a route takes and what it answers: core-auth (its own routes; those of the sign-in
  library behind `/api/auth/*` are not listed), multi-workspace, public-api-keys, rbac-policy, subscription-plans and
  checkout-gateway.
- **Some other bricks describe their routes and not the answers.** Paths and query parameters are typed, and so is the input where
  the brick declares it. The answer is `Record<string, unknown>`: check what you read. The brick's page in
  [bricks](bricks/README.md) says what it is.
- **The rest do not describe their routes yet**, `/api/wallet` among them. The first lines of `client/api.types.ts` list their
  paths. Call them with `request`, and say what you expect; nothing checks it:

  ```ts
  type Wallet = { currentBalance: number };
  const wallet = await api.request<Wallet>("GET", "/api/wallet");
  ```

- **A route that another service calls**, such as a payment provider's webhook, is left out: it wants that service's signature.

An app made with older bricks gets these types when it takes the newer ones with `npm run upgrade -- --apply`.

The client sends and reads JSON. Use `fetch` for a file upload, a download or a stream.

## In another project

Copy the `client/` folder. The types need TypeScript 5 or later with `moduleResolution` `Bundler`, as Vite and most
frontend tools set it. Copy `client/api.types.ts` again when the API changes.

## An app created before the client

It keeps working as it is. To get the client, commit your work, then run in the app's folder:

```sh
npx @tangebricks/cli@latest client
```

It writes `client/` and the `client` script, puts the check in front of `npm run typecheck`, and corrects how
`openapi.json` describes the answers of your tables. What you changed there yourself stays, and so does a `client/api.ts` that is
there already. It changes no other code. Look at the change with `git diff`.

The `add-entity` of such an app describes the new table as its own older release did, and does not write the types. Run the same
`npx` command again after it: `npm run client` alone would copy the old description into the types.

## Without the client

Delete `client/`. Nothing in the app imports it, and the check passes when it is not there.
