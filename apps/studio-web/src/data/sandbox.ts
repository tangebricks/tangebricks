import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { StudioApiError, fetchProjectSandbox, fetchSandboxAppTables, startSandboxDeploy } from "../api.ts";
import type { ProjectSandboxPayload, SandboxLastDeployPayload, SandboxLastDeployStepPayload } from "../api.ts";
import { deploymentsKey } from "./deployments.ts";
import { environmentsKey, isDeployOutcomeFrame } from "./environments.ts";
import { environmentUpgradesKey } from "./upgrades.ts";

// Story 8.8 (AD-7): a project's latest recorded sandbox deploy (story 8.10's `lastDeploy`, with the sandbox summary)
// from `GET /api/projects/:project/sandbox`, cached once per project under `['p', projectId, 'sandbox']`. The running
// sandbox itself comes with the environments payload. No polling: a deploy outcome frame and a reconnect
// (`invalidateSandboxOnFrame`, from useLiveProjectSync) and the shell's `studio:environments-updated` event
// (`invalidateDeployStateOnUpdate`) invalidate it.
//
// Story 8.11 (Try your app): the same entry is where a sandbox deploy's progress lives. The deploy's own frames on the
// project socket (8.10: deploy_started, step_started, step, deploy_finished, deploy_failed) patch `lastDeploy` as they
// arrive (`applySandboxDeployFrame`), so a person who leaves Overview and comes back sees the deploy where it is; after a
// reload the read answers the steps recorded so far and the frames carry on from there. `useTryYourApp` starts a deploy
// (one mutation key per project, so its state outlives the page that started it).

/** `['p', projectId, 'sandbox']`. */
export function sandboxKey(projectId: string) {
  return ["p", projectId, "sandbox"] as const;
}

/** The mutation key of Try your app's deploy: one per project. */
function tryYourAppKey(projectId: string) {
  return ["p", projectId, "sandbox", "deploy"] as const;
}

/**
 * The project's sandbox summary and latest sandbox deploy (null when there never was one), when `enabled`. A read that
 * answers while frames of the same deploy arrive is merged with what they put in the cache (`mergeLastDeploy`), so a
 * read that started before a step finished never puts that step back to running.
 */
export function useSandbox(projectId: string | null, orgId?: string | null, enabled = true) {
  const client = useQueryClient();
  return useQuery({
    queryKey: sandboxKey(projectId ?? ""),
    queryFn: async () => {
      const fetched = await fetchProjectSandbox(projectId ?? "", orgId ?? undefined);
      const cached = client.getQueryData<ProjectSandboxPayload>(sandboxKey(projectId ?? ""))?.lastDeploy ?? null;
      return { ...fetched, lastDeploy: mergeLastDeploy(fetched.lastDeploy, cached, Date.now()) };
    },
    enabled: Boolean(projectId) && enabled,
  });
}

/** `['p', projectId, 'sandbox', 'app-tables']`: under the sandbox key, so whatever refreshes the sandbox refreshes it. */
function sandboxAppTablesKey(projectId: string) {
  return ["p", projectId, "sandbox", "app-tables"] as const;
}

/** Story 8.11: the app's data tables Try your app's sample request can read (`GET .../sandbox/app/data`), when `enabled`. */
export function useSandboxAppTables(projectId: string, orgId?: string | null, enabled = true) {
  return useQuery({
    queryKey: sandboxAppTablesKey(projectId),
    queryFn: () => fetchSandboxAppTables(projectId, orgId ?? undefined),
    enabled: Boolean(projectId) && enabled,
  });
}

type Frame = Record<string, unknown>;

/** A frame of a sandbox deploy (8.10): `type: "deploy"`, the platform sandbox target, a `sbxdep_` deploy id. */
function isSandboxDeployFrame(frame: Frame): boolean {
  return frame.type === "deploy" && frame.targetType === "platform-sandbox" && typeof frame.deployId === "string" && frame.deployId.startsWith("sbxdep_");
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function upsertStep(steps: SandboxLastDeployStepPayload[], step: SandboxLastDeployStepPayload): SandboxLastDeployStepPayload[] {
  const others = steps.filter((s) => s.stepOrder !== step.stepOrder);
  return [...others, step].sort((a, b) => a.stepOrder - b.stepOrder);
}

/** The server time a frame carries (its finish, failure or start), in ms, or null. */
function frameTime(frame: Frame): number | null {
  for (const value of [frame.finishedAt, frame.failedAt, frame.startedAt]) {
    const ms = typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * One sandbox deploy frame, received at `receivedAt` (this computer's clock), applied to the latest-deploy record. Null
 * when the frame belongs to an older deploy than the one recorded (deploy ids are time-ordered UUIDv7s), which then
 * stays as it is. The record notes when it last moved here (`seenAt`) and, from the deploy's first frame received, how
 * far this computer's clock is from the server's (`offsetMs`), so times shown here never depend on the two agreeing.
 */
export function nextLastDeploy(current: SandboxLastDeployPayload | null, frame: Frame, receivedAt: number = Date.now()): SandboxLastDeployPayload | null {
  const deployId = frame.deployId as string;
  if (current && current.deployId !== deployId && current.deployId > deployId) return null;
  const same = current && current.deployId === deployId ? current : null;
  const serverMs = frameTime(frame);
  const offsetMs = same?.offsetMs ?? (serverMs !== null ? receivedAt - serverMs : undefined);
  const base: SandboxLastDeployPayload = {
    ...(same ?? {
      deployId,
      status: "running",
      startedAt: str(frame.startedAt),
      finishedAt: null,
      failedAt: null,
      durationMs: null,
      errorCode: null,
      steps: [],
    }),
    seenAt: receivedAt,
    ...(offsetMs !== undefined ? { offsetMs } : {}),
  };
  const step = (frame.step ?? {}) as Frame;
  const stepOrder = num(frame.stepOrder);
  switch (frame.event) {
    case "deploy_started":
      return { ...base, startedAt: str(frame.startedAt) ?? base.startedAt };
    case "step_started":
      if (stepOrder === null) return base;
      // A finish that arrived first (frames are ordered, but a read may already hold it) is kept.
      if (base.steps.some((s) => s.stepOrder === stepOrder && s.status !== "running")) return base;
      return {
        ...base,
        steps: upsertStep(base.steps, {
          stepOrder,
          stepName: str(frame.stepName) ?? "",
          resourceKind: str(step.resourceKind) ?? "",
          resourceName: str(step.resourceName) ?? "",
          action: "pending",
          status: "running",
          summary: "",
          startedAt: str(frame.startedAt),
          finishedAt: null,
          durationMs: null,
        }),
      };
    case "step":
      if (stepOrder === null) return base;
      return {
        ...base,
        steps: upsertStep(base.steps, {
          stepOrder,
          stepName: str(frame.stepName) ?? str(step.stepName) ?? "",
          resourceKind: str(step.resourceKind) ?? "",
          resourceName: str(step.resourceName) ?? "",
          action: str(step.action) ?? "",
          status: str(step.status) ?? "succeeded",
          summary: str(step.summary) ?? "",
          startedAt: str(frame.startedAt),
          finishedAt: str(frame.finishedAt),
          durationMs: num(frame.durationMs),
        }),
      };
    case "deploy_finished":
      return { ...base, status: "succeeded", finishedAt: str(frame.finishedAt), durationMs: num(frame.durationMs) };
    case "deploy_failed": {
      const failedOrder = num(frame.stepOrder);
      const error = (frame.error ?? {}) as Frame;
      return {
        ...base,
        status: "failed",
        failedAt: str(frame.failedAt),
        durationMs: num(frame.durationMs),
        errorCode: str(error.code),
        steps: base.steps.map((s) => (s.stepOrder === failedOrder && s.finishedAt === null ? { ...s, status: "failed" } : s)),
      };
    }
    default:
      return base;
  }
}

/** A step that ended (done, skipped or failed) is further along than one still running. */
const ended = (step: Pick<SandboxLastDeployStepPayload, "status">) => step.status !== "running";

/**
 * A read's latest deploy (`fetched`, answered at `receivedAt`) merged with the cached one (`cached`, which frames may
 * have moved on while the read was in flight). A newer deploy in the cache stays; for the same deploy, each step keeps
 * whichever of the two entries got further (an ended step is never put back to running) and an ended deploy stays
 * ended. `seenAt` moves to `receivedAt` only when the read showed progress the cache did not have.
 */
export function mergeLastDeploy(
  fetched: SandboxLastDeployPayload | null,
  cached: SandboxLastDeployPayload | null,
  receivedAt: number,
): SandboxLastDeployPayload | null {
  if (!fetched) return cached;
  if (!cached || fetched.deployId > cached.deployId) return { ...fetched, seenAt: receivedAt };
  if (cached.deployId > fetched.deployId) return cached;
  const orders = [...new Set([...fetched.steps, ...cached.steps].map((s) => s.stepOrder))].sort((a, b) => a - b);
  const steps = orders.map((order) => {
    const read = fetched.steps.find((s) => s.stepOrder === order);
    const held = cached.steps.find((s) => s.stepOrder === order);
    if (!read) return held as SandboxLastDeployStepPayload;
    if (!held) return read;
    return ended(held) && !ended(read) ? held : read;
  });
  const deploy = cached.status !== "running" && fetched.status === "running" ? { ...fetched, ...pickEnd(cached) } : fetched;
  const moved = deploy.status !== cached.status || steps.length !== cached.steps.length || steps.filter(ended).length !== cached.steps.filter(ended).length;
  return {
    ...deploy,
    steps,
    seenAt: moved ? receivedAt : (cached.seenAt ?? receivedAt),
    ...(cached.offsetMs !== undefined ? { offsetMs: cached.offsetMs } : {}),
  };
}

function pickEnd(deploy: SandboxLastDeployPayload) {
  const { status, finishedAt, failedAt, durationMs, errorCode } = deploy;
  return { status, finishedAt, failedAt, durationMs, errorCode };
}

/**
 * The project WebSocket's frame handler calls this with each frame (useLiveProjectSync): a sandbox deploy's frame
 * patches the cached latest deploy, so its progress shows as it happens, wherever the person is in Studio.
 */
export function applySandboxDeployFrame(client: QueryClient | null | undefined, projectId: string, frame: unknown): void {
  if (!client || !projectId || typeof frame !== "object" || frame === null) return;
  const typed = frame as Frame;
  if (!isSandboxDeployFrame(typed)) return;
  client.setQueryData<ProjectSandboxPayload>(sandboxKey(projectId), (old) => {
    const next = nextLastDeploy(old?.lastDeploy ?? null, typed, Date.now());
    if (next === null) return old;
    return { project: old?.project ?? projectId, orgId: old?.orgId ?? "", sandbox: old?.sandbox ?? null, lastDeploy: next };
  });
}

/**
 * The project WebSocket's frame handler calls this with each frame (useLiveProjectSync). A deploy that finished, failed
 * or started refreshes the sandbox (a BYOC promote tears it down, so every deploy outcome counts); a reconnect
 * (`connected`) refreshes it once, joining a load in flight. Story 8.11: a sandbox deploy's start does not, because its
 * frames patch the entry and a read answered before later frames would put their steps back out.
 */
export function invalidateSandboxOnFrame(client: QueryClient | null | undefined, projectId: string, frame: unknown): void {
  if (!client || !projectId || typeof frame !== "object" || frame === null) return;
  const typed = frame as { type?: unknown; event?: unknown };
  if (isDeployOutcomeFrame(typed)) {
    if (typed.event === "deploy_started" && isSandboxDeployFrame(typed as Frame)) return;
    void client.invalidateQueries({ queryKey: sandboxKey(projectId) });
  } else if (typed.type === "connected" && client.getQueryData(sandboxKey(projectId)) !== undefined) {
    void client.invalidateQueries({ queryKey: sandboxKey(projectId) }, { cancelRefetch: false });
  }
}

/**
 * A deploy action that sends no deploy frame (a promote, a move to your own Cloudflare account, a rollback, a sandbox
 * deploy) ends with the shell's `studio:environments-updated` event: the environments and the sandbox load again,
 * joining a load already in flight (the shell's top bar loads the environments on the same event).
 */
export function invalidateDeployStateOnUpdate(client: QueryClient | null | undefined, projectId: string): void {
  if (!client || !projectId) return;
  void client.invalidateQueries({ queryKey: environmentsKey(projectId) }, { cancelRefetch: false });
  void client.invalidateQueries({ queryKey: sandboxKey(projectId) }, { cancelRefetch: false });
  // Story 10.5: a deploy, a promote or a rollback changes what each environment runs, and so its waiting upgrades.
  void client.invalidateQueries({ queryKey: environmentUpgradesKey(projectId) }, { cancelRefetch: false });
  // Story 11.1: a deploy, a promote or a rollback adds a row to the deploy history.
  void client.invalidateQueries({ queryKey: deploymentsKey(projectId) }, { cancelRefetch: false });
}

/** What a Try your app request remembers of the moment it was sent: the latest deploy then, and its measured total. */
export interface TryYourAppVariables {
  previousDeployId: string | null;
  lastTryMs: number | null;
}

/**
 * Starts Try your app's sandbox deploy. Its state is kept under one key per project, so `useTryYourAppState` reads it
 * from any page: whether this tab's deploy request is still open, and how the latest one ended.
 */
export function useTryYourApp(projectId: string, orgId?: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: tryYourAppKey(projectId),
    // Story 11.3: a failure without a code (the request never reached Studio) becomes REQUEST_FAILED, so copy words it.
    mutationFn: async (_variables: TryYourAppVariables) => {
      try {
        return await startSandboxDeploy(projectId, orgId ?? undefined);
      } catch (error) {
        if (error instanceof StudioApiError) throw error;
        throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "The sandbox deploy request didn't reach Studio");
      }
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: sandboxKey(projectId) });
      void client.invalidateQueries({ queryKey: environmentsKey(projectId) });
    },
  });
}

/** This tab's latest Try your app request for the project (null when it sent none): still open, its error, what it saw. */
export function useTryYourAppState(projectId: string): ({ pending: boolean; error: unknown } & TryYourAppVariables) | null {
  const states = useMutationState({
    filters: { mutationKey: tryYourAppKey(projectId) },
    select: (mutation) => ({
      status: mutation.state.status,
      error: mutation.state.error,
      variables: mutation.state.variables as TryYourAppVariables | undefined,
    }),
  });
  const latest = states.at(-1);
  if (!latest) return null;
  return {
    pending: latest.status === "pending",
    error: latest.status === "error" ? latest.error : null,
    previousDeployId: latest.variables?.previousDeployId ?? null,
    lastTryMs: latest.variables?.lastTryMs ?? null,
  };
}
