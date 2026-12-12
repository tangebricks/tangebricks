import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useLayoutEffect } from "react";
import { StudioShell } from "../components/StudioShell.tsx";
import { PHONE_COPY } from "../copy/phone.ts";
import { legacyRedirectHref, legacySearchSchema } from "../navigation.ts";
import { PhoneFrame } from "../phone/frame.tsx";
import { useFrameMode } from "../phone/use-phone.ts";
import { RequireUser } from "../pages/_shared/studio-route.tsx";
import { useStudioStore } from "../store.ts";

// `/` and every old link (`/?nav=data&project=acme-saas`, `/?drawer=logs`): a replace to the page's own URL (AD-2).
// A user with no project yet (and the dev-only benchmark) gets the store-driven shell, where "+ New Project" starts one.
export const Route = createFileRoute("/")({
  validateSearch: legacySearchSchema,
  component: IndexRoute,
});

function IndexRoute() {
  return (
    <RequireUser>
      <LegacyRedirect />
    </RequireUser>
  );
}

function LegacyRedirect() {
  const search = Route.useSearch();
  const router = useRouter();
  const projects = useStudioStore((s) => s.projects);
  const orgs = useStudioStore((s) => s.orgs);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const href = search.benchmark ? null : legacyRedirectHref(search, { projects, orgs, activeProjectId, activeOrgId });

  const newProject = search.newProject ?? "";
  const mode = useFrameMode();
  useLayoutEffect(() => {
    if (href) void router.navigate({ href, replace: true });
    // No project to redirect to: `?newProject=<slug>` still names the slug "+ New Project" uses.
    else if (newProject && useStudioStore.getState().view.newProject !== newProject) useStudioStore.getState().setView({ newProject });
  }, [href, newProject, router]);

  if (href) return null;
  // Story 12.1: on the phone, a user with no project yet is told to start one on a computer (no new-project form).
  return mode.phone ? (
    <PhoneFrame project={null} notice={{ title: PHONE_COPY.noProject, body: PHONE_COPY.noProjectBody }} onChooseDesktop={mode.chooseDesktopView} />
  ) : (
    <StudioShell />
  );
}
