import { useState } from "react";
import { MinusCircleIcon, UserPlusIcon, UserSwitchIcon, XCircleIcon } from "@phosphor-icons/react";
import { SETTINGS_COPY } from "../../copy/settings.ts";
import { describeError } from "../../copy/errors.ts";
import { activeRoleOf, useCan } from "../../data/permissions.ts";
import { useChangeMembers, useMembers } from "../../data/members.ts";
import { BUILT_SETTINGS_SECTIONS } from "../../navigation.ts";
import { getActiveOrg, useStudioStore } from "../../store.ts";
import type { StudioOrgRole } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ConfirmDialog, Dialog } from "../../ui/dialog.tsx";
import type { ConfirmRequest } from "../../ui/dialog.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Select } from "../../ui/select.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableAction, TableColumn } from "../../ui/table.tsx";
import { Tag } from "../../ui/tag.tsx";
import { toast } from "../../ui/toast.tsx";
import { failureToast } from "../../shell/error-toast.ts";
import { DEFAULT_INVITE_ROLE, inviteEmailReason, joinedDate, memberRows, roleChoices } from "./members-face.ts";
import type { MemberRow } from "./members-face.ts";
import { DangerSection } from "./danger.tsx";
import { OrganizationSection } from "./organization.tsx";
import { ProjectSection } from "./project.tsx";
import { RetentionSection } from "./retention.tsx";

// Story 11.16 (EXPERIENCE.md Settings; AD-2, AD-7, AD-10, AD-13; epic R13): the Settings page. Its sections are in the
// URL (`section=`, Members when omitted). Story 11.17 adds Project (project.tsx: the name and the read-only slug) and
// Data retention (retention.tsx, moved from History); 11.18 adds Danger zone (danger.tsx: deleting the project).
//
// Members: the org's members (name, email for owners and admins, role, joined) and its open invites. "Add member"
// invites someone by email; they join when they accept the invite in Studio (the API answers the same whether or not
// the email has an account, and Studio sends no email, so the sheet says to let them know). Change role and Remove ask
// in a dialog. Each action asks `can('manage_members')` and the 11.15 rules (only an owner touches an owner or makes
// one; the last owner stays), and says why when it is off. The server checks all of it again.

type ViewState = "loading" | "error" | "ready" | "read-only";

export function SettingsPage() {
  const section = useStudioStore((s) => s.view.settingsSection);
  const project = useStudioStore((s) => s.activeProjectId ?? "");
  const setView = useStudioStore((s) => s.setView);
  return (
    <div data-testid="view-settings" data-section={section} className="flex min-h-0 min-w-0 flex-col gap-6 overflow-y-auto pr-2">
      <PageHeader
        title={SETTINGS_COPY.title}
        description={SETTINGS_COPY.description}
        tabs={{
          label: SETTINGS_COPY.sectionsLabel,
          value: section,
          onValueChange: (value) => {
            const next = BUILT_SETTINGS_SECTIONS.find((s) => s === value);
            if (next) setView({ settingsSection: next });
          },
          items: BUILT_SETTINGS_SECTIONS.map((value) => ({ value, label: SETTINGS_COPY.sections[value] })),
          panel:
            section === "project" ? (
              <ProjectSection />
            ) : section === "retention" ? (
              <RetentionSection project={project} />
            ) : section === "danger" ? (
              <DangerSection />
            ) : section === "organization" ? (
              <OrganizationSection />
            ) : (
              <MembersSection />
            ),
        }}
      />
    </div>
  );
}

/** Also on the organization's own page (story 16.8). */
export function MembersSection() {
  const orgId = useStudioStore((s) => s.activeOrgId);
  const orgName = useStudioStore((s) => getActiveOrg(s)?.name ?? "");
  const role = useStudioStore((s) => activeRoleOf(s));
  const viewerRole: StudioOrgRole | null = role === "owner" || role === "admin" || role === "builder" || role === "viewer" ? role : null;
  // AD-13: every change here asks; the API refuses anyone else as well.
  const manage = useCan("manage_members");
  const members = useMembers(orgId);
  const change = useChangeMembers(orgId);

  const [adding, setAdding] = useState(false);
  const [roleFor, setRoleFor] = useState<MemberRow | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const rows = members.data ? memberRows(members.data, { role: viewerRole, manageReason: manage.reason }) : [];
  const showEmail = manage.allowed;
  // Story 13.6: a failure stays until dismissed, with Retry when the change can be sent again.
  const failed = (error: unknown, retry?: () => void) => void failureToast(error, retry ? { retry } : {});

  const askRemove = (row: MemberRow) => {
    if (row.removeReason) return;
    const words = row.kind === "invite" ? SETTINGS_COPY.confirmCancelInvite(row.name) : SETTINGS_COPY.confirmRemove(row.name, orgName);
    setConfirm({
      ...words,
      tone: "danger",
      objectName: row.name,
      onConfirm: () => {
        setConfirm(null);
        if (!manage.allowed) return;
        const send = (): void => {
          if (row.kind === "invite") {
            change.mutate(
              { kind: "cancel-invite", inviteId: row.id },
              { onSuccess: () => void toast(SETTINGS_COPY.toasts.inviteCancelled(row.name)), onError: (error) => failed(error, send) },
            );
          } else {
            change.mutate(
              { kind: "remove", userId: row.id },
              { onSuccess: () => void toast(SETTINGS_COPY.toasts.removed(row.name)), onError: (error) => failed(error, send) },
            );
          }
        };
        send();
      },
    });
  };

  const rowActions = (row: MemberRow): TableAction[] => {
    const busy = change.isPending ? SETTINGS_COPY.reasons.saving : undefined;
    if (row.kind === "invite") {
      return [
        {
          label: SETTINGS_COPY.members.cancelInvite,
          icon: XCircleIcon,
          danger: true,
          edits: true,
          onSelect: () => askRemove(row),
          ...(row.removeReason || busy ? { disabledReason: row.removeReason ?? busy } : {}),
        },
      ];
    }
    return [
      {
        label: SETTINGS_COPY.members.changeRole,
        icon: UserSwitchIcon,
        edits: true,
        onSelect: () => {
          if (!row.changeRoleReason) setRoleFor(row);
        },
        ...(row.changeRoleReason || busy ? { disabledReason: row.changeRoleReason ?? busy } : {}),
      },
      {
        label: SETTINGS_COPY.members.remove,
        icon: MinusCircleIcon,
        danger: true,
        edits: true,
        onSelect: () => askRemove(row),
        ...(row.removeReason || busy ? { disabledReason: row.removeReason ?? busy } : {}),
      },
    ];
  };

  const columns: TableColumn<MemberRow>[] = [
    {
      id: "name",
      header: SETTINGS_COPY.members.columns.name,
      value: (row) => row.name,
      cell: (row) => (
        <span className="inline-flex min-w-0 items-center gap-2" data-testid={`member-name-${row.id}`}>
          <span className="min-w-0 truncate">{row.name}</span>
          {row.kind === "invite" ? <Tag status="info">{SETTINGS_COPY.members.invited}</Tag> : null}
        </span>
      ),
    },
    ...(showEmail ? [{ id: "email", header: SETTINGS_COPY.members.columns.email, value: (row: MemberRow) => row.email ?? "" }] : []),
    {
      id: "role",
      header: SETTINGS_COPY.members.columns.role,
      value: (row) => SETTINGS_COPY.roles.word(row.role),
      cell: (row) => <span data-testid={`member-role-${row.id}`}>{SETTINGS_COPY.roles.word(row.role)}</span>,
    },
    {
      id: "joined",
      header: SETTINGS_COPY.members.columns.joined,
      value: (row) => row.joinedAt ?? "",
      cell: (row) => (row.joinedAt ? joinedDate(row.joinedAt) : SETTINGS_COPY.members.notJoined),
    },
  ];

  const state: ViewState = members.isPending ? "loading" : members.isError ? "error" : manage.allowed ? "ready" : "read-only";
  const described = members.isError ? describeError(members.error) : null;

  return (
    <div data-testid="settings-members" data-state={state} className="flex min-w-0 flex-col gap-4">
      {!manage.allowed && manage.reason ? (
        <div data-testid="settings-members-read-only">
          <Callout variant="info" title={SETTINGS_COPY.members.readOnlyTitle}>
            {manage.reason}
          </Callout>
        </div>
      ) : null}
      <Table
        label={SETTINGS_COPY.members.tableLabel}
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        rowLabel={(row) => (row.kind === "invite" ? SETTINGS_COPY.members.inviteRowLabel(row.name) : SETTINGS_COPY.members.rowLabel(row.name))}
        rowActions={rowActions}
        toolbarActions={[
          {
            label: SETTINGS_COPY.members.add,
            icon: UserPlusIcon,
            edits: true,
            onSelect: () => {
              if (manage.allowed) setAdding(true);
            },
          },
        ]}
        loading={members.isPending}
        {...(described
          ? {
              error: {
                sentence: described.text,
                onRetry: () => void members.refetch(),
                retrying: members.isFetching,
                ...(described.details ? { details: described.details } : {}),
              },
            }
          : {})}
        empty={{
          title: SETTINGS_COPY.members.emptyTitle,
          body: SETTINGS_COPY.members.emptyBody,
          action: {
            label: SETTINGS_COPY.members.add,
            icon: UserPlusIcon,
            onClick: () => {
              if (manage.allowed) setAdding(true);
            },
            ...(manage.allowed ? {} : { disabledReason: manage.reason ?? "" }),
          },
        }}
        {...(manage.allowed ? {} : { readOnlyReason: manage.reason ?? "" })}
      />
      {adding ? <AddMemberSheet viewerRole={viewerRole} onClose={() => setAdding(false)} change={change} onFailed={failed} /> : null}
      {roleFor ? <RoleDialog row={roleFor} viewerRole={viewerRole} onClose={() => setRoleFor(null)} change={change} onFailed={failed} /> : null}
      {confirm ? (
        <ConfirmDialog
          {...confirm}
          open
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
        />
      ) : null}
    </div>
  );
}

type Change = ReturnType<typeof useChangeMembers>;

function roleOptions(viewerRole: StudioOrgRole | null) {
  return roleChoices(viewerRole).map((choice) => ({
    value: choice.role,
    label: `${SETTINGS_COPY.roles.word(choice.role)}: ${SETTINGS_COPY.roles.meaning(choice.role)}`,
    disabled: choice.disabledReason !== null,
  }));
}

function roleHelper(viewerRole: StudioOrgRole | null): string | undefined {
  return viewerRole === "owner" ? undefined : SETTINGS_COPY.reasons.ownerRoleOnly;
}

function AddMemberSheet({
  viewerRole,
  onClose,
  change,
  onFailed,
}: {
  viewerRole: StudioOrgRole | null;
  onClose: () => void;
  change: Change;
  onFailed: (error: unknown) => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<StudioOrgRole>(DEFAULT_INVITE_ROLE);
  const [tried, setTried] = useState(false);
  const reason = inviteEmailReason(email);
  const saving = change.isPending;

  const send = () => {
    setTried(true);
    if (reason || saving) return;
    const typed = email.trim();
    change.mutate(
      { kind: "invite", email: typed, role },
      {
        onSuccess: (result) => {
          void toast(result?.kind === "member" ? SETTINGS_COPY.toasts.roleChanged(typed, role) : SETTINGS_COPY.toasts.invited(typed));
          onClose();
        },
        onError: onFailed,
      },
    );
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={SETTINGS_COPY.addSheet.title}
      description={SETTINGS_COPY.addSheet.description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving} disabledReason={SETTINGS_COPY.reasons.saving}>
            {SETTINGS_COPY.addSheet.cancel}
          </Button>
          <Button
            variant="primary"
            data-testid="add-member-send"
            loading={saving}
            onClick={send}
            disabled={Boolean(reason) && tried}
            disabledReason={reason ?? ""}
          >
            {SETTINGS_COPY.addSheet.submit}
          </Button>
        </>
      }
    >
      <div data-testid="add-member-sheet" className="contents">
        <SheetSection title={SETTINGS_COPY.addSheet.title}>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={SETTINGS_COPY.addSheet.emailLabel} helper={SETTINGS_COPY.addSheet.emailHelper} error={reason ?? undefined} showError={tried}>
              <Input
                type="email"
                autoComplete="off"
                spellCheck={false}
                data-testid="add-member-email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") send();
                }}
              />
            </Field>
            <Field label={SETTINGS_COPY.addSheet.roleLabel} helper={roleHelper(viewerRole)}>
              <Select
                options={roleOptions(viewerRole)}
                value={role}
                onValueChange={(next) => {
                  if (next) setRole(next as StudioOrgRole);
                }}
              />
            </Field>
            <Callout variant="info" title={SETTINGS_COPY.addSheet.noEmailTitle}>
              {SETTINGS_COPY.addSheet.noEmailSent}
            </Callout>
          </div>
        </SheetSection>
      </div>
    </Sheet>
  );
}

function RoleDialog({
  row,
  viewerRole,
  onClose,
  change,
  onFailed,
}: {
  row: MemberRow;
  viewerRole: StudioOrgRole | null;
  onClose: () => void;
  change: Change;
  onFailed: (error: unknown, retry?: () => void) => void;
}) {
  const [role, setRole] = useState<StudioOrgRole>(row.role);
  const saving = change.isPending;
  const reason = role === row.role ? SETTINGS_COPY.reasons.sameRole : null;
  const save = () => {
    if (reason || saving) return;
    // The dialog closes on a failure; the change itself (the members section's) can still be sent again from the toast.
    const send = (): void =>
      change.mutate(
        { kind: "role", userId: row.id, role },
        {
          onSuccess: () => {
            void toast(SETTINGS_COPY.toasts.roleChanged(row.name, role));
            onClose();
          },
          onError: (error) => {
            onFailed(error, send);
            onClose();
          },
        },
      );
    send();
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={SETTINGS_COPY.roleDialog.title(row.name)}
      description={SETTINGS_COPY.roleDialog.description(row.name, row.role)}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving} disabledReason={SETTINGS_COPY.reasons.saving}>
            {SETTINGS_COPY.roleDialog.cancel}
          </Button>
          <Button variant="primary" data-testid="role-dialog-save" loading={saving} onClick={save} disabled={Boolean(reason)} disabledReason={reason ?? ""}>
            {SETTINGS_COPY.roleDialog.submit}
          </Button>
        </>
      }
    >
      <Field label={SETTINGS_COPY.roleDialog.selectLabel} helper={roleHelper(viewerRole)}>
        <Select
          options={roleOptions(viewerRole)}
          value={role}
          onValueChange={(next) => {
            if (next) setRole(next as StudioOrgRole);
          }}
        />
      </Field>
    </Dialog>
  );
}
