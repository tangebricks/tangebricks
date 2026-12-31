# Add sign-in and account pages

One command adds ready-made pages to your app: sign up, sign in, two-factor sign-in, a new password, where you are signed
in, and delete the account. An app that has the bricks for it also gets pages for workspaces and invites, API keys, and plans.
They are plain TypeScript and CSS in your app's folder, and yours to change.

## Add them

In the folder of an app that has the brick `core-auth`:

```sh
npx @tangebricks/cli@latest account
npm run dev
```

Open <http://localhost:8787/account/>. In a new app, the code for signing in is printed in the terminal.

The command writes:

| Where | What |
|---|---|
| `account/` | the screens, in TypeScript, on the app's [typed client](typed-client.md) |
| `public/account/` | the page, its styles, and `js/`, which is built and not committed |
| `public/index.html` | a small home page, only when the app has none |
| `scripts/account-screens*.mjs` | `npm run account`, which builds the screens. `npm run dev` and `npm run deploy` run it for you |
| `wrangler.jsonc`, `package.json`, `tsconfig.json`, `.gitignore`, `src/index.ts` | the few lines that build and serve the pages |

It never replaces a file of yours: run it again and it keeps what is there. When it cannot add the pages, it says why and
writes nothing; that is so when the app has a folder `account/` of its own. Read what it prints: it names what your app has
already and you have to change by hand. `npx @tangebricks/cli@latest upgrade` does not touch the pages either, so later improvements do not reach
them by themselves.

Which pages an app gets depends on its bricks:

| Brick | Folder | Pages |
|---|---|---|
| `core-auth` | `account/sign-in/` | sign up, sign in, two-factor sign-in, a new password, devices, delete the account |
| `multi-workspace` | `account/workspaces/` | make, rename, leave and delete a workspace; its people and what they may do; invites; its rule for two-factor sign-in |
| `public-api-keys`, with `multi-workspace` | `account/api-keys/` | see, make and end API keys |
| `subscription-plans`, with `multi-workspace` | `account/plans/` | the plan now, change it, cancel it, keep it after all |

If you add one of these bricks later, run the command again. It adds the new pages and keeps what you changed. If you
changed `account/groups.ts`, it says which line to add there.

An older app may be told to run `npx @tangebricks/cli@latest client` or `upgrade --apply` first.

## Change them

- **Name, and where people go after they sign in:** `account/settings.ts`.
- **Colours, font, width:** the values at the top of `public/account/styles.css`. There is a second set for dark mode.
- **Words and fields:** the screen's own file, in the folder of its group.
- **What the roles may do:** the words are `ROLE_MAY` in `account/workspaces/parts.ts`. Change them when your app has rules of
  its own. The pages show buttons by the role; your app's API decides.
- **A screen of your own:** add it to `account/sign-in/group.ts`, or make a folder with a `group.ts` like it and name it in
  `account/groups.ts`. `account/frame/` has what every screen uses.

Which ways to sign in are shown follows the app's settings: passwords appear only with `authProfile: "paid"`
([Workers Free and Paid](workers-free-vs-paid.md)), and other services when their keys are set.

## Workspaces

The workspace is part of the page's address, such as `/account/#/members/<id>`. So two tabs can show two workspaces, and
nothing is stored in the browser. From a page of yours, link to a workspace in the same way: `#/workspace/<id>`,
`#/members/<id>`, `#/invites/<id>`, `#/api-keys/<id>`, `#/plan/<id>`. Without an id the page takes the only workspace, or
asks which one.

An invite is a link to `/account/#invite=<token>`. The page shows it once, and does not send it. The page that opens it
takes the token out of the address at once and keeps it in memory only, also while the person signs in or makes an account.
When the page is loaded again in between (a sign-in with another service does that), the person opens the link again.

## Plans

`account/plans/settings.ts` holds two things that the app's API does not say: the currency of the prices, and whether your
app sells plans that are charged again and again. The command fills them in from `project.json`. If you change
`paymentCurrency` or `recurringSubscriptions` later, change this file too.

- A plan that is charged again and again is paid on the payment company's own page
  ([Billing and late payments](billing-past-due.md)). Starting one is in beta and works only in the payment company's test
  mode. The page opens only an `https` address that your app answered.
- A plan that is paid once needs the payment company's script, which these pages do not load. Add it in `payOnce` in
  `account/plans/settings.ts`. Until then the page says that such a plan cannot be bought there.

## An app with its own home page

Link to `/account/`. To bring people back to a page of yours after they sign in, name it: `/account/?next=/notes#/sign-in`.
Only a path of your own app is followed.

Links in the app's emails open the home page. Put this line in its `<head>`, so that it sends them on to the account pages:

```html
<script src="/account/links.js"></script>
```

If your app has a not-found handler of its own, the command asks you to serve the files there. Add this line to the top of
`src/index.ts`:

```ts
import { serveAsset } from "./ejected-assets.ts";
```

and the first two lines of this handler to yours, then run the command again. It writes `src/ejected-assets.ts`.

```ts
app.notFound(async (c) => {
  const file = await serveAsset(c.req.raw, (c.env as { ASSETS?: { fetch(request: Request): Promise<Response> } }).ASSETS);
  if (file) return file;
  return c.text("Nothing here", 404);
});
```

If `wrangler.jsonc` already has a `build` command, add `node scripts/account-screens.mjs` to it.

With a `build` command, `npm run dev` watches only the folders in `build.watch_dir`: `src`, `account` and `client`. If the
Worker's code is also in another folder, add that folder.

## Remove them

1. Delete `account/` and `public/account/`. The app builds without them.
2. If the command made `public/index.html`, it uses files of those folders: change it or delete it.
3. If `public/` is now empty, take `assets` out of `wrangler.jsonc` (also under `env`), because a deploy stops when the
   folder is missing. You can take out `build` too.

## What they do not do

- **No QR code for two-factor sign-in.** People type the key into their authenticator app, or open the app with a link on
  the same device.
- **No passkeys, and no change of the email address.** The app's API has both; the pages do not yet.
- **No names in the list of people.** The app's API gives user ids and the day somebody joined, so the page shows those.
- **No new owner from the list of people.** The API does not allow it: invite somebody as an owner.
- **An invite does not say which workspace it is for** before the person is in, unless it was made for their email address.
- **No "are you a person" check.** If you set `TURNSTILE_SECRET_KEY`, add its widget in `account/sign-in/captcha.ts`. Until
  then the pages say that the check is missing.
- **English only.** The words are in the screens' files.
