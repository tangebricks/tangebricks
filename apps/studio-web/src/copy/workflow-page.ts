// Story 13.3 (audit P0-6; EXPERIENCE.md Voice and Tone): the Workflows page's own words: its header, the canvas tools
// (find, the outline toggle, clearing a test run's marks) and the outline, which lists the steps by name.

import { TRIGGERS_WHEN_DEPLOYED } from "@tangebricks/blueprint";

export const WORKFLOW_PAGE_COPY = {
  title: "Workflows",
  description: "Each workflow runs its steps in order, beginning with its trigger.",
  /** Story 14.52: the same line once the project is deployed somewhere. */
  descriptionDeployed: `Each workflow runs its steps in order, beginning with its trigger. ${TRIGGERS_WHEN_DEPLOYED}`,
} as const;

export const CANVAS_TOOLS_COPY = {
  label: "Canvas tools",
  find: "Find a step",
  findPlaceholder: "Find a step (Ctrl+F)",
  outline: "Outline",
  clearRun: "Clear run results",
} as const;

export const STEP_OUTLINE_COPY = {
  heading: (workflow: string) => `Steps in ${workflow}`,
  listLabel: (workflow: string) => `Steps of ${workflow}`,
  hint: "Enter opens a step. C connects it to another step.",
  first: "Runs first",
  after: (names: string[]) => `Runs after ${names.join(", ")}`,
  last: "Last step",
  leadsTo: (names: string[]) => `Leads to ${names.join(", ")}`,
  empty: { title: "This workflow has no steps yet.", body: "Choose a trigger on the canvas to add the first step." },
  hide: "Hide the outline",
} as const;
