import { TrashIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import type { FormEvent } from "react";
import type { ProjectDeployEnvironmentRecord } from "../../api.ts";
import { SETTINGS_COPY } from "../../copy/settings.ts";
import { useEnvironments } from "../../data/environments.ts";
import { useCan } from "../../data/permissions.ts";
import { forgetProject, useDeleteProject } from "../../data/projects.ts";
import { useStudioStore } from "../../store.ts";
import { projectLabel } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { toast } from "../../ui/toast.tsx";
import { failureToast } from "../../shell/error-toast.ts";

// Story 11.18 (EXPERIENCE.md Settings; AD-10, AD-13): Settings' Danger zone. Deleting the project: what Studio deletes,
// that the app on the user's Cloudflare account keeps running (its deployed environments are listed; Studio never
// touches the account), and the slug typed to confirm. Behind `can('delete_project')` (owner or admin); the server
// checks the role, the typed slug and that no deploy is running again, and refuses agents. Once deleted, Studio opens
// the org's project list.

/** Why the typed slug can't delete yet, in words; null when it matches exactly (as the server compares it). */
export function deleteConfirmProblem(typed: string, slug: string): string | null {
  if (typed === "") return SETTINGS_COPY.danger.typeFirst;
  return typed === slug ? null : SETTINGS_COPY.danger.mismatch;
}

/** The environments that run on the user's Cloudflare account (deployed at least once), which deleting leaves running. */
export function keptEnvironments(environments: readonly Pick<ProjectDeployEnvironmentRecord, "envName" | "accountName" | "deployedRev">[]) {
  return environments
    .filter((env) => env.deployedRev !== null && env.deployedRev !== undefined)
    .map((env) => ({ envName: env.envName, text: SETTINGS_COPY.danger.keptEnvironment(env.envName, env.accountName, env.deployedRev) }));
}

export function DangerSection() {
  const project = useStudioStore((s) => s.activeProjectId ?? "");
  const orgId = useStudioStore((s) => s.activeOrgId);
  const summary = useStudioStore((s) => s.projects.find((p) => p.project === s.activeProjectId) ?? null);
  const gate = useCan("delete_project");
  const environments = useEnvironments(project || null, orgId);
  const remove = useDeleteProject(project);
  const navigate = useNavigate();
  const [typed, setTyped] = useState("");
  const name = summary ? projectLabel(summary) : project;
  const problem = deleteConfirmProblem(typed, project);
  const kept = keptEnvironments(environments.data?.environments ?? []);

  const deleteReason = gate.reason ?? (remove.isPending ? SETTINGS_COPY.danger.deleting : undefined);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (deleteReason !== undefined || !gate.allowed) return;
    if (problem) return;
    // mutateAsync: the answer is handled even after this section is gone (Studio leaves the deleted project's page).
    remove.mutateAsync(typed).then(
      async (result) => {
        toast(result.pendingPurge ? SETTINGS_COPY.danger.pendingToast(name) : SETTINGS_COPY.danger.deletedToast(name));
        await navigate({ to: "/o/$org/projects", params: { org: result.orgId } });
        forgetProject(result.deletedProject);
      },
      // No Retry: the typed name and Delete are still on the page, and a delete is sent again only when asked again.
      (error: unknown) => void failureToast(error),
    );
  };

  return (
    <section
      aria-label={SETTINGS_COPY.danger.heading}
      data-testid="settings-danger"
      data-state={gate.allowed ? "ready" : "read-only"}
      className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5"
    >
      <h2 className="type-h2 text-text-primary">{SETTINGS_COPY.danger.heading}</h2>
      <p className="type-body text-text-secondary">{SETTINGS_COPY.danger.intro(name)}</p>

      <div className="flex min-w-0 flex-col gap-2">
        <h3 className="type-label text-text-primary">{SETTINGS_COPY.danger.deletedTitle}</h3>
        <ul data-testid="settings-danger-deleted" className="flex min-w-0 list-disc flex-col gap-1 pl-5 type-body text-text-secondary">
          {SETTINGS_COPY.danger.deleted.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>

      <div
        className="flex min-w-0 flex-col gap-2"
        data-testid="settings-danger-kept"
        data-state={environments.isPending ? "loading" : environments.isError ? "error" : "ready"}
      >
        <h3 className="type-label text-text-primary">{SETTINGS_COPY.danger.keptTitle}</h3>
        {environments.isPending ? (
          <p className="type-body text-text-secondary">{SETTINGS_COPY.danger.environmentsLoading}</p>
        ) : environments.isError ? (
          <p className="type-body text-text-secondary">{SETTINGS_COPY.danger.environmentsFailed}</p>
        ) : kept.length === 0 ? (
          <p className="type-body text-text-secondary">{SETTINGS_COPY.danger.keptNone}</p>
        ) : (
          <>
            <p className="type-body text-text-secondary">{SETTINGS_COPY.danger.keptSome}</p>
            <ul className="flex min-w-0 list-disc flex-col gap-1 pl-5 type-body text-text-secondary">
              {kept.map((env) => (
                <li key={env.envName} data-testid={`settings-danger-env-${env.envName}`}>
                  {env.text}
                </li>
              ))}
            </ul>
          </>
        )}
        <p data-testid="settings-danger-kept-secrets" className="type-body text-text-secondary">
          {SETTINGS_COPY.danger.keptSecrets}
        </p>
        <p className="type-caption text-text-secondary">{SETTINGS_COPY.danger.auditNote}</p>
      </div>

      {!gate.allowed && gate.reason ? (
        <div data-testid="settings-danger-read-only">
          <Callout variant="info" title={SETTINGS_COPY.danger.heading}>
            {gate.reason}
          </Callout>
        </div>
      ) : null}

      <form data-testid="settings-danger-form" className="flex min-w-0 flex-col gap-3" onSubmit={onSubmit} noValidate>
        <Field label={SETTINGS_COPY.danger.confirmLabel(project)} helper={SETTINGS_COPY.danger.confirmHelper} disabledReason={gate.reason ?? undefined}>
          <Input data-testid="settings-danger-confirm" value={typed} autoComplete="off" spellCheck={false} mono onChange={(e) => setTyped(e.target.value)} />
        </Field>
        <div className="flex min-w-0 justify-end">
          <Button
            type="submit"
            data-testid="settings-danger-delete"
            variant="danger"
            icon={TrashIcon}
            loading={remove.isPending}
            disabled={deleteReason !== undefined || problem !== null}
            disabledReason={deleteReason ?? problem ?? ""}
          >
            {SETTINGS_COPY.danger.submit}
          </Button>
        </div>
      </form>
    </section>
  );
}
