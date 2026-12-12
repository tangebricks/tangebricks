import { useId } from "react";
import type { Ref } from "react";
import type { UpgradeReviewBrickPayload, UpgradeReviewPayload } from "../api.ts";
import { UPGRADE_REVIEW_COPY as COPY } from "../copy/deploys.ts";
import { Tag } from "../ui/tag.tsx";

// Story 6.3: the upgrade review. Before a builder previews an upgrade, Studio shows for each brick whose version moves:
// the version change (and a major's acknowledgement), the brick's release notes for the versions it gains, the
// migrations it adds (a destructive one flagged, and still blocked until confirmed in the deploy plan), and the settings
// that change or need a value. Release notes are the changelog's markdown, shown as text: never rendered as HTML.
// Story 11.4: drawn with the ui tokens and worded by src/copy/deploys.ts, inside the deploy plan sheet's Upgrades section
// (the review dialog of the environment chip is gone: the chip opens the sheet at that section).

function formatValue(value: unknown): string {
  return value === undefined ? "(none)" : JSON.stringify(value);
}

function settingLine(s: UpgradeReviewBrickPayload["settings"][number]): string {
  switch (s.change) {
    case "added":
      // Story 6.17: an upgradeDefault keeps this app's old behaviour; new apps get another default.
      return s.newAppsDefault !== undefined
        ? `added, set to ${formatValue(s.to)} for this app to keep its behaviour (new apps default to ${formatValue(s.newAppsDefault)})`
        : `added, default ${formatValue(s.to)}`;
    case "removed":
      return `removed (was ${formatValue(s.from)})`;
    case "changed":
      return `changes from ${formatValue(s.from)} to ${formatValue(s.to)}`;
    case "default-changed":
      return `default changes from ${formatValue(s.from)} to ${formatValue(s.to)}`;
    case "invalid":
      return `${formatValue(s.from)} is refused by the new version${s.problem ? ` (${s.problem})` : ""}`;
    default:
      return `has no value${s.problem ? ` (${s.problem})` : ""}`;
  }
}

/** Whether a major's acknowledgement was given: by the review itself, or by what the sheet already sent. */
function isAcknowledged(brick: UpgradeReviewBrickPayload, acknowledged: readonly string[]): boolean {
  if (!brick.acknowledgement) return false;
  return brick.acknowledgement.acknowledged || acknowledged.includes(brick.acknowledgement.key) || acknowledged.includes(`${brick.id}@${brick.to}`);
}

export interface UpgradeReviewProps {
  review: UpgradeReviewPayload | null | undefined;
  /** Acknowledgements already sent from the surrounding sheet (shown as given). */
  acknowledged?: readonly string[];
  testIdPrefix: string;
  id?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  /**
   * What the review describes: the build a loaded deploy plan deploys ("plan"), or the next new revision assembled from
   * Studio's catalog ("next-revision", before a plan has loaded, or from a Studio whose plan carries none).
   */
  source?: "plan" | "next-revision";
}

const LABEL = "type-label text-text-secondary";
const LINE = "type-caption text-text-secondary";

export function UpgradeReview({ review, acknowledged = [], testIdPrefix, id, headingRef, source = "next-revision" }: UpgradeReviewProps) {
  const headingId = useId();
  const bricks = review?.bricks ?? [];
  if (bricks.length === 0) return null;
  const p = `${testIdPrefix}-upgrade-review`;
  return (
    <section id={id} aria-labelledby={headingId} data-testid={p} className="flex min-w-0 flex-col gap-3">
      <h4 id={headingId} ref={headingRef} tabIndex={-1} className="type-h3 text-text-primary outline-hidden">
        {COPY.title(source, bricks.length)}
      </h4>
      <p data-testid={`${p}-source`} data-source={source} className="type-body text-text-secondary">
        {COPY.source(source)}
      </p>
      <ul className="flex min-w-0 flex-col gap-3">
        {bricks.map((b) => {
          const acked = isAcknowledged(b, acknowledged);
          return (
            <li key={b.id} data-testid={`${p}-brick-${b.id}`} className="flex min-w-0 flex-col gap-3 rounded-md elev-sunk px-4 py-3">
              <h5 className="flex min-w-0 flex-wrap items-center gap-2 type-body font-medium text-text-primary">
                <span data-testid={`${p}-version-${b.id}`} className="font-mono">
                  {COPY.move(b.id, b.from, b.to, b.kind)}
                </span>
                {b.acknowledgement ? (
                  <span data-testid={`${p}-ack-${b.id}`} data-acknowledged={acked ? "true" : "false"}>
                    <Tag status={acked ? "ok" : "warn"}>{acked ? COPY.acknowledged(b.acknowledgement.key) : COPY.needsAck(b.acknowledgement.key)}</Tag>
                  </span>
                ) : null}
              </h5>

              <div data-testid={`${p}-notes-${b.id}`} className="flex min-w-0 flex-col gap-1">
                <p className={LABEL}>{COPY.notes}</p>
                {b.changelog.map((entry) =>
                  entry.notes ? (
                    <div key={entry.version} data-testid={`${p}-notes-${b.id}-${entry.version}`} className="flex min-w-0 flex-col gap-0.5">
                      <p className="font-mono type-caption text-text-secondary">{entry.version}</p>
                      {/* plain text, as written in the brick's changelog: React renders it as text, never as markup */}
                      <p className="max-h-code-block-height overflow-y-auto type-body break-words whitespace-pre-wrap text-text-primary">{entry.notes}</p>
                    </div>
                  ) : (
                    <p key={entry.version} data-testid={`${p}-notes-${b.id}-${entry.version}`} className={LINE}>
                      {COPY.noNotes(entry.version)}
                    </p>
                  ),
                )}
              </div>

              <div data-testid={`${p}-migrations-${b.id}`} className="flex min-w-0 flex-col gap-1">
                <p className={LABEL}>{COPY.migrations}</p>
                {b.migrations === null ? (
                  <p className={LINE}>{COPY.migrationsUnknown(b.to)}</p>
                ) : b.migrations.length === 0 ? (
                  <p className={LINE}>{COPY.noMigrations}</p>
                ) : (
                  <ul className="flex min-w-0 flex-col gap-1">
                    {b.migrations.map((m) => (
                      <li
                        key={m.name}
                        data-testid={`${p}-migration-${m.name}`}
                        data-destructive={m.destructive ? "true" : "false"}
                        className="flex min-w-0 flex-col gap-0.5"
                      >
                        <span className="font-mono type-caption text-text-primary">{m.name}</span>
                        {m.destructive ? <span className="type-caption text-status-danger">{COPY.destructive(m.destructive)}</span> : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div data-testid={`${p}-settings-${b.id}`} className="flex min-w-0 flex-col gap-1">
                <p className={LABEL}>{COPY.settings}</p>
                {b.settingsUnknown ? (
                  <p className={LINE}>{COPY.settingsUnknown(b.to)}</p>
                ) : b.settings.length === 0 && b.settingErrors.length === 0 ? (
                  <p className={LINE}>{COPY.noSettings}</p>
                ) : (
                  <ul className="flex min-w-0 flex-col gap-1">
                    {b.settings.map((s) => (
                      <li
                        key={s.setting}
                        data-testid={`${p}-setting-${b.id}-${s.setting}`}
                        data-change={s.change}
                        className="flex min-w-0 flex-wrap items-center gap-1.5 type-caption text-text-primary"
                      >
                        <span>
                          <code className="font-mono">{s.setting}</code>: {settingLine(s)}
                        </span>
                        {s.needsValue ? <Tag status="warn">{COPY.needsValue}</Tag> : null}
                      </li>
                    ))}
                    {b.settingErrors.map((e) => (
                      <li key={e} className="type-caption text-status-danger">
                        {COPY.refused(e)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
