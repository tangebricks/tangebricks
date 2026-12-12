import { SealCheckIcon } from "@phosphor-icons/react";
import { useId } from "react";
import type { Ref } from "react";
import type { UpgradeRefusalPayload } from "../api.ts";
import { UPGRADE_ACK_COPY as COPY } from "../copy/deploys.ts";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";

// Story 6.2: Studio refuses a major brick upgrade nobody acknowledged (UPGRADE_MAJOR_REQUIRES_ACK, story 6.1). This panel
// shows which bricks need it, one checkbox per brick, and a confirm that sends the refused action again with the
// acknowledgements (`<brick>@<major>`). Patch and minor upgrades never reach it. One acknowledgement covers one brick's
// major only: what is not checked stays refused. Story 11.4: drawn with the ui parts (Checkbox, Button) and worded by
// src/copy/deploys.ts, for the deploy plan sheet and the rollback sheet.

/** One major move a refused plan, deploy, promote or rollback named. */
export interface MajorUpgrade {
  brick: string;
  from: string;
  to: string;
  /** The acknowledgement that allows it: `<brick>@<major>`. */
  acknowledge: string;
}

/** The unacknowledged majors of a refusal (its `refusals`, else its bare `requiresAcknowledgement` list). */
export function majorUpgradesOf(
  error: { code?: string; refusals?: UpgradeRefusalPayload[]; requiresAcknowledgement?: string[] } | null | undefined,
): MajorUpgrade[] {
  if (!error || error.code !== "UPGRADE_MAJOR_REQUIRES_ACK") return [];
  const fromRefusals = (error.refusals ?? [])
    .filter((r) => r.code === "UPGRADE_MAJOR_REQUIRES_ACK")
    .map((r) => ({ brick: r.brick, from: r.from, to: r.to, acknowledge: r.acknowledge ?? `${r.brick}@${r.to.split(".")[0]}` }));
  const named = new Set(fromRefusals.map((m) => m.acknowledge));
  const bare = (error.requiresAcknowledgement ?? [])
    .filter((key) => !named.has(key))
    .map((key) => {
      const at = key.lastIndexOf("@");
      return { brick: at > 0 ? key.slice(0, at) : key, from: "?", to: at > 0 ? key.slice(at + 1) : "?", acknowledge: key };
    });
  return [...fromRefusals, ...bare];
}

/** The acknowledgements to send: what was sent before plus what is checked now, each once, in a stable order. */
export function mergeAcknowledgements(previous: readonly string[], checked: readonly string[]): string[] {
  return [...new Set([...previous, ...checked])].sort();
}

export interface UpgradeAcknowledgementProps {
  /** The majors still refused. */
  upgrades: MajorUpgrade[];
  /** Acknowledgements already sent (shown as such; the refusal still names any other brick). */
  acknowledged: readonly string[];
  checked: readonly string[];
  onToggle: (acknowledge: string, checked: boolean) => void;
  onConfirm: () => void;
  busy: boolean;
  /** What the confirm does, e.g. "Acknowledge and plan again". */
  confirmLabel: string;
  testIdPrefix: string;
  /** The heading, focusable from code (tabIndex -1): where focus goes when a brick is still refused after a confirm. */
  headingRef?: Ref<HTMLHeadingElement>;
  /** Story 11.4: why the confirm can't run yet, besides nothing ticked (e.g. the data a resent deploy deletes, unconfirmed). */
  blockedReason?: string | null;
}

export function UpgradeAcknowledgement({
  upgrades,
  acknowledged,
  checked,
  onToggle,
  onConfirm,
  busy,
  confirmLabel,
  testIdPrefix,
  headingRef,
  blockedReason = null,
}: UpgradeAcknowledgementProps) {
  const headingId = useId();
  if (upgrades.length === 0) return null;
  return (
    <section
      aria-labelledby={headingId}
      data-testid={`${testIdPrefix}-upgrade-ack`}
      className="flex min-w-0 flex-col gap-3 rounded-md border border-status-warn elev-sunk px-4 py-3"
    >
      <h4 id={headingId} ref={headingRef} tabIndex={-1} className="type-h3 text-text-primary outline-hidden">
        {COPY.title}
      </h4>
      <p className="type-body text-text-secondary">{COPY.body}</p>
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="sr-only">{COPY.legend}</legend>
        {upgrades.map((u) => (
          <div key={u.acknowledge} data-testid={`${testIdPrefix}-upgrade-ack-row-${u.brick}`} className="min-w-0">
            <Checkbox
              testId={`${testIdPrefix}-upgrade-ack-checkbox-${u.brick}`}
              label={<span className="font-mono">{COPY.move(u.brick, u.from, u.to)}</span>}
              description={COPY.note(u.to, u.acknowledge)}
              checked={checked.includes(u.acknowledge)}
              onCheckedChange={(on) => onToggle(u.acknowledge, on)}
            />
          </div>
        ))}
      </fieldset>
      {acknowledged.length > 0 ? (
        <p data-testid={`${testIdPrefix}-upgrade-ack-sent`} className="type-caption text-text-secondary">
          {COPY.sent(acknowledged.join(", "))}
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button
          variant="primary"
          icon={SealCheckIcon}
          data-testid={`${testIdPrefix}-upgrade-ack-confirm`}
          // While the request runs the button stays focusable (loading), so focus is never lost.
          loading={busy}
          disabled={checked.length === 0 || blockedReason !== null}
          disabledReason={checked.length === 0 ? COPY.pickOne : (blockedReason ?? "")}
          onClick={() => {
            if (!busy && checked.length > 0 && blockedReason === null) onConfirm();
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </section>
  );
}
