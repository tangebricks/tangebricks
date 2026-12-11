import { FlaskIcon, GlobeIcon, TestTubeIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import type { EnvironmentsPayload } from "../../data/environments.ts";
import type { useEnvironmentHealth } from "../../data/health.ts";
import { DEPLOYS_COPY, environmentName } from "../../copy/deploys.ts";
import { PHONE_DEPLOYS_COPY as COPY } from "../../copy/phone-deploys.ts";
import {
  DEPLOY_ENVIRONMENTS,
  environmentHealth,
  environmentMeta,
  isDeployed,
  sandboxHealth,
  sandboxMeta,
  sandboxRevision,
} from "../../pages/_shared/deploy-face.ts";
import type { DeployEnvironment, HealthFace } from "../../pages/_shared/deploy-face.ts";
import { cn } from "../../ui/lib/utils.ts";
import { phoneMeta } from "./phone-meta.ts";
import { Link } from "../../ui/link.tsx";
import { StatusDot, Tag } from "../../ui/tag.tsx";

// Story 12.13 (EXPERIENCE.md Deploys; component-specs 9 at 390px): the three environment cards, stacked. Each shows its
// name, what it is for, its health dot and word, the revision it runs in large mono and the meta line. The name is a link
// that shows that environment's deploys (`?env=`, Preview omitted, as the desktop page writes it); the router marks the
// shown one current. No action: deploy and roll back are on the desktop page.
// Story 13.5 (audit P2-9): a card that runs nothing says "Not deployed" once, as its health word: no "None" revision and
// no meta line repeating it.

/** The phone's Retry: a refetch, which the route guard allows. */
export const RETRY = { "data-phone-action": "retry" } as const;

const ICONS: Record<DeployEnvironment, Icon> = { production: GlobeIcon, preview: TestTubeIcon, sandbox: FlaskIcon };

type ProjectDeployEnvironmentRecord = EnvironmentsPayload["environments"][number];
type StudioSandboxSummaryPayload = NonNullable<EnvironmentsPayload["sandbox"]>;

interface HealthRead {
  data?: ReturnType<typeof useEnvironmentHealth>["data"];
  isError: boolean;
  isPending: boolean;
}

interface CardFace {
  health: HealthFace;
  revision: number | null;
  live: boolean;
  meta: string[];
}

function faceOf(
  env: DeployEnvironment,
  records: Partial<Record<"preview" | "production", ProjectDeployEnvironmentRecord>>,
  sandbox: StudioSandboxSummaryPayload | null,
  health: Record<"preview" | "production", HealthRead>,
  currentRevision: number | null,
  now: number,
): CardFace {
  if (env === "sandbox") {
    const rev = sandboxRevision(sandbox);
    return { health: sandboxHealth(sandbox), revision: rev, live: rev !== null && sandbox?.status === "active", meta: phoneMeta(sandboxMeta(sandbox)) };
  }
  const record = records[env];
  return {
    health: environmentHealth(record, health[env]),
    revision: isDeployed(record) ? record.deployedRev : null,
    live: isDeployed(record),
    meta: phoneMeta(environmentMeta(record, currentRevision, now)),
  };
}

export interface EnvironmentCardsPhoneProps {
  project: string;
  selected: DeployEnvironment;
  records: Partial<Record<"preview" | "production", ProjectDeployEnvironmentRecord>>;
  sandbox: StudioSandboxSummaryPayload | null;
  health: Record<"preview" | "production", HealthRead>;
  currentRevision: number | null;
  now: number;
}

export function EnvironmentCardsPhone({ project, selected, records, sandbox, health, currentRevision, now }: EnvironmentCardsPhoneProps) {
  return (
    <ul aria-label={DEPLOYS_COPY.environmentsLabel} className="flex min-w-0 flex-col gap-3 px-4">
      {DEPLOY_ENVIRONMENTS.map((env) => {
        const name = environmentName(env);
        const face = faceOf(env, records, sandbox, health, currentRevision, now);
        const Icon = ICONS[env];
        const shown = selected === env;
        return (
          <li
            key={env}
            data-testid={`phone-deploys-card-${env}`}
            data-selected={shown ? "true" : "false"}
            className={cn("flex min-w-0 flex-col gap-2 rounded-md px-4 py-3", shown ? "elev-lit" : "elev-1")}
          >
            <div className="flex min-w-0 items-center gap-2">
              <Icon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
              <h2 className="min-w-0 flex-1 type-label">
                {/* A flex box, not inline text, so the 44px touch minimum (styles.css, :root[data-touch]) applies to it. */}
                <Link
                  className="flex min-w-0 items-center"
                  to="/p/$project/deploys"
                  params={{ project }}
                  search={{ env: env === "preview" ? undefined : env }}
                  activeOptions={{ explicitUndefined: true }}
                  aria-label={COPY.showHistory(name)}
                  data-testid={`phone-deploys-show-${env}`}
                >
                  <span className="truncate">{name}</span>
                </Link>
              </h2>
              {shown ? <Tag status="info">{COPY.shown}</Tag> : null}
            </div>
            <p className="type-caption text-text-secondary">{DEPLOYS_COPY.purpose[env]}</p>
            <div className="flex min-w-0 items-end justify-between gap-3">
              {face.revision !== null ? (
                <p className="flex min-w-0 flex-col gap-0.5">
                  <span className="sr-only">{DEPLOYS_COPY.revisionLabel} </span>
                  <span
                    data-testid={`phone-deploys-revision-${env}`}
                    className={cn("type-mono-stat tabular-nums", face.live ? "text-text-primary" : "text-text-muted")}
                  >
                    {DEPLOYS_COPY.revision(face.revision)}
                  </span>
                </p>
              ) : null}
              <span data-testid={`phone-deploys-health-${env}`} className="ml-auto inline-flex shrink-0 items-center gap-1.5 type-caption text-text-secondary">
                <StatusDot status={face.health.status} />
                {face.health.word}
              </span>
            </div>
            {face.meta.length > 0 ? <p className="type-caption text-text-secondary">{face.meta.join(" · ")}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}
