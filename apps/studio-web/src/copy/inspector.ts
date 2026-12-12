// Story 9.3 (AD-10: copy lives in src/copy; EXPERIENCE.md Workflows, Inspector; component-specs 3, 11): the words the
// canvas inspector shows. Step settings get plain labels: the known ones by step type, any other key humanised
// ("intervalMinutes" reads "Interval minutes"). Choice values get words where the raw value is code ("lt" reads "is
// less than"). Also the sections, the read-only reasons, the save and conflict text, and the workflow's details.

interface SettingCopy {
  label: string;
  helper?: string;
}

const DATA_HELPER = "Type a value, or insert data from earlier steps.";

/** Plain labels for the settings of the steps people use most, by step type and setting key. */
const SETTING_LABELS: Record<string, Record<string, SettingCopy>> = {
  "core.if": {
    field: { label: "Check this value", helper: "Usually data from an earlier step." },
    operator: { label: "Condition" },
    value: { label: "Value", helper: "A number or text, or data from earlier steps." },
  },
  "core.switch": {
    field: { label: "Check this value", helper: "Each case is a value this can have." },
    defaultBranch: { label: "When no case matches" },
  },
  "core.webhook": { method: { label: "Accepts" } },
  "core.schedule": { intervalMinutes: { label: "Run every (minutes)" } },
  "core.loop": { maxIterations: { label: "At most this many items" } },
  "core.merge": { mode: { label: "How to combine" } },
  "core.delay": { delayMs: { label: "Wait (milliseconds)" } },
  "core.field_map": { includeUnmapped: { label: "Keep fields that aren't mapped" } },
  "core.math": { operation: { label: "Operation" } },
  "core.date_time": { addSeconds: { label: "Add seconds" } },
  "core.format_template": {
    to: { label: "Send to" },
    subject: { label: "Subject" },
    template: { label: "Template", helper: DATA_HELPER },
  },
  "core.http_request": {
    url: { label: "URL" },
    method: { label: "Method" },
    body: { label: "Body", helper: DATA_HELPER },
    timeoutMs: { label: "Time out after (milliseconds)" },
  },
  "core.batch": { chunkSize: { label: "Items per batch" }, maxItems: { label: "At most this many items" } },
  "omnichannel-outbound.send_message": {
    to: { label: "Send to", helper: "An email address or a phone number, or data from earlier steps." },
    subject: { label: "Subject" },
    body: { label: "Message", helper: DATA_HELPER },
  },
};

/** Words for choice values that are code, by setting key. */
const CHOICE_WORDS: Record<string, Record<string, string>> = {
  operator: { eq: "is equal to", neq: "is not equal to", gt: "is greater than", lt: "is less than", exists: "has a value" },
  operation: { add: "Add", sub: "Subtract", mul: "Multiply", div: "Divide", round: "Round" },
  mode: { combine: "Combine both", "prefer-a": "Prefer the first", "prefer-b": "Prefer the second" },
  method: { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE" },
  chunkSize: { auto: "Automatic" },
};

/** A setting key as a sentence-case label: "intervalMinutes" and "interval_minutes" read "Interval minutes". */
export function humanizeSettingKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_.]+/g, " ")
    .trim()
    .toLowerCase();
  if (!words) return key;
  return words[0]!.toUpperCase() + words.slice(1);
}

/** The label (and helper, when there is one) a step's setting shows. */
export function settingCopy(stepType: string, key: string): SettingCopy {
  return SETTING_LABELS[stepType]?.[key] ?? { label: humanizeSettingKey(key) };
}

/** The word a choice value shows. */
export function choiceWord(key: string, value: string): string {
  return CHOICE_WORDS[key]?.[value] ?? value;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export const INSPECTOR_COPY = {
  stepType: (kind: string) => `Step · ${kind}`,
  workflowType: "Workflow",
  tabs: { settings: "Settings", test: "Test" },
  sections: {
    step: "Step",
    settings: "Settings",
    secret: "Secret",
    outputs: "Outputs",
    issues: "Needs a fix",
    compare: "Changed in this comparison",
    about: "About this step",
  },
  name: "Name",
  table: "Table",
  tableHelper: "Use a table's columns as this step's fields.",
  tableNone: "No table",
  secret: (name: string) => `Secret for ${name}`,
  secretHelper: "Saved secrets are sealed; Studio never shows their value.",
  secretBound: "Uses ",
  /** The vault label of a secret typed into a step. */
  secretLabel: (name: string) => `${name} secret`,
  addSetting: "Add a setting",
  addSettingHelper: "Such as body or to.",
  addSettingAction: "Add",
  noSettings: "This step has no settings.",
  outputsHelper: "What later steps can connect to.",
  readsHelper: "The fields it reads.",
  /** A field with its type, as the outputs list shows it: "amount: number". */
  typedField: (name: string, type: string) => `${name}: ${type}`,
  columns: "Columns",
  noIssues: "Nothing to fix.",
  id: "ID",
  type: "Type",
  connectedFrom: "Runs after",
  connectsTo: "Runs before",
  none: "None",
  asJson: "Settings as JSON",
  deleteStep: "Delete step",
  removeSummary: (name: string) => `Remove step ${name}`,
  discard: "Discard",
  saving: "Saving",
  readOnly: {
    replay: "You're looking at a past run. Close it to change this step.",
    compare: "You're comparing revisions. Close the comparison to change this step.",
  },
  saveBlocked: (errors: number) => `Fix the ${errors} ${plural(errors, "error", "errors")} above to save`,
  saveWhileConflict: "Choose Keep mine or Use latest first",
  saved: (name: string) => `Saved ${name}`,
  saveSummary: (name: string) => `Update step ${name}`,
  errors: {
    required: "Enter a value.",
    name: "Give the step a name.",
    wholeNumber: (min: number, max: number) => `Enter a whole number from ${min} to ${max}.`,
    number: "Enter a number.",
    atLeast: (min: number) => `Enter ${min} or more.`,
    atMost: (max: number) => `Enter ${max} or less.`,
    choice: "Choose one of the options.",
    tooShort: (n: number) => `Use at least ${n} ${plural(n, "character", "characters")}.`,
    tooLong: (n: number) => `Use at most ${n} ${plural(n, "character", "characters")}.`,
    settingName: "Use letters, numbers and underscores, and a name the step doesn't have yet.",
  },
  leave: {
    title: "Discard changes?",
    consequence: (fields: number, name: string) => `${fields} unsaved ${plural(fields, "field", "fields")} on ${name} will be lost.`,
    confirm: "Discard changes",
    cancel: "Keep editing",
  },
  conflict: {
    title: (author: string) => `${author} changed this step while you were editing it.`,
    you: "You, in another tab,",
    someone: "Someone else",
    body: "Keep your version, or use the latest one and drop your edits.",
    setting: "Setting",
    mine: "Yours",
    latest: "Latest",
    keepMine: "Keep mine",
    useLatest: "Use latest",
    nameRow: "Name",
    empty: "Not set",
  },
  workflow: {
    trigger: "Trigger",
    stepsLabel: "Steps",
    connectionsLabel: "Connections",
    steps: (n: number) => `${n} ${plural(n, "step", "steps")}`,
    connections: (n: number) => `${n} ${plural(n, "connection", "connections")}`,
    noSteps: "No steps yet.",
  },
} as const;
