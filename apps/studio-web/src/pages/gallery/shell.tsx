import { useState } from "react";
import type { ReactNode } from "react";
import type { ProjectDeployEnvironmentRecord, StudioSandboxSummaryPayload } from "../../api.ts";
import { readinessCopy } from "../../copy/readiness.ts";
import { OpenOnDesktop } from "../../phone/open-on-desktop.tsx";
import { openOnDesktopCopy } from "../../phone/routes.ts";
import { PhoneTabBar } from "../../phone/tab-bar.tsx";
import { can } from "../../data/permissions.ts";
import { AccountMenu } from "../../shell/account-menu.tsx";
import { EnvironmentChip } from "../../shell/environment-chip.tsx";
import { OfflineBanner } from "../../shell/offline-banner.tsx";
import { ProjectSwitcher } from "../../shell/project-switcher.tsx";
import { Sidebar } from "../../shell/sidebar.tsx";
import type { SidebarProps } from "../../shell/sidebar.tsx";
import { TopBar } from "../../shell/top-bar.tsx";
import type { SyncStatus } from "../../types.ts";
import { EnvironmentSwitcher } from "../../ui/environment-switcher.tsx";
import type { EnvironmentId, EnvironmentOption } from "../../ui/environment-switcher.tsx";
import { toast } from "../../ui/toast.tsx";

// The shell of story 7.7 (EXPERIENCE.md Shell; component-specs 7 and 20): the top bar and the environment switcher,
// each in every state; from story 7.13 also the sidebar (component-specs 6), expanded and collapsed, with an Inbox count
// of 0, 7 and 120, and around the current page; from story 7.14 the account menu for an
// owner and a viewer, and a sign-out that fails (its toast says the user is still signed in, with Retry); from story 7.9
// the sync status on the chip (Saved, Saving, Offline) and the offline banner. Every cell carries `data-testid="gallery-shell-<component>-<state>"`, which e2e/top-bar.spec.ts
// checks against its list of states. Sample data held in this file: no store, router or API.

type Env = Pick<ProjectDeployEnvironmentRecord, "envName" | "deployedRev" | "driftReport">;

const ENVIRONMENTS: Env[] = [
  { envName: "preview", deployedRev: 9 },
  { envName: "production", deployedRev: 7 },
];

const SANDBOX: StudioSandboxSummaryPayload = {
  sandboxId: "sbx_sample",
  projectId: "invoice-intake",
  orgId: "org_sample",
  status: "active",
  previewUrl: "https://invoice-intake.sandbox.example.dev",
  buildHash: "0".repeat(64),
  codeHash: "c",
  graphHash: "g",
  revision: 11,
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2026-12-08T00:00:00.000Z",
  remainingDays: 5,
  dailyRequestCount: 120,
  dailyRequestLimit: 1000,
  d1RowCount: 40,
  d1RowLimit: 5000,
};

const OPTIONS: EnvironmentOption[] = [
  { id: "preview", name: "Preview", status: "warn", state: "Live at r9, 3 changes not live yet" },
  { id: "production", name: "Production", status: "warn", state: "Live at r7, 5 changes not live yet" },
  { id: "sandbox", name: "Sandbox", status: "neutral", state: "Not running" },
];

const PROJECTS = ["invoice-intake", "billing-portal", "support-inbox"];
const ORGS = [
  { id: "org_sample", name: "Sample Labs", role: "Owner" },
  { id: "org_partner", name: "Partner Co", role: "Viewer" },
];

function State({ component, state, label, wide, children }: { component: string; state: string; label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div
      data-testid={`gallery-shell-${component}-${state}`}
      className={wide ? "col-span-3 flex min-w-0 flex-col gap-2" : "flex min-w-0 flex-col items-start gap-2"}
    >
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

/** A switcher in one state; picking another environment shows it, as the URL would. */
function Switcher({
  initial,
  liveRevision,
  changes,
  status,
}: {
  initial: EnvironmentId;
  liveRevision: number | null;
  changes: string;
  status: "ok" | "warn" | "neutral";
}) {
  const [value, setValue] = useState<EnvironmentId>(initial);
  return <EnvironmentSwitcher environments={OPTIONS} value={value} onValueChange={setValue} liveRevision={liveRevision} changes={changes} status={status} />;
}

/** Three sample needs in the chip's words (story 7.10): a missing key, a step off the trigger and an unknown code. */
const SAMPLE_NEEDS = [
  readinessCopy("UNBOUND_BRICK_SECRET", { brick: "checkout-gateway", secret: "STRIPE_SECRET_KEY" }),
  readinessCopy("WORKFLOW_UNREACHABLE_NODE", { step: "Send email" }),
  readinessCopy("SOMETHING_NEW", {}, { withDetails: false }),
].map((copy) => ({ sentence: copy.sentence, fix: copy.fix, onFix: () => undefined }));

/** The environment chip with every signal its menu holds: a sandbox, a major upgrade, drift and 3 issues. */
function ChipWithSignals({ calm, syncStatus }: { calm?: boolean; syncStatus?: SyncStatus }) {
  const [env, setEnv] = useState<EnvironmentId>("preview");
  const [issuesOpen, setIssuesOpen] = useState(false);
  const noop = () => undefined;
  return (
    <EnvironmentChip
      selected={env}
      onSelect={setEnv}
      environments={calm ? [{ envName: "preview", deployedRev: 12 }] : ENVIRONMENTS}
      sandbox={calm ? null : SANDBOX}
      upgrade={calm ? null : { label: "Upgrade available (major)", title: "audit-trail 1.3.1 → 2.0.0 (major)", major: true, kind: "major" }}
      currentRevision={12}
      syncStatus={syncStatus}
      ready={Boolean(calm)}
      issueCount={calm ? 0 : 3}
      issuesOpen={issuesOpen}
      needs={calm ? [] : SAMPLE_NEEDS}
      onOpenUpgrades={noop}
      onOpenDrift={noop}
      onOpenHistory={noop}
      onToggleIssues={() => setIssuesOpen((open) => !open)}
      onMoveToByoc={noop}
    />
  );
}

function SampleTopBar({ viewer, loading }: { viewer?: boolean; loading?: boolean }) {
  const [project, setProject] = useState(PROJECTS[0]!);
  const [org, setOrg] = useState(viewer ? "org_partner" : "org_sample");
  return (
    <TopBar
      projectSwitcher={
        <ProjectSwitcher
          projects={PROJECTS}
          current={project}
          onSelect={setProject}
          onNewProject={() => undefined}
          newProjectDisabledReason={viewer ? (can("create_project", "viewer").reason ?? undefined) : undefined}
        />
      }
      environment={<ChipWithSignals />}
      onOpenSearch={() => undefined}
      onDeploy={() => undefined}
      deployDisabledReason={viewer ? (can("deploy", "viewer").reason ?? undefined) : loading ? "The project is still loading" : undefined}
      account={<SampleAccountMenu initialOrg={org} onOrg={setOrg} />}
    />
  );
}

/** The account menu with sample data; Sign out signs no one out here, or fails as a real one would offline. */
function SampleAccountMenu({
  initialOrg,
  onOrg,
  failSignOut,
  invited,
}: {
  initialOrg: string;
  onOrg?: (org: string) => void;
  failSignOut?: boolean;
  invited?: boolean;
}) {
  const [org, setOrg] = useState(initialOrg);
  const signOut = () => {
    if (!failSignOut) {
      toast("Signed out (gallery sample)");
      return;
    }
    toast("Couldn't sign out", {
      description: "You're still signed in. Check your connection and try again.",
      tone: "error",
      undo: signOut,
      undoLabel: "Retry",
    });
  };
  return (
    <AccountMenu
      userName="Sample User"
      email="sample.user@example.com"
      orgs={ORGS}
      activeOrgId={org}
      onSwitchOrg={(next) => {
        setOrg(next);
        onOrg?.(next);
      }}
      onSignOut={signOut}
      onOpenMembers={() => toast("Opens Settings, Members (gallery sample)")}
      {...(invited
        ? {
            invites: [{ id: "inv_sample", orgName: "Northwind", role: "builder" as const, invitedByName: "Dana Reyes" }],
            onOpenInvite: () => toast("Opens the invite to accept or decline (gallery sample)"),
          }
        : {})}
    />
  );
}

/** Every account menu state the gallery shows: [state, label, props]. Each opens from its avatar. */
const ACCOUNT_STATES: Array<[string, string, { initialOrg: string; failSignOut?: boolean; invited?: boolean }]> = [
  ["owner", "Owner: name, email and role; Switch org; Members opens Settings; Sign out", { initialOrg: "org_sample" }],
  ["invited", "An open invite: Join Northwind, as a builder, from who invited them", { initialOrg: "org_sample", invited: true }],
  ["viewer", "Viewer in the current org", { initialOrg: "org_partner" }],
  ["failed-sign-out", "Sign out fails: still signed in, a toast with Retry", { initialOrg: "org_sample", failSignOut: true }],
];

const SIDEBAR_CONTEXT: SidebarProps["context"] = { project: "invoice-intake", org: "org_sample" };

/** Every sidebar state the gallery shows: [state, label, props]. */
const SIDEBAR_STATES: Array<[string, string, Omit<SidebarProps, "context">]> = [
  ["expanded", "Expanded: Overview current, 7 to review", { shownPage: "overview", inboxCount: 7, collapsed: false }],
  ["collapsed", "Collapsed below 1280px: icons, tooltips, the count as a dot", { shownPage: "overview", inboxCount: 7, collapsed: true }],
  ["count-0", "Nothing to review: no badge", { shownPage: "workflows", inboxCount: 0, collapsed: false }],
  ["count-120", "120 to review: 99+", { shownPage: "history", inboxCount: 120, collapsed: false }],
  ["collapsed-120", "Collapsed, History current", { shownPage: "history", inboxCount: 120, collapsed: true }],
  ["connections", "Connections current: Deploys and Settings link here but stay unlit", { shownPage: "connections", inboxCount: 3, collapsed: false }],
  ["connected-apps", "Connected apps current", { shownPage: "connected", inboxCount: 0, collapsed: false }],
];

export function ShellGallery() {
  return (
    <>
      <section aria-labelledby="gallery-shell-sidebar-heading" data-testid="gallery-shell-sidebar" className="mt-10">
        <h2 id="gallery-shell-sidebar-heading" className="type-h2">
          Sidebar
        </h2>
        <p className="mt-1 type-caption text-text-secondary">
          Build, Review and Ship with Settings pinned. 236px, or icons only below 1280px. Only the item whose own page is shown is current.
        </p>
        <div className="mt-4 flex flex-wrap items-start gap-6">
          {SIDEBAR_STATES.map(([state, label, props]) => (
            <State key={state} component="sidebar" state={state} label={label}>
              <div className="flex rounded-md bg-surface-0 p-2 ring-1 ring-border-1">
                <Sidebar context={SIDEBAR_CONTEXT} label={`Studio (${state} example)`} {...props} />
              </div>
            </State>
          ))}
        </div>
      </section>

      <section aria-labelledby="gallery-shell-phone-heading" data-testid="gallery-shell-phone" className="mt-10">
        <h2 id="gallery-shell-phone-heading" className="type-h2">
          Phone tab bar and Open on desktop
        </h2>
        <p className="mt-1 type-caption text-text-secondary">
          Below 1024px (story 12.1): Overview, Inbox, History and Deploys at the bottom, the current tab marked; a page made for a larger screen gives its link.
        </p>
        <div className="mt-4 flex flex-wrap items-start gap-6">
          {(
            [
              ["overview", "Overview current", "overview"],
              ["inbox", "Inbox current (an Inbox item)", "inbox"],
              ["none", "A page without a tab (Bricks): none current", null],
            ] as const
          ).map(([state, label, current]) => (
            <State key={state} component="phone-tab-bar" state={state} label={label}>
              <div className="w-sheet-min max-w-full rounded-md bg-surface-0 ring-1 ring-border-1">
                <PhoneTabBar project="invoice-intake" current={current} label={`Project pages (${state} example)`} />
              </div>
            </State>
          ))}
          <State component="phone-open-on-desktop" state="default" label="Open on desktop: Bricks">
            <div className="w-sheet-min max-w-full rounded-md bg-surface-0 ring-1 ring-border-1">
              <OpenOnDesktop {...openOnDesktopCopy("/p/$project/bricks")} />
            </div>
          </State>
          <State component="phone-open-on-desktop" state="coming" label="A tab whose phone page is still coming: History">
            <div className="w-sheet-min max-w-full rounded-md bg-surface-0 ring-1 ring-border-1">
              <OpenOnDesktop {...openOnDesktopCopy("/p/$project/history")} />
            </div>
          </State>
        </div>
      </section>

      <section aria-labelledby="gallery-shell-topbar-heading" data-testid="gallery-shell-topbar" className="mt-10">
        <h2 id="gallery-shell-topbar-heading" className="type-h2">
          Top bar
        </h2>
        <p className="mt-1 type-caption text-text-secondary">
          52px, translucent black. Brand, project switcher, environment chip, search, Deploy and the account menu, on one line.
        </p>
        <div className="mt-4 flex flex-col gap-6">
          <State component="topbar" state="default" label="Builder" wide>
            <SampleTopBar />
          </State>
          <State component="topbar" state="viewer" label="Viewer: Deploy and New project say why" wide>
            <SampleTopBar viewer />
          </State>
          <State component="topbar" state="loading" label="Project still loading" wide>
            <SampleTopBar loading />
          </State>
        </div>
      </section>

      <section aria-labelledby="gallery-shell-account-heading" data-testid="gallery-shell-account" className="mt-10">
        <h2 id="gallery-shell-account-heading" className="type-h2">
          Account menu
        </h2>
        <p className="mt-1 type-caption text-text-secondary">
          Opens from the avatar: who is signed in, any open invites, Switch org, Members, Sign out. Esc closes it and returns focus to the avatar.
        </p>
        <div className="mt-4 grid grid-cols-3 gap-6 rounded-md p-6 elev-1">
          {ACCOUNT_STATES.map(([state, label, props]) => (
            <State key={state} component="account" state={state} label={label}>
              <SampleAccountMenu {...props} />
            </State>
          ))}
        </div>
      </section>

      <section aria-labelledby="gallery-shell-env-heading" data-testid="gallery-shell-environment" className="mt-10">
        <h2 id="gallery-shell-env-heading" className="type-h2">
          Environment switcher
        </h2>
        <p className="mt-1 type-caption text-text-secondary">
          The environment, its live revision and what is not live yet. Its menu lists each environment with its state.
        </p>
        <div className="mt-4 grid grid-cols-3 gap-6 rounded-md p-6 elev-1">
          <State component="environment" state="changes" label="Changes not live">
            <Switcher initial="preview" liveRevision={9} changes="3 changes not live yet" status="warn" />
          </State>
          <State component="environment" state="up-to-date" label="Up to date">
            <Switcher initial="production" liveRevision={12} changes="Up to date" status="ok" />
          </State>
          <State component="environment" state="not-deployed" label="Not deployed">
            <Switcher initial="sandbox" liveRevision={null} changes="Not deployed" status="neutral" />
          </State>
          <State component="environment" state="truncated" label="Narrow: cut off, full text in a tooltip">
            <div className="flex w-48 min-w-0">
              <Switcher initial="production" liveRevision={1284} changes="128 changes not live yet" status="warn" />
            </div>
          </State>
          <State component="environment" state="signals" label="With every signal in its menu">
            <ChipWithSignals />
          </State>
          <State component="environment" state="calm" label="Nothing to report: calm lines">
            <ChipWithSignals calm />
          </State>
        </div>
      </section>

      <section aria-labelledby="gallery-shell-sync-heading" data-testid="gallery-shell-sync" className="mt-10">
        <h2 id="gallery-shell-sync-heading" className="type-h2">
          Sync status
        </h2>
        <p className="mt-1 type-caption text-text-secondary">
          On the environment chip: nothing extra while saved, Saving while a change is on its way, Offline when Studio cannot reach its server. While offline
          the banner sits under the top bar.
        </p>
        <div className="mt-4 grid grid-cols-3 gap-6 rounded-md p-6 elev-1">
          <State component="sync" state="saved" label="Saved: nothing extra">
            <ChipWithSignals calm syncStatus="Saved" />
          </State>
          <State component="sync" state="saving" label="Saving a change">
            <ChipWithSignals calm syncStatus="Saving" />
          </State>
          <State component="sync" state="offline" label="Offline">
            <ChipWithSignals calm syncStatus="Offline" />
          </State>
          <State component="sync" state="banner" label="The offline banner, under the top bar" wide>
            <div className="w-full">
              <OfflineBanner offline />
            </div>
          </State>
        </div>
      </section>
    </>
  );
}
