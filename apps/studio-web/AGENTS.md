# Studio UI: rules for agents and people

This file covers any change under `apps/studio-web`. Studio is a black, platinum-accented developer tool. It should look exact and quiet, never generated. Machine checks hold most of the rules below, and CI fails when a change breaks one.

## Which documents govern Studio UI

The design and architecture documents live in the maintainers' private planning folder, so they are named here by role, not linked. When a rule in this file and one of them disagree, the document wins; ask before you work around either.

- **DESIGN.md** decides how Studio looks: colour roles, the type ramp, radius tiers, spacing, elevation, and the Do's and Don'ts.
- **EXPERIENCE.md** decides how Studio behaves: flows, states, motion, voice and tone, and the plain names used in UI copy.
- **component-specs.md** gives the states, keyboard behaviour and content rules of the 22 components in `src/ui/`.
- **The Studio redesign architecture spine** holds the binding rules AD-1 to AD-13. The ones that govern UI code are summarised below.

The values themselves live in this repo, in `src/design/tokens.json`.

## The rules

### AD-1: TanStack Router owns the URL

- Use `@tanstack/react-router`, client-only. Do not use TanStack Start (server functions, SSR loaders).
- Routes are files in `src/routes/`. Never edit `src/routeTree.gen.ts`; it is generated, and `routes:check` fails when it is stale.
- Every route declares `validateSearch` with a zod schema. Navigate only with typed `<Link>` and `useNavigate`.
- Never read or write `window.location` or `window.history`, in components or in `store.ts`.
- Path = where you are and what is selected (`/p/$project/data/$table`); search = how it is viewed (`?tab=fields`), validated by the route's zod schema in `src/navigation.ts`, defaults omitted. No dead params: a param is written only where it applies (on Data, `tab=fields|api` only on a table, never on `/data/wallet-ledger` or a bare `/data`, and `ws` only on a table's Records tab); an old link's params (Data's `tab=schema|browser|ledger`, `browse`) are corrected in the route's `beforeLoad` with a replace. The store mirrors the route (`applyRoute`); a store action that changes the page, the selection or the view asks for the new URL through the one bridge in `src/navigation.ts`, which the router registers. Never keep navigation in sessionStorage.

### AD-4: Tokens have one source

- `src/design/tokens.json` is the only place design values live: colours, type, radius, spacing, heights, elevation and motion.
- `src/design/tokens.css` is generated from it (`pnpm --filter @tangebricks/studio-web tokens`). Never edit it by hand; `tokens:check` fails when it is stale.
- To change a colour or a size, change `tokens.json`. Never write a raw value in a component.

### AD-5: Visuals live in `src/ui/`

- Components live in `src/ui/<Component>.tsx`, built on `@base-ui/react`. Pages pass layout and spacing classes only. Colour, radius, height, shadow and type come from the component's variants. If a page needs a new look, add a new variant in `src/ui/`. Never override a component's look from a page.
- Icons come only from `@phosphor-icons/react`. Fonts come only from `@fontsource-variable/inter` and `@fontsource-variable/geist-mono`.
- Changing the look of an existing `ui/` variant needs its own story. Never do it inside a page story.
- `/_gallery` (dev builds only) renders every component in every state. Add your component or variant there.
- Dependencies point down: `ui/` never imports from `pages/`, `data/` or the store, and a page never imports another page.
- A new primitive starts from the shadcn CLI (`pnpm --filter @tangebricks/studio-web ui:add <name>`, pinned; `components.json` points it at `src/ui` with Base UI and Phosphor). Its output is stock styling with raw values: rewrite it on tokens before it lands, and keep the file's imports relative.
- Merge classes with `cn()` from `src/ui/lib/utils.ts`: it knows the token names, so `type-*`, `text-<colour>`, `elev-*` and the spacing heights do not drop each other. Give every interactive part `FOCUS_RING` (the generated `focus-ring` utility under `focus-visible`), hover through `HOVER_MOTION`, and floating layers `POPUP_MOTION`.
- Controls never use an `elev-1`..`elev-4` class: those mark panels, and the tells check compares radii within each tier. Inputs are `elev-sunk`, secondary buttons the `raised` material.
- A control that can be disabled takes a `disabledReason`, and the types require it: Button shows it in a tooltip (and as text beside a primary or danger button), fields show it as their helper text. Input, Textarea, Select and Combobox have no `disabled` prop: only their Field's `disabledReason` disables them.
- Breakpoints are tokens (`breakpoint` in tokens.json): use `max-hints:` (keyboard hints hide below 1180px), never `max-[1180px]:`. The lint flags arbitrary values inside variants too.

### AD-6: Machine checks keep Studio on brand

The lint (`scripts/lint-studio-ui.ts`) reads every `.ts` and `.tsx` file under `src/` except the generated `src/routeTree.gen.ts` and `.d.ts` files. It reads strings, imports and property access. `.css` files under `src/` and `index.html` get only the `legacy-palette` check, and inline `style={{…}}` objects are checked only for raw colour strings: their numeric sizes, radii and named colours are not. Keep visual values out of `style` and `.css` anyway. It bans:

| Rule | What it catches | Do this instead |
| --- | --- | --- |
| `arbitrary-value` | Tailwind arbitrary values and properties: `bg-[#123456]`, `h-[13px]`, `text-[11px]`, `[mask-type:alpha]`, `h-(--x)` | a token utility (`h-control-height`, `type-caption`) or a `ui/` variant |
| `raw-color` | raw colours in `.tsx`: `#fff`, `#123456`, `oklch(`, `rgb(`, `hsl(` and the other colour functions | a colour token (`bg-surface-2`, `text-text-muted`) |
| `off-scale-height` | `h-`, `min-h-`, `max-h-` and `size-` values that are not spacing tokens in tokens.json, such as `h-7` or `max-h-72` | `h-control-height`, `h-row-height`, `h-8`, or `full`, `screen`, `auto` and similar keywords |
| `off-scale-radius` | `rounded-*` values that are not radius tiers in tokens.json, such as `rounded-lg` or `rounded-xl` | `rounded` (4px, controls), `rounded-md` (6px, panels), `rounded-sm` (3px, chips), `rounded-xs`, `rounded-full` |
| `banned-import` | `@radix-ui/*`, `lucide-react`, `@tanstack/react-start`, `@tanstack/start*` | Base UI through `src/ui`, Phosphor, TanStack Router |
| `legacy-palette` | any colour of the pre-redesign design (story 13.1): Tailwind palette classes (`bg-slate-900`, `text-emerald-400`, `border-white`), the old aliases (`surface-base`, `border-strong`, `text-on-accent`, `bg-accent`), their `--color-*` variables and the old hex and `rgb()` values; it is never baselined | the DESIGN.md tokens (`bg-surface-1`, `border-border-2`, `text-status-ok`, `bg-platinum`) |
| `url-access` | `window.location`, `window.history` (also through `globalThis`, `self`, `document.location`), a bare global `location.x` or `history.x`, and `const { location, history } = window` | the router's params, search and navigation |

The allowed heights and radii come from `tokens.json`, so adding a token there is how a new size becomes legal.

The tells check (`e2e/tells.spec.ts`) renders `/_gallery` and each legacy page at its own URL, keyed in the baseline by that URL's route (`/p/$project/<page>`, `/o/$org/connected`), and fails on:

| Tell | What it measures |
| --- | --- |
| `small-text` | text under 12px |
| `tracked-caps` | uppercase text with positive letter spacing |
| `emoji` | emoji and pictographs (such as 🚀 ⚠ ▶ ↗) in text or placeholders; use a Phosphor icon |
| `coloured-glow` | a blurred box or text shadow in a chromatic colour |
| `non-token-gradient` | any gradient that is not a tokens.css elevation or material utility |
| `mixed-radius` | more than one corner radius among the controls (an elevated link, such as the current nav item, is one), or among the panels (other elevated surfaces and dialogs); full rounding is allowed |
| `no-focus-ring` | a focusable element that shows no outline, ring or border change when focused from the keyboard |
| `disabled-primary-without-reason` | a disabled primary button (platinum, `data-variant="primary"`, or a bright or coloured fill) without `aria-describedby` pointing at visible text that gives the reason |

The existing axe checks run on every page too. Add each new route to the tells check and to an axe test.

### AD-10: Codes are mapped to plain copy in `src/copy/`

- Never render a raw API error code or readiness code on its own. Map it through `src/copy/errors.ts` (`errorCopy`, `errorText`, `describeError`) or `src/copy/readiness.ts` (`readinessCopy` with `subjectOfNeed` or `subjectOfIssue`), which give `{ sentence, fix?, action? }`. In new UI, render them with `<ErrorState>` or `<FixIt>`; the code goes only in the collapsed "Details".
- A new code from studio-api, the deploy package or a readiness producer needs its entry in the same change: `test/copy-coverage.node.test.ts` reads the producers and fails on a code without copy. Write it in EXPERIENCE.md's voice: what happened and what to do, no blame, no apology.
- `data-testid`s may keep the code (`readiness-need-<CODE>`); visible text may not.

### AD-13: Role gating has one helper

- Every control that changes state asks `useCan(action)` (or `can(action, role)` outside React) from `src/data/permissions.ts`. Never compare a role (`role === "viewer"`) anywhere else. A new action is added to `STUDIO_ACTIONS` with its row in `PERMISSIONS`, and the matrix test covers it.
- A denied control is hidden, or disabled with `reason` shown (a `ui/` control's `disabledReason`; a legacy button's `title` or a line beside it). Every sheet or dialog that changes state checks `can()` again where it opens.
- The server stays the authority; the helper only decides what Studio offers. An unloaded role allows nothing and says so.

### The top bar and the sidebar

- `src/shell/` holds the shell's parts. They are built from `src/ui/` and take props, so the gallery can show them; `StudioShell` reads the store and passes the data.
- The top bar holds exactly the brand, the project switcher, the environment chip, search, Deploy and the account menu. Never add a control or a badge to it. A new environment signal goes in the environment chip's menu (`src/shell/environment-chip.tsx`), with a calm line for when there is nothing to report. The chip itself also shows the sync status from the store's `syncStatus` (Saved shows nothing, then Saving or Offline), and the offline banner (`src/shell/offline-banner.tsx`) sits under the bar while Studio is offline; both read that one value, which `src/sync-status.ts` and the store derive.
- The sidebar (`src/shell/sidebar.tsx`) holds exactly the items of EXPERIENCE.md's Shell table, listed with their targets in `src/shell/sidebar-items.ts`. An item without a page of its own yet is a stand-in that links to the nearest existing view and is never shown as current. When an epic gives it a page, set its `page` and its target there. Never add an item that is not in the Shell table. Below the `sidebar` breakpoint (1280px, a token) it is icons only.
- There is no legacy page toolbar, Inspector rail or issues drawer (story 13.1). Undo and redo are Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y and the toasts' Undo; readiness issues open in the issues sheet (`src/shell/issues-sheet.tsx`) from the environment chip, and moving the sandbox to the person's own account opens the promote sheet (`src/shell/promote-sheet.tsx`). Never bring back a strip or a rail for controls without a page.

### From DESIGN.md, in short

- Pure black page. Depth comes from light (surface steps, hairline rings, sunk wells), not from heavy shadows.
- Platinum is for actions and checked states only, with at most one primary button per region.
- Nothing under 12px. Sentence case everywhere, with no tracked all-caps. Numbers are tabular.
- Status colours always sit beside a word, never alone.
- Every interactive element has every state, including a focus ring (2px platinum, offset 2px).
- A disabled action always shows its reason as text nearby.
- Don't use coloured gradients or glows, glass cards, cards that lift on hover, coloured top or left borders, emoji, stat banners, or text that wraps inside a control.

## Running the checks

```sh
pnpm lint:studio-ui                                     # the lint and the baseline rules (part of pnpm ci:gates)
npx playwright test apps/studio-web/e2e/tells.spec.ts   # the tells check (part of the full Playwright run)
npx vitest run -c vitest.node.config.ts scripts/test/lint-studio-ui.node.test.ts
pnpm --filter @tangebricks/studio-web tokens:check      # tokens.css matches tokens.json
pnpm --filter @tangebricks/studio-web routes:check      # routeTree.gen.ts is current
```

## How the baseline works

`apps/studio-web/ui-baseline.json` records the violations the legacy app already had when the checks arrived: lint counts per file and rule, and tells counts per page and tell. A tells count is the number of distinct offending elements (tag and classes), so repeated rows of the same component count once.

- The checks pass while every count is at or below its baseline. They fail when a count grows or a new file/rule or page/tell pair appears, and the failure names the file and line, or the page and element.
- The file may only shrink. `pnpm lint:studio-ui` compares it with the baseline at the base revision, and an added entry or a raised count fails. The base is `--base <rev>` (or `--base=<rev>`, or `UI_BASELINE_BASE`) when given; a named base that does not resolve, has no `ui-baseline.json` or holds one that does not parse fails the lint. Otherwise the base is the merge base with the pull request's target, then with `origin/main`, and the check is skipped with a message when neither has the file.
- Until `ui-baseline.json` is on main, the default bases do not have it, so the shrink-only guard only runs when you set `UI_BASELINE_BASE=ui/studio-redesign`.
- New code starts with none. Files under `src/ui/`, `src/design/`, `src/routes/` (except the legacy fallback route `index.tsx`, which shows the legacy shell to a user with no project yet), `src/pages/` and `src/shell/` may not have lint entries. Only the legacy pages (`/p/$project/<page>` and `/o/$org/connected`, which still render the legacy components) may have tells entries.
- When you fix a legacy violation, lower the baseline in the same change: run `pnpm lint:studio-ui --update` for the lint, and `UI_BASELINE_UPDATE=1 npx playwright test apps/studio-web/e2e/tells.spec.ts` for the tells. Both only lower counts. They never add or raise one.
- `UI_BASELINE_UPDATE=init` is different: it lowers counts and also adds today's counts for any legacy page that has no tells entry yet. It created the baseline. Do not use it to make a check pass. The tells spec fails on any other value of `UI_BASELINE_UPDATE`.
- Never edit the file by hand to make a check pass. If you think a check is wrong, say so in the pull request.
