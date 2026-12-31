# Add sign-in and account pages

One command adds ready-made pages to your app: sign up, sign in, two-factor sign-in, a new password, where you are signed
in, and delete the account. They are plain TypeScript and CSS in your app's folder, and yours to change.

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

An older app may be told to run `npx @tangebricks/cli@latest client` or `upgrade --apply` first.

## Change them

- **Name, and where people go after they sign in:** `account/settings.ts`.
- **Colours, font, width:** the values at the top of `public/account/styles.css`. There is a second set for dark mode.
- **Words and fields:** the screen's own file in `account/sign-in/`.
- **A screen of your own:** add it to `account/sign-in/group.ts`, or make a folder with a `group.ts` like it and name it in
  `account/groups.ts`. `account/frame/` has what every screen uses.

Which ways to sign in are shown follows the app's settings: passwords appear only with `authProfile: "paid"`
([Workers Free and Paid](workers-free-vs-paid.md)), and other services when their keys are set.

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
- **No workspaces, API keys or plans yet.** Call those routes with the [typed client](typed-client.md).
- **No "are you a person" check.** If you set `TURNSTILE_SECRET_KEY`, add its widget in `account/sign-in/captcha.ts`. Until
  then the pages say that the check is missing.
- **English only.** The words are in the screens' files.
