import { PHONE_WORKFLOWS_COPY } from "../../copy/phone.ts";
import { triggerTagText } from "../../copy/workflows.ts";
import { useStudioStore } from "../../store.ts";
import { Link } from "../../ui/link.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";

// Story 12.10 (EXPERIENCE.md Responsive & Platform): `/p/$project/workflows` at phone width. The project's workflows from
// the blueprint in the store, in the blueprint's order, each a link to its read-only step list: its name, its trigger
// and how many steps it has. Building, testing and renaming are desktop work. States: loading, and no workflows yet.

const SKELETON_ROWS = 3;

/** The workflow's trigger kind ("webhook", "schedule"), or undefined (it starts by hand). */
export function triggerKindOf(trigger: unknown): string | undefined {
  if (typeof trigger === "string") return trigger;
  if (trigger && typeof trigger === "object" && typeof (trigger as { kind?: unknown }).kind === "string") return (trigger as { kind: string }).kind;
  return undefined;
}

export function PhoneWorkflowsList({ project }: { project: string }) {
  const state = useStudioStore((s) => (s.projectState?.project === project ? s.projectState : null));
  const workflows = state?.workflows ?? [];

  let body;
  if (!state) {
    body = (
      <Loading label={PHONE_WORKFLOWS_COPY.loading}>
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <Skeleton key={i} shape="row-two-line" className="w-full" />
        ))}
      </Loading>
    );
  } else if (workflows.length === 0) {
    body = (
      <div data-testid="phone-workflows-empty" className="flex min-w-0 flex-col gap-1 rounded-md elev-sunk px-4 py-6">
        <p className="type-label text-text-primary">{PHONE_WORKFLOWS_COPY.emptyTitle}</p>
        <p className="type-body text-text-secondary">{PHONE_WORKFLOWS_COPY.emptyBody}</p>
      </div>
    );
  } else {
    body = (
      <ul aria-label={PHONE_WORKFLOWS_COPY.listLabel} data-testid="phone-workflows-list" className="flex min-w-0 flex-col">
        {workflows.map((workflow) => (
          <li key={workflow.id} className="min-w-0 border-b border-border-1 last:border-b-0">
            <Link
              to="/p/$project/workflows/$workflowId"
              params={{ project, workflowId: workflow.id }}
              data-testid="phone-workflows-row"
              data-workflow-id={workflow.id}
              className="flex min-w-0 flex-col gap-1 py-3 no-underline hover:no-underline"
            >
              <span className="min-w-0 type-label break-words text-text-primary">{workflow.name}</span>
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <Tag status="neutral">{triggerTagText(triggerKindOf(workflow.trigger))}</Tag>
                <span className="type-caption text-text-secondary tabular-nums">{PHONE_WORKFLOWS_COPY.stepCount(workflow.nodes.length)}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div data-testid="phone-workflows" className="flex min-w-0 flex-col gap-4 px-4 py-4">
      <h1 className="type-h2 text-text-primary">{PHONE_WORKFLOWS_COPY.title}</h1>
      {body}
    </div>
  );
}
