# @tangebricks/cli

The `tangebricks` command line. It is also installed as `projectx`, its old name, which runs the same file.

```sh
npm install @tangebricks/cli
npx tangebricks --help
```

`tangebricks eject <blueprint-file-or-preset> --out <dir>` writes a stand-alone Worker project from a blueprint. By default
the project depends on the published `@tangebricks/*` packages its code imports, at exact versions; `--vendor` copies
their sources into `vendor/` instead (see docs/eject.md). Installed from npm, eject reads the release index this package
carries (`dist/release/`: the published packages at the versions this release pins, and the preset blueprints, so
`npx tangebricks eject reference-ai-saas --out ../my-app` works without a checkout). `--vendor` needs the packages' sources,
so it runs from a checkout of the Tangebricks repository (`pnpm tangebricks eject ...`).

In an app's folder, `npx @tangebricks/cli@latest upgrade` moves its bricks to newer versions, `client` adds the typed API
client and `account` adds ready-made sign-in and account pages (docs/account-screens.md).

The published package's `bin` and exports point at built JavaScript in `dist/`; `src/` ships beside it (the eject's
database hand-over script is generated from `src/adopt-database.ts`). Apache-2.0: see `LICENSE` and `NOTICE`.
