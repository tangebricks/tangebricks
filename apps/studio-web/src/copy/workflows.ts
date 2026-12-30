// Story 9.1 (AD-10; EXPERIENCE.md Voice and Tone, Workflows): the plain words of the Workflows page. "Step", not
// "node"; sentence case; every empty or missing state says what to do next.

import { countOf } from "./count.ts";

/** The kind line on a step card: the step picker's groups (the epic's 2026-12-07 decision). */
export const STEP_KIND = {
  trigger: "Trigger",
  logic: "Logic",
  data: "Data",
  apps: "Apps",
  brick: "Brick",
  step: "Step",
} as const;

/** A branch output's label under its port: yes and no for a true/false branch, else the port's own label. */
export function stepOutputLabel(id: string, label: string | undefined): string {
  const key = id.toLowerCase();
  if (key === "true" || key === "yes") return "yes";
  if (key === "false" || key === "no") return "no";
  const text = (label ?? id).trim();
  return text ? text[0]!.toLowerCase() + text.slice(1) : id;
}

/** The trigger tag in the canvas bar, by the workflow's trigger kind (a workflow without one starts by hand). */
export function triggerTagText(kind: string | undefined): string {
  switch (kind ?? "manual") {
    case "manual":
      return "Manual trigger";
    case "webhook":
      return "Webhook trigger";
    case "schedule":
    case "cron":
      return "Schedule trigger";
    case "queue":
      return "Queue trigger";
    case "event":
    case "brick_event":
      return "Event trigger";
    default:
      return "Trigger";
  }
}

export const WORKFLOWS_COPY = {
  barLabel: "Workflow",
  switcherHeading: "Workflows",
  switcherPrefix: "Workflow: ",
  loading: "Loading the workflows",
  /** Story 12.10: the page's code is loaded on first use; this shows when that load fails. */
  chunkFailed: "The Workflows page didn't load. Studio may have been updated since this tab opened, or the connection dropped. Reload to get it.",
  chunkReload: "Reload",
  emptyTitle: "Workflows run your app's steps when something happens.",
  emptyBody: "A workflow starts from a trigger, such as a webhook or a schedule, and runs its steps in order. Start one and add its trigger.",
  emptyAction: "New workflow",
  missingTitle: "This workflow doesn't exist.",
  missingBody: (name: string) => `It may have been deleted or renamed. ${name} is the project's first workflow.`,
  missingAction: (name: string) => `Open ${name}`,
  // Story 9.4: renaming the workflow from the switcher, as one change.
  rename: "Rename workflow",
  renameField: "Workflow name",
  renameSummary: (name: string) => `Rename workflow to ${name}`,
  renameDuringReplay: "Exit the replay to rename this workflow.",
  renameDuringCompare: "Exit compare to rename this workflow.",
  renameBusy: "Another change is still saving. Press Enter again once it's saved.",
  // Story 9.5: a new workflow, from the switcher, as one change; it opens on 'Choose a trigger'.
  newWorkflow: "New workflow",
  newWorkflowName: (n: number) => `Workflow ${n}`,
  newWorkflowSummary: (name: string) => `Create workflow ${name}`,
  newWorkflowDuringReplay: "Exit the replay to start a new workflow.",
  newWorkflowDuringCompare: "Exit compare to start a new workflow.",
} as const;

/** The trigger kinds 'Choose a trigger' offers, in order. */
export const TRIGGER_KINDS = ["manual", "webhook", "schedule", "queue", "event"] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

// Story 9.5 (EXPERIENCE.md Workflows: an empty workflow shows 'Choose a trigger', with the 5 trigger kinds explained;
// the card teaches what a step is and that later steps use the data the trigger brings).
export const TRIGGER_CHOOSER_COPY = {
  title: "Choose a trigger",
  body: "A workflow starts with a trigger step. The steps after it can use the data the trigger brings.",
  label: "Trigger kinds",
  changeTitle: "Change the trigger",
  changeBody: "The trigger step is replaced; the steps after it stay connected.",
  changeLabel: (tag: string) => `${tag}. Change the trigger`,
  current: "Current",
  kinds: {
    manual: { name: "Manual", line: "Starts when you press Test, or when your app calls it." },
    webhook: { name: "Webhook", line: "Starts when another service sends a request to its URL." },
    schedule: { name: "Schedule", line: "Starts on a timer, such as every hour." },
    queue: { name: "Queue", line: "Starts once for each message on its queue. Nothing sends queue messages to a workflow yet." },
    event: { name: "Event", line: "Starts when one of your bricks reports something, such as a new record." },
  } satisfies Record<TriggerKind, { name: string; line: string }>,
  stepLabel: {
    manual: "Manual trigger",
    queue: "Queue trigger",
  },
  eventsHeading: "Events your bricks declare",
  eventsLabel: "Events",
  eventsEmpty: "None of this project's bricks declare an event yet. Turn on a brick that does, on Bricks.",
  back: "All trigger kinds",
  summary: (tag: string) => `Start with a ${tag.toLowerCase()}`.replace(/^Start with a ([aeiou])/, "Start with an $1"),
  duringReplay: "Exit the replay to change the trigger.",
  duringCompare: "Exit compare to change the trigger.",
} as const;

// Story 9.6 (EXPERIENCE.md Workflows; component-specs 18; the epic's 2026-12-07 decisions): the step picker at the '+'
// under an output. A step from a brick that is off says 'Turn on first'; picking it opens the turn-on sheet (story 9.11),
// which turns the brick on and adds the step in one change. An app step with no connection asks for its key in place.
export const STEP_PICKER_COPY = {
  label: (step: string, output?: string) => (output ? `Add a step after ${step}: ${output}` : `Add a step after ${step}`),
  search: "Search steps",
  searchLabel: "Steps",
  empty: (query: string) => `No step matches “${query}”. Try another word, such as if, email or http.`,
  groups: {
    logic: "Logic",
    data: "Data",
    bricks: "Your bricks",
    apps: "Apps",
  },
  hints: { move: "move", add: "add", close: "close" },
  offMark: "Turn on first",
  offReason: (brick: string) => `${brick} is off. Turn it on to use this step; it adds the brick's steps, tables and routes.`,
  offAction: (brick: string) => `Pick it to see what turning on ${brick} adds, then turn it on and add the step at once.`,
  busy: "Another change is still saving.",
  turnOnSummary: (brick: string, step: string, after: string) => `Turn on ${brick} and add ${step} after ${after}`,
  turnOnStep: (step: string, after: string, output?: string) => (output ? `${step} after ${after}: ${output}` : `${step} after ${after}`),
  summary: (step: string, after: string) => `Add ${step} after ${after}`,
  cantConnect: (step: string, reason: string) => `${step} can't follow this output. ${reason}`,
  stale: "This workflow changed. Pick the step again.",
  connectTitle: (app: string) => `Connect ${app}`,
  connectBody: (app: string, step: string) => `${step} was added. It needs a ${app} key to run: paste one to save it as a secret and use it for this step.`,
  connectField: (app: string) => `${app} key`,
  connectHelper: "Saved encrypted. Studio never shows it again.",
  connectEmpty: (app: string) => `Paste a ${app} key, or skip and connect it later from the step's settings.`,
  connect: "Connect",
  connectSkip: "Skip for now",
} as const;

// Story 9.7 (R6, R7; EXPERIENCE.md Workflows, J2 steps 4-5): the inspector's Test tab. A brick step is checked and
// described, never sent; "Not sent" and "Sent for real" must never look alike.
export const STEP_TEST_COPY = {
  heading: "Test this step",
  intro: "Runs this step on its own with the input below. A brick step is checked and shows what it would do, and is not sent.",
  sendsForReal: "This step reaches outside Studio: testing it really sends the request, with this project's saved connection if it uses one.",
  sendRequest: "Send test request",
  stale: "This step's settings changed since that test run. Test it again to see the new result.",
  input: {
    label: "Input",
    sample: "Sample",
    sampleHelp: "JSON you write for this test.",
    pinned: (step: string) => `Pinned data from ${step}`,
    earlier: (step: string) => `Last output of ${step}`,
    field: "Sample input (JSON)",
    preview: (step: string) => `Input from ${step}`,
    invalid: (reason: string) => `This isn't valid JSON: ${reason}`,
  },
  run: "Test step",
  fixJson: "Fix the sample input's JSON first.",
  busy: "A test is already running.",
  fromRun: "From the workflow's last test run.",
  status: { succeeded: "Succeeded", failed: "Failed", skipped: "Not run" },
  duration: (ms: number) => `${Math.round(ms)} ms`,
  notSent: "Not sent",
  notSentNote: "Nothing was sent. This is what the step would do when the workflow runs for real.",
  sentForReal: "Sent for real",
  sentForRealNote: "This step really ran during the test and reached outside Studio.",
  notRunNote: "This step didn't run: it comes after a step that wasn't sent.",
  view: { label: "Show the result as", table: "Table", json: "JSON" },
  table: {
    label: (step: string) => `Result of ${step}`,
    wouldDo: (step: string) => `What ${step} would do`,
    field: "Field",
    type: "Type",
    value: "Value",
    emptyTitle: "The step returned nothing.",
    emptyBody: "Test it again with another input.",
  },
  json: (step: string) => `Result of ${step}, as JSON`,
  error: {
    what: "What happened",
    why: "Why",
    fix: "What to do",
    noWhy: "The step didn't say why.",
    noFix: "Check the step's settings and its input, then test it again.",
    showField: (field: string) => `Show the setting ${field}`,
    /** Story 9.13: a setting names a field its earlier step doesn't have at that place, and we know where it is. */
    pathFix: (step: string, wrong: string, right: string) =>
      `${step} has no field ${wrong} at the top: it's at ${right}. Pick it again from Data from earlier steps, or change the setting to ${right}.`,
    /** Story 9.13: Send message uses its settings, and Send to resolved to no address. */
    sendToEmpty: {
      why: "Send to is empty: it resolved to no address, so nothing was sent.",
      fix: "Fill in Send to with an address, or pick a field from an earlier step that holds one. With any of Send to, Subject and Message set, the address comes only from Send to.",
    },
  },
  pin: "Pin output",
  unpin: "Unpin",
  pinned: "This step's output is pinned: tests of later steps and test runs use it.",
  pinHelp: "Pins this output as test data for the steps after it.",
  replay: {
    heading: (revision: number) => `This step in the replayed run, r${revision}`,
    notExecuted: "Not run in this run",
    retries: (n: number) => (n === 1 ? "1 retry" : `${n} retries`),
    truncated: "The recorded input or output is cut short at 16 KB.",
    failed: "The step failed",
    failedBody: "It stopped with an error. Details shows what it reported.",
    input: "Recorded input",
    output: "Recorded output",
    rerun: "Rerun from this step",
    testRun: "A test run can't be rerun. Start a new test from Test.",
    busy: "A run is already in progress.",
    resolvedBy: (runId: string) => `Resolved by retry ${runId}`,
  },
} as const;

// Story 9.7: the header's Test, which runs the whole workflow as a test with a sample payload.
export const WORKFLOW_TEST_COPY = {
  button: "Test",
  title: "Test the workflow",
  body: "Runs every step with the sample payload, in preview. Brick steps are checked and show what they would do; nothing is sent. Other steps, such as HTTP requests and connected apps, really run.",
  // Story 14.29: said before the test, by name.
  willSend: (n: number) => (n === 1 ? "1 step can really send" : `${n} steps can really send`),
  willSendBody: "The test runs these steps for real, with this project's saved connections. Production connections are not used.",
  payload: "Sample payload (JSON)",
  payloadHelp: "What the trigger receives.",
  invalid: (reason: string) => `This isn't valid JSON: ${reason}`,
  run: "Run test",
  fixJson: "Fix the sample payload's JSON first.",
  noSteps: "Add a trigger first, then test the workflow.",
  duringReplay: "Exit the replay to test the workflow.",
  duringCompare: "Exit compare to test the workflow.",
  busy: "A test is already running.",
  // Story 11.25: the first test run makes the project's test data (its own store, apart from the preview).
  preparing: "Preparing a test space…",
  preparingBody: "The first test makes a place for test data. It takes a moment.",
  ranOnTestData: "Ran on test data, apart from your preview. Test data is cleared after 3 days without a test.",
  passed: "The test passed.",
  sentCount: (n: number) => (n === 1 ? "1 step was sent for real" : `${n} steps were sent for real`),
  failed: "The test failed.",
  nothingLeft: "Nothing left Studio during this test.",
  notSent: "Not sent",
  notSentBody: "Checked and described. Nothing was sent.",
  sentForReal: "Sent for real",
  sentForRealBody: "These steps really ran and reached outside Studio.",
  notRun: "Not run",
  notRunBody: "These come after a step that wasn't sent.",
  errors: "What failed",
  showStep: (step: string) => `Show ${step}`,
} as const;

// Story 9.8 (R8; EXPERIENCE.md Workflows: "Runs is a drawer; clicking a run replays it on the canvas, and 'Open in
// Monitor' goes to full logs"): the header's Runs, the runs drawer and the replay banner.
export const RUNS_COPY = {
  button: "Runs",
  title: "Runs",
  body: "Pick a run to replay it on the canvas. Nothing changes while you look.",
  close: "Close runs",
  listLabel: (workflow: string) => `Runs of ${workflow}`,
  filters: {
    status: "Status",
    trigger: "Started by",
    since: "Time",
    any: "All",
    anyTime: "Last 14 days",
  },
  status: { failed: "Failed", succeeded: "Succeeded", running: "Running", queued: "Queued" },
  trigger: {
    manual: "Manual",
    webhook: "Webhook",
    schedule: "Schedule",
    "brick-event": "Event",
    test: "Test run",
    rehearsal: "Step test",
  } as Record<string, string>,
  since: { "1h": "Last hour", "24h": "Last 24 hours", "7d": "Last 7 days", "14d": "Last 14 days" },
  failedAt: (step: string) => `Failed at ${step}`,
  steps: (n: number) => (n === 1 ? "1 step" : `${n} steps`),
  running: "Still running",
  queued: "Waiting to start",
  secondary: (parts: string[]) => parts.join(" · "),
  revision: (revision: number) => `r${revision}`,
  duration: (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`),
  testRun: "Test run",
  retry: "Retry",
  resolved: "Resolved by retry",
  emptyTitle: "No runs yet",
  emptyBody: "Runs show here once this workflow runs. Test runs it with a sample payload.",
  emptyFilteredTitle: "No runs match",
  emptyFilteredBody: "Try another status, trigger or time.",
  clearFilters: "Show all runs",
  test: "Test the workflow",
} as const;

export const REPLAY_COPY = {
  label: "Replay of a past run",
  heading: (when: string) => `Replaying the run from ${when}`,
  loading: "Loading the run…",
  revision: (revision: number) => `At r${revision}`,
  failedAt: (step: string) => `Failed at ${step}`,
  historical: (revision: number, current: number) => `The workflow has changed since r${revision}: this is how it was then. It's at r${current} now.`,
  readOnly: "You're looking at a past run. Exit the replay to make changes.",
  rerun: (step: string) => `Rerun from ${step}`,
  rerunNoStep: "Rerun from a step",
  rerunNoReplay: "Pick a run in Runs, then select a step to rerun from it.",
  rerunPreviewOnly: "Reruns use preview. Switch to Preview to rerun.",
  rerunMissingStep: (step: string) => `${step} isn't in the workflow any more, so there's nothing to rerun from. Pick a step that still exists.`,
  rerunCurrentVersion: "Reruns the workflow as it is now, from this step, in preview.",
  confirmTitle: (n: number) => (n === 1 ? "1 step will really send" : `${n} steps will really send`),
  confirmBody:
    "The rerun uses the workflow as it is now, in preview, and reaches outside Studio from these steps, with this project's saved connections. Production connections are not used.",
  confirm: "Rerun and send",
  cancel: "Cancel",
  rerunPick: "Select a step to rerun from it.",
  openInMonitor: "Open in Monitor",
  openInMonitorHelp: "Shows this run's full logs.",
  exit: "Exit replay",
  problemTitle: "Studio couldn't show this run.",
  retry: "Try again",
} as const;

// Story 9.9 (R9; owner decision 2026-12-08): compare on canvas, and comparing or previewing a suggested change is
// read-only, as a replay is.
export const COMPARE_COPY = {
  label: "Compare on canvas",
  heading: (from: number, to: number) => `Comparing r${from} with r${to}`,
  added: (n: number) => `${n} added`,
  removed: (n: number) => `${n} removed`,
  changed: (n: number) => `${n} changed`,
  addedWire: (from: string, to: string) => `Wire added: ${from} to ${to}`,
  removedWire: (from: string, to: string) => `Wire removed: ${from} to ${to}`,
  exit: "Exit compare",
  readOnly: "You're comparing versions. Exit compare to make changes.",
  proposalReadOnly: "You're previewing a suggested change. Exit the preview to make changes.",
  stripBody: "Nothing can be changed while you compare.",
  headMoved: (to: number, current: number) => `The project has changed since r${to}: it's at r${current} now.`,
} as const;

// Story 9.9 (R9; EXPERIENCE.md Workflows "More (⋯)"): the header's More menu. Each item says why when it can't run.
export const MORE_COPY = {
  button: "More",
  rename: "Rename workflow",
  autoLayout: "Auto-layout",
  autoLayoutSummary: (workflow: string) => `Auto-layout workflow ${workflow}`,
  noSteps: "Add a step first.",
  copy: "Copy steps",
  copyNothing: "Select a step to copy.",
  copied: (n: number) => (n === 1 ? "1 step copied" : `${n} steps copied`),
  paste: "Paste steps",
  pasteNothing: "Copy a step first.",
  pasteCount: (n: number) => (n === 1 ? "1 step to paste" : `${n} steps to paste`),
  pasteSummary: (n: number) => (n === 1 ? "Paste 1 step" : `Paste ${n} steps`),
  pasteStale: "This workflow changed. Paste again.",
  compare: "Compare with the previous version",
  compareExit: "Exit compare",
  compareNothing: "There's no earlier version to compare with yet.",
  compareDuringReplay: "Exit the replay to compare versions.",
  compareDuringProposal: "Exit the suggested change preview to compare versions.",
  pinned: "Use pinned data",
  pinnedOn: "On: pinned steps give their saved output to test runs",
  pinnedOff: "Off: every step runs",
  rerun: "Rerun from step",
  runReal: "Run for real in preview",
  runRealHelp: "Runs the workflow with the sample payload, in preview. Steps really run.",
  runRealProduction: "Real runs from the canvas use preview. Switch to Preview to run.",
  runRealDuringReplay: "Exit the replay to run the workflow.",
  runRealDuringCompare: "Exit compare to run the workflow.",
  runRealNoSteps: "Add a trigger first, then run the workflow.",
  runRealBusy: "A run is already going.",
  runRealFixJson: "Fix the sample payload's JSON in Test first.",
  runRealConfirmTitle: (n: number) => (n === 1 ? "1 step will really send" : `${n} steps will really send`),
  runRealConfirmBody:
    "The workflow runs for real, in preview, and reaches outside Studio from these steps, with this project's saved connections. Production connections are not used.",
  runRealConfirm: "Run and send",
  delete: "Delete workflow",
  deleteDuringReplay: "Exit the replay to delete this workflow.",
  deleteDuringCompare: "Exit compare to delete this workflow.",
  deleteConfirmTitle: (name: string) => `Delete ${name}?`,
  deleteConfirmBody: (steps: number) => `${steps === 1 ? "Its 1 step goes" : `Its ${steps} steps go`} with it. Ctrl+Z puts it back while you're on this page.`,
  deleteConfirm: "Delete workflow",
  deleteSummary: (name: string) => `Delete workflow ${name}`,
  cancel: "Cancel",
  busy: "Another change is still saving.",
  errorTitle: "That didn't work.",
  dismiss: "Dismiss",
  // Story 9.10 (R11; WCAG 2.5.7): step order has menu actions. The order is the canvas's reading order.
  moveUp: "Move step up",
  moveDown: "Move step down",
  moveHelp: "Swaps its place with the step before or after it on the canvas.",
  moveNothing: "Select a step to move.",
  moveFirst: "This step is already first.",
  moveLast: "This step is already last.",
  moveSummary: (step: string, direction: "up" | "down") => `Move ${step} ${direction}`,
  moveStale: "This workflow changed. Move the step again.",
} as const;

// Story 9.10 (R11): what the canvas's keyboard and wire changes say: the delete toast, a stale change, a connection.
export const CANVAS_EDIT_COPY = {
  deleted: (names: string[]) => (names.length === 1 ? `Deleted ${names[0]}` : `Deleted ${names.length} steps`),
  disconnected: (n: number) => (n === 1 ? "Removed 1 wire" : `Removed ${n} wires`),
  deletedBoth: (steps: number, wires: number) => `Deleted ${countOf(steps, "step", "steps")} and ${countOf(wires, "wire", "wires")}`,
  deleteSummary: (steps: number, wires: number) =>
    steps === 0
      ? `Remove ${countOf(wires, "wire", "wires")}`
      : wires === 0
        ? `Delete ${countOf(steps, "step", "steps")}`
        : `Delete ${countOf(steps, "step", "steps")} and ${countOf(wires, "wire", "wires")}`,
  connectSummary: (from: string, to: string) => `Connect ${from} to ${to}`,
  connected: (from: string, to: string) => `Connected ${from} to ${to}`,
  removedWire: (from: string, to: string) => `Removed the wire from ${from} to ${to}`,
  stale: "This workflow changed. Try again on the latest version.",
  undo: "Undo",
  undoBusy: "Saving a change. Undo is back in a moment.",
} as const;

// Story 13.7: what a screen reader hears when a step's output is pinned or unpinned, and after a jump to an issue.
export const PIN_ANNOUNCEMENTS = {
  pinned: (step: string) => `Pinned the output of ${step}`,
  notPinned: (step: string) => `The output of ${step} wasn't pinned`,
  unpinned: (step: string) => `Unpinned the output of ${step}`,
  jumped: (sentence: string) => `Jumped to the issue: ${sentence}`,
};
