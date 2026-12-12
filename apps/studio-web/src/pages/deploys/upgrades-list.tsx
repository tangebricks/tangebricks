import { ArrowClockwiseIcon, ArrowSquareOutIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { DEPLOYS_UPGRADES_COPY as COPY, environmentName } from "../../copy/deploys.ts";
import { errorText } from "../../copy/errors.ts";
import type { Permission } from "../../data/permissions.ts";
import { brickUpgrade, useEnvironmentUpgrades } from "../../data/upgrades.ts";
import type { UpgradeEnvironment } from "../../data/upgrades.ts";
import { openDeploy } from "../../shell/open-deploy.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";

// Story 11.23 (EXPERIENCE.md Deploys; AD-7, AD-13; R4): the Deploys page's Upgrades section. For Preview and Production,
// the brick upgrades the next deploy would bring (brick, patch, minor or major, the versions and the release notes) from
// the environment upgrades API (src/data/upgrades.ts). Review opens the deploy plan sheet at its Upgrades (story 11.4),
// where they are acknowledged and applied; it asks for `deploy`, and the shell asks again. A viewer reads the list and
// sees why there is no Review. The environment chip's Upgrades line and the brick inspector's link open this section.

const KIND_STATUS: Record<"patch" | "minor" | "major", Status> = { patch: "neutral", minor: "info", major: "warn" };

interface UpgradeRow {
  id: string;
  kind: "patch" | "minor" | "major";
  from: string;
  to: string;
  notes: Array<{ version: string; notes: string | null }>;
  needsAcknowledgement: boolean;
}

function EnvironmentUpgrades({
  project,
  orgId,
  envName,
  deployed,
  deployGate,
}: {
  project: string;
  orgId: string | null;
  envName: UpgradeEnvironment;
  deployed: boolean;
  deployGate: Permission;
}) {
  const query = useEnvironmentUpgrades(project, envName, { orgId, enabled: deployed });
  const env = environmentName(envName);
  const rows: UpgradeRow[] = [];
  let body: ReactNode;
  if (!deployed) {
    body = <p className="type-body text-text-secondary">{COPY.notDeployed(env)}</p>;
  } else if (query.isPending) {
    body = (
      <Loading label={COPY.loading(env)}>
        <Skeleton shape="row" className="w-2/3" />
      </Loading>
    );
  } else if (query.isError) {
    body = (
      <Callout variant="danger" title={COPY.failed(env)} action={{ label: COPY.retry, icon: ArrowClockwiseIcon, onClick: () => void query.refetch() }}>
        {errorText((query.error as { code?: string } | null)?.code ?? null)}
      </Callout>
    );
  } else if (!query.data.deployed) {
    body = <p className="type-body text-text-secondary">{COPY.notDeployed(env)}</p>;
  } else {
    const payload = query.data;
    for (const move of payload.bricks) {
      const upgrade = brickUpgrade(payload, move.id);
      if (upgrade.state === "upgrade") rows.push({ id: move.id, ...upgrade });
    }
    const downgrades = (payload.downgrades ?? payload.bricks.filter((b) => b.kind === "downgrade")).map((b) => b.id);
    body = (
      <>
        {rows.length === 0 ? <p className="type-body text-text-secondary">{COPY.none(env)}</p> : null}
        {rows.length > 0 ? (
          <ul aria-label={COPY.listLabel(env)} className="flex min-w-0 flex-col divide-y divide-border-1">
            {rows.map((row) => (
              <li
                key={row.id}
                data-testid={`deploys-upgrade-${envName}-${row.id}`}
                data-upgrade-kind={row.kind}
                className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="type-mono text-text-primary">{row.id}</span>
                  <Tag status={KIND_STATUS[row.kind]}>{COPY.kind[row.kind]}</Tag>
                  <span className="type-mono text-text-secondary" aria-label={COPY.moveLabel(row.from, row.to)}>
                    {COPY.move(row.from, row.to)}
                  </span>
                </div>
                {row.needsAcknowledgement ? <p className="type-caption text-status-warn">{COPY.needsAck}</p> : null}
                <ul data-testid={`deploys-upgrade-notes-${envName}-${row.id}`} aria-label={COPY.notesLabel(row.id)} className="flex min-w-0 flex-col gap-2">
                  {(row.notes.length > 0 ? row.notes : [{ version: row.to, notes: null }]).map((n) => (
                    <li key={n.version} className="flex min-w-0 flex-col gap-1">
                      <span className="type-label text-text-secondary">{COPY.notes(n.version)}</span>
                      {/* Release notes are markdown from the brick's changelog: shown as text, never as markup. */}
                      <p className="type-body break-words whitespace-pre-wrap text-text-primary">{n.notes ?? COPY.noNotes(n.version)}</p>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        ) : null}
        {downgrades.length > 0 ? <p className="type-caption text-text-secondary">{COPY.downgrades(downgrades.join(", "))}</p> : null}
      </>
    );
  }
  const headingId = `deploys-upgrades-${envName}-heading`;
  const showReview = rows.length > 0 && deployGate.allowed;
  // Review gets focus back when the deploy plan closes. A deploy that applies every upgrade takes the Review away (the
  // list loads again): then focus goes to this environment's Upgrades, never to the page's body. The sheet asks where at
  // close time (Review still opened it, or is already gone); a Review that goes while it has focus moves it here too.
  const reviewRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const reviewHadFocus = useRef(false);
  const returnFocus = useCallback(() => reviewRef.current ?? headingRef.current, []);
  useEffect(() => {
    if (showReview || !reviewHadFocus.current) return;
    reviewHadFocus.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) headingRef.current?.focus();
  }, [showReview]);
  return (
    <section
      aria-labelledby={headingId}
      data-testid={`deploys-upgrades-${envName}`}
      data-count={rows.length}
      className="flex min-w-0 flex-col gap-3 rounded-md p-4 elev-1"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 id={headingId} ref={headingRef} tabIndex={-1} className="type-label text-text-primary outline-hidden">
            {env}
          </h3>
          {rows.length > 0 ? <Tag status={rows.some((r) => r.kind === "major") ? "warn" : "info"}>{COPY.count(rows.length)}</Tag> : null}
        </div>
        {showReview ? (
          <Button
            ref={reviewRef}
            size="dense"
            icon={ArrowSquareOutIcon}
            data-testid={`deploys-upgrades-review-${envName}`}
            onFocus={() => (reviewHadFocus.current = true)}
            onClick={() => openDeploy({ project, envName, section: "upgrades", returnFocus })}
          >
            {COPY.review(env)}
          </Button>
        ) : null}
      </div>
      {body}
    </section>
  );
}

export function UpgradesList({
  project,
  orgId,
  deployed,
  deployGate,
  focus,
  onFocused,
}: {
  project: string;
  orgId: string | null;
  /** Which environments have a deploy (nothing to upgrade, and nothing asked, without one). */
  deployed: Record<UpgradeEnvironment, boolean>;
  deployGate: Permission;
  /** Opened at this section (`section=upgrades`): scrolled to and focused once, then `onFocused`. */
  focus: boolean;
  onFocused: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!focus) return;
    const heading = headingRef.current;
    heading?.scrollIntoView?.({ block: "start" });
    heading?.focus({ preventScroll: true });
    onFocused();
  }, [focus, onFocused]);

  return (
    <section aria-labelledby="deploys-upgrades-heading" data-testid="deploys-upgrades" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
        <h2 id="deploys-upgrades-heading" ref={headingRef} tabIndex={-1} className="type-label text-text-secondary outline-hidden">
          {COPY.title}
        </h2>
        {deployGate.allowed ? null : (
          <span data-testid="deploys-upgrades-read-only" className="inline-flex min-w-0 items-center gap-1.5 type-caption text-text-secondary">
            <LockSimpleIcon size={14} aria-hidden="true" className="shrink-0" />
            <span>{deployGate.reason}</span>
          </span>
        )}
      </div>
      <p className="type-caption text-text-secondary">{COPY.description}</p>
      <div className="grid min-w-0 grid-cols-2 gap-3">
        {(["preview", "production"] as const).map((envName) => (
          <EnvironmentUpgrades key={envName} project={project} orgId={orgId} envName={envName} deployed={deployed[envName]} deployGate={deployGate} />
        ))}
      </div>
    </section>
  );
}
