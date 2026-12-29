#!/usr/bin/env node
// `tsc7`: TypeScript 7's compiler, for `pnpm typecheck`. It has its own package so that the repository's `tsc` stays 5.9:
// with both versions in the root package.json, pnpm links `tsc` to the newer one and every package would build with it.
// Resolved from package.json because typescript's `exports` does not list its command.
await import(new URL("bin/tsc", import.meta.resolve("typescript-7/package.json")).href);
