# @tangebricks/cli

The `projectx` command line.

```sh
npm install @tangebricks/cli
npx projectx --help
```

`projectx eject <blueprint-file-or-preset> --out <dir>` writes a stand-alone Worker project from a blueprint. By default
the project depends on the published `@tangebricks/*` packages its code imports, at exact versions; `--vendor` copies
their sources into `vendor/` instead (see docs/eject.md). Installed from npm, eject reads the release index this package
carries (`dist/release/`: the published packages at the versions this release pins, and the preset blueprints, so
`npx projectx eject reference-ai-saas --out ../my-app` works without a checkout). `--vendor` needs the packages' sources,
so it runs from a checkout of the Tangebricks repository (`pnpm projectx eject ...`).

The published package's `bin` and exports point at built JavaScript in `dist/`; `src/` ships beside it (the eject's
database hand-over script is generated from `src/adopt-database.ts`). Apache-2.0: see `LICENSE` and `NOTICE`.
