// Story 11.18 (AD-10): the org's project list, where Studio goes after a project is deleted.

import { countOf } from "./count.ts";

export const PROJECTS_COPY = {
  title: "Projects",
  description: (org: string) => `The projects in ${org}. Open one to work on it.`,
  listLabel: "Projects",
  emptyTitle: "No projects here yet",
  emptyBody: "Start one with New project in the project switcher at the top.",
  open: (name: string) => `Open ${name}`,
};

// Story 13.2 (EXPERIENCE.md Voice and Tone): the first screen with no project, and New project's name step.
export const NO_PROJECT_COPY = {
  switcher: "No project yet",
  title: "Name your first project",
  body: "A project holds one backend: its bricks, data tables and workflows. Name it to start building.",
  action: "Name your project",
  deployReason: "Name a project first to deploy it.",
};

export const NEW_PROJECT_COPY = {
  title: "Name your project",
  description: "Use a name you'll recognise. You can change it later in Settings.",
  nameLabel: "Project name",
  namePlaceholder: "Invoice tool",
  slugLabel: "Address",
  slugEmpty: "Type a name to see the project's address.",
  slugHelper: "Made from the name. The address can't be changed later.",
  create: "Create project",
  cancel: "Cancel",
  creatingReason: "Creating the project",
  failed: "The project wasn't created.",
  nameNotSaved: (slug: string) => `The project was created as ${slug}, but its name wasn't saved.`,
  nameNotSavedFix: "Rename it in Settings.",
  problems: {
    empty: "Type a name for the project.",
    tooLong: (max: number) => `Use ${countOf(max, "character", "characters")} or fewer.`,
    hidden: "Remove line breaks and hidden characters from the name.",
    noLetter: "Start the name with a letter.",
    reserved: (slug: string) => `The address ${slug} is reserved. Choose another name.`,
    taken: (slug: string) => `A project at ${slug} already exists. Choose another name.`,
  },
};
