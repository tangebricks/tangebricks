import { ArrowSquareOutIcon, ArrowClockwiseIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { BRICK_ABOUT_COPY, BRICK_CARD_COPY, BRICK_UPGRADES_COPY } from "../../copy/bricks.ts";
import { errorText } from "../../copy/errors.ts";
import { plainMaturityReason } from "../../components/tier-blockers.ts";
import { brickUpgrade, useEnvironmentUpgrades } from "../../data/upgrades.ts";
import type { UpgradeEnvironment } from "../../data/upgrades.ts";
import { openDeploysUpgrades } from "../../shell/open-upgrades.ts";
import type { CatalogBrickManifest } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ChipList } from "../../ui/chip-list.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import { cardMaturity } from "./brick-face.ts";

// Story 10.5 (EXPERIENCE.md Bricks; the epic's R3): the brick inspector's About and Upgrades tabs. About says what the
// brick is for, its maturity with the reason, its version, and what it provides, requires and migrates. Upgrades shows,
// for Preview and Production, the move the next deploy makes to this brick (patch, minor or major, and its release
// notes) from the environment upgrades API; applying it stays in the deploy plan. Story 11.23: "See upgrades on Deploys"
// opens the Deploys page's Upgrades section (every environment's upgrades, and Review into the deploy plan).

/** A hairline-labelled inspector section (component-specs 11). */
export function InspectorSection({ title, children, testId, id }: { title: string; children: ReactNode; testId?: string; id?: string }) {
  return (
    <section
      id={id}
      data-testid={testId}
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded border-t border-border-1 pt-4 first:border-t-0 first:pt-0"
    >
      <h3 className="type-caption text-text-muted">{title}</h3>
      {children}
    </section>
  );
}

const TIER_STATUS: Record<"production" | "beta" | "experimental" | "unverified", Status> = {
  production: "ok",
  beta: "info",
  experimental: "warn",
  unverified: "neutral",
};

export function BrickAbout({ manifest }: { manifest: CatalogBrickManifest }) {
  const tier = cardMaturity(manifest) ?? "production";
  const reason = plainMaturityReason(manifest.ui?.maturityReason) || BRICK_ABOUT_COPY.maturityReason[tier];
  return (
    <div data-testid="brick-about" className="flex min-w-0 flex-col gap-5">
      <InspectorSection title={BRICK_ABOUT_COPY.sections.purpose}>
        <p className="type-body text-text-primary">{manifest.ui?.summary || BRICK_ABOUT_COPY.noSummary}</p>
      </InspectorSection>
      <InspectorSection title={BRICK_ABOUT_COPY.sections.maturity} testId="brick-about-maturity">
        <div className="flex min-w-0 flex-col items-start gap-2">
          <Tag status={TIER_STATUS[tier]}>{BRICK_CARD_COPY.maturity[tier]}</Tag>
          <p data-testid="inspector-brick-maturity-reason" className="type-body text-text-secondary">
            {reason}
          </p>
        </div>
      </InspectorSection>
      <InspectorSection title={BRICK_ABOUT_COPY.sections.version}>
        <p data-testid="brick-about-version" className="type-body text-text-primary tabular-nums">
          {BRICK_ABOUT_COPY.version(manifest.version)}
        </p>
      </InspectorSection>
      <InspectorSection title={BRICK_ABOUT_COPY.sections.provides} testId="brick-about-capabilities">
        {manifest.provides.length > 0 ? (
          <ChipList label={BRICK_ABOUT_COPY.provides} items={manifest.provides} mono />
        ) : (
          <p className="type-body text-text-secondary">{BRICK_ABOUT_COPY.providesNothing}</p>
        )}
        {manifest.requires.length > 0 ? (
          <ChipList label={BRICK_ABOUT_COPY.requires} items={manifest.requires} mono />
        ) : (
          <p className="type-body text-text-secondary">{BRICK_ABOUT_COPY.requiresNothing}</p>
        )}
        {manifest.migrations.length > 0 ? <ChipList label={BRICK_ABOUT_COPY.migrations} items={manifest.migrations} mono /> : null}
      </InspectorSection>
    </div>
  );
}

const UPGRADE_STATUS: Record<"patch" | "minor" | "major", Status> = { patch: "neutral", minor: "info", major: "warn" };

function EnvironmentUpgrade({ project, orgId, envName, brickId }: { project: string; orgId: string | null; envName: UpgradeEnvironment; brickId: string }) {
  const query = useEnvironmentUpgrades(project, envName, { orgId });
  const env = BRICK_UPGRADES_COPY.environments[envName];
  let body: ReactNode;
  if (query.isPending) {
    body = (
      <Loading label={BRICK_UPGRADES_COPY.loading(env)}>
        <Skeleton shape="row" className="w-2/3" />
      </Loading>
    );
  } else if (query.isError) {
    body = (
      <Callout
        variant="danger"
        title={BRICK_UPGRADES_COPY.failed(env)}
        action={{ label: BRICK_UPGRADES_COPY.retry, icon: ArrowClockwiseIcon, onClick: () => void query.refetch() }}
      >
        {errorText((query.error as { code?: string } | null)?.code ?? null)}
      </Callout>
    );
  } else {
    const upgrade = brickUpgrade(query.data, brickId);
    if (upgrade.state === "not-deployed") body = <p className="type-body text-text-secondary">{BRICK_UPGRADES_COPY.notDeployed(env)}</p>;
    else if (upgrade.state === "brick-not-deployed") body = <p className="type-body text-text-secondary">{BRICK_UPGRADES_COPY.brickNotDeployed(env)}</p>;
    else if (upgrade.state === "retired") body = <p className="type-body text-text-secondary">{BRICK_UPGRADES_COPY.retired(env)}</p>;
    else if (upgrade.state === "current") body = <p className="type-body text-text-secondary">{BRICK_UPGRADES_COPY.current(env)}</p>;
    else if (upgrade.state === "downgrade")
      body = <p className="type-body text-text-secondary">{BRICK_UPGRADES_COPY.downgrade(env, upgrade.from, upgrade.to)}</p>;
    else {
      body = (
        <div data-upgrade-kind={upgrade.kind} className="flex min-w-0 flex-col gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Tag status={UPGRADE_STATUS[upgrade.kind]}>{BRICK_UPGRADES_COPY.kindTag(BRICK_UPGRADES_COPY.kind[upgrade.kind])}</Tag>
            <span className="type-mono text-text-primary" aria-label={BRICK_UPGRADES_COPY.moveLabel(upgrade.from, upgrade.to)}>
              {BRICK_UPGRADES_COPY.move(upgrade.from, upgrade.to)}
            </span>
          </div>
          {upgrade.needsAcknowledgement ? <p className="type-caption text-status-warn">{BRICK_UPGRADES_COPY.major}</p> : null}
          <ul data-testid={`brick-upgrade-notes-${envName}`} aria-label={BRICK_UPGRADES_COPY.notes(upgrade.to)} className="flex min-w-0 flex-col gap-2">
            {(upgrade.notes.length > 0 ? upgrade.notes : [{ version: upgrade.to, notes: null }]).map((n) => (
              <li key={n.version} className="flex min-w-0 flex-col gap-1">
                <span className="type-label text-text-secondary">{BRICK_UPGRADES_COPY.notes(n.version)}</span>
                {/* Release notes are markdown from the brick's changelog: shown as text, never as markup. */}
                <p className="type-body break-words whitespace-pre-wrap text-text-primary">{n.notes ?? BRICK_UPGRADES_COPY.noNotes(n.version)}</p>
              </li>
            ))}
          </ul>
          <div>
            <Button size="dense" icon={ArrowSquareOutIcon} data-testid={`brick-upgrade-open-deploy-${envName}`} onClick={openDeploysUpgrades}>
              {BRICK_UPGRADES_COPY.openDeploy}
            </Button>
          </div>
        </div>
      );
    }
  }
  return (
    <InspectorSection title={env} testId={`brick-upgrade-${envName}`}>
      {body}
    </InspectorSection>
  );
}

export function BrickUpgrades({ project, orgId, brickId }: { project: string; orgId: string | null; brickId: string }) {
  return (
    <div data-testid="brick-upgrades" className="flex min-w-0 flex-col gap-5">
      <p className="type-caption text-text-secondary">{BRICK_UPGRADES_COPY.intro}</p>
      <EnvironmentUpgrade project={project} orgId={orgId} envName="preview" brickId={brickId} />
      <EnvironmentUpgrade project={project} orgId={orgId} envName="production" brickId={brickId} />
    </div>
  );
}
