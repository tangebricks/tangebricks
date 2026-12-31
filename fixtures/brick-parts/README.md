# Brick parts fixture

The two examples of "Using part of a brick" in
[docs/using-bricks-outside-the-monorepo.md](../../docs/using-bricks-outside-the-monorepo.md#using-part-of-a-brick): the wallet's ledger
without its routes, and the workspace guard without the workspace routes.

- `test/brick-parts.node.test.ts` runs both on a D1 with the bricks' own migrations, and fails when the text in the docs differs from
  these files.
- `pnpm registry:check` installs them with npm in an app outside the repository that imports bricks by sub-path only,
  type-checks it with `tsc --strict` and builds it with wrangler.
