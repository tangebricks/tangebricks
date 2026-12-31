// AD-10: readiness needs and validation issues in plain words. The blueprint's readiness producer and studio-web's own
// validation (computeStudioValidationIssues) name each problem with a code and a path; a person reads the sentence
// here, the fix, and the action that jumps to the field (the screen wires the jump from the need's path, as before).
// An unknown code gets a generic sentence, with the code kept for the collapsed "Details".
//
// test/copy-coverage.node.test.ts reads the codes from the producers and fails when one has no entry here.

import { retiredBrick } from "../retired-brick.ts";

interface ReadinessCopy {
  /** What needs attention, in plain words. */
  sentence: string;
  /** What to do about it. */
  fix?: string;
  /** The label of the button that jumps to the field. */
  action?: string;
}

/** What a need is about, read from its path (`bricks.<id>.secrets.<name>`, `workflows.<id>.nodes.<id>`) or an issue. */
export interface NeedSubject {
  brick?: string;
  secret?: string;
  capability?: string;
  workflow?: string;
  step?: string;
  field?: string;
  table?: string;
  /** A secret Studio generates on an approved preview deploy, rather than one you add. */
  generated?: boolean;
}

type Entry = (s: NeedSubject) => ReadinessCopy;

const brickName = (s: NeedSubject) => (s.brick ? `The ${s.brick} brick` : "A brick");
const stepName = (s: NeedSubject) => (s.step ? `The step "${s.step}"` : "A step");
const workflowName = (s: NeedSubject) => (s.workflow ? `The workflow "${s.workflow}"` : "A workflow");

// A secret issue jumps to whatever uses the secret (a brick or a step), so the fix says what to do there.
const secretNeed: (status: string) => Entry = (status) => (s) => ({
  sentence: `${s.secret ? `The secret ${s.secret}` : "A secret"} ${status}.`,
  fix: s.step ? "Open the step to pick another saved secret or add a new one." : "Open the brick to pick another saved secret or enter a new value.",
  action: s.step ? "Open the step" : "Open the brick",
});

const BUDGET: Entry = (s) => ({
  sentence: `${workflowName(s)} does more work per run than Cloudflare allows.`,
  fix: "Split it into smaller workflows, or remove steps.",
  action: "Open the workflow",
});

const READINESS_COPY: Readonly<Record<string, Entry>> = {
  NO_BRICKS_ENABLED: () => ({ sentence: "No brick is turned on yet.", fix: "Turn on at least one brick, or start from a template.", action: "Open Bricks" }),
  UNKNOWN_BRICK: (s) => {
    const retired = s.brick ? retiredBrick(s.brick) : undefined;
    return {
      sentence: retired ? `${brickName(s)} was retired. ${retired.replacement} replaces it.` : `${brickName(s)} isn't in the catalog any more.`,
      fix: retired ? `Turn it off, then turn on ${retired.replacement} if you need what it did.` : "Turn it off, or replace it with a brick from the catalog.",
      action: "Open the brick",
    };
  },
  unknown_brick: (s) => ({
    sentence: `${stepName(s)} comes from a brick that isn't turned on.`,
    fix: "Turn the brick on, or remove the step.",
    action: "Open the step",
  }),
  // Story 10.3 review: a workflow step whose brick is off (turned off, the step kept). The path names the brick, so the
  // action opens it on Bricks.
  STEP_BRICK_OFF: (s) => ({
    sentence: `${stepName(s)}${s.workflow ? ` in "${s.workflow}"` : ""} comes from ${s.brick ? `the ${s.brick} brick` : "a brick"}, which is off.`,
    fix: "Turn the brick back on, or remove the step.",
    action: "Open the brick",
  }),
  DUPLICATE_CAPABILITY_PROVIDER: (s) => ({
    sentence: `Two bricks do the same job${s.capability ? ` (${s.capability})` : ""}.`,
    fix: "Turn one of them off.",
    action: "Open the brick",
  }),
  BRICK_CONFLICT: (s) => ({ sentence: `${brickName(s)} can't run beside another brick that's on.`, fix: "Turn one of them off.", action: "Open the brick" }),
  MISSING_CAPABILITY_PROVIDER: (s) => ({
    sentence: `${brickName(s)} needs another brick${s.capability ? ` that provides ${s.capability}` : ""}.`,
    fix: "Turn on a brick that provides it.",
    action: "Open the brick",
  }),
  INVALID_BRICK_CONFIG: (s) => ({ sentence: `${brickName(s)} has a setting that isn't valid.`, fix: "Correct the setting.", action: "Open the settings" }),
  MISSING_IDENTITY_BRICK: () => ({
    sentence: "The sign-in brick the project uses isn't turned on.",
    fix: "Turn it on, or switch to the test sign-in.",
    action: "Open Bricks",
  }),
  INVALID_IDENTITY_BRICK: () => ({
    sentence: "The sign-in brick the project uses can't sign people in.",
    fix: "Choose Core auth or another sign-in brick.",
    action: "Open Bricks",
  }),
  MISSING_ENTITY_HANDLER: () => ({
    sentence: "Your data tables have no brick to serve them.",
    fix: "Turn on a brick that serves data tables.",
    action: "Open Bricks",
  }),
  MULTIPLE_ENTITY_HANDLERS: () => ({ sentence: "More than one brick serves your data tables.", fix: "Keep only one of them on.", action: "Open Bricks" }),
  UNBOUND_BRICK_SECRET: (s) =>
    s.generated
      ? {
          sentence: `${brickName(s)} needs ${s.secret ? `the secret ${s.secret}` : "a secret"}, which Studio makes for you.`,
          fix: "Deploy to preview and approve it; Studio generates the value then.",
          action: "Open the brick",
        }
      : {
          sentence: `${brickName(s)} needs ${s.secret ? `the secret ${s.secret}` : "a secret"}.`,
          fix: "Open the brick to add the key in its settings.",
          action: "Open the brick",
        },
  UNBOUND_NODE_SECRET: (s) => ({
    sentence: `${stepName(s)} needs an API key that isn't set.`,
    fix: "Open the step to pick a saved secret or add one.",
    action: "Open the step",
  }),
  UNBOUND_CONNECTION: (s) => ({
    sentence: `${stepName(s)} uses a connection that isn't set up.`,
    fix: "Open the step to pick a saved connection; add one in Connections first if there is none.",
    action: "Open the step",
  }),
  CONNECTION_ADDRESS_CHANGED: (s) => ({
    sentence: `${stepName(s)} calls an app whose address changed after its key was saved.`,
    fix: "Look at the new address in Connections. If you trust it, save the key again there.",
    action: "Open the step",
  }),
  SECRET_MISSING: secretNeed("has no value"),
  SECRET_EXPIRED: secretNeed("has expired"),
  SECRET_REVOKED: secretNeed("was revoked"),
  SECRET_ERROR: secretNeed("can't be read"),
  SECRET_VALID: (s) => ({ sentence: `${s.secret ? `The secret ${s.secret}` : "The secret"} is set.` }),
  SECRET_CONNECTED: (s) => ({ sentence: `${s.secret ? `The secret ${s.secret}` : "The secret"} is connected.` }),
  ASSEMBLE_CHECK_FAILED: () => ({
    sentence: "The app can't be built as it stands.",
    fix: "Read the details, then change the bricks or steps they name.",
    action: "Open Bricks",
  }),

  // Workflows: the graph validator and studio-web's checks
  no_trigger: (s) => ({ sentence: `${workflowName(s)} has no trigger.`, fix: "Add a trigger, or delete the empty workflow.", action: "Open the workflow" }),
  multi_trigger: (s) => ({
    sentence: `${workflowName(s)} has more than one trigger.`,
    fix: "Keep one trigger and remove the others.",
    action: "Open the workflow",
  }),
  cycle: (s) => ({ sentence: `${workflowName(s)} loops back on itself.`, fix: "Remove the wire that closes the loop.", action: "Open the workflow" }),
  orphan_node: (s) => ({ sentence: `${stepName(s)} isn't connected to the trigger.`, fix: "Connect it, or delete it.", action: "Open the step" }),
  WORKFLOW_UNREACHABLE_NODE: (s) => ({ sentence: `${stepName(s)} isn't connected to the trigger.`, fix: "Connect it, or delete it.", action: "Open the step" }),
  invalid_config: (s) => ({ sentence: `${stepName(s)} has a setting that isn't valid.`, fix: "Correct the setting.", action: "Open the step" }),
  INVALID_NODE_CONFIG: (s) => ({
    sentence: `${stepName(s)} has a setting that isn't valid${s.field ? ` (${s.field})` : ""}.`,
    fix: "Correct the setting.",
    action: "Open the step",
  }),
  bad_ref: (s) => ({
    sentence: `${workflowName(s)} has a wire to a step that doesn't exist.`,
    fix: "Remove the wire.",
    action: "Open the workflow",
  }),
  DANGLING_WORKFLOW_EDGE: (s) => ({
    sentence: `${workflowName(s)} has a wire to a step that doesn't exist.`,
    fix: "Remove the wire.",
    action: "Open the workflow",
  }),
  incompatible_wire: (s) => ({
    sentence: `${stepName(s)} gets data of the wrong type.`,
    fix: "Connect a step whose output matches, or remove the wire.",
    action: "Open the step",
  }),
  PORT_TYPE_MISMATCH: (s) => ({
    sentence: `${stepName(s)} gets data of the wrong type.`,
    fix: "Connect a step whose output matches, or remove the wire.",
    action: "Open the step",
  }),
  duplicate_node: (s) => ({ sentence: `${workflowName(s)} has two steps with the same id.`, fix: "Delete one of them.", action: "Open the workflow" }),
  BROKEN_DATA_PILL: (s) => ({
    sentence: `${stepName(s)} uses data from a step that's gone or comes later${s.field ? ` (in ${s.field})` : ""}.`,
    fix: "Pick data from an earlier step.",
    action: "Open the field",
  }),
  BROKEN_DATA_PILL_FIELD: (s) => ({
    sentence: `${stepName(s)} uses a field an earlier step doesn't output${s.field ? ` (in ${s.field})` : ""}.`,
    fix: "Pick another field from the earlier step.",
    action: "Open the field",
  }),
  BROKEN_ENTITY_RELATION: (s) => ({
    sentence: `${s.table ? `The data table ${s.table}` : "A data table"} links to a table that doesn't exist${s.field ? ` (in ${s.field})` : ""}.`,
    fix: "Link it to an existing table, or remove the field.",
    action: "Open the field",
  }),
  BUDGET_STEPS_EXCEEDED: BUDGET,
  BUDGET_SUBREQUESTS_EXCEEDED: BUDGET,
  BUDGET_FANOUT_EXCEEDED: BUDGET,
  D1_BIND_PARAMS_EXCEEDED: (s) => ({
    sentence: `${stepName(s)} writes more values at once than the database allows.`,
    fix: "Write fewer fields or rows per step.",
    action: "Open the step",
  }),
  BUDGET_PAYLOAD_UNBOUNDED_WARNING: (s) => ({
    sentence: `${workflowName(s)} may handle more data than it can hold.`,
    fix: "Add a limit to the step that reads the data.",
    action: "Open the workflow",
  }),
};

/** The generic copy where the screen shows the code under a collapsed "Details" (Overview, the issues list). */
const GENERIC: ReadinessCopy = {
  sentence: "Something in the project needs attention.",
  fix: "Open Details for the code, then fix what it names.",
  action: "Inspect",
};

/** The generic copy where there is no "Details" (the environment chip's menu). */
const GENERIC_PLAIN: ReadinessCopy = {
  sentence: "Something in the project needs attention.",
  fix: "Open it to see what to change.",
  action: "Inspect",
};

export interface ResolvedReadinessCopy extends ReadinessCopy {
  known: boolean;
  /** The raw code, for a collapsed "Details" only. */
  code: string;
}

/** The codes with an entry (the coverage test checks the producers' codes against these). */
export function knownReadinessCodes(): string[] {
  return Object.keys(READINESS_COPY);
}

/** Reads what a need is about from its dotted path. */
export function subjectFromPath(path: string | undefined): NeedSubject {
  const parts = (path ?? "").split(".");
  const subject: NeedSubject = {};
  if (parts[0] === "bricks") {
    subject.brick = parts[1];
    if (parts[2] === "secrets") subject.secret = parts[3];
    if (parts[2] === "requires" || parts[2] === "provides") subject.capability = parts[3];
    // `bricks.<brick>.steps.<workflow>.<step>`: a step that needs the brick (STEP_BRICK_OFF).
    if (parts[2] === "steps") {
      subject.workflow = parts[3];
      subject.step = parts[4];
    }
  } else if (parts[0] === "workflows") {
    subject.workflow = parts[1];
    if (parts[2] === "nodes") subject.step = parts[3];
    if (parts[4] === "data") subject.field = parts[5];
  } else if (parts[0] === "entities") {
    subject.table = parts[1];
  }
  return subject;
}

/** The workflows and steps whose names a sentence uses (a blueprint's `workflows`). */
export interface NamedWorkflows {
  workflows: ReadonlyArray<{ id: string; name?: string; nodes: ReadonlyArray<{ id: string; label?: string }> }>;
}

/** Puts the workflow's name and the step's label in place of their ids; an id stays only when there is no name. */
function withNames(subject: NeedSubject, named: NamedWorkflows | null | undefined): NeedSubject {
  if (!named) return subject;
  const wf = subject.workflow ? named.workflows.find((w) => w.id === subject.workflow) : undefined;
  const stepOwner = wf ?? named.workflows.find((w) => w.nodes.some((node) => node.id === subject.step));
  const node = subject.step ? stepOwner?.nodes.find((n) => n.id === subject.step) : undefined;
  return {
    ...subject,
    workflow: wf?.name?.trim() ? wf.name : subject.workflow,
    step: node?.label?.trim() ? node.label : subject.step,
  };
}

/** What a readiness need is about: its path (with names from `named`), and whether its secret is one Studio generates. */
export function subjectOfNeed(need: { path?: string; message?: string }, named?: NamedWorkflows | null): NeedSubject {
  const subject = subjectFromPath(need.path);
  if (subject.secret && /generates/i.test(need.message ?? "")) subject.generated = true;
  return withNames(subject, named);
}

/** What a validation issue (computeStudioValidationIssues) is about. */
export function subjectOfIssue(
  issue: {
    code: string;
    message?: string;
    category?: string;
    brickId?: string;
    nodeId?: string;
    workflowId?: string;
    entityName?: string;
    fieldKey?: string;
  },
  named?: NamedWorkflows | null,
): NeedSubject {
  const isSecret = issue.category === "secret";
  return withNames(
    {
      brick: issue.brickId,
      step: issue.nodeId,
      workflow: issue.workflowId,
      table: issue.entityName,
      field: isSecret ? undefined : issue.fieldKey,
      secret: isSecret && issue.fieldKey !== "secrets" && issue.fieldKey !== "secretRef" ? issue.fieldKey : undefined,
      generated: isSecret && /generates/i.test(issue.message ?? "") ? true : undefined,
    },
    named,
  );
}

/** The copy for a readiness need or validation issue code, about the given subject. */
export function readinessCopy(code: string, subject: NeedSubject = {}, { withDetails = true }: { withDetails?: boolean } = {}): ResolvedReadinessCopy {
  const entry = READINESS_COPY[code];
  if (entry) return { ...entry(subject), known: true, code };
  return { ...(withDetails ? GENERIC : GENERIC_PLAIN), known: false, code };
}
