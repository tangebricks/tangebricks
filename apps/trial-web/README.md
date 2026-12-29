# Try page

A static page where a person without an account starts a real tangebricks app, watches the real steps, opens it, and can
keep it. It talks to the [trial backend](../trial-api/README.md), and to Cloudflare's bot check. Nothing else.

## Build

```sh
VITE_TRIAL_API=https://trial-api.example.com pnpm --filter @tangebricks/trial-web build
```

| Setting | What it is |
| --- | --- |
| `VITE_TRIAL_API` | Required. The backend's address: https, no path, no slash at the end. The build fails without it. |
| `VITE_TRIAL_TERMS_URL` | Optional. Our own terms for trials. **They do not exist yet.** Unset, the page shows no such link; set, the acceptance box names them too. The backend records only the acceptance of Cloudflare's documents. |

`dist/` can be served by any static host at the root of its own origin. That origin must be in the backend's `ALLOWED_ORIGINS`, and
its hostname in the Turnstile widget's list. Give it an origin of its own: any script on the same origin could read the
trial's key. The Content-Security-Policy is written into the page and into `_headers`, which
Cloudflare's static hosting reads. On another host, send the headers of that file yourself: a page cannot forbid being framed
from inside itself.

For local work: `VITE_TRIAL_API=http://127.0.0.1:8787 pnpm --filter @tangebricks/trial-web dev`.

## What it promises

- **Real states only.** A step is shown as the backend reports it. There is no progress bar.
- **The session key** is in `sessionStorage` and in the `Authorization` header to the backend. **The claim link** is in memory
  and in the one link the visitor clicks. Neither is in an address of ours, a log or a request to anyone else.
- **Nothing goes to Cloudflare before the box is ticked:** the bot check loads after that.
- **After a claim** the visitor confirms before `/v1/trial/forget` is called. The app's address stays in the tab, because the
  backend deletes its copy. The key that reads sign-in codes is replaced before the sign-in secret, because replacing that one signs
  everyone out and the next sign-in needs a code.
- **The privacy notice** (`src/copy.ts`) says what the backend stores. `test/privacy-notice.node.test.ts` fails when they part.

## Tests

`pnpm --filter @tangebricks/trial-web test:e2e` builds the page and runs it at 1440 and 390 pixels against the real backend in
workerd, with that Worker's fake of Cloudflare's API and a stand-in for the bot check. `TRIAL_SHOTS=<folder>` saves a picture of
each state. The real Turnstile and a real claim have not been tried.
