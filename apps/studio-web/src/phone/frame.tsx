import { BellRingingIcon, EnvelopeSimpleIcon, IdentificationCardIcon, SignOutIcon, UserCircleIcon } from "@phosphor-icons/react";
import { useMatches, useRouter } from "@tanstack/react-router";
import { useId, useLayoutEffect, useMemo, useState } from "react";
import { ACCOUNT_COPY } from "../copy/account.ts";
import { PHONE_COPY, PHONE_PUSH_COPY } from "../copy/phone.ts";
import { INVITE_COPY } from "../copy/settings.ts";
import { useApprovalClock, useApprovals } from "../data/approvals.ts";
import { useCan } from "../data/permissions.ts";
import { useProposalList } from "../data/proposals.ts";
import { InboxNotifications } from "../notifications/inbox-notifications.tsx";
import { useSignOut } from "../pages/_shared/use-sign-out.ts";
import { useStudioStore } from "../store.ts";
import { formatRoleLabel, projectLabel } from "../types.ts";
import type { StudioOrgRole } from "../types.ts";
import { Button } from "../ui/button.tsx";
import { Menu } from "../ui/menu.tsx";
import { Toaster } from "../ui/toast.tsx";
import { useProjectLoad } from "../useProjectLoad.ts";
import { PhoneProjectPage } from "./load-error.tsx";
import { OpenOnDesktop } from "./open-on-desktop.tsx";
import { PhonePushPanel, useProjectOrgId } from "./push-panel.tsx";
import { openOnDesktopCopy, phonePageFor, phoneTabOf } from "./routes.ts";
import type { StudioRouteId } from "./routes.ts";
import { PhoneTabBar } from "./tab-bar.tsx";
import { useTouchTargets } from "./touch-targets.ts";
import { UseDesktopButton } from "./view-switch.tsx";

// Story 12.1 (AD-12; EXPERIENCE.md Responsive & Platform): below 1024px a project URL renders this frame instead of the
// desktop shell, over the same routes. A header with the project's name, "Use desktop view" and the account menu's
// sign-out, the page area, and the bottom tab bar (Overview, Inbox, History, Deploys). The page area never renders the
// router Outlet's desktop page: it shows the matched route's phone page (routes.ts), and "Open on desktop" for every
// route without one, so no canvas, inspector or state-changing sheet mounts on the phone. The project still loads and
// stays live (the project socket, through useProjectLoad), and the in-tab Inbox pop-ups keep running. An org page shows
// the org's name and no tab bar (no project is in its URL).
// Story 12.15: the header names the project by its display name (else its blueprint's name, else the slug), and the
// account menu also lists the person's open invites ("Join Acme", which opens 11.16's accept or decline dialog) and
// switches between their orgs. Joining or switching is not editing the project. The dialog is the shell's
// (shell/invite-answer.tsx): the frame's caller renders it and passes the invites in, so nothing under src/phone/ mounts
// or imports a dialog, and the menu sits in the header, outside the page area the route-tree guard checks.
// Story 13.5: a project that fails to load shows an error with Retry in the page area (load-error.tsx), and every tap
// target in the frame and its menus is at least 44px (touch-targets.ts).

/** An open invite, as the account menu lists it. */
interface PhoneInvite {
  id: string;
  orgName: string;
  role: StudioOrgRole;
  invitedByName: string | null;
}

/** The deepest matched route: the page the URL names. */
function useMatchedRoute(): StudioRouteId | undefined {
  const matches = useMatches();
  return matches[matches.length - 1]?.routeId as StudioRouteId | undefined;
}

const phoneInboxTab = (): HTMLElement | null =>
  typeof document === "undefined" ? null : document.querySelector<HTMLElement>('[data-testid="phone-tab-inbox"]');

/**
 * While the phone frame is shown, the page may draw under a phone's notch and home indicator (`viewport-fit=cover`), and
 * the frame pads itself by the safe-area insets. The desktop shell and the auth pages keep the default viewport.
 */
function useCoverViewport(): void {
  useLayoutEffect(() => {
    const meta = typeof document === "undefined" ? null : document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return;
    const before = meta.content;
    if (!before.includes("viewport-fit")) meta.content = `${before}, viewport-fit=cover`;
    return () => {
      meta.content = before;
    };
  }, []);
}

export type PhoneFrameProps = {
  /** "Use desktop view": the desktop shell now, and for the session. */
  onChooseDesktop: () => void;
  /** Story 12.15: the person's open invites; choosing one opens its dialog (rendered by the caller). */
  invites?: { list: PhoneInvite[]; onOpen: (inviteId: string) => void };
  /** What the page area shows instead of the route's page (a user with no project yet). */
  notice?: { title: string; body: string };
} & ({ project: string | null; org?: undefined } | { project?: undefined; org: { id: string; name: string } });

export function PhoneFrame({ project = null, org, notice, onChooseDesktop, invites }: PhoneFrameProps) {
  const user = useStudioStore((s) => s.user);
  const known = useStudioStore((s) => (project ? s.projects.find((p) => p.project === project) : undefined));
  const blueprintName = useStudioStore((s) => (project && s.projectState?.project === project ? (s.projectState.metadata?.displayName ?? null) : null));
  const orgs = useStudioStore((s) => s.orgs);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const selectOrg = useStudioStore((s) => s.selectOrg);
  const routeId = useMatchedRoute();
  const router = useRouter();
  useCoverViewport();
  useTouchTargets();
  const load = useProjectLoad(project);
  const proposalsQuery = useProposalList(project);
  const approvalsQuery = useApprovals(project, "pending");
  const approvals = useMemo(() => approvalsQuery.data ?? [], [approvalsQuery.data]);
  const now = useApprovalClock(approvals);
  const signOut = useSignOut();
  const approveGate = useCan("approve_requests");
  // Story 12.11: "Notify me on this phone" from the account menu opens the push panel under the header.
  const projectOrgId = useProjectOrgId(project);
  const pushOrgId = org ? org.id : projectOrgId;
  const [pushOpen, setPushOpen] = useState(false);
  const pushPanelId = useId();

  const Page = notice ? null : phonePageFor(routeId);
  const title = org ? org.name : known ? projectLabel(known, blueprintName) : (project ?? PHONE_COPY.noProject);
  const openInvites = invites?.list ?? [];
  const currentOrgId = org ? org.id : (known?.orgId ?? activeOrgId);
  const tab = phoneTabOf(routeId);
  const fallback = notice ? { page: PHONE_COPY.noProject, ...notice } : openOnDesktopCopy(routeId);

  return (
    <div
      data-testid="phone-frame"
      data-route={routeId ?? ""}
      data-scope={org ? "org" : "project"}
      className="flex h-dvh min-w-0 flex-col bg-surface-0 pr-safe-right pl-safe-left text-text-primary"
    >
      <header data-testid="phone-header" className="flex shrink-0 items-center gap-2 border-b border-border-1 bg-surface-0 pt-safe-top pr-2 pl-4">
        <p data-testid="phone-header-title" className="flex h-topbar-height min-w-0 flex-1 items-center type-label text-text-primary">
          <span className="truncate">{title}</span>
        </p>
        <UseDesktopButton onChoose={onChooseDesktop} />
        {user ? (
          <Menu
            align="end"
            trigger={
              <Button
                variant="ghost"
                iconOnly
                icon={UserCircleIcon}
                aria-label={INVITE_COPY.triggerLabel(user.name || user.email, openInvites.length)}
                data-testid="phone-account-trigger"
              />
            }
            items={[
              { header: user.name, lines: [user.email], testId: "phone-account-header" },
              ...(openInvites.length > 0
                ? [
                    {
                      group: INVITE_COPY.menuGroup,
                      items: openInvites.map((invite) => ({
                        label: INVITE_COPY.menuItem(invite.orgName),
                        description: INVITE_COPY.menuDetail(invite.role, invite.invitedByName),
                        icon: EnvelopeSimpleIcon,
                        status: "info" as const,
                        onSelect: () => invites?.onOpen(invite.id),
                        testId: `phone-account-invite-${invite.id}`,
                      })),
                    },
                  ]
                : []),
              ...(orgs.length > 1
                ? [
                    {
                      radioGroup: PHONE_COPY.switchOrg,
                      value: currentOrgId ?? "",
                      onValueChange: (orgId: string) => {
                        if (orgId === currentOrgId) return;
                        // The phone shows one project from its URL: switching org opens that org's first project
                        // (else its project list), as the desktop switch does.
                        selectOrg(orgId);
                        const first = useStudioStore.getState().projects.find((p) => p.orgId === orgId);
                        void router.navigate(
                          first ? { to: "/p/$project/overview", params: { project: first.project } } : { to: "/o/$org/projects", params: { org: orgId } },
                        );
                      },
                      options: orgs.map((o) => ({ value: o.id, label: o.name, description: formatRoleLabel(o.role), testId: `phone-account-org-${o.id}` })),
                    },
                  ]
                : []),
              ...(pushOrgId ? [{ label: PHONE_PUSH_COPY.entry, icon: BellRingingIcon, onSelect: () => setPushOpen(true), testId: "phone-account-push" }] : []),
              {
                label: ACCOUNT_COPY.menuItem,
                icon: IdentificationCardIcon,
                onSelect: () => void router.navigate({ to: "/account" }),
                testId: "phone-account-own",
              },
              { separator: true, key: "before-sign-out" },
              { label: PHONE_COPY.signOut, icon: SignOutIcon, onSelect: signOut, testId: "phone-sign-out" },
            ]}
          />
        ) : null}
      </header>

      {pushOpen && pushOrgId ? (
        <div className="shrink-0 border-b border-border-1 px-4 py-3">
          <PhonePushPanel id={pushPanelId} orgId={pushOrgId} testId="phone-account-push-panel" onClose={() => setPushOpen(false)} />
        </div>
      ) : null}

      <main data-testid="phone-page" className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
        {Page && project ? (
          // Story 13.5 (audit P1-13): a project that failed to load says so, with Retry, not a skeleton that never ends.
          <PhoneProjectPage project={project} name={title} load={load}>
            <Page project={project} />
          </PhoneProjectPage>
        ) : (
          <OpenOnDesktop page={fallback.page} title={fallback.title} body={fallback.body} />
        )}
      </main>

      {project ? <PhoneTabBar project={project} current={tab} /> : null}

      <Toaster />
      {project ? (
        <InboxNotifications
          project={project}
          proposals={proposalsQuery.data}
          approvals={approvalsQuery.data}
          now={now}
          userId={user?.id ?? null}
          onInboxPage={tab === "inbox"}
          canApprove={approveGate.allowed}
          fallbackFocus={phoneInboxTab}
          onReview={(itemId) => {
            void router.navigate({ to: "/p/$project/inbox/$itemId", params: { project, itemId } });
          }}
        />
      ) : null}
    </div>
  );
}
