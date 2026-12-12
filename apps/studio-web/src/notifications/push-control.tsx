import { BellRingingIcon, BellSlashIcon, TrashIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId } from "react";
import { describeError } from "../copy/errors.ts";
import { PUSH_COPY } from "../copy/push.ts";
import { relativeAge } from "../copy/time.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Tag } from "../ui/tag.tsx";
import { fetchPushDevices, readPushState, refreshPush, removePushDevice, thisDeviceId, turnOffPush, turnOnPush } from "./push-subscribe.ts";
import type { PushEnvironment, PushState } from "./push-subscribe.ts";

// Story 12.6 (AD-8; EXPERIENCE.md Notifications phase 2, State Patterns): "Push notifications on this device". One
// button turns push on or off for the org on this device (turning it on is the only place the browser is asked for
// permission), and the person's own devices in the org are listed with Remove. The state is said honestly: a browser
// that can't get push, push not set up on this Studio, and blocked notifications each have their own sentence and no
// button that would do nothing. Mounted on desktop where notifications are already asked about in context (the Connect
// an agent sheet; the Inbox pop-up offers turning it on), and on the phone by story 12.11.

export interface PushControlProps {
  orgId: string;
  /** Show the person's devices with Remove (default true). */
  showDevices?: boolean;
  /** Render nothing when push can't be used here (unsupported browser, not set up on this Studio): for offers in context. */
  hideWhenUnavailable?: boolean;
  /**
   * Story 12.11: on the phone, its buttons carry `data-phone-action="push"`, the route-tree guard's narrow allowance (they
   * change only which of the person's own devices get notifications, never the project).
   */
  phoneAction?: boolean;
  /** Tests pass a stub browser. */
  environment?: PushEnvironment;
}

/**
 * On load and when the org changes: re-sends this device's subscription to the org if push was turned on here (story
 * 12.2 drops a device not seen for 60 days), renewing it after a key change. Never asks or registers anything.
 */
export function usePushRefresh(orgId: string | null): void {
  useEffect(() => {
    if (!orgId) return;
    refreshPush(orgId).catch((error: unknown) => {
      console.warn("push refresh failed:", error instanceof Error ? error.message : error);
    });
  }, [orgId]);
}

const stateKey = (orgId: string) => ["o", orgId, "push", "state"] as const;
const devicesKey = (orgId: string) => ["o", orgId, "push", "devices"] as const;

function sentence(state: PushState | undefined): string {
  switch (state?.kind) {
    case "on":
      return PUSH_COPY.on;
    case "off":
      return PUSH_COPY.off;
    case "add-to-home-screen":
      return PUSH_COPY.addToHomeScreen;
    case "unsupported":
      return PUSH_COPY.unsupported;
    case "not-configured":
      return PUSH_COPY.notConfigured;
    case "blocked":
      return PUSH_COPY.blocked;
    default:
      return PUSH_COPY.checking;
  }
}

export function PushControl({ orgId, showDevices = true, hideWhenUnavailable = false, phoneAction = false, environment }: PushControlProps) {
  const titleId = useId();
  const queryClient = useQueryClient();
  const state = useQuery({
    queryKey: stateKey(orgId),
    queryFn: () => readPushState(orgId, environment),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const listing = showDevices && state.data !== undefined && state.data.kind !== "unsupported" && state.data.kind !== "not-configured";
  const devices = useQuery({
    queryKey: devicesKey(orgId),
    queryFn: () => fetchPushDevices(orgId),
    enabled: listing,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const reload = () =>
    Promise.all([queryClient.invalidateQueries({ queryKey: stateKey(orgId) }), queryClient.invalidateQueries({ queryKey: devicesKey(orgId) })]);
  const toggle = useMutation({
    mutationFn: async (on: boolean) => {
      if (on) await turnOnPush(orgId, environment);
      else await turnOffPush(orgId, environment);
    },
    onSettled: reload,
  });
  const remove = useMutation({
    mutationFn: (deviceId: string) => removePushDevice(orgId, deviceId, environment),
    onSettled: reload,
  });

  const kind = state.data?.kind;
  const mark = phoneAction ? { "data-phone-action": "push" } : {};
  const on = kind === "on";
  const usable = kind === "on" || kind === "off";
  const mine = thisDeviceId(orgId, environment);
  const failure = toggle.error ?? remove.error ?? state.error ?? devices.error;
  const described = failure ? describeError(failure) : null;
  const busy = toggle.isPending;
  if (hideWhenUnavailable && (kind === undefined || kind === "unsupported" || kind === "not-configured" || kind === "add-to-home-screen")) return null;

  return (
    <section aria-labelledby={titleId} data-testid="push-control" data-state={kind ?? "checking"} className="flex min-w-0 flex-col gap-2">
      <h3 id={titleId} className="text-sm font-medium text-text-primary">
        {PUSH_COPY.title}
      </h3>
      <p className="text-sm text-text-secondary" data-testid="push-control-state" aria-live="polite">
        {sentence(state.data)}
      </p>
      <div className="flex min-w-0 flex-wrap gap-2">
        {usable ? (
          <Button
            size="dense"
            variant={on ? "secondary" : "primary"}
            icon={on ? BellSlashIcon : BellRingingIcon}
            loading={busy}
            data-testid="push-control-toggle"
            {...mark}
            onClick={() => toggle.mutate(!on)}
          >
            {on ? PUSH_COPY.turnOff : PUSH_COPY.turnOn}
          </Button>
        ) : null}
      </div>
      {described ? (
        <Callout variant="danger" title={described.text} details={described.details ?? undefined}>
          {described.serverMessage ?? undefined}
        </Callout>
      ) : null}
      {listing && devices.data ? (
        <div className="flex min-w-0 flex-col gap-1">
          <h4 className="text-xs font-medium text-text-secondary">{PUSH_COPY.devices}</h4>
          {devices.data.length === 0 ? (
            <p className="text-sm text-text-muted" data-testid="push-devices-empty">
              {PUSH_COPY.noDevices}
            </p>
          ) : (
            <ul className="flex min-w-0 flex-col gap-1" aria-label={PUSH_COPY.devices} data-testid="push-devices">
              {devices.data.map((device) => {
                const label = device.deviceLabel ?? device.pushService;
                return (
                  <li key={device.id} data-testid="push-device" data-device-id={device.id} className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm text-text-primary">{label}</span>
                    {device.id === mine ? <Tag status="info">{PUSH_COPY.thisDevice}</Tag> : null}
                    <span className="text-xs text-text-muted">{PUSH_COPY.lastSeen(relativeAge(device.lastSeenAt, Date.now()))}</span>
                    <Button
                      size="dense"
                      variant="ghost"
                      iconOnly
                      icon={TrashIcon}
                      aria-label={PUSH_COPY.removeLabel(label)}
                      loading={remove.isPending && remove.variables === device.id}
                      data-testid="push-device-remove"
                      {...mark}
                      onClick={() => remove.mutate(device.id)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
