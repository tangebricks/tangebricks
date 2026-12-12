import { CaretDownIcon, CloudSlashIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ComponentPropsWithRef, Ref } from "react";
import { useMergedRef, useTruncated } from "./lib/hooks.ts";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Menu } from "./menu.tsx";
import type { MenuAction } from "./menu.tsx";
import { StatusDot } from "./tag.tsx";
import type { Status } from "./tag.tsx";
import { Tooltip } from "./tooltip.tsx";

// Environment switcher (component-specs 20; DESIGN.md Components: Top bar, the environment chip): a sunk chip that
// shows the chosen environment's name and live revision, then "3 changes not live yet", "Up to date" or "Not deployed",
// on one line. It opens a menu that lists Preview, Production and Sandbox, each with its own state; choosing one calls
// `onValueChange`. More sections can follow the environments (the top bar puts its environment signals there). The
// chip never wraps: it truncates with an ellipsis, and the full text shows in a tooltip while it is cut off.
// Props and callbacks only.
//
// Story 7.9: the chip also carries the sync status. Saved shows nothing extra; Saving adds a still dot and "Saving…"
// (no spinner, nothing moves); Offline adds a cloud-off icon and "Offline". The marker sits outside the truncated text,
// so a narrow chip never cuts it off, and it is part of the chip's name.

/** The chip's sync marker: none while saved. */
export type SyncMarker = "saving" | "offline";

const SYNC_TEXT: Record<SyncMarker, string> = { saving: "Saving…", offline: "Offline" };

export type EnvironmentId = "preview" | "production" | "sandbox";

export interface EnvironmentOption {
  id: EnvironmentId;
  /** "Preview", "Production", "Sandbox". */
  name: string;
  /** The colour of its dot; `state` says the same in words. */
  status: Status;
  /** Its state in a few words: "Live at r12, up to date", "Not deployed", "Running, 5 days left". */
  state: string;
  /** Makes it unselectable and says why. */
  disabledReason?: string;
}

export interface EnvironmentSection {
  /** The section's label ("Sandbox", "Readiness"). */
  group: string;
  items: MenuAction[];
}

export interface EnvironmentSwitcherProps {
  environments: EnvironmentOption[];
  value: EnvironmentId;
  onValueChange: (id: EnvironmentId) => void;
  /** The chosen environment's live revision; null when nothing is live there. */
  liveRevision: number | null;
  /** The line after the revision: "3 changes not live yet", "Up to date" or "Not deployed". */
  changes: string;
  /** The chip's dot: ok when up to date, warn when changes are not live, neutral when not deployed. */
  status: Status;
  /** Story 7.9: "saving" or "offline"; leave it out while everything is saved. */
  sync?: SyncMarker;
  /** Sections below the environments, each a label and its items. */
  sections?: EnvironmentSection[];
  /** The chip itself, so a dialog opened from the menu can return focus to it. */
  triggerRef?: Ref<HTMLButtonElement>;
  /** `data-*` attributes on the chip. */
  triggerData?: Record<`data-${string}`, string>;
  /** Layout classes only. */
  className?: string;
}

interface ChipProps extends Omit<ComponentPropsWithRef<"button">, "children" | "className"> {
  name: string;
  liveRevision: number | null;
  changes: string;
  status: Status;
  sync?: SyncMarker;
  className?: string;
}

/** The chip: a trigger that takes the menu's props and ref, with its full text in a tooltip while it is cut off. */
function Chip({ name, liveRevision, changes, status, sync, className, ref, ...props }: ChipProps) {
  const [label, setLabel] = useState<HTMLSpanElement | null>(null);
  const revision = liveRevision === null ? null : `r${liveRevision}`;
  const text = [name, revision, changes, sync ? SYNC_TEXT[sync] : null].filter(Boolean).join(" · ");
  const truncated = useTruncated(label, text);
  const own = useMergedRef(ref);
  return (
    <Tooltip content={text} disabled={!truncated}>
      <button
        {...props}
        ref={own}
        type="button"
        data-slot="environment-chip"
        className={cn(
          "inline-flex h-control-height max-w-full min-w-0 shrink items-center gap-2 rounded elev-sunk px-2.5 whitespace-nowrap select-none",
          "hover:ring-1 hover:ring-border-2 data-popup-open:ring-1 data-popup-open:ring-border-3",
          HOVER_MOTION,
          FOCUS_RING,
          className,
        )}
      >
        <StatusDot status={status} />
        <span ref={setLabel} className="min-w-0 truncate">
          <span className="sr-only">Environment: </span>
          <span className="type-label text-text-primary">{name}</span>
          {revision ? (
            <>
              <span aria-hidden="true" className="type-caption text-text-muted">
                {" · "}
              </span>
              <span className="type-mono text-text-secondary">{revision}</span>
            </>
          ) : null}
          <span aria-hidden="true" className="type-caption text-text-muted">
            {" · "}
          </span>
          <span className="type-caption text-text-secondary">{changes}</span>
        </span>
        {sync ? (
          <span data-testid="sync-status-marker" data-sync={sync} className="flex shrink-0 items-center gap-1.5">
            <span aria-hidden="true" className="type-caption text-text-muted">
              ·
            </span>
            {sync === "offline" ? <CloudSlashIcon size={16} aria-hidden="true" className="shrink-0 text-status-warn" /> : <StatusDot status="info" />}
            <span className="type-caption text-text-primary">{SYNC_TEXT[sync]}</span>
          </span>
        ) : null}
        <CaretDownIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
      </button>
    </Tooltip>
  );
}

export function EnvironmentSwitcher({
  environments,
  value,
  onValueChange,
  liveRevision,
  changes,
  status,
  sync,
  sections = [],
  triggerRef,
  triggerData,
  className,
}: EnvironmentSwitcherProps) {
  const chosen = environments.find((env) => env.id === value) ?? environments[0];
  return (
    <Menu
      trigger={
        <Chip
          {...triggerData}
          ref={triggerRef}
          name={chosen?.name ?? value}
          liveRevision={liveRevision}
          changes={changes}
          status={status}
          sync={sync}
          className={className}
        />
      }
      items={[
        {
          radioGroup: "Environment",
          value,
          onValueChange: (next) => onValueChange(next as EnvironmentId),
          options: environments.map((env) => ({
            value: env.id,
            label: env.name,
            description: env.state,
            status: env.status,
            disabledReason: env.disabledReason,
            testId: `environment-option-${env.id}`,
          })),
        },
        ...sections.flatMap((section) => [
          { separator: true as const, key: `before-${section.group}` },
          { group: section.group, items: section.items },
        ]),
      ]}
    />
  );
}
