import { PROJECTS_COPY } from "../../copy/projects.ts";
import { getActiveOrg, useStudioStore } from "../../store.ts";
import { projectLabel } from "../../types.ts";
import { Callout } from "../../ui/callout.tsx";
import { Link } from "../../ui/link.tsx";
import { PageHeader } from "../../ui/page-header.tsx";

// Story 11.18 (AD-2): the org's project list at /o/$org/projects. Each project by its name (plain text) and slug, as a
// link to its Overview. Deleting a project in Settings lands here; the project switcher's New project starts one.

export function ProjectsPage() {
  const orgId = useStudioStore((s) => s.activeOrgId);
  const orgName = useStudioStore((s) => getActiveOrg(s)?.name ?? "");
  const all = useStudioStore((s) => s.projects);
  const projects = all.filter((p) => p.orgId === orgId);
  return (
    <div data-testid="view-projects" className="flex min-h-0 min-w-0 flex-col gap-6 overflow-y-auto pr-2">
      <PageHeader title={PROJECTS_COPY.title} description={PROJECTS_COPY.description(orgName || PROJECTS_COPY.title)} />
      {projects.length === 0 ? (
        <div data-testid="projects-empty">
          <Callout variant="info" title={PROJECTS_COPY.emptyTitle}>
            {PROJECTS_COPY.emptyBody}
          </Callout>
        </div>
      ) : (
        <ul aria-label={PROJECTS_COPY.listLabel} data-testid="projects-list" className="flex min-w-0 flex-col gap-2">
          {projects.map((p) => (
            <li key={p.project} data-testid={`projects-item-${p.project}`} className="flex min-w-0 flex-col gap-1 rounded-md elev-1 px-4 py-3">
              <Link to="/p/$project/overview" params={{ project: p.project }} className="min-w-0 truncate type-label">
                {projectLabel(p)}
              </Link>
              <span className="min-w-0 truncate type-mono text-text-secondary">{p.project}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
