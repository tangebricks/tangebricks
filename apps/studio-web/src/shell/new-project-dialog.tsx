import { PlusIcon } from "@phosphor-icons/react";
import { useId, useRef, useState } from "react";
import { NEW_PROJECT_COPY } from "../copy/projects.ts";
import { describeError } from "../copy/errors.ts";
import { useCreateProject } from "../data/create-project.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { Field } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { nameProblem, slugFromName } from "./project-name.ts";

// Story 13.2 (audit P0-3; EXPERIENCE.md Sheet vs dialog: a short step is a dialog): New project asks for a name first.
// The slug made from it shows as the project's address while typing; a name that can't be used says why under the field
// (after typing, or on Create); a failed create shows the shared error copy (never the server's raw message), with the
// code under Details. Esc and Cancel close it; it is opened from the project switcher and the no-project screen.

export interface NewProjectDialogProps {
  open: boolean;
  onClose: () => void;
  orgId: string | null;
  /** The org's project slugs, which a new one can't reuse. */
  taken: readonly string[];
  /** A name to start from (`?newProject=<slug>`). */
  initialName?: string;
  /** Why the person can't create projects (a viewer), if they can't. */
  disabledReason?: string;
  onCreated: (project: string, nameSaved: boolean) => void;
}

export function NewProjectDialog({ open, onClose, orgId, taken, initialName = "", disabledReason, onCreated }: NewProjectDialogProps) {
  const copy = NEW_PROJECT_COPY;
  const formId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(initialName);
  const [tried, setTried] = useState(false);
  const { create, pending, error, reset } = useCreateProject();

  const slug = slugFromName(name);
  const problem = nameProblem(name, taken);
  const blocked = disabledReason ?? (orgId ? null : copy.creatingReason);
  const failure = error ? describeError(error) : null;

  const submit = async () => {
    setTried(true);
    if (pending || blocked || problem || !orgId) return;
    const created = await create(orgId, slug, name);
    if (created) onCreated(created.project, created.nameSaved);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
      title={copy.title}
      description={copy.description}
      initialFocus={inputRef}
      footer={
        <>
          <Button onClick={onClose} disabled={pending} disabledReason={copy.creatingReason} data-testid="new-project-cancel">
            {copy.cancel}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            icon={PlusIcon}
            loading={pending}
            disabled={Boolean(blocked)}
            disabledReason={blocked ?? ""}
            data-testid="new-project-create"
          >
            {copy.create}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        data-testid="new-project-dialog"
        className="flex min-w-0 flex-col gap-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={copy.nameLabel} error={problem ?? undefined} showError={problem !== null && (tried || name !== "")}>
          <Input
            ref={inputRef}
            value={name}
            maxLength={128}
            autoComplete="off"
            placeholder={copy.namePlaceholder}
            onChange={(e) => {
              setName(e.target.value);
              if (error) reset();
            }}
            data-testid="new-project-name-input"
          />
        </Field>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="type-label text-text-secondary">{copy.slugLabel}</span>
          <p data-testid="new-project-slug" data-slug={slug} className="min-w-0 break-all type-mono text-text-primary">
            {slug ? `/p/${slug}` : <span className="type-body text-text-muted">{copy.slugEmpty}</span>}
          </p>
          <p className="type-caption text-text-muted">{copy.slugHelper}</p>
        </div>
        {failure ? (
          <Callout variant="danger" title={copy.failed} {...(failure.details ? { details: failure.details } : {})} className="w-full">
            <span data-testid="new-project-error">{failure.text}</span>
          </Callout>
        ) : null}
      </form>
    </Dialog>
  );
}
