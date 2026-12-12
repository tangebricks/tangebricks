import { ArrowCounterClockwiseIcon, FileIcon, RobotIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import type { Ref } from "react";
import type { StarterTemplate } from "../../api.ts";
import { describeError } from "../../copy/errors.ts";
import { TEMPLATE_COPY } from "../../copy/templates.ts";
import { useCan } from "../../data/permissions.ts";
import { useRevert } from "../../data/revisions.ts";
import { takeOwnRevision, templateBlueprint, useApplyTemplate, useTemplates } from "../../data/templates.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Card } from "../../ui/card.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Link } from "../../ui/link.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { toast } from "../../ui/toast.tsx";
import { brickNames, templateExtras } from "./state.ts";

// Story 8.9 (EXPERIENCE.md Overview, empty project; J1): "What are you building?" An empty project offers the starter
// templates the server lists (name, what you get in one line, the bricks it turns on), then two smaller ways on:
// "Connect your coding agent" and "Start empty". Picking a template applies it as one revision through the import
// endpoint; a toast says "Added <name>" with Undo, which goes back to the revision before for as long as the template's
// revision is the latest, and becomes a link to History once something newer lands (never a silent multi-revert).
// Review fixes: the picker shows only for a blank project (index.tsx, data/templates.ts `isBlankProject`), and the apply
// re-reads the project first; "Connect your coding agent" opens the Agents page's Connect an agent sheet (story 11.14);
// focus moves with the page.

type Search = { env?: "production" | "sandbox" };

export interface TemplatePickerProps {
  project: string;
  search: Search;
  /** The page title's ref, so the page can move focus to it. */
  titleRef?: Ref<HTMLHeadingElement>;
  onStartEmpty: () => void;
  /** A template went in (the content Overview follows). */
  onApplied: () => void;
  /** The template's Undo went through (the picker comes back). */
  onUndone: () => void;
}

export function TemplatePicker({ project, search, titleRef, onStartEmpty, onApplied, onUndone }: TemplatePickerProps) {
  const templates = useTemplates();
  const apply = useApplyTemplate(project);
  const gate = useCan("apply_template");
  const catalog = useStudioStore((s) => s.catalog);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  // What was picked last: the card that shows "Adding", and what Try again sends again.
  const [picked, setPicked] = useState<StarterTemplate | null>(null);
  // The revision a template made, until the store shows it: no second template can go in meanwhile.
  const [applied, setApplied] = useState<number | null>(null);
  const navigate = useNavigate();
  // Story 11.14: connecting an agent happens in one place, the Agents page's Connect an agent sheet.
  const connectAgent = () => void navigate({ to: "/p/$project/agents", params: { project }, search: { ...search, connect: "1" } });

  const pick = async (template: StarterTemplate) => {
    setPicked(template);
    try {
      const result = await apply.mutateAsync({ template, seenRevision: useStudioStore.getState().currentRevision });
      setApplied(result.revision);
      onApplied();
      const before = result.parentRevision ?? result.revision - 1;
      toast(TEMPLATE_COPY.added(template.name), {
        description: TEMPLATE_COPY.addedBody,
        action: (dismiss) => (
          <TemplateUndo
            project={project}
            search={search}
            revision={result.revision}
            before={before}
            name={template.name}
            dismiss={dismiss}
            onUndone={onUndone}
          />
        ),
      });
    } catch {
      // The refusal shows above the cards (apply.error), with Try again.
    }
  };

  const failure = apply.error ? describeError(apply.error) : null;
  const opening = applied !== null && currentRevision < applied;
  const busyReason = picked && (apply.isPending || opening) ? TEMPLATE_COPY.adding(picked.name) : null;

  return (
    <div data-testid="view-overview" data-state="picker" className="flex min-w-0 flex-col gap-6">
      <PageHeader titleRef={titleRef} title={TEMPLATE_COPY.title} description={TEMPLATE_COPY.description} />

      {failure && picked ? (
        <div
          role="alert"
          data-testid="overview-template-error"
          data-code={failure.details ?? undefined}
          className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk p-4"
        >
          <p className="type-label text-text-primary">Studio didn't add {picked.name}.</p>
          <ErrorState
            sentence={failure.serverMessage && failure.serverMessage !== failure.text ? `${failure.text} ${failure.serverMessage}` : failure.text}
            {...(failure.details ? { details: failure.details } : {})}
            retrying={apply.isPending}
            onRetry={() => void pick(picked)}
          />
        </div>
      ) : null}

      <section aria-labelledby="overview-templates-title" data-testid="overview-templates" className="flex min-w-0 flex-col gap-3">
        <h2 id="overview-templates-title" className="type-h2 text-text-primary">
          {TEMPLATE_COPY.heading}
        </h2>
        {templates.isError ? (
          <div data-testid="overview-templates-error" className="rounded-md elev-sunk p-4">
            <ErrorState
              sentence={`The templates didn't load. ${describeError(templates.error).text}`}
              {...(describeError(templates.error).details ? { details: describeError(templates.error).details ?? undefined } : {})}
              retrying={templates.isFetching}
              onRetry={() => void templates.refetch()}
            />
          </div>
        ) : templates.isPending ? (
          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
            <Card title="starter templates" loading />
            <Card title="starter templates" loading />
            <Card title="starter templates" loading />
          </div>
        ) : (
          <ul className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
            {templates.data.map((template) => {
              const extras = templateExtras(template);
              const reason = gate.reason ?? busyReason ?? (templateBlueprint(template) ? null : TEMPLATE_COPY.cantAdd);
              return (
                <li key={template.id} data-testid={`overview-template-${template.id}`} className="flex min-w-0">
                  <Card
                    title={template.name}
                    description={template.summary ?? template.description}
                    onOpen={() => void pick(template)}
                    disabledReason={reason}
                    headingLevel={3}
                    wrapTitle
                    className="w-full"
                  >
                    <div className="flex min-w-0 flex-col gap-1">
                      <p className="type-caption text-text-secondary">{TEMPLATE_COPY.includes(extras)}</p>
                      <ul
                        aria-label={TEMPLATE_COPY.bricksLabel(template.name)}
                        data-testid="overview-template-bricks"
                        className="flex min-w-0 flex-wrap gap-x-3 gap-y-1"
                      >
                        {brickNames(template.bricks, catalog).map((name, i) => (
                          <li key={template.bricks[i]} className="type-caption text-text-primary">
                            {name}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-label="Other ways to start" className="flex min-w-0 flex-wrap items-center gap-3">
        <Button icon={RobotIcon} onClick={connectAgent} data-testid="overview-connect-agent">
          Connect your coding agent
        </Button>
        <Button icon={FileIcon} onClick={onStartEmpty} data-testid="overview-start-empty">
          Start empty
        </Button>
      </section>
    </div>
  );
}

interface TemplateUndoProps {
  project: string;
  search: Search;
  /** The revision the template made. */
  revision: number;
  /** The revision before it, which Undo goes back to. */
  before: number;
  name: string;
  dismiss: () => void;
  onUndone: () => void;
}

/**
 * The toast's control. Undo while the template's revision is still the latest; once something newer lands, a link to
 * History, where the person can see what came after it and choose. A refused Undo says why in its own toast.
 */
function TemplateUndo({ project, search, revision, before, name, dismiss, onUndone }: TemplateUndoProps) {
  const latest = useStudioStore((s) => (s.activeProjectId === project ? s.currentRevision : null));
  const revert = useRevert(project);
  // Superseded: a newer revision landed (or another project is open). Before the store has caught up with the
  // template's own revision, it is still the latest.
  const superseded = latest === null || latest > revision;

  if (superseded && revert.isIdle) {
    return (
      <Link to="/p/$project/history" params={{ project }} search={search} data-testid="overview-template-history" className="type-label" onClick={dismiss}>
        Open History
      </Link>
    );
  }

  return (
    <Button
      variant="secondary"
      size="dense"
      icon={ArrowCounterClockwiseIcon}
      loading={revert.isPending}
      data-testid="overview-template-undo"
      onClick={async () => {
        let result;
        try {
          result = await revert.mutateAsync({ targetRevision: before, baseRevision: revision });
        } catch (error) {
          dismiss();
          toast(`Couldn't undo adding ${name}`, { description: describeError(error).text, tone: "error" });
          return;
        }
        // The revert happened: updating the store never fails it (the frame brings it otherwise).
        await takeOwnRevision(project, result);
        dismiss();
        onUndone();
      }}
    >
      Undo
    </Button>
  );
}
