// Story 11.1 (AD-10; EXPERIENCE.md Voice and Tone, Deploys): the plain words of the Deploys page, its environment cards
// and its deploy history. Sentence case; health is a dot and a word; every empty state says what to do next.

import { TRIGGERS_WHEN_DEPLOYED } from "@tangebricks/blueprint";
import { countOf, itOrThem } from "./count.ts";

/** The environments, by their id (the URL keeps the id). */
const ENVIRONMENT_NAMES = { production: "Production", preview: "Preview", sandbox: "Sandbox" } as const;

/** The words an environment card's health dot carries. */
export const HEALTH_WORDS = {
  healthy: "Healthy",
  quiet: "No traffic yet",
  degraded: "Degraded",
  failing: "Failing",
  unknown: "Health unknown",
  checking: "Checking health",
  "not-deployed": "Not deployed",
  running: "Running",
  expired: "Expired",
  moved: "Moved to your account",
  destroyed: "Deleted",
} as const;

export const DEPLOYS_COPY = {
  title: "Deploys",
  description: "Where your app runs: each environment, what it runs, how it's doing, and every deploy to it.",
  loading: "Loading the environments",
  environmentsLabel: "Environments",
  /** What each environment is for, under its name. */
  purpose: {
    production: "What your users use.",
    preview: "Where you try changes before production.",
    sandbox: "A free trial run on Studio's account. It ends 7 days after the last deploy.",
  },
  noRevision: "None",
  revisionLabel: "Revision",
  revision: (rev: number) => `r${rev}`,
  deployed: (age: string) => `Deployed ${age}`,
  changesNotLive: (n: number) => (n === 1 ? "1 change not live" : `${n} changes not live`),
  upToDate: "Up to date",
  notDeployedMeta: "Nothing is deployed here yet.",
  sandboxExpires: (days: number) => (days <= 0 ? "Expires today" : days === 1 ? "Expires in 1 day" : `Expires in ${days} days`),
  sandboxExpired: "Its 7 days are over. Try your app again from Overview.",
  sandboxMoved: "It now runs on your own Cloudflare account.",
  sandboxDeleted: "It was deleted. Try your app again from Overview.",
  sandboxTry: "Try your app from Overview to start one.",
  emptyProjectReason: "Start from a template or turn on a brick to deploy.",
  // Story 13.7: the environment chip's sandbox lines. The sandbox's own address isn't one a person can open (Studio
  // reaches the app for them), so the line says where to try it instead of printing it.
  sandboxChipLine: "Runs on Studio's account. Try it from Overview.",
  sandboxUsage: (requests: number, requestLimit: number, rows: number, rowLimit: number) =>
    `${requests}/${countOf(requestLimit, "request", "requests")}, ${rows}/${countOf(rowLimit, "data row", "data rows")}`,
  deploy: (env: string) => `Deploy to ${env}`,
  rollBack: "Roll back",
  rollBackTo: "Roll back to this",
  readOnly: (reason: string) => reason,
  partialTitle: (names: string[]) => (names.length === 1 ? `${names[0]}'s health didn't load.` : `${names.join(" and ")} health didn't load.`),
  partialBody: "The cards show the rest. Their health shows as unknown until it loads.",
  retry: "Try again",
  history: {
    label: (env: string) => `${env} deploy history`,
    heading: (env: string) => `${env} deploys`,
    version: "Version",
    revision: "Revision",
    action: "What happened",
    status: "Result",
    by: "By",
    when: "When",
    live: "Live",
    rolledBack: "Rollback",
    you: "You",
    emptyTitle: (env: string) => `Nothing has been deployed to ${env} yet.`,
    emptyBody:
      "An environment is a separate copy of your app with its own data. Deploying sends the project's latest revision there, and every deploy shows up here.",
    sandboxEmptyTitle: "The sandbox hasn't run yet.",
    sandboxEmptyBody: "The sandbox is a free copy of your app on Studio's account. Try your app from Overview to start one.",
    sandboxNote: "The sandbox keeps only its latest deploy.",
    openOverview: "Go to Overview",
  },
  /** Deploy history actions, as the API names them. */
  actions: {
    deploy: "Deploy",
    create: "Deploy",
    update: "Deploy",
    promote: "Promote",
    rollback: "Rollback",
    sandbox_deploy: "Sandbox deploy",
    promote_to_byoc: "Moved to your account",
  } as Record<string, string>,
  /** Deploy results' words; which status gets which word and tone is the status table's (pages/_shared/status-map.ts). */
  results: {
    succeeded: "Succeeded",
    failed: "Failed",
    running: "Running",
    pending: "Waiting",
    cancelled: "Cancelled",
    timedOut: "Timed out",
    forbidden: "Not allowed",
    refused: "Refused",
  } as Record<string, string>,
} as const;

/** The plain name of an environment id. */
export function environmentName(env: "production" | "preview" | "sandbox"): string {
  return ENVIRONMENT_NAMES[env];
}

/** How a deploy reaches the account: a pasted token by its last characters (null when this person may not see them), or a sign-in at
 * Cloudflare, which has none (story 16.6). */
function connectionName(account: string, last4: string | null): string {
  if (last4 === "") return `The Cloudflare sign-in for ${account}`;
  return `The Cloudflare token for ${account}${last4 === null ? "" : ` (ending ${last4})`}`;
}

// Story 11.3 (EXPERIENCE.md Deploys, deploy plan sheet; Voice and Tone; epic decision 2026-12-09 on 'Token permissions
// 4/4'): the deploy plan sheet. Every check it words comes from an API answer; codes go through copy/errors.ts and
// copy/readiness.ts, never on their own.
export const PLAN_SHEET_COPY = {
  title: (env: string) => `Deploy to ${env}`,
  description: (env: string) => `What deploying the project's latest revision to ${env} creates, changes and removes, and what to fix first.`,
  loading: "Working out the deploy plan",
  countsLabel: "What this deploy changes",
  checksTitle: "Before you deploy",
  checksLabel: "Checks before you deploy",
  changesTitle: "What changes",
  planLabel: "The deploy plan",
  progressTitle: "Deploy",
  nothingListed: "The plan lists nothing here.",
  sqlNotStored: "The plan names this migration but doesn't carry its SQL.",
  facts: {
    environment: "Environment",
    revision: "Revision",
    live: "Live now",
    build: "Build",
    notDeployed: "Not deployed",
  },
  kinds: {
    appCode: "App code",
    database: "Database",
    migration: "Database change",
    queue: "Queue",
    workflow: "Workflow",
    schedule: "Schedule",
  },
  details: {
    newBuild: "a new build",
    newDatabase: "a new database",
    migrations: (n: number) => (n === 1 ? "1 database change" : `${n} database changes`),
    schedules: (n: number) => (n === 1 ? "1 schedule" : `${n} schedules`),
  },
  words: {
    ready: "Ready",
    needsFix: "Needs a fix",
    missing: "Missing",
    set: "Set",
    generated: "Made for you",
    optional: "Optional",
    blocked: "Blocked",
    working: "Working",
    neverChecked: "Not checked",
    expired: "Expired",
    revoked: "Revoked",
    unknown: "Unknown",
    review: "Review",
    nothing: "Nothing to do",
    checkFailed: "Check failed",
  },
  readinessOk: "Everything in the project is wired correctly.",
  secretPresent: (name: string, brick: string) => `The secret ${name} for the ${brick} brick is set.`,
  secretFromPreview: (name: string, brick: string) =>
    `The secret ${name} for the ${brick} brick is set for Preview. Production gets the same value with this promotion.`,
  secretGenerated: (name: string, brick: string) => `Studio makes the secret ${name} for the ${brick} brick when it deploys.`,
  secretOptional: (name: string, brick: string) => `The ${brick} brick can use the secret ${name}. It runs without it.`,
  secretSavedElsewhere: (name: string, brick: string, savedFor: string) =>
    `The secret ${name} for the ${brick} brick is saved for ${savedFor} only, so this environment doesn't get it.`,
  secretLabel: (name: string) => `Value of ${name}`,
  secretHelper: "Studio stores it encrypted and never shows it again.",
  secretSave: "Add secret",
  secretEmpty: "Type the secret's value first.",
  switchIdentity: "Switch to Better Auth",
  identitySwitched: "Your project now uses Better Auth. Deploy Preview, then promote it.",
  openFix: "Open it",
  token: {
    line: (account: string, last4: string | null) => `${connectionName(account, last4)} works.`,
    neverChecked: (account: string, last4: string | null) => `${connectionName(account, last4)} hasn't been checked yet.`,
    expired: (account: string, last4: string | null) => `${connectionName(account, last4)} has expired. Connect a new one in Connections.`,
    revoked: (account: string, last4: string | null) => `${connectionName(account, last4)} no longer works. Connect a new one in Connections.`,
    lastChecked: (age: string) => `Last checked ${age}`,
    lastGood: (age: string) => `Last worked ${age}`,
    noPermissions: (account: string, last4: string | null, labels: string[]) =>
      labels.length > 0
        ? `${connectionName(account, last4)} doesn't have the ${labels.length === 1 ? "permission" : "permissions"} Studio needs: ${labels.join(", ")}. ${last4 !== "" ? `Connect a token with ${itOrThem(labels.length)} in Connections.` : `Get ${itOrThem(labels.length)} in that account, then connect again in Connections.`}`
        : `${connectionName(account, last4)} doesn't have the permissions Studio needs. ${last4 !== "" ? "Connect a token with them in Connections." : "Get them in that account, then connect again in Connections."}`,
    globalKey: (account: string, last4: string | null) =>
      `The Cloudflare key for ${account}${last4 ? ` (ending ${last4})` : ""} is a Global API Key, which Studio doesn't deploy with. Connect a scoped API token in Connections.`,
    notListed: "Studio can't find the Cloudflare token this environment deploys with. Connect your account again in Connections.",
    loadFailed: "Studio couldn't load the Cloudflare token's last check.",
    recheck: "Re-check",
    retry: "Try again",
  },
  upgrades: (n: number) =>
    n === 1
      ? "This deploy upgrades 1 brick. Read what changes under Upgrades below."
      : `This deploy upgrades ${n} bricks. Read what changes under Upgrades below.`,
  // Story 11.4: the parts of the old full plan, now in the sheet.
  upgradesTitle: "Upgrades",
  upgradesLoading: "Checking for brick upgrades",
  showReview: (n: number) => (n === 1 ? "Show the upgrade review (1 brick)" : `Show the upgrade review (${n} bricks)`),
  hideReview: "Hide the upgrade review",
  acknowledgeReason: "Acknowledge the major upgrade first",
  acknowledgeAndPlan: "Acknowledge and plan again",
  acknowledgeAndDeploy: (env: string) => `Acknowledge and deploy to ${env}`,
  acknowledged: (keys: string) => `Major upgrades acknowledged for this deploy: ${keys}.`,
  destructive: {
    title: "This deploy deletes data",
    intro: (n: number, env: string) =>
      n === 1
        ? `1 database change in this deploy permanently deletes data in ${env}. Nothing can bring it back.`
        : `${n} database changes in this deploy permanently delete data in ${env}. Nothing can bring it back.`,
    item: (kind: string, migration: string, table: string, column: string | null) =>
      `${DESTRUCTIVE_KINDS[kind] ?? kind}: ${column ? `the ${column} column of ${table}` : table}, in ${migration}`,
    label: (env: string) => `I understand this permanently deletes data in ${env}`,
    reason: "Confirm the data that will be deleted first",
  },
  hotApply: {
    title: "Live without redeploy",
    body: "Only workflows change. Studio updates them in the database without uploading your app again.",
  },
  /** Story 14.52: in the plan of a project that has workflows. */
  workflowsNote: TRIGGERS_WHEN_DEPLOYED,
  reusedBuild: (build: string) => `Promotes Preview's build ${build}. Nothing is rebuilt.`,
  draftAhead: (rev: number, head: number) => `Your draft is at r${head}. Its changes since r${rev} are not part of this: deploy Preview first to promote them.`,
  openApi: "Download OpenAPI",
  openApiFailed: "Studio couldn't download the OpenAPI file. Try again.",
  otherRunning: (env: string) => `A deploy of ${env} with another build is running. This one can start when it finishes.`,
  otherRunningReason: "Another deploy of this environment is running",
  planAgainReason: "The last deploy didn't finish. Plan again before you deploy",
  noop: (env: string, rev: number) => `${env} already runs revision r${rev}. There's nothing new to deploy.`,
  noopReason: "Nothing new to deploy",
  mayRun: (env: string) => `A deploy or rollback of ${env} is running, or was cut off. Look at the plan again in a few minutes.`,
  mayRunReason: "Another deploy or rollback may be running",
  notPassed: (env: string) => `The last deploy to ${env} didn't finish`,
  notPassedBody: "The app may run only part of it. Deploy again: Studio sends everything once more and checks that the app answers.",
  accountChanged: (env: string) => `${env} is connected to another Cloudflare account now`,
  accountChangedBody:
    "What it runs was deployed to the account before. Deploy to put the app and its database in this account. The data in the other account is not copied.",
  databaseNotes: "About the rows that are there",
  databaseNotRead:
    "Studio couldn't read this account's database, so the list below has every database change, also one that may be there already. The deploy looks again before it changes anything.",
  previewFirstReason: "Nothing is on Preview yet. Deploy Preview first, then promote it",
  blockedReason: "Fix the checks marked Blocked or Missing to deploy",
  loadingReason: "The plan is still loading",
  deployingReason: "The deploy is running",
  readyReason: (env: string, rev: number | null) => (rev !== null ? `Deploys revision r${rev} to ${env}.` : `Deploys the latest revision to ${env}.`),
  cancel: "Cancel",
  close: "Close",
  planAgain: "Plan again",
  sandbox: {
    noPlan: (rev: number | null) =>
      rev !== null
        ? `A sandbox deploy builds revision r${rev} as it is, on Studio's account. Studio doesn't plan sandbox deploys, so there's no list of changes.`
        : "A sandbox deploy builds the latest revision as it is, on Studio's account. Studio doesn't plan sandbox deploys, so there's no list of changes.",
    runningSentence: "Studio builds your app and starts it in the sandbox.",
    doneSentence: (rev: number) => `Revision r${rev} runs in the sandbox.`,
  },
  progress: {
    label: (env: string) => `Deploy to ${env}`,
    runningTitle: (env: string) => `Deploy to ${env}`,
    runningSentence: (env: string) => `Studio builds your app and sends it to ${env} on your Cloudflare account.`,
    failedTitle: (env: string) => `Deploy to ${env}`,
    done: (env: string, rev: number) => `${env} now runs revision r${rev}.`,
    promoted: (env: string, rev: number, from: string, build: string) => `${env} now runs revision r${rev}, promoted from ${from}'s build ${build}.`,
    hotApplied: (env: string, rev: number) => `${env} now runs revision r${rev}. Live without redeploy: only workflows changed.`,
    noChanges: (env: string, rev: number) => `${env} already ran revision r${rev}, so nothing changed.`,
  },
  /** A deploy step's title, by the kind of thing it touched. */
  stepTitles: {
    token: "Check the Cloudflare token",
    d1: "Set up the database",
    migration: "Change the database",
    queue: "Set up a queue",
    worker: "Upload your app",
    workflow: "Set up a workflow",
    graph: "Load your workflows",
  } as Record<string, string>,
  stepActions: {
    create: "Created",
    update: "Updated",
    hot_apply: "Updated without a new upload",
    noop: "Already up to date",
    verify: "Checked",
  } as Record<string, string>,
} as const;

const DESTRUCTIVE_KINDS: Record<string, string> = {
  drop_table: "Deletes the table",
  drop_column: "Deletes",
  type_narrowing: "Narrows the type of",
  truncate: "Empties the table",
};

/** Story 6.2, restyled in story 11.4: the major upgrade acknowledgement, in the deploy plan and rollback sheets. */
export const UPGRADE_ACK_COPY = {
  title: "Acknowledge the major upgrade",
  body: "A major version can change how a brick behaves, so Studio waits for you. Nothing was deployed. Read each brick's release notes under Upgrades first. Each acknowledgement covers that brick's major version only.",
  legend: "Bricks to acknowledge",
  move: (brick: string, from: string, to: string) => `${brick}: ${from} → ${to} (major)`,
  note: (to: string, key: string) => `Read the ${to} release notes first. Acknowledges ${key}.`,
  sent: (keys: string) => `Already acknowledged: ${keys}`,
  pickOne: "Tick a brick to acknowledge first",
} as const;

/** Story 6.3, restyled in story 11.4: the upgrade review of each brick a deploy moves. */
export const UPGRADE_REVIEW_COPY = {
  title: (source: "plan" | "next-revision", n: number) =>
    `${source === "plan" ? "The build this plan deploys" : "The next new revision"}: ${n === 1 ? "1 brick changes" : `${n} bricks change`}`,
  source: (source: "plan" | "next-revision") =>
    source === "plan"
      ? "What this plan's build changes against what runs here, brick by brick (a cached or promoted build included). Release notes are the changelog's text, shown as written."
      : "What the next new revision, from this Studio's catalog, changes against what runs here. Release notes are the changelog's text, shown as written.",
  move: (id: string, from: string, to: string, kind: string) => `${id}: ${from} → ${to} (${kind})`,
  acknowledged: (key: string) => `Acknowledged (${key})`,
  needsAck: (key: string) => `Needs acknowledgement (${key})`,
  notes: "Release notes",
  noNotes: (version: string) => `No notes for ${version}`,
  migrations: "Migrations",
  migrationsUnknown: (to: string) => `Not known: this Studio's catalog doesn't serve ${to}, and no build of it is planned.`,
  noMigrations: "No new migrations",
  destructive: (why: string) => `Deletes data: blocked until you confirm it in the deploy plan. ${why}`,
  settings: "Settings",
  settingsUnknown: (to: string) => `Not known: this Studio's catalog doesn't serve ${to}.`,
  noSettings: "No settings change",
  needsValue: "needs a value",
  refused: (e: string) => `Refused: ${e}`,
} as const;

/** Story 11.23: the Deploys page's Upgrades section. Applying an upgrade happens in the deploy plan, which Review opens. */
export const DEPLOYS_UPGRADES_COPY = {
  title: "Upgrades",
  description: "Newer brick versions the next deploy to each environment would bring. They're applied when you deploy.",
  loading: (env: string) => `Checking ${env} for upgrades`,
  failed: (env: string) => `Couldn't check ${env} for upgrades.`,
  retry: "Try again",
  notDeployed: (env: string) => `Nothing is deployed to ${env} yet, so there's nothing to upgrade.`,
  none: (env: string) => `Every brick in ${env} is on its latest version.`,
  count: (n: number) => (n === 1 ? "1 upgrade" : `${n} upgrades`),
  listLabel: (env: string) => `${env} upgrades`,
  kind: { patch: "Patch", minor: "Minor", major: "Major" },
  move: (from: string, to: string) => `${from} → ${to}`,
  moveLabel: (from: string, to: string) => `From version ${from} to ${to}`,
  needsAck: "Needs your acknowledgement before it deploys.",
  notesLabel: (brick: string) => `${brick} release notes`,
  notes: (version: string) => `What's new in ${version}`,
  noNotes: (version: string) => `No release notes for ${version}.`,
  downgrades: (bricks: string) => `Runs newer versions than Studio's catalog, which the next deploy won't move back: ${bricks}.`,
  review: (env: string) => `Review ${env} upgrades`,
} as const;

/** A deploy or rollback that worked, while part of what Studio notes about it (its steps, its log line) could not be saved. */
export const DONE_NOT_RECORDED =
  "Studio couldn't save every record of this, so History or the steps may miss an entry. The change itself is done; you don't need to run it again.";

/** Story 11.5: the rollback sheet (EXPERIENCE.md Deploys, rollback sheet). */
export const ROLLBACK_SHEET_COPY = {
  title: (env: string) => `Roll back ${env}`,
  description: (env: string, version: string, rev: number) =>
    `Puts ${env} back on ${version} (r${rev}) from its saved build. The dry run below shows what changes; nothing changes until you confirm.`,
  loading: "Running the dry run",
  dryRunTitle: "Dry run",
  dryRunLabel: "What this rollback changes",
  // Story 14.29: a secret the rollback does not send keeps the value the app has.
  secretsLeft: "Secrets this rollback leaves as they are",
  secretLeft: (name: string, ref: string, savedFor: string | null) =>
    savedFor
      ? `${name}: ${ref} is saved for ${savedFor} only, so the app keeps the value it has.`
      : `${name}: ${ref} is no longer saved, so the app keeps the value it has.`,
  now: "Live now",
  target: "Rolls back to",
  current: (version: string, rev: number, build: string) => `${version} · r${rev} (${build})`,
  currentUnknown: "The deploy live now",
  currentDeploy: (deployId: string, rev: number | null) => (rev !== null ? `${deployId} · r${rev}` : deployId),
  nothingLive: "Nothing live",
  targetLabel: (version: string, rev: number) => `${version} (r${rev})`,
  otherRunning: (env: string, label: string) => `A rollback of ${env} to ${label} is running. This one can start when it finishes.`,
  otherRunningReason: "Another rollback of this environment is running",
  ackNeedsConfirm: "Your data choice changed since the rollback was refused, so it runs again from the confirm below.",
  /** The app went back and Studio has no record of it: a deploy would put the current version live again. */
  notRecordedFix: "Look at this environment's account and deployments first. A deploy from here puts the project's current version live, not this one.",
  partialNotRestored: (rev: number) => `Rolled back to r${rev}; the data was not restored.`,
  partialUnknown: (rev: number) => `Rolled back to r${rev}; whether the data was restored is unknown.`,
  codePutBack: "The code it replaced was put back, so nothing changed for the app. Try the rollback again.",
  wayBack: (bookmark: string) => `The data as it was just before is at the D1 bookmark ${bookmark}.`,
  appCode: (script: string) => `App code (${script})`,
  cachedBuild: "Cached build reused",
  code: (from: string, to: string) => `Code ${from} → ${to}`,
  graph: (from: string, to: string) => `Workflows ${from} → ${to}`,
  none: "none",
  workflowsCard: (db: string) => `Workflows and schedules (${db})`,
  workflows: (list: string) => `Workflows: ${list}`,
  noWorkflows: "Workflows: none",
  schedules: (from: number, to: number) => `Schedules: ${from} → ${to}`,
  dataTitle: "Data",
  codeOnlyTitle: "Code only (the default): the data is kept",
  codeOnlyRefusedTitle: "Code only is refused for this rollback",
  codeOnlyNote: "The older build goes back; no database change runs and the data stays as it is.",
  restoreUnknown: "Studio didn't say whether the data can be restored, so this rollback puts the code back only.",
  restoreUnavailable: (reason: string, codeOnly: boolean) =>
    codeOnly ? `The data can't be restored: ${reason} The code-only rollback still runs.` : `The data can't be restored: ${reason}`,
  restoreLabel: "Restore data too",
  restoreDescription: (when: string, ago: string) => `Puts the data back to the copy saved at ${when} (${ago}).`,
  typeLabel: (env: string) => `Type ${env} to confirm the data restore`,
  acknowledgeAgain: "Acknowledge and run the dry run again",
  acknowledgeAndRollBack: "Acknowledge and roll back",
  acknowledged: (list: string) => `Major upgrades acknowledged for this rollback: ${list}`,
  confirm: (version: string, rev: number) => `Roll back to ${version} (r${rev})`,
  confirmWithData: (version: string, rev: number) => `Roll back and restore data to ${version} (r${rev})`,
  readyReason: (env: string, version: string, rev: number) => `Puts ${env} back on ${version} (r${rev}). The data is kept.`,
  readyWithDataReason: (env: string) => `Puts ${env}'s code and data back.`,
  reasons: {
    loading: "The dry run is still running",
    running: "The rollback is running",
    failed: "The last rollback didn't finish. Run the dry run again first",
    dryRunFailed: "The dry run didn't finish. Try it again first",
    refused: "This rollback is refused: that deploy needs database changes this environment doesn't have. Deploy it forward instead",
    majors: "Acknowledge the major upgrades above first",
    codeOnlyRefused: "The code can't go back on its own here. Tick Restore data too to roll back",
    noWayBack: "The code can't go back on its own here, and the data can't be restored. Deploy a fix forward instead",
  },
  progressTitle: "Rollback",
  progressLabel: (env: string) => `Roll back ${env}`,
  runningTitle: (env: string) => `Roll back ${env}`,
  runningSentence: (version: string) => `Putting the saved build of ${version} back live.`,
  doneSentence: (rev: number) => `Rolled back to r${rev}.`,
  recorded: (deployId: string, from: string) => `Recorded deploy ${deployId} (rolled back from ${from}).`,
  dataKept: "Code only: the data was kept.",
  dataRestored: "The data was restored to the snapshot.",
  failedTitle: (env: string) => `Roll back ${env}`,
  planAgain: "Run the dry run again",
  cancel: "Cancel",
  close: "Close",
} as const;

// Story 13.2: the sandbox deploy sheet, opened by Deploy when no Cloudflare account is connected.
export const NO_ACCOUNT_COPY = {
  title: "Your Cloudflare account",
  body: "No Cloudflare account is connected, so this deploy goes to the sandbox on Studio's account, where you can try your app. To deploy to Preview and Production, connect your own Cloudflare account.",
  action: "Connect Cloudflare",
} as const;
