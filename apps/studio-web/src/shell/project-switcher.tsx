import { CaretUpDownIcon, PlusIcon } from "@phosphor-icons/react";
import { Button } from "../ui/button.tsx";
import { Menu } from "../ui/menu.tsx";
import type { ComponentProps } from "react";

type MenuEntry = ComponentProps<typeof Menu>["items"][number];

// Story 7.7: the top bar's project switcher. A menu of the org's projects with the current one checked, and "New
// project" (the 2026-12-04 roundtable moved it here from the top bar). Picking a project navigates to it through the
// store's 7.8 bridge; "New project" runs today's new-project flow. Props only. Story 11.17: a project is shown by its
// display name when it has one (`names`, slug to name; React renders it as plain text), and is still picked by its slug.

export interface ProjectSwitcherProps {
  /** The org's projects, by slug. */
  projects: string[];
  current: string;
  /** Story 11.17: display names by slug; a project without one is shown by its slug. */
  names?: Readonly<Record<string, string>>;
  onSelect: (project: string) => void;
  onNewProject: () => void;
  /** Why "New project" is unavailable (a viewer, or a project being created), if it is. */
  newProjectDisabledReason?: string;
  /** Story 13.2: what the switcher says when the org has no project yet ("No project yet"); the menu then lists none. */
  emptyLabel?: string;
}

export function ProjectSwitcher({ projects, current, names, onSelect, onNewProject, newProjectDisabledReason, emptyLabel }: ProjectSwitcherProps) {
  const empty = emptyLabel !== undefined;
  const list = projects.length > 0 ? projects : [current];
  const label = (project: string) => names?.[project] || project;
  const projectEntries: MenuEntry[] = [
    {
      radioGroup: "Projects",
      value: current,
      onValueChange: (project: string) => {
        if (project !== current) onSelect(project);
      },
      options: list.map((project) => ({ value: project, label: label(project), testId: `project-switcher-item-${project}` })),
    },
    { separator: true, key: "new-project" },
  ];
  const newProject: MenuEntry = {
    label: "New project",
    icon: PlusIcon,
    onSelect: onNewProject,
    disabledReason: newProjectDisabledReason,
    testId: "new-project-button",
  };
  return (
    <Menu
      trigger={
        <Button variant="ghost" icon={CaretUpDownIcon} data-testid="project-switcher" data-project={current} className="min-w-0 shrink">
          <span className="sr-only">Project: </span>
          <span data-testid="project-switcher-name" className="min-w-0 truncate">
            {empty ? emptyLabel : label(current)}
          </span>
        </Button>
      }
      items={[...(empty ? [] : projectEntries), newProject]}
    />
  );
}
