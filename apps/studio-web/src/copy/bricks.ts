// Story 10.1 (AD-10; EXPERIENCE.md Voice and Tone, Bricks): the plain words of the Bricks page and its brick cards.
// Sentence case; states are words (On, Needs setup, Off); every empty state says what to do next.

import { countOf } from "./count.ts";

/** The category chips and group headings, by the catalog's category id (the URL keeps the id). */
const BRICK_CATEGORY_NAMES: Record<string, string> = {
  identity: "Accounts",
  billing: "Money",
  data: "Data",
  automation: "Automation",
  communication: "Messaging",
  ai: "AI",
  developer: "Developer tools",
  governance: "Governance",
  apps: "Apps",
};

/** A category's plain name; an unknown id shows as it is, with its first letter raised. */
export function brickCategoryName(id: string): string {
  return BRICK_CATEGORY_NAMES[id] ?? (id ? id[0]!.toUpperCase() + id.slice(1) : id);
}

/** The words a brick card shows. */
export const BRICK_CARD_COPY = {
  state: {
    on: "On",
    "needs-setup": "Needs setup",
    off: "Off",
  },
  maturity: {
    production: "Production",
    beta: "Beta",
    experimental: "Experimental",
    unverified: "Unverified",
  },
  review: {
    added: "Added",
    changed: "Changed",
    removed: "Removed",
  },
  version: (version: string) => `v${version}`,
} as const;

export const BRICKS_COPY = {
  title: "Bricks",
  description: "Ready-made, tested backend parts. Turn one on and it adds its tables, routes and workflow steps.",
  tabsLabel: "Bricks views",
  tabs: {
    app: "In your app",
    catalog: "Catalog",
    imported: "Imported APIs",
  },
  searchLabel: "Search bricks",
  searchPlaceholder: "Search bricks",
  categoriesLabel: "Categories",
  allCategories: "All",
  includeExperimental: "Include experimental",
  importApi: "Import an API",
  loading: "Loading the bricks",
  turnOn: "Turn on",
  turnOff: "Turn off",
  openConnections: "Open Connections",
  busy: "Another change is still saving.",
  mutationFailed: "That change didn't save. Nothing in your app changed.",
  dismiss: "Dismiss",
  appEmptyTitle: "Bricks are ready-made backend parts: sign-in, payments, data tables, messages.",
  appEmptyBody: "Your app has none yet. Find one in the catalog and turn it on; it adds its tables, routes and workflow steps.",
  appEmptyAction: "Browse the catalog",
  noMatchTitle: "No bricks match these filters.",
  noMatchBody: "Try another word or category, or clear the filters to see every brick.",
  noMatchAction: "Clear filters",
  importedEmptyTitle: "Imported APIs turn another service's API into workflow steps.",
  importedEmptyBody: "Import an OpenAPI, Swagger 2.0 or Google Discovery file, then use its operations as steps in this project.",
  importedHost: "Host",
  importedOperations: "Operations",
  importedAuth: "Sign-in",
  importedSource: "Source",
  importedUpload: (filename?: string) => (filename ? `Uploaded file ${filename}` : "Uploaded file"),
  importedTag: "Imported",
  appsNote: "Apps connect through Connections. They can't be turned on here.",
  partialTitle: (count: number) =>
    count === 1 ? "1 brick in your app isn't in this Studio's catalog." : `${count} bricks in your app aren't in this Studio's catalog.`,
  partialBody: "It still runs in your app. Studio can't show its card until its catalog entry loads; reload to try again.",
} as const;

// Story 10.2 (EXPERIENCE.md Bricks; component-specs 12): the turn-on sheet. It names what else turns on, what blocks it,
// what the brick adds and, for an experimental brick, asks for an explicit tick.
export const TURN_ON_COPY = {
  title: (name: string) => `Turn on ${name}`,
  alsoTurnsOnTitle: "This will also turn on",
  alsoTurnsOnLead: (names: string[]) => `This will also turn on: ${names.join(", ")}.`,
  nothingElse: "Everything it needs is already on.",
  provides: (capability: string) => `Provides ${capability}`,
  conflictsTitle: "Can't turn on",
  conflict: (other: string) => `It can't run beside ${other}.`,
  addsTitle: "What it adds",
  addsRoutes: "Routes",
  addsSteps: "Workflow steps",
  addsTables: "Tables",
  addsNothing: "Nothing new: it works through the bricks already on.",
  step: (label: string, role: "trigger" | "action" | "logic") => (role === "trigger" ? `${label} (trigger)` : label),
  moneyTitle: (names: string[]) => (names.length === 1 ? `${names[0]} moves money.` : `${names.join(" and ")} move money.`),
  moneyBody: "An agent can only suggest a change like this; you're making it yourself, and History records who did.",
  experimentalTitle: "Experimental",
  experimentalLabel: "I understand this brick is experimental",
  experimentalFallback: "Experimental bricks can change or break between versions.",
  experimentalNeeded: (names: string[]) =>
    names.length === 1 ? `It also turns on ${names[0]}, which is experimental.` : `It also turns on ${names.join(" and ")}, which are experimental.`,
  cancel: "Cancel",
  confirm: (count: number, name: string) => (count > 1 ? `Turn on ${count} bricks` : `Turn on ${name}`),
  blockedByConflict: (other: string, reason: string) => `Turn off ${other} first: ${reason}`,
  needsExperimentalTick: "Tick the box to confirm you understand it's experimental.",
  failed: "That brick didn't turn on. Nothing in your app changed.",
  busy: "Another change is still saving.",
  changedTitle: "This project changed while the sheet was open.",
  changedBody: "Nothing was turned on. Check what turns on now, then confirm again.",
  alreadyOn: (name: string) => `${name} is already on.`,
  summary: (name: string, needed: string[]) => (needed.length > 0 ? `Turn on ${name} and ${needed.join(", ")}` : `Turn on ${name}`),
  // Story 9.11: a caller's extra ops (the step picker's new step) land in the same change.
  extraStep: (step?: string) => (step ? `This also adds ${step}, in the same change.` : "This also adds your step, in the same change."),
} as const;

// Story 10.3 (EXPERIENCE.md Bricks): the turn-off sheet. It names the bricks that stop working without the brick, the
// workflows whose steps stop working, and what is removed; the inline confirm step names the consequence and the undo.
export const TURN_OFF_COPY = {
  title: (name: string) => `Turn off ${name}`,
  dependentsTitle: "Bricks that need it",
  dependentsLead: (names: string[]) => `These turn off with it: ${names.join(", ")}.`,
  noDependents: "No other brick needs it.",
  needs: (capability: string) => `Needs ${capability}`,
  needsThrough: (capability: string) => `Needs ${capability}, from a brick that turns off with it`,
  workflowsTitle: "Workflows that use it",
  workflowsLead: "Their steps stay, but stop working until it's back on or you remove them.",
  noWorkflows: "No workflow uses its steps.",
  workflowSteps: (steps: string[]) => (steps.length === 1 ? `Step: ${steps[0]}` : `Steps: ${steps.join(", ")}`),
  removesTitle: "What is removed",
  removesRoutes: "Routes",
  removesSteps: "Workflow steps",
  removesTables: "Tables",
  removesNothing: "Nothing else: it adds no routes, steps or tables of its own.",
  step: (label: string, role: "trigger" | "action" | "logic") => (role === "trigger" ? `${label} (trigger)` : label),
  moneyTitle: (names: string[]) => (names.length === 1 ? `${names[0]} moves money.` : `${names.join(" and ")} move money.`),
  moneyBody: "An agent can only suggest a change like this; you're making it yourself, and History records who did.",
  signInTitle: "Sign-in goes back to the test sign-in.",
  signInBody: (name: string) => `${name} signs people in to your app. Until you turn on another sign-in brick, your app uses the test sign-in.`,
  cancel: "Cancel",
  confirm: (count: number, name: string) => (count > 1 ? `Turn off ${count} bricks` : `Turn off ${name}`),
  confirmTitle: (name: string) => `Turn off ${name}?`,
  confirmConsequence: (name: string, others: number, workflows: number, signIn = false, retired = false) =>
    [
      others === 0
        ? `${name} turns off.`
        : others === 1
          ? `${name} and 1 brick that needs it turn off.`
          : `${name} and ${others} bricks that need it turn off.`,
      workflows === 0 ? "" : workflows === 1 ? "1 workflow loses steps it uses." : `${workflows} workflows lose steps they use.`,
      signIn ? "Sign-in goes back to the test sign-in." : "",
      retired ? RETIRED_BRICK_COPY.noReturn : "Ctrl+Z brings it all back.",
    ]
      .filter(Boolean)
      .join(" "),
  keepOn: "Keep it on",
  alreadyOff: (name: string) => `${name} is already off.`,
  failed: "That brick didn't turn off. Nothing in your app changed.",
  busy: "Another change is still saving.",
  changedTitle: "This project changed while the sheet was open.",
  changedBody: "Nothing was turned off. Check what turns off now, then confirm again.",
  summary: (name: string, dependents: string[]) => (dependents.length > 0 ? `Turn off ${name} and ${dependents.join(", ")}` : `Turn off ${name}`),
} as const;

/** Story 14.5: a brick the project still lists that was taken out of the catalog for good. */
export const RETIRED_BRICK_COPY = {
  title: (brick: string, replacement: string) => `${brick} was retired. ${replacement} replaces it.`,
  body: (replacement: string) =>
    `Your app can't be built or deployed while it's on. Turn it off, then turn on ${replacement} if you need what it did. Its tables stay in your database.`,
  turnOff: (brick: string) => `Turn off ${brick}`,
  removes: "Its routes go with your next deploy. Its tables, and the rows in them, stay in your database.",
  undoRefused: (brick: string, replacement: string) => `${brick} was retired, so turning it off can't be undone. Use ${replacement} instead.`,
  noReturn: "It was retired, so it can't be turned on again.",
} as const;

// Story 10.4 (EXPERIENCE.md Bricks, Inspector, Fix-it pattern; component-specs 3, 4, 11): the brick inspector's
// Settings. The blocking need comes first as a sentence with Fix (its words come from readiness.ts), then what the brick
// adds, the settings form, and what it needs. Edits stay pending until Save sends them as one revision.
export const BRICK_INSPECTOR_COPY = {
  type: (category: string) => `Brick · ${category}`,
  // Story 10.5: the inspector's tabs and its footer's Turn off.
  tabs: { settings: "Settings", about: "About", upgrades: "Upgrades" },
  turnOff: "Turn off",
  turnOffPending: "Save or discard your changes first.",
  sections: {
    need: "What it needs first",
    adds: "What it adds",
    settings: "Settings",
    needs: "What it needs",
  },
  addsRoutes: "Routes",
  addsSteps: "Workflow steps",
  addsTables: "Tables",
  addsNothing: "Nothing of its own: it works through the bricks it needs.",
  step: (label: string, role: "trigger" | "action" | "logic") => (role === "trigger" ? `${label} (trigger)` : label),
  noSettings: "This brick has no settings to change.",
  fix: "Fix",
  optional: (label: string) => `${label} (optional)`,
  secretHelper: "Pick a saved secret, or add the value; Studio stores it encrypted.",
  // Story 14.9: where to find the values of the sign-in providers whose portals need more than an ID and a secret.
  secretHints: {
    MICROSOFT_CLIENT_ID: "In the Microsoft Entra admin center, your app registration's Application (client) ID. The core-auth README has every step.",
    MICROSOFT_CLIENT_SECRET: "The client secret's Value, not its Secret ID. Microsoft shows it once, and it expires.",
    MICROSOFT_TENANT_ID: "Who may sign in: your own Directory (tenant) ID for your organisation only. Left out, any work or school account.",
    APPLE_CLIENT_ID: "Your Services ID, such as com.example.web. Needs a paid Apple developer account and an https domain.",
    APPLE_TEAM_ID: "The 10-character Team ID in your Apple developer account's membership details.",
    APPLE_KEY_ID: "The 10-character Key ID of your Sign in with Apple key.",
    APPLE_PRIVATE_KEY: "Open the .p8 file in a text editor and paste all of it, the BEGIN and END lines too.",
  } as Readonly<Record<string, string>>,
  secretGenerated: "Studio makes this one when you deploy to preview. Set it only to use your own.",
  secretBound: "Uses ",
  needsBricks: "Bricks",
  needsSecrets: "Secrets",
  needsNothing: "Nothing: it works on its own.",
  needsCapability: (capability: string) => `Something that provides ${capability}`,
  providedBy: (name: string) => `${name} (on)`,
  missingProvider: "Not on yet",
  turnOnProvider: (name: string) => `Turn on ${name}`,
  noProvider: "No brick in the catalog provides it.",
  secretSet: "Set",
  secretMissing: "Missing",
  secretMissingOptional: "Not set",
  secretGeneratedLater: "Made at deploy",
  scheduling: "It runs on a schedule or a queue, so your app needs scheduling turned on where it deploys.",
  readOnly: {
    off: (name: string) => `Turn on ${name} to change its settings.`,
    compare: "You're comparing revisions. Close the comparison to change this brick.",
    replay: "You're looking at a past run. Exit the replay to change this brick.",
  },
  needOthers: "The bricks it's about",
  openOther: (name: string) => `Open ${name}`,
  saveBlocked: (errors: number) => `Fix the ${errors} ${errors === 1 ? "error" : "errors"} above to save`,
  saveWhileConflict: "Choose Keep mine or Use latest first",
  busy: "Another change is still saving.",
  discard: "Discard",
  saving: "Saving",
  saveSummary: (name: string) => `Change ${name} settings`,
  secretLabel: (brick: string, secret: string) => `${brick} ${secret}`,
  failed: "Those settings didn't save. Nothing in your app changed.",
  sealFailed: "The secret couldn't be stored. Nothing in your app changed.",
  conflict: {
    title: (author: string) => `${author} changed this brick while you were editing it.`,
    you: "You, in another tab,",
    someone: "Someone else",
    body: "Keep your version, or use the latest one and drop your edits.",
    setting: "Setting",
    mine: "Yours",
    latest: "Latest",
    keepMine: "Keep mine",
    useLatest: "Use latest",
    empty: "Not set",
  },
  leave: {
    title: "Discard changes?",
    consequence: (fields: number, name: string) => `${fields} unsaved ${fields === 1 ? "field" : "fields"} on ${name} will be lost.`,
    confirm: "Discard changes",
    cancel: "Keep editing",
  },
} as const;

/** Story 10.5: the brick inspector's About tab. */
export const BRICK_ABOUT_COPY = {
  sections: {
    purpose: "What it's for",
    maturity: "Maturity",
    version: "Version",
    provides: "What it provides",
  },
  noSummary: "The catalog has no summary for this brick.",
  maturityReason: {
    production: "Tested and ready for production.",
    beta: "Works, and is still being tested.",
    experimental: "Early: it may change or break.",
    unverified: "Its tests haven't been checked for this version.",
  },
  version: (version: string) => `Version ${version}`,
  provides: "Provides",
  requires: "Requires",
  migrations: "Database changes",
  providesNothing: "It provides no capability to other bricks.",
  requiresNothing: "It needs no capability from other bricks.",
} as const;

/** Story 10.5: the brick inspector's Upgrades tab. Applying an upgrade happens in the deploy plan. */
export const BRICK_UPGRADES_COPY = {
  intro: "What the next deploy to each environment would change in this brick. Upgrades are applied when you deploy.",
  environments: { preview: "Preview", production: "Production" },
  loading: (env: string) => `Checking ${env} for upgrades`,
  kind: { patch: "Patch", minor: "Minor", major: "Major" },
  kindTag: (kind: string) => `${kind} upgrade`,
  move: (from: string, to: string) => `${from} → ${to}`,
  moveLabel: (from: string, to: string) => `From version ${from} to ${to}`,
  current: (env: string) => `Up to date in ${env}.`,
  notDeployed: (env: string) => `Not deployed to ${env} yet.`,
  brickNotDeployed: (env: string) => `This brick isn't deployed to ${env} yet. The next deploy adds it.`,
  retired: (env: string) => `${env} runs this brick, and Studio's catalog no longer has it.`,
  downgrade: (env: string, from: string, to: string) => `${env} runs ${from}, newer than Studio's ${to}. The next deploy won't move it back.`,
  notes: (version: string) => `What's new in ${version}`,
  noNotes: (version: string) => `No release notes for ${version}.`,
  major: "A major upgrade can change how the brick works. The deploy plan asks you to acknowledge it first.",
  openDeploy: "See upgrades on Deploys",
  failed: (env: string) => `Couldn't check ${env} for upgrades.`,
  retry: "Try again",
} as const;

// Story 10.6 (EXPERIENCE.md Bricks; AD-10; R6): the import sheet. Three steps: where the spec is, which operations to
// import (at most 30), and a review of what imports as an approximation. Refusals read through src/copy/errors.ts;
// these are the sheet's own words and the checks it makes before asking the server.
export const IMPORT_API_COPY = {
  title: "Import an API",
  description: "OpenAPI 3.x, Swagger 2.0 or Google Discovery. Its operations become workflow steps in this project; keys are added later in Connections.",
  stepsLabel: "Import steps",
  steps: ["Source", "Operations", "Review"] as const,
  stepOf: (step: number, name: string) => `Step ${step} of 3: ${name}`,
  sourceKind: "Where is the spec?",
  sourceUrl: "From a URL",
  sourceFile: "Upload a file",
  urlLabel: "Spec URL",
  urlHelper: "The spec's https address, with no username, password, key or token in it.",
  fileLabel: "Spec file",
  fileHelper: "JSON or YAML, at most 2 MiB.",
  fileChosen: (name: string) => `Chosen: ${name}`,
  appLabel: "App id",
  appHelper: "Lowercase letters, numbers and dashes. Its steps are named int:<app id>.<operation>.",
  baseUrlLabel: "Base URL (optional)",
  baseUrlHelper: "Replaces the server the spec names. Use an https address.",
  preview: "Preview operations",
  noSource: { sentence: "There's no spec to read yet.", fix: "Paste the spec's URL, or choose its file." },
  fileReading: "Studio is still reading the file.",
  fileUnreadable: { sentence: "Studio couldn't read that file.", fix: "Check it opens on your computer, then choose it again." },
  previewing: "Studio is reading the spec. Wait for it to finish.",
  importing: "The import is saving.",
  operationsTitle: "Operations",
  operationsCount: (selected: number, max: number, total: number) => `${selected} of at most ${max} selected, from ${total} in the spec.`,
  cap: (total: number, max: number) => ({
    sentence: `This spec has ${countOf(total, "operation", "operations")}; one import holds at most ${max}.`,
    fix: `${max === 1 ? "The first is" : `The first ${max} are`} selected. Untick the ones you don't need, then tick the others you want.`,
  }),
  atCap: (max: number) => `One import holds at most ${countOf(max, "operation", "operations")}. Untick one to choose another.`,
  blockingTag: "Can't run faithfully",
  losses: (count: number) => (count === 1 ? "1 approximation" : `${count} approximations`),
  noneSelected: "Select at least one operation.",
  blockingSelected: (ids: string[]) =>
    ids.length === 1 ? `${ids[0]} can't run faithfully. Untick it to go on.` : `${ids.join(", ")} can't run faithfully. Untick them to go on.`,
  review: "Review",
  back: "Back",
  cancel: "Cancel",
  whatTitle: "What it imports",
  format: "Format",
  formats: { openapi3: "OpenAPI 3", swagger2: "Swagger 2.0", "google-discovery": "Google Discovery" } as Record<string, string>,
  baseUrl: "Base URL",
  signIn: "Sign-in",
  operations: "Operations",
  reportTitle: "How the spec maps",
  statuses: {
    mapped: "Mapped as written",
    normalized: "Normalized",
    curated: "Curated",
    approximated: "Approximated",
    unsupported: "Unsupported",
  },
  approximationsTitle: "Approximations and unsupported features",
  noApproximations: "Every selected operation imports as the spec describes it.",
  wholeSpec: "The whole spec",
  approximated: "Approximated",
  unsupported: "Unsupported",
  details: "Details",
  acknowledge: "I understand these operations run with the approximations above",
  needsAck: "Tick that you understand the approximations first.",
  confirm: (count: number) => (count === 1 ? "Import 1 operation" : `Import ${count} operations`),
  done: (app: string, count: number) =>
    count === 1 ? `Imported ${app}. Its operation is now a workflow step.` : `Imported ${app}. Its ${count} operations are now workflow steps.`,
  busy: "Another change is still saving.",
  importedFidelity: "Matches the spec",
  fidelity: { exact: "Exactly", curated: "Curated", partial: "With approximations" } as Record<string, string>,
} as const;
