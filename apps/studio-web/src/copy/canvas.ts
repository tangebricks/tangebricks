// Story 9.1 (AD-10: copy lives in src/copy): the words the canvas parts in src/ui/canvas show. The step card's run,
// review and issue words, its rename field and hint, and the canvas bar's save state.

export const STEP_CARD_COPY = {
  run: {
    queued: "Queued",
    running: "Running",
    succeeded: "Succeeded",
    failed: "Failed",
    skipped: "Skipped",
  },
  review: {
    added: "Added",
    changed: "Changed",
    removed: "Removed",
  },
  // Story 9.7: what a test run did with the step.
  mark: { not_sent: "Not sent", sent_for_real: "Sent for real", not_run: "Not run" },
  issue: "Needs a fix",
  pinned: "Pinned",
  nameField: "Step name",
  renameHint: (name: string) => `${name}. Double-click or press F2 to rename.`,
  duration: (ms: number) => `${Math.round(ms)} ms`,
  // Story 9.6: the '+' under an output, named by its step and, for a branch, the branch.
  addStep: (name: string, output?: string) => (output ? `Add a step after ${name}: ${output}` : `Add a step after ${name}`),
} as const;

export const CANVAS_BAR_COPY = {
  saveState: {
    saved: "Saved",
    saving: "Saving",
    offline: "Offline",
  },
} as const;

// Story 9.10 (R11; EXPERIENCE.md Workflows "Zoom cluster and minimap float bottom-left"): the canvas dock.
export const CANVAS_DOCK_COPY = {
  label: "View",
  zoomOut: "Zoom out",
  zoomIn: "Zoom in",
  fit: "Fit the view",
  fitKey: "F",
  zoomLevel: (percent: number) => `${percent}%`,
  zoomLevelLabel: (percent: number) => `Zoom ${percent}%`,
  zoomInMax: "This is the closest zoom.",
  zoomOutMin: "This is the farthest zoom.",
  minimap: "Map of the workflow",
} as const;

// Story 9.10 (R11; WCAG 2.5.7): 'Connect to…', the keyboard's way to wire steps, and a wire's Remove.
export const CONNECT_COPY = {
  title: (step: string) => `Connect ${step} to…`,
  body: "Pick the step this output feeds. The arrow keys move through the steps; Enter connects.",
  outputs: "Output",
  targets: "Steps",
  noTargets: "No other step can take this wire yet. Add a step first.",
  target: (step: string, port?: string) => (port ? `${step}: ${port}` : step),
  wires: "Wires from this output",
  noWires: "Nothing is connected to this output yet.",
  removeWire: (to: string) => `Remove the wire to ${to}`,
  remove: "Remove",
  close: "Close",
  // Why a step can't take this output's wire, in the steps' names (never ids or port ids).
  cantSelf: "A step can't feed itself.",
  cantTrigger: (to: string) => `${to} starts the workflow, so it takes no wires.`,
  cantPort: (to: string) => `${to} has no input for this output.`,
  cantType: (to: string, gives: string, takes: string) => `${to} takes ${takes} data, and this output gives ${gives}.`,
  cantDuplicate: (from: string, to: string) => `${from} is already connected to ${to}.`,
  cantCycle: (from: string, to: string) => `${to} already leads back to ${from}, so this wire would make a loop.`,
  cantOther: (to: string) => `${to} can't take this wire.`,
  // What happened, said inside the dialog (role=status or role=alert).
  removed: (to: string) => `Removed the wire to ${to}. Ctrl+Z puts it back.`,
  stale: "This workflow changed elsewhere. The list is up to date now; try again.",
  failed: (problem: string) => `That didn't save. ${problem}`,
} as const;

export const WIRE_COPY = {
  remove: (from: string, to: string) => `Remove the wire from ${from} to ${to}`,
  // Story 13.3: the port check's message while a wire is dragged is dismissed with this.
  dismiss: "Dismiss",
} as const;
