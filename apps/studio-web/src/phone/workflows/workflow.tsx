import { ArrowLeftIcon } from "@phosphor-icons/react";
import { useParams } from "@tanstack/react-router";
import { useMemo } from "react";
import { PHONE_WORKFLOWS_COPY } from "../../copy/phone.ts";
import { triggerTagText } from "../../copy/workflows.ts";
import { useLastRunSteps } from "../../data/runs.ts";
import type { LastRunSteps } from "../../data/runs.ts";
import { runAge } from "../../pages/_shared/run-words.ts";
import { useStudioStore } from "../../store.ts";
import { getPaletteCatalogItems, isTriggerNodeType } from "../../types.ts";
import type { PaletteNodeItem, WorkflowNode } from "../../types.ts";
import { Callout } from "../../ui/callout.tsx";
import { Link } from "../../ui/link.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import { triggerKindOf } from "./list.tsx";
import { stepTree } from "./step-tree.ts";
import type { StepItem } from "./step-tree.ts";

// Story 12.10 (EXPERIENCE.md Responsive & Platform): `/p/$project/workflows/$workflowId` at phone width, read-only. The
// workflow's trigger and its steps as an ordered list (step-tree.ts), worked out from the blueprint in the store, never
// from the canvas: no React Flow code loads on the phone (the desktop Workflows page is its own chunk). Each step shows
// its name, the brick (or app) it belongs to, and its status in the workflow's last run where known; branches are
// indented under their label (If yes, If no, a Switch's case). No test, run, edit or rename: that is desktop work, and
// the page says so. States: loading, a workflow that no longer exists, and a workflow with no steps.

type StepStatus = NonNullable<LastRunSteps["steps"]>[string];

const STEP_TONE: Record<StepStatus, Status> = { succeeded: "ok", failed: "danger", running: "info", queued: "neutral", skipped: "neutral" };
const RUN_TONE: Record<string, Status> = { succeeded: "ok", failed: "danger", running: "info", queued: "neutral" };

function BackLink({ project }: { project: string }) {
  return (
    <Link
      to="/p/$project/workflows"
      params={{ project }}
      data-testid="phone-workflow-back"
      className="inline-flex min-h-control-height w-fit items-center gap-2 type-label"
    >
      <ArrowLeftIcon size={16} aria-hidden="true" />
      {PHONE_WORKFLOWS_COPY.back}
    </Link>
  );
}

interface StepWords {
  name: (node: WorkflowNode) => string;
  owner: (node: WorkflowNode) => string;
  status: (node: WorkflowNode) => StepStatus | null;
}

function StepRow({ item, words }: { item: StepItem; words: StepWords }) {
  if (item.kind === "joins") {
    return (
      <li data-testid="phone-workflow-joins" className="min-w-0 py-2 type-caption break-words text-text-secondary">
        {PHONE_WORKFLOWS_COPY.joins(words.name(item.node))}
      </li>
    );
  }
  const status = words.status(item.node);
  return (
    <li data-testid="phone-workflow-step" data-step-id={item.node.id} className="flex min-w-0 flex-col gap-2 py-2">
      <span className="flex min-w-0 items-start justify-between gap-3">
        <span className="flex min-w-0 flex-col">
          <span data-testid="phone-workflow-step-name" className="min-w-0 type-label break-words text-text-primary">
            {words.name(item.node)}
          </span>
          <span data-testid="phone-workflow-step-owner" className="min-w-0 type-caption break-words text-text-secondary">
            {words.owner(item.node)}
          </span>
        </span>
        {status ? (
          <span data-testid="phone-workflow-step-status" data-status={status} className="shrink-0">
            <Tag status={STEP_TONE[status]}>{PHONE_WORKFLOWS_COPY.stepStatus[status] ?? status}</Tag>
          </span>
        ) : null}
      </span>
      {item.branches.map((branch) => (
        <div
          key={branch.handle}
          role="group"
          aria-label={branch.label}
          data-testid="phone-workflow-branch"
          data-handle={branch.handle}
          className="ml-2 flex min-w-0 flex-col border-l-2 border-border-2 pl-3"
        >
          <p data-testid="phone-workflow-branch-label" className="type-caption text-text-secondary">
            {branch.label}
          </p>
          <StepList items={branch.steps} words={words} />
        </div>
      ))}
    </li>
  );
}

function StepList({ items, words, label }: { items: StepItem[]; words: StepWords; label?: string }) {
  return (
    <ol aria-label={label} className="flex min-w-0 flex-col">
      {items.map((item, i) => (
        <StepRow key={`${item.kind}-${item.node.id}-${i}`} item={item} words={words} />
      ))}
    </ol>
  );
}

function LastRunLine({ last, env }: { last: LastRunSteps; env: "preview" | "production" }) {
  const envWord = env === "production" ? "Production" : "Preview";
  if (last.loading) return null;
  if (last.failed) return <p className="type-caption text-text-secondary">{PHONE_WORKFLOWS_COPY.runsFailed}</p>;
  if (!last.run) return <p className="type-caption text-text-secondary">{PHONE_WORKFLOWS_COPY.noRuns(envWord)}</p>;
  const status = last.run.status;
  return (
    <p data-testid="phone-workflow-last-run" className="flex min-w-0 flex-wrap items-center gap-2 type-caption text-text-secondary">
      <Tag status={RUN_TONE[status] ?? "neutral"}>{PHONE_WORKFLOWS_COPY.runStatus[status] ?? status}</Tag>
      <span>
        {PHONE_WORKFLOWS_COPY.lastRun(envWord, (PHONE_WORKFLOWS_COPY.runStatus[status] ?? status).toLowerCase(), runAge(last.run.startedAt, Date.now()))}
      </span>
    </p>
  );
}

export function PhoneWorkflow({ project }: { project: string }) {
  const { workflowId = "" } = useParams({ strict: false }) as { workflowId?: string };
  const state = useStudioStore((s) => (s.projectState?.project === project ? s.projectState : null));
  const catalog = useStudioStore((s) => s.catalog);
  const env = useStudioStore((s) => (s.view.environment === "production" ? "production" : "preview"));
  const workflow = state?.workflows.find((w) => w.id === workflowId) ?? null;
  const last = useLastRunSteps(project, workflow ? workflowId : "", env);

  const palette = useMemo(() => {
    const items = getPaletteCatalogItems(
      catalog,
      (state?.bricks ?? []).map((b) => b.id),
      state?.integrations,
    );
    return new Map<string, PaletteNodeItem>(items.map((item) => [item.type, item]));
  }, [catalog, state?.bricks, state?.integrations]);

  const tree = useMemo(() => {
    if (!workflow) return null;
    const isTrigger = (type: string) => isTriggerNodeType(type, catalog, state?.integrations);
    const portLabel = (type: string, handle: string) => palette.get(type)?.outputs.find((port) => port.id === handle)?.label;
    return stepTree(workflow, isTrigger, portLabel);
  }, [workflow, catalog, state?.integrations, palette]);

  const isTriggerStep = (type: string) => isTriggerNodeType(type, catalog, state?.integrations);
  const ownerOf = (node: WorkflowNode): string => {
    const item = palette.get(node.type);
    if (item && item.sourceKind !== "core") return item.brickDisplayName ?? item.brickId ?? item.app ?? node.type;
    if (item) return PHONE_WORKFLOWS_COPY.builtIn;
    const prefix = node.type.split(".")[0] ?? node.type;
    return catalog[prefix]?.ui?.displayName ?? prefix;
  };
  const words: StepWords = {
    name: (node) => node.label?.trim() || palette.get(node.type)?.label || node.type,
    owner: (node) => (isTriggerStep(node.type) ? `${PHONE_WORKFLOWS_COPY.trigger} · ${ownerOf(node)}` : ownerOf(node)),
    status: (node) => last.steps?.[node.id] ?? null,
  };

  let body;
  if (!state) {
    body = (
      <Loading label={PHONE_WORKFLOWS_COPY.loading}>
        <Skeleton shape="title" className="w-3/4" />
        <Skeleton shape="row-two-line" className="w-full" />
        <Skeleton shape="row-two-line" className="w-full" />
      </Loading>
    );
  } else if (!workflow || !tree) {
    body = (
      <div data-testid="phone-workflow-missing">
        <Callout variant="info" title={PHONE_WORKFLOWS_COPY.missingTitle}>
          {PHONE_WORKFLOWS_COPY.missingBody}
        </Callout>
      </div>
    );
  } else {
    body = (
      <article aria-labelledby="phone-workflow-title" data-testid="phone-workflow-steps" className="flex min-w-0 flex-col gap-4">
        <header className="flex min-w-0 flex-col gap-2">
          <h1 id="phone-workflow-title" data-testid="phone-workflow-title" className="type-h2 break-words text-text-primary">
            {workflow.name}
          </h1>
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <Tag status="neutral">{triggerTagText(triggerKindOf(workflow.trigger))}</Tag>
          </span>
          <LastRunLine last={last} env={env} />
        </header>
        {workflow.nodes.length === 0 ? (
          <p className="rounded-md elev-sunk px-4 py-6 type-body text-text-secondary">{PHONE_WORKFLOWS_COPY.noSteps}</p>
        ) : (
          <StepList items={tree.steps} words={words} label={PHONE_WORKFLOWS_COPY.stepsLabel(workflow.name)} />
        )}
        {tree.unconnected.length > 0 ? (
          <section aria-labelledby="phone-workflow-unconnected" className="flex min-w-0 flex-col gap-1">
            <h2 id="phone-workflow-unconnected" className="type-label text-text-primary">
              {PHONE_WORKFLOWS_COPY.unconnected}
            </h2>
            <StepList items={tree.unconnected} words={words} />
          </section>
        ) : null}
        <p data-testid="phone-workflow-read-only" className="type-caption text-text-secondary">
          {PHONE_WORKFLOWS_COPY.readOnly}
        </p>
      </article>
    );
  }

  return (
    <div data-testid="phone-workflow" data-workflow-id={workflowId} className="flex min-w-0 flex-col gap-4 px-4 py-3">
      <BackLink project={project} />
      {body}
    </div>
  );
}
