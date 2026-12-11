import { ArrowCircleUpIcon, ClockCounterClockwiseIcon, CloudArrowUpIcon, ListChecksIcon, WarningIcon } from "@phosphor-icons/react";
import type { Ref } from "react";
import type { ProjectDeployEnvironmentRecord, StudioSandboxSummaryPayload } from "../api.ts";
import { DEPLOYS_COPY } from "../copy/deploys.ts";
import type { SyncStatus } from "../types.ts";
import { EnvironmentSwitcher } from "../ui/environment-switcher.tsx";
import type { EnvironmentId, EnvironmentOption, EnvironmentSection, SyncMarker } from "../ui/environment-switcher.tsx";
import type { MenuAction } from "../ui/menu.tsx";
import type { Status } from "../ui/tag.tsx";

// Story 7.7: the top bar's environment chip. It shows the environment the URL names (`?env=`, AD-2) with its live
// revision and how many changes are not live there yet, and its menu holds every environment signal the old top bar
// showed as a badge: the sandbox (status and the promote action), upgrades available, drift, the current revision and
// readiness. A signal with nothing to report shows a calm line rather than disappearing. Props only: StudioShell reads
// the data as the old top bar did and passes it here, so the gallery can render every state.

/** What the chip says about one environment: its live revision, the line after it and the colour of its dot. */
export interface EnvironmentSummary {
  liveRevision: number | null;
  changes: string;
  status: Status;
}

type EnvironmentRecord = Pick<ProjectDeployEnvironmentRecord, "envName" | "deployedRev" | "driftReport">;
type SandboxRecord = Pick<
  StudioSandboxSummaryPayload,
  "status" | "revision" | "deployedRev" | "remainingDays" | "previewUrl" | "buildHash" | "dailyRequestCount" | "dailyRequestLimit" | "d1RowCount" | "d1RowLimit"
>;

/** "3 changes not live yet", "1 change not live yet" or "Up to date". */
export function changesNotLive(count: number): string {
  if (count <= 0) return "Up to date";
  return `${count} ${count === 1 ? "change" : "changes"} not live yet`;
}

/**
 * The sandbox's revision: `deployedRev`, as studio-api's summary names it (story 8.11), else `revision`; null when the
 * summary has neither (story 13.4: never guessed as r1).
 */
function sandboxRevision(sandbox: SandboxRecord): number | null {
  return sandbox.deployedRev || sandbox.revision || null;
}

/** The running sandbox in words: "r4" or "revision unknown", and its days left as Deploys says them. */
function sandboxWords(sandbox: SandboxRecord): { revision: string; days: string } {
  const rev = sandboxRevision(sandbox);
  return {
    revision: rev === null ? "revision unknown" : `r${rev}`,
    days: DEPLOYS_COPY.sandboxExpires(Math.max(0, Math.floor(sandbox.remainingDays))).toLowerCase(),
  };
}

/** The revision live in an environment, or null when nothing is live there. */
function liveRevisionOf(id: EnvironmentId, environments: EnvironmentRecord[], sandbox: SandboxRecord | null): number | null {
  if (id === "sandbox") return sandbox && sandbox.status === "active" ? sandboxRevision(sandbox) : null;
  const record = environments.find((env) => env.envName === id);
  return record && typeof record.deployedRev === "number" ? record.deployedRev : null;
}

export function summarizeEnvironment(
  id: EnvironmentId,
  environments: EnvironmentRecord[],
  sandbox: SandboxRecord | null,
  currentRevision: number,
): EnvironmentSummary {
  const live = liveRevisionOf(id, environments, sandbox);
  if (live === null && id === "sandbox" && sandbox?.status === "active") return { liveRevision: null, changes: "Revision unknown", status: "neutral" };
  if (live === null) return { liveRevision: null, changes: "Not deployed", status: "neutral" };
  const behind = Math.max(0, currentRevision - live);
  return { liveRevision: live, changes: changesNotLive(behind), status: behind === 0 ? "ok" : "warn" };
}

/** One readiness need in the chip's menu: its sentence, its fix and the jump to the field. */
interface ReadinessItem {
  sentence: string;
  fix?: string;
  onFix: () => void;
}

const SYNC_MARKER: Record<SyncStatus, SyncMarker | undefined> = { Saved: undefined, Saving: "saving", Offline: "offline" };

const NAMES: Record<EnvironmentId, string> = { preview: "Preview", production: "Production", sandbox: "Sandbox" };

function environmentOptions(environments: EnvironmentRecord[], sandbox: SandboxRecord | null, currentRevision: number): EnvironmentOption[] {
  return (["preview", "production", "sandbox"] as const).map((id) => {
    const summary = summarizeEnvironment(id, environments, sandbox, currentRevision);
    if (id === "sandbox") {
      if (sandbox?.status === "active") {
        const words = sandboxWords(sandbox);
        return { id, name: NAMES[id], status: summary.status, state: `Running ${words.revision}, ${words.days}` };
      }
      return { id, name: NAMES[id], status: "neutral", state: sandbox?.status === "expired" ? "Expired" : "Not running" };
    }
    const state = summary.liveRevision === null ? "Not deployed" : `Live at r${summary.liveRevision}, ${summary.changes.toLowerCase()}`;
    return { id, name: NAMES[id], status: summary.status, state };
  });
}

/** The old top bar's drift badge, read the same way: a live environment out of sync or behind the current revision. */
export function hasDrift(environments: EnvironmentRecord[], currentRevision: number): boolean {
  return environments.some(
    (env) => typeof env.deployedRev === "number" && ((env.driftReport !== undefined && !env.driftReport.inSync) || env.deployedRev !== currentRevision),
  );
}

interface UpgradeSignal {
  /** "Upgrade available (major)". */
  label: string;
  /** One line per brick that can move ("stripe 1.2.0 → 2.0.0 (major)"). */
  title: string;
  major: boolean;
  /** The largest move: "major", "minor" or "patch". */
  kind: string;
}

export interface EnvironmentChipProps {
  /** The environment the URL names. */
  selected: EnvironmentId;
  onSelect: (id: EnvironmentId) => void;
  environments: EnvironmentRecord[];
  sandbox: SandboxRecord | null;
  upgrade: UpgradeSignal | null;
  currentRevision: number;
  /** Story 7.9: the store's sync status; Saved shows nothing extra on the chip. */
  syncStatus?: SyncStatus;
  /** Readiness, as the old badge counted it. */
  ready: boolean;
  issueCount: number;
  issuesOpen: boolean;
  /**
   * Story 7.10 (AD-10): the first few readiness needs, already in plain words (the copy module's sentence and fix);
   * each one jumps to its field. Listed under the readiness line; the rest are in the issues list.
   */
  needs?: ReadinessItem[];
  /** Why the promote action is unavailable (a viewer), if it is. */
  promoteDisabledReason?: string;
  /** Story 11.23: opens the Deploys page's Upgrades section (any role reads it; its Review asks for `deploy`). */
  onOpenUpgrades: () => void;
  onOpenDrift: () => void;
  onOpenHistory: () => void;
  onToggleIssues: () => void;
  onMoveToByoc: () => void;
  triggerRef?: Ref<HTMLButtonElement>;
}

function sandboxSection(sandbox: SandboxRecord | null, promoteDisabledReason: string | undefined, onMoveToByoc: () => void): MenuAction[] {
  if (!sandbox || sandbox.status !== "active") {
    return [{ label: "No sandbox running", description: "Deploy offers a free 7-day sandbox", status: "neutral", testId: "env-menu-sandbox" }];
  }
  const words = sandboxWords(sandbox);
  return [
    {
      label: `Sandbox ${words.revision}, ${words.days}`,
      description: sandbox.previewUrl,
      status: "ok",
      testId: "env-menu-sandbox",
      data: { "data-sandbox-build-hash": sandbox.buildHash },
    },
    {
      label: "Usage today",
      description: `${sandbox.dailyRequestCount}/${sandbox.dailyRequestLimit} requests, ${sandbox.d1RowCount}/${sandbox.d1RowLimit} D1 rows`,
      testId: "env-menu-sandbox-usage",
    },
    {
      label: "Move to my Cloudflare account",
      icon: CloudArrowUpIcon,
      onSelect: onMoveToByoc,
      disabledReason: promoteDisabledReason,
      testId: "move-to-byoc-button",
    },
  ];
}

function upgradeItem(upgrade: UpgradeSignal | null, onOpenUpgrades: () => void): MenuAction {
  if (!upgrade) return { label: "No upgrades available", description: "Every brick is on its latest version", status: "neutral", testId: "env-menu-upgrades" };
  // Each brick's move, as the old badge's tooltip named them; a major says it needs acknowledgement first.
  const moves = upgrade.title.split("\n").filter(Boolean).join(", ");
  return {
    label: upgrade.label,
    description: upgrade.major ? `Needs acknowledgement before it deploys: ${moves}` : moves,
    status: upgrade.major ? "warn" : "info",
    icon: ArrowCircleUpIcon,
    onSelect: onOpenUpgrades,
    testId: "env-menu-upgrades",
    data: { "data-upgrade-kind": upgrade.kind },
  };
}

export function EnvironmentChip({
  selected,
  onSelect,
  environments,
  sandbox,
  upgrade,
  currentRevision,
  syncStatus = "Saved",
  ready,
  issueCount,
  issuesOpen,
  needs = [],
  promoteDisabledReason,
  onOpenUpgrades,
  onOpenDrift,
  onOpenHistory,
  onToggleIssues,
  onMoveToByoc,
  triggerRef,
}: EnvironmentChipProps) {
  const summary = summarizeEnvironment(selected, environments, sandbox, currentRevision);
  const drift = hasDrift(environments, currentRevision);
  const sections: EnvironmentSection[] = [
    { group: "Sandbox", items: sandboxSection(sandbox, promoteDisabledReason, onMoveToByoc) },
    { group: "Upgrades", items: [upgradeItem(upgrade, onOpenUpgrades)] },
    {
      group: "Drift",
      items: [
        drift
          ? {
              label: "Drift found",
              description: "A live environment differs from its revision",
              status: "warn",
              icon: WarningIcon,
              onSelect: onOpenDrift,
              testId: "env-menu-drift",
            }
          : { label: "No drift", description: "Live environments match their revisions", status: "ok", testId: "env-menu-drift" },
      ],
    },
    {
      group: "Revision",
      items: [
        {
          label: `Current revision r${currentRevision}`,
          description: "Open History",
          icon: ClockCounterClockwiseIcon,
          onSelect: onOpenHistory,
          testId: "env-menu-revision",
        },
      ],
    },
    {
      group: "Readiness",
      items: [
        {
          label: ready ? "Ready" : `${issueCount} ${issueCount === 1 ? "issue" : "issues"}`,
          description: issuesOpen ? "Close the issues list" : ready ? "No issues found; open the checks" : "Open the issues list",
          status: ready ? "ok" : "warn",
          icon: ListChecksIcon,
          onSelect: onToggleIssues,
          testId: "env-menu-readiness",
        },
        ...needs.map((need, index): MenuAction => ({
          label: need.sentence,
          description: need.fix,
          status: "warn",
          icon: WarningIcon,
          onSelect: need.onFix,
          testId: `env-menu-need-${index}`,
        })),
      ],
    },
  ];
  return (
    <EnvironmentSwitcher
      environments={environmentOptions(environments, sandbox, currentRevision)}
      value={selected}
      onValueChange={onSelect}
      liveRevision={summary.liveRevision}
      changes={summary.changes}
      status={summary.status}
      sync={SYNC_MARKER[syncStatus]}
      sections={sections}
      triggerRef={triggerRef}
      triggerData={{
        "data-testid": "env-chip",
        "data-env": selected,
        "data-current-revision": `r${currentRevision}`,
        "data-live-revision": summary.liveRevision === null ? "" : `r${summary.liveRevision}`,
        "data-sync": syncStatus.toLowerCase(),
      }}
    />
  );
}
