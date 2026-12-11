import { CopyIcon, FloppyDiskIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { FormEvent } from "react";
import { SETTINGS_COPY } from "../../copy/settings.ts";
import { useCan } from "../../data/permissions.ts";
import { useRenameProject } from "../../data/projects.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { toast } from "../../ui/toast.tsx";
import { failureToast } from "../../shell/error-toast.ts";

// Story 11.17 (EXPERIENCE.md Settings; AD-10, AD-13): Settings' Project section. The project's display name is
// editable (behind `can('edit_blueprint')`: owner, admin or builder, as the server checks; agents are refused by the
// server), and React renders it as plain text wherever it is shown. The slug is shown read-only, with Copy and why it
// can't change: it is the project's address in every link, in agents' settings and in deploys.

/** The longest name, in characters, as studio-api allows (PROJECT_DISPLAY_NAME_MAX). */
export const PROJECT_NAME_MAX = 64;
// C0 and C1 control characters, and the bidirectional overrides and isolates (as studio-api refuses them).
// oxlint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** The name as the server stores it: NFC-normalised and trimmed. */
export function normalizeProjectName(raw: string): string {
  return raw.normalize("NFC").trim();
}

/** Why a typed name can't be saved, in words; null when it can. The server checks the same again. */
export function projectNameProblem(raw: string): string | null {
  const name = normalizeProjectName(raw);
  if ([...name].length > PROJECT_NAME_MAX) return SETTINGS_COPY.project.tooLong(PROJECT_NAME_MAX);
  if (FORBIDDEN.test(name)) return SETTINGS_COPY.project.badCharacters;
  return null;
}

export function ProjectSection() {
  const project = useStudioStore((s) => s.activeProjectId ?? "");
  const summary = useStudioStore((s) => s.projects.find((p) => p.project === s.activeProjectId) ?? null);
  const gate = useCan("edit_blueprint");
  const rename = useRenameProject(project);
  const saved = summary?.displayName ?? "";
  // Null until the name is edited, so the field follows the saved name (after a save, too).
  const [draft, setDraft] = useState<string | null>(null);
  const [showError, setShowError] = useState(false);
  const value = draft ?? saved;
  const problem = projectNameProblem(value);
  const unchanged = normalizeProjectName(value) === saved;

  const fieldReason = gate.reason ?? (summary ? undefined : SETTINGS_COPY.project.loading);
  const saveReason = fieldReason ?? (rename.isPending ? SETTINGS_COPY.project.saving : unchanged ? SETTINGS_COPY.project.unchanged : undefined);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (saveReason !== undefined || !gate.allowed) return;
    if (problem) {
      setShowError(true);
      return;
    }
    const name = normalizeProjectName(value);
    const send = (): void =>
      rename.mutate(name, {
        onSuccess: (result) => {
          setDraft(null);
          setShowError(false);
          toast(result.displayName ? SETTINGS_COPY.project.saved(result.displayName) : SETTINGS_COPY.project.cleared);
        },
        onError: (error) => void failureToast(error, { retry: send }),
      });
    send();
  };

  const copySlug = async () => {
    try {
      await navigator.clipboard.writeText(project);
      toast(SETTINGS_COPY.project.copied);
    } catch {
      toast(SETTINGS_COPY.project.copyFailed, { tone: "error", retry: () => void copySlug() });
    }
  };

  return (
    <section
      aria-label={SETTINGS_COPY.project.heading}
      data-testid="settings-project"
      data-state={summary ? "ready" : "loading"}
      className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5"
    >
      <h2 className="type-h2 text-text-primary">{SETTINGS_COPY.project.heading}</h2>
      <form data-testid="settings-project-form" className="flex min-w-0 flex-col gap-3" onSubmit={onSubmit} noValidate>
        <Field
          label={SETTINGS_COPY.project.nameLabel}
          helper={SETTINGS_COPY.project.nameHelper}
          disabledReason={fieldReason}
          {...(problem ? { error: problem } : {})}
          showError={showError || (draft !== null && problem !== null)}
        >
          <Input
            data-testid="settings-project-name"
            value={value}
            maxLength={PROJECT_NAME_MAX * 2}
            autoComplete="off"
            placeholder={project}
            onChange={(e) => setDraft(e.target.value)}
          />
        </Field>
        <div className="flex min-w-0 justify-end">
          <Button
            type="submit"
            data-testid="settings-project-save"
            variant="primary"
            icon={FloppyDiskIcon}
            loading={rename.isPending}
            disabled={saveReason !== undefined}
            disabledReason={saveReason ?? ""}
          >
            {SETTINGS_COPY.project.save}
          </Button>
        </div>
      </form>
      <Field label={SETTINGS_COPY.project.slugLabel} helper={SETTINGS_COPY.project.slugHelper}>
        <Input data-testid="settings-project-slug" value={project} readOnly mono />
      </Field>
      <div className="flex min-w-0 justify-end">
        <Button data-testid="settings-project-copy-slug" variant="secondary" icon={CopyIcon} onClick={() => void copySlug()}>
          {SETTINGS_COPY.project.copySlug}
        </Button>
      </div>
    </section>
  );
}
