// Story 4.2: the publish list. Story 4.3 moved its logic into the command line (packages/cli/src/publish-list.ts), so
// `tangebricks eject` can refuse a package that is never published; this module stays the scripts' entry to the same list.
export * from "../../packages/cli/src/publish-list.ts";
