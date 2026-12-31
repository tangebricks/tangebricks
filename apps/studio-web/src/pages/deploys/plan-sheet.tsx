import {
  ArrowClockwiseIcon,
  CaretDownIcon,
  CaretUpIcon,
  DownloadSimpleIcon,
  KeyIcon,
  RocketLaunchIcon,
  UserSwitchIcon,
  WrenchIcon,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { DeployPlanError, downloadProjectOpenApiSpec, getProjectOpenApiUrl } from "../../api.ts";
import type { DeployExecutionResponse } from "../../api.ts";
import { TimedJobsConfirm, refusedTimedJobs, useTimedJobs } from "../../components/TimedJobsConfirm.tsx";
import { UpgradeAcknowledgement, majorUpgradesOf, mergeAcknowledgements } from "../../components/UpgradeAcknowledgement.tsx";
import type { MajorUpgrade } from "../../components/UpgradeAcknowledgement.tsx";
import { UpgradeReview } from "../../components/UpgradeReview.tsx";
import { PLAN_SHEET_COPY, environmentName, DONE_NOT_RECORDED } from "../../copy/deploys.ts";
import { describeError, describeFailedStep, errorCodeOf, errorCopy } from "../../copy/errors.ts";
import { readinessCopy, subjectOfIssue } from "../../copy/readiness.ts";
import { TIMED_JOBS_COPY } from "../../copy/timed-jobs.ts";
import { useCloudflareTokens, useRecheckCloudflareToken } from "../../data/cloudflare-tokens.ts";
import { deployPlanKey, useDeployEnvironment, useDeployInFlight, useDeployPlan, useLatestDeploy } from "../../data/deploy-plan.ts";
import type { DeployRequest, PlanEnvironment } from "../../data/deploy-plan.ts";
import { useCan } from "../../data/permissions.ts";
import { useDeployGate } from "../../data/deploy-gate.ts";
import { useReadinessIssues } from "../../data/readiness.ts";
import { useTryYourApp, useTryYourAppState } from "../../data/sandbox.ts";
import { useEnvironmentUpgrades } from "../../data/upgrades.ts";
import { sealNewSecret } from "../../data/secrets.ts";
import type { SidebarTarget } from "../../shell/sidebar-items.ts";
import { useStudioStore } from "../../store.ts";
import { BoundPlan, PlanCounts } from "../../ui/bound-plan.tsx";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { CheckList } from "../../ui/check-list.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import type { CheckListItem } from "../../ui/check-list.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { ProgressSteps } from "../../ui/progress-steps.tsx";
import type { ProgressStep } from "../../ui/progress-steps.tsx";
import { focusInLayer } from "../../ui/lib/return-focus.ts";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { NoAccountNote } from "./no-account-note.tsx";
import { useConnectAgain } from "../_shared/connect-again.ts";
import { deployedSteps, destructiveStep, issueTarget, planBlocked, planChecks, planParts, planTokenRef, reviewMajors, tokenLine } from "./plan-face.ts";
import type { PlanCheck } from "./plan-face.ts";

// Story 11.3 (EXPERIENCE.md Deploys, deploy plan sheet; component-specs 12, 21; AD-7, AD-10, AD-13; R2, R17): the deploy
// plan sheet. The plan's create, change and remove counts; "Before you deploy", every check from an API answer (the
// plan's readiness needs, required secrets with an inline add and the stub-identity blocker; the Cloudflare token's last
// real check from the cloudflare-tokens API, with Re-check, and no token line for the sandbox); "What changes" as plain
// resources and the SQL in a code well, through the bound-plan view (8.5); a footer with the reason line, Cancel and
// Deploy to <environment>; then the deploy's progress. The shell opens it behind can('deploy'), and Deploy asks again.
// Story 11.4: the rest of the old full plan lives here too. Upgrades: each brick's move with its notes, migrations and
// settings (the upgrade review), and a major upgrade's acknowledgement, one per brick, before anything deploys; a refused
// deploy is sent again as it was with the acknowledgements, a refused plan is planned again with them. A deploy that
// deletes data shows what goes, and Deploy waits for its confirm (inline: no dialog on a sheet); the server requires
// both. The no-op and hot-apply notes, Production promoting Preview's cached build, and the OpenAPI download. The sheet
// opens at its Upgrades when asked (the environment chip). A sheet opened while a deploy runs follows it only when it
// deploys the build this plan shows; another build's deploy is named and Deploy waits.

/** Refusals that the sheet turns into a question with a box, not a failure. */
const ASKS_HERE = new Set(["DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", "TIMED_JOBS_CONFIRMATION_REQUIRED"]);

/** What a finished deploy says, with a line more when not all of it was recorded. */
const noted = (sentence: string, done: { notRecorded?: true }) => (done.notRecorded ? `${sentence} ${DONE_NOT_RECORDED}` : sentence);

export type SheetEnvironment = PlanEnvironment | "sandbox";

export interface DeployPlanSheetProps {
  open: boolean;
  project: string;
  orgId: string | null;
  envName: SheetEnvironment;
  /** Story 11.4: the section to open at, scrolled to and focused once loaded. */
  section?: "upgrades";
  /**
   * Story 11.23: where focus goes when the sheet closes, asked at close time (the opener if it is still there, else its
   * section); what opened it when omitted or when it answers null.
   */
  returnFocus?: () => HTMLElement | null;
  onClose: () => void;
  /** Goes to where a readiness need is fixed; the sheet closes first. */
  onFix: (target: SidebarTarget) => void;
  /** Story 13.2: the sandbox sheet opened because no Cloudflare account is connected; offers Connect Cloudflare. */
  onConnectCloudflare?: () => void;
}

/** Ticks once a minute while the sheet is open, so "5 min ago" stays true. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

/** A secret's handle: `sec_<name>`, or the next free one. */
function handleFor(name: string) {
  const base = `sec_${name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")}`;
  return (taken: readonly string[]) => {
    if (!taken.includes(base)) return base;
    let n = 2;
    while (taken.includes(`${base}_${n}`)) n += 1;
    return `${base}_${n}`;
  };
}

function SecretFix({ name, brick, onSaved }: { name: string; brick: string; onSaved: () => void }) {
  const gate = useCan("manage_secrets");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const result = await sealNewSecret(handleFor(name), {
        kind: "brick_secret",
        label: name,
        appOrBrick: brick || "blueprint",
        value: value.trim(),
        ...(brick && brick !== "blueprint" ? { bindTarget: { targetKind: "brick" as const, targetId: brick, secretName: name } } : {}),
      });
      if (!result.ok) throw new Error(result.code ? errorCopy(result.code, { withDetails: false }).sentence : result.error);
    },
    onSuccess: () => {
      setValue("");
      setError(null);
      onSaved();
    },
    onError: (err) => setError(describeError(err).text),
  });
  const saveReason = gate.reason ?? (value.trim().length === 0 ? PLAN_SHEET_COPY.secretEmpty : null);
  return (
    <div className="flex min-w-0 items-end gap-2">
      <Field
        label={PLAN_SHEET_COPY.secretLabel(name)}
        helper={PLAN_SHEET_COPY.secretHelper}
        error={error}
        showError={error !== null}
        {...(gate.reason ? { disabledReason: gate.reason } : {})}
        className="min-w-0 flex-1"
      >
        <Input
          type="password"
          mono
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          data-testid={`deploy-plan-secret-input-${name}`}
        />
      </Field>
      <Button
        icon={KeyIcon}
        loading={save.isPending}
        onClick={() => save.mutate()}
        data-testid={`deploy-plan-secret-save-${name}`}
        disabled={Boolean(saveReason)}
        disabledReason={saveReason ?? ""}
        className="mb-6"
      >
        {PLAN_SHEET_COPY.secretSave}
      </Button>
    </div>
  );
}

export function DeployPlanSheet(props: DeployPlanSheetProps) {
  return props.envName === "sandbox" ? <SandboxSheet {...props} /> : <PlanSheet {...props} envName={props.envName} />;
}

// ---------------------------------------------------------------------------------------------------------------------
// Preview and production: the plan, its checks and the deploy.

function PlanSheet({ open, project, orgId, envName, section, returnFocus, onClose, onFix }: DeployPlanSheetProps & { envName: PlanEnvironment }) {
  const env = environmentName(envName);
  const now = useNow();
  const reasonId = useId();
  const deployGate = useDeployGate();
  const editGate = useCan("edit_blueprint");
  const recheckGate = useCan("manage_connections");
  const projectState = useStudioStore((s) => s.projectState);
  const commitOps = useStudioStore((s) => s.commitOps);

  // Story 11.4: every acknowledgement given; the plan's own (a refused plan is asked again with them); the boxes ticked
  // now; and whether the data a deploy deletes is confirmed (for the migrations it was confirmed for).
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [planAcks, setPlanAcks] = useState<string[]>([]);
  const [ackChecked, setAckChecked] = useState<string[]>([]);
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const [focusAfterAck, setFocusAfterAck] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(section === "upgrades");
  const [openApiFailed, setOpenApiFailed] = useState(false);
  const ackHeadingRef = useRef<HTMLHeadingElement>(null);
  const ackBannerRef = useRef<HTMLParagraphElement>(null);
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const upgradesRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Two clicks in one tick both see Deploy ready (the mutation's state hasn't rendered yet): the first one latches.
  const starting = useRef(false);

  const plan = useDeployPlan(project, envName, { orgId, enabled: open, acknowledgeUpgrades: planAcks });
  const upgrades = useEnvironmentUpgrades(project, envName, { orgId, enabled: open });
  const tokens = useCloudflareTokens(orgId, open);
  const connectAgain = useConnectAgain(envName);
  const recheck = useRecheckCloudflareToken(orgId);
  const deploy = useDeployEnvironment(project, envName, orgId);
  const queryClient = useQueryClient();

  // A deploy of this environment still running from a sheet closed since: this sheet follows it to its answer when it
  // deploys the build this plan shows, and says so (and waits) when it deploys another; it never starts a second one.
  const inFlight = useDeployInFlight(project, envName);
  const latest = useLatestDeploy(project, envName);
  const [followed, setFollowed] = useState<number | null>(() => (latest?.status === "pending" ? latest.submittedAt : null));

  // The stub-identity fix: core-auth on (its "paid" profile without an email sender), and the identity set to it.
  const switchIdentity = useMutation({
    mutationFn: async () => {
      const hasCoreAuth = Boolean(projectState?.bricks.some((b) => b.id === "core-auth"));
      const hasEmailSender = Boolean(projectState?.bricks.some((b) => b.id === "omnichannel-outbound"));
      const ops: Array<Record<string, unknown>> = [];
      if (!hasCoreAuth)
        ops.push({ opId: `enable-core-auth-${Date.now()}`, type: "enable_brick", brickId: "core-auth", config: hasEmailSender ? {} : { authProfile: "paid" } });
      ops.push({ opId: `set-identity-core-auth-${Date.now()}`, type: "set_identity", identity: "core-auth" });
      await commitOps(ops, "Switch identity from stub to Better Auth (core-auth)");
    },
    onSuccess: () => void plan.refetch(),
  });

  const data = plan.data ?? null;
  const shownBuild = data?.worker.nextBuildHash ?? null;
  // Until the plan shows its build, a running deploy counts as this one (its progress shows; nothing starts).
  const sameTarget = shownBuild === null || latest?.variables?.buildHash === shownBuild;
  const ownActive = deploy.status !== "idle";
  const adopted = !ownActive && followed !== null && latest?.submittedAt === followed && sameTarget ? latest : null;
  const otherRunning = !ownActive && inFlight && latest?.status === "pending" && !sameTarget ? latest : null;

  const ownError = deploy.isError ? deploy.error : adopted?.status === "error" ? adopted.error : null;
  const result = deploy.data ?? (adopted?.status === "success" ? (adopted.data ?? null) : null);
  const refusal = result && !result.ok ? result.error : null;
  const refusedMajors = majorUpgradesOf(refusal);
  // While the plan is asked again (after an acknowledgement), the last refusal's majors stay shown, less those just
  // acknowledged, so the panel doesn't vanish and come back.
  const settledPlanMajors = plan.error instanceof DeployPlanError ? majorUpgradesOf(plan.error) : [];
  const lastPlanMajors = useRef<MajorUpgrade[]>([]);
  if (!plan.isFetching) lastPlanMajors.current = settledPlanMajors;
  const planMajors = plan.isFetching ? lastPlanMajors.current.filter((m) => !acknowledged.includes(m.acknowledge)) : settledPlanMajors;
  const planReviewMajors = reviewMajors(data, acknowledged);
  // A deploy refused for a major is sent again by the acknowledgement; a refused plan is asked again; a major the plan's
  // own review names waits for its acknowledgement before any deploy.
  const majorsFrom: "deploy" | "plan" | "review" | null =
    refusedMajors.length > 0 ? "deploy" : planMajors.length > 0 ? "plan" : planReviewMajors.length > 0 ? "review" : null;
  const pendingMajors = majorsFrom === "deploy" ? refusedMajors : majorsFrom === "plan" ? planMajors : planReviewMajors;
  const refusedRequest = deploy.variables ?? adopted?.variables ?? null;

  const destructive = destructiveStep(data, refusal);
  // Of these migrations as this plan has them: another plan can delete other data with a migration of the same name.
  const confirmKey = (names: readonly string[], migrations: string | undefined) => [...names, migrations ?? ""].join("|");
  const destructiveKey = destructive ? confirmKey(destructive.migrationNames, data?.shown?.migrations) : null;
  const destructiveConfirmed = destructive !== null && confirmedFor === destructiveKey;
  // A sheet that follows a deploy started elsewhere shows that deploy's data confirm, so the box says what was sent.
  const adoptedConfirm = adopted?.variables?.confirmedMigrationNames ?? null;
  const seededFor = useRef<number | null>(null);
  useEffect(() => {
    if (!adopted || seededFor.current === adopted.submittedAt) return;
    seededFor.current = adopted.submittedAt;
    timedJobs.seed(adopted.variables?.confirmTimedJobs);
    if (adoptedConfirm && adoptedConfirm.length > 0) setConfirmedFor(confirmKey(adoptedConfirm, adopted.variables?.shown?.migrations));
  }, [adopted?.submittedAt, adoptedConfirm]);

  // Story 14.54: the timed jobs that would start, from the plan or from the refusal that brought them.
  const timedJobs = useTimedJobs(data?.timedJobs, refusedTimedJobs(refusal));

  const checks = data ? planChecks(data, project, projectState) : [];
  const parts = data ? planParts(data) : null;
  const token = data ? tokenLine(planTokenRef(data), tokens.data ?? [], now) : null;
  const deploying = deploy.isPending || (inFlight && otherRunning === null);
  const deployed = result?.ok ? result : null;
  const failed = ownError !== null || (refusal !== null && majorsFrom !== "deploy" && !ASKS_HERE.has(refusal.code));

  // After an acknowledgement settles, focus goes to what is there now: the panel's heading while a brick is still
  // refused, else the acknowledged line (or Cancel).
  useEffect(() => {
    if (!focusAfterAck || plan.isFetching || deploying) return;
    setFocusAfterAck(false);
    focusInLayer(pendingMajors.length > 0 ? ackHeadingRef.current : (ackBannerRef.current ?? cancelRef.current));
  }, [focusAfterAck, plan.isFetching, deploying, pendingMajors.length]);

  // A deploy that finished while this sheet waited on it (another build's): what is live changed, so the plan loads again.
  const wasInFlight = useRef(inFlight);
  useEffect(() => {
    if (wasInFlight.current && !inFlight && open && !ownActive && adopted === null) void plan.refetch();
    wasInFlight.current = inFlight;
  }, [inFlight]);

  // The review: the plan's own (the build it deploys), else the next new revision's from GET upgrades.
  const planReview = data?.upgrades?.review;
  const reviewSource: "plan" | "next-revision" = planReview && planReview.bricks.length > 0 ? "plan" : "next-revision";
  const review = reviewSource === "plan" ? planReview : upgrades.data?.upgradeAvailable ? upgrades.data.review : undefined;
  const reviewBricks = review?.bricks.length ?? 0;
  const showUpgrades = reviewBricks > 0 || pendingMajors.length > 0 || acknowledged.length > 0 || (section === "upgrades" && upgrades.isPending);

  // Opened at its Upgrades (the environment chip): once they have loaded, they are scrolled to and focused, once.
  const focusedSection = useRef(false);
  useEffect(() => {
    if (section !== "upgrades" || focusedSection.current || upgrades.isPending || plan.isPending) return;
    const target = reviewHeadingRef.current ?? ackHeadingRef.current ?? upgradesRef.current;
    if (!target) return;
    focusedSection.current = true;
    target.scrollIntoView?.({ block: "start" });
    target.focus();
  }, [section, upgrades.isPending, plan.isPending, reviewBricks, pendingMajors.length]);

  // The reason line: why Deploy can't run, or what it will do.
  const reason =
    deployGate.reason ??
    (otherRunning
      ? PLAN_SHEET_COPY.otherRunningReason
      : deploying
        ? PLAN_SHEET_COPY.deployingReason
        : failed
          ? PLAN_SHEET_COPY.planAgainReason
          : pendingMajors.length > 0
            ? PLAN_SHEET_COPY.acknowledgeReason
            : !data || plan.isFetching
              ? PLAN_SHEET_COPY.loadingReason
              : data.deployRunning
                ? PLAN_SHEET_COPY.mayRunReason
                : data.action === "noop" && !data.lastDeployDidNotPass && !data.accountChanged
                  ? PLAN_SHEET_COPY.noopReason
                  : envName === "production" && data.promotedFromEnv !== "preview"
                    ? PLAN_SHEET_COPY.previewFirstReason
                    : planBlocked(data)
                      ? PLAN_SHEET_COPY.blockedReason
                      : destructive && !destructiveConfirmed
                        ? PLAN_SHEET_COPY.destructive.reason
                        : timedJobs.reason);
  const readyLine = data ? PLAN_SHEET_COPY.readyReason(env, data.revision ?? null) : "";

  const revoked = token?.tokenRef && tokens.data?.some((t) => t.tokenRef === token.tokenRef && t.status === "revoked");
  const revokedConnectAgain = connectAgain(revoked ? "TOKEN_REVOKED" : null, onClose);
  const tokenItem: CheckListItem | null = token
    ? tokens.isError
      ? {
          id: "token",
          testId: "deploy-plan-token-line",
          status: "neutral",
          word: PLAN_SHEET_COPY.words.unknown,
          sentence: PLAN_SHEET_COPY.token.loadFailed,
          action: { label: PLAN_SHEET_COPY.token.retry, icon: ArrowClockwiseIcon, onClick: () => void tokens.refetch(), loading: tokens.isFetching },
        }
      : tokens.isPending
        ? null
        : {
            id: "token",
            testId: "deploy-plan-token-line",
            status: token.status,
            word: token.word,
            sentence: token.sentence,
            ...(() => {
              const lines = [token.meta, recheck.isError ? describeError(recheck.error).text : null].filter(Boolean);
              return lines.length > 0 ? { meta: lines.join(" ") } : {};
            })(),
            ...(token.tokenRef
              ? {
                  // A connection that was ended can't be checked again; only a new one helps.
                  action: revokedConnectAgain ?? {
                    label: PLAN_SHEET_COPY.token.recheck,
                    icon: ArrowClockwiseIcon,
                    onClick: () => recheck.mutate(token.tokenRef!),
                    loading: recheck.isPending,
                    disabledReason: recheckGate.reason,
                    testId: "deploy-plan-token-recheck",
                  },
                }
              : {}),
          }
    : null;

  const checkItem = (check: PlanCheck): CheckListItem => {
    const base = { id: check.id, testId: `deploy-plan-check-${check.id}`, status: check.status, word: check.word, sentence: check.sentence };
    if (check.kind === "readiness") {
      return { ...base, action: { label: check.actionLabel, icon: WrenchIcon, onClick: () => onFix(check.target), disabledReason: editGate.reason } };
    }
    if (check.kind === "stub-identity") {
      return {
        ...base,
        action: {
          label: PLAN_SHEET_COPY.switchIdentity,
          icon: UserSwitchIcon,
          onClick: () => switchIdentity.mutate(),
          loading: switchIdentity.isPending,
          disabledReason: editGate.reason,
          testId: "deploy-plan-switch-identity",
        },
        // Still blocked after the switch: the plan is of the build Preview runs, which has the old identity (story 14.43).
        ...(switchIdentity.isError
          ? { meta: describeError(switchIdentity.error).text }
          : switchIdentity.isSuccess && data?.promotedFromEnv === "preview"
            ? { meta: PLAN_SHEET_COPY.identitySwitched }
            : {}),
      };
    }
    if (check.kind === "secret" && check.missing) {
      return { ...base, fix: <SecretFix name={check.name} brick={check.brick} onSaved={() => void plan.refetch()} /> };
    }
    return base;
  };

  const doneSentence = (done: Extract<DeployExecutionResponse, { ok: true }>) =>
    done.noChanges
      ? PLAN_SHEET_COPY.progress.noChanges(env, done.revision)
      : done.promotedFromEnv
        ? PLAN_SHEET_COPY.progress.promoted(
            env,
            done.revision,
            environmentName(done.promotedFromEnv),
            (done.buildHash ?? done.deployment.buildHash).slice(0, 12),
          )
        : done.liveWithoutRedeploy
          ? PLAN_SHEET_COPY.progress.hotApplied(env, done.revision)
          : PLAN_SHEET_COPY.progress.done(env, done.revision);

  const progress: ProgressStep[] | null = deploying
    ? [{ id: "deploy", title: PLAN_SHEET_COPY.progress.runningTitle(env), sentence: PLAN_SHEET_COPY.progress.runningSentence(env), state: "running" }]
    : deployed
      ? [
          ...deployedSteps(deployed),
          { id: "deploy", title: PLAN_SHEET_COPY.progress.runningTitle(env), sentence: noted(doneSentence(deployed), deployed), state: "done" },
        ]
      : failed
        ? (() => {
            const err = ownError ?? { code: refusal?.code, message: refusal?.message };
            return [
              {
                id: "deploy",
                title: PLAN_SHEET_COPY.progress.failedTitle(env),
                state: "failed" as const,
                fix: connectAgain(errorCodeOf(err), onClose) ?? { label: PLAN_SHEET_COPY.planAgain, onClick: planAgain },
                ...describeFailedStep(err),
              },
            ];
          })()
        : null;

  // After a failure or a refusal, Deploy waits for a fresh plan: the refusal's own plan when it carried one.
  function planAgain() {
    const carried = result && !result.ok ? (result.plan ?? null) : null;
    deploy.reset();
    setFollowed(null);
    // A carried plan that doesn't say what it shows can't be held to it, so one that does is asked for.
    if (carried && (carried.shown || !data?.shown)) queryClient.setQueryData(deployPlanKey(project, envName, planAcks), carried);
    else void plan.refetch();
  }

  // The data a deploy deletes is confirmed only by the box as it is now: never carried from an earlier request.
  const destructivePart = destructive && destructiveConfirmed ? { confirmedMigrationNames: destructive.migrationNames } : {};
  const start = (variables: DeployRequest) => {
    if (starting.current) return;
    starting.current = true;
    deploy.mutate(variables, { onSettled: () => (starting.current = false) });
  };

  const send = () => {
    if (!deployGate.allowed || reason !== null || deploying || otherRunning) return;
    start({
      buildHash: shownBuild,
      revision: data?.revision ?? null,
      shown: data?.shown,
      acknowledgeUpgrades: acknowledged,
      ...destructivePart,
      ...timedJobs.part,
    });
  };

  // A refused deploy that deletes data is sent again only once that data is confirmed here.
  const ackBlocked = majorsFrom !== "deploy" ? null : destructive !== null && !destructiveConfirmed ? PLAN_SHEET_COPY.destructive.reason : timedJobs.reason;

  const acknowledge = () => {
    const next = mergeAcknowledgements(acknowledged, ackChecked);
    setAcknowledged(next);
    setAckChecked([]);
    setFocusAfterAck(true);
    // A refused deploy is sent again for the same build and revision, with every acknowledgement so far and the data
    // confirm as the box shows it now (the server checks both again).
    if (majorsFrom === "deploy" && refusedRequest) {
      if (deployGate.allowed && !deploying && !otherRunning && ackBlocked === null)
        start({ ...refusedRequest, confirmedMigrationNames: [], confirmTimedJobs: [], acknowledgeUpgrades: next, ...destructivePart, ...timedJobs.part });
      return;
    }
    // A refused plan (or a major the plan's review names) is planned again with them.
    setPlanAcks(next);
  };

  const downloadOpenApi = async () => {
    setOpenApiFailed(false);
    const answer = await downloadProjectOpenApiSpec(project, data?.revision);
    if (!answer.ok) setOpenApiFailed(true);
  };

  const state = deploying ? "deploying" : deployed ? "deployed" : failed ? "failed" : plan.isPending ? "loading" : plan.isError && !data ? "error" : "ready";
  const planConnectAgain = connectAgain(errorCodeOf(plan.error), onClose);
  const planError = plan.isError && majorsFrom !== "plan" ? describeError(plan.error) : null;

  const upgradesSection = showUpgrades ? (
    <SheetSection title={PLAN_SHEET_COPY.upgradesTitle}>
      <div ref={upgradesRef} tabIndex={-1} data-testid="deploy-plan-upgrade-available" className="flex min-w-0 flex-col gap-3 outline-hidden">
        <UpgradeAcknowledgement
          upgrades={pendingMajors}
          acknowledged={acknowledged}
          checked={ackChecked}
          onToggle={(key, on) => setAckChecked((prev) => (on ? mergeAcknowledgements(prev, [key]) : prev.filter((k) => k !== key)))}
          onConfirm={acknowledge}
          busy={plan.isFetching || deploying}
          confirmLabel={majorsFrom === "deploy" ? PLAN_SHEET_COPY.acknowledgeAndDeploy(env) : PLAN_SHEET_COPY.acknowledgeAndPlan}
          testIdPrefix="deploy-plan"
          headingRef={ackHeadingRef}
          blockedReason={ackBlocked}
        />
        {pendingMajors.length === 0 && acknowledged.length > 0 && data ? (
          <p ref={ackBannerRef} tabIndex={-1} data-testid="deploy-plan-acknowledged-upgrades" className="type-body text-text-secondary outline-hidden">
            {PLAN_SHEET_COPY.acknowledged(acknowledged.join(", "))}
          </p>
        ) : null}
        {reviewBricks > 0 ? (
          <>
            <div>
              <Button
                size="dense"
                icon={reviewOpen ? CaretUpIcon : CaretDownIcon}
                aria-expanded={reviewOpen}
                aria-controls={`${reasonId}-review`}
                data-testid="deploy-plan-review-upgrade-toggle"
                onClick={() => setReviewOpen((o) => !o)}
              >
                {reviewOpen ? PLAN_SHEET_COPY.hideReview : PLAN_SHEET_COPY.showReview(reviewBricks)}
              </Button>
            </div>
            <div id={`${reasonId}-review`}>
              {reviewOpen ? (
                <UpgradeReview review={review} acknowledged={acknowledged} testIdPrefix="deploy-plan" headingRef={reviewHeadingRef} source={reviewSource} />
              ) : null}
            </div>
          </>
        ) : upgrades.isPending ? (
          <Loading label={PLAN_SHEET_COPY.upgradesLoading}>
            <Skeleton shape="row" className="w-full" />
          </Loading>
        ) : null}
      </div>
    </SheetSection>
  ) : null;

  const destructiveSection =
    destructive && !deployed ? (
      <SheetSection title={PLAN_SHEET_COPY.destructive.title}>
        <div data-testid="destructive-migration-guard" className="flex min-w-0 flex-col gap-3 rounded-md border border-status-danger elev-sunk px-4 py-3">
          <p className="type-body text-text-primary">{PLAN_SHEET_COPY.destructive.intro(destructive.migrationNames.length, env)}</p>
          {destructive.warnings.length > 0 ? (
            <ul className="flex min-w-0 flex-col gap-2">
              {destructive.warnings.map((w, index) => (
                <li
                  key={`${w.migrationName}-${w.kind}-${w.affectedTable}-${w.affectedColumn ?? index}`}
                  data-testid={`deploy-plan-destructive-item-${index}`}
                  data-kind={w.kind}
                >
                  <p className="type-body text-text-primary">
                    {PLAN_SHEET_COPY.destructive.item(w.kind, w.migrationName, w.affectedTable, w.affectedColumn ?? null)}
                  </p>
                  <p className="type-caption text-text-secondary">{w.message}</p>
                </li>
              ))}
            </ul>
          ) : null}
          <Checkbox
            testId="destructive-migration-confirm-checkbox"
            label={PLAN_SHEET_COPY.destructive.label(env)}
            checked={destructiveConfirmed}
            onCheckedChange={(on) => setConfirmedFor(on ? destructiveKey : null)}
            {...(deploying ? { disabledReason: PLAN_SHEET_COPY.deployingReason } : {})}
          />
        </div>
      </SheetSection>
    ) : null;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      {...(returnFocus ? { finalFocus: () => returnFocus() ?? true } : {})}
      title={PLAN_SHEET_COPY.title(env)}
      description={PLAN_SHEET_COPY.description(env)}
      width="wide"
      footer={
        <div data-testid="deploy-plan-sheet-footer" className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
          <p id={reasonId} data-testid="deploy-plan-reason" className="mr-auto min-w-0 type-caption text-text-secondary">
            {deployed ? "" : (reason ?? readyLine)}
          </p>
          {data ? (
            <Button
              icon={DownloadSimpleIcon}
              data-testid="download-openapi-btn"
              data-openapi-url={getProjectOpenApiUrl(project, data.revision)}
              onClick={() => void downloadOpenApi()}
            >
              {PLAN_SHEET_COPY.openApi}
            </Button>
          ) : null}
          <Button ref={cancelRef} onClick={onClose} data-testid="deploy-plan-cancel">
            {deployed ? PLAN_SHEET_COPY.close : PLAN_SHEET_COPY.cancel}
          </Button>
          {deployed ? null : (
            <Button
              variant={destructive ? "danger" : "primary"}
              icon={RocketLaunchIcon}
              loading={deploying}
              onClick={send}
              aria-describedby={reasonId}
              reasonPlacement="tooltip"
              data-testid="deploy-plan-deploy"
              disabled={reason !== null && !deploying}
              disabledReason={reason ?? ""}
            >
              {PLAN_SHEET_COPY.title(env)}
            </Button>
          )}
        </div>
      }
    >
      <div data-testid="deploy-plan-sheet" data-env={envName} data-state={state} className="flex min-w-0 flex-col gap-6">
        {progress ? (
          <SheetSection title={PLAN_SHEET_COPY.progressTitle}>
            <div data-testid="deploy-plan-progress" data-state={state}>
              <ProgressSteps
                label={PLAN_SHEET_COPY.progress.label(env)}
                steps={progress}
                {...(deployed && !deployed.noChanges ? { result: { url: deployed.deployment.url, sampleRequest: `GET ${deployed.deployment.url}` } } : {})}
              />
            </div>
          </SheetSection>
        ) : null}
        {otherRunning ? (
          <div data-testid="deploy-plan-other-running">
            <Callout variant="info" title={PLAN_SHEET_COPY.otherRunning(env)} />
          </div>
        ) : null}
        {openApiFailed ? (
          <div role="alert" data-testid="deploy-plan-openapi-error">
            <Callout variant="danger" title={PLAN_SHEET_COPY.openApiFailed} />
          </div>
        ) : null}
        {progress && !failed ? (
          // After the deploy: what it went through stays readable (the review, the data it deleted is gone from the plan).
          upgradesSection
        ) : !data && majorsFrom === "plan" ? (
          // A plan refused for a major: no plan to show, only what needs acknowledging (kept while it is asked again).
          upgradesSection
        ) : plan.isPending && !data ? (
          // Until the plan loads (or when it can't), the next new revision's upgrades are still readable.
          <>
            <Loading label={PLAN_SHEET_COPY.loading}>
              <Skeleton shape="row" className="w-full" />
              <Skeleton shape="row" className="w-full" />
              <Skeleton shape="row" className="w-full" />
            </Loading>
            {upgradesSection}
          </>
        ) : !data ? (
          <>
            <div data-testid="deploy-plan-error">
              <ErrorState
                sentence={planError?.text ?? describeError(plan.error).text}
                onRetry={() => void plan.refetch()}
                retrying={plan.isFetching}
                {...(planError?.details ? { details: planError.details } : {})}
              />
              {planConnectAgain ? (
                <Button
                  variant="primary"
                  className="mt-3 self-start"
                  data-testid="deploy-plan-connect-again"
                  disabled={planConnectAgain.disabledReason !== null}
                  disabledReason={planConnectAgain.disabledReason ?? ""}
                  onClick={planConnectAgain.onClick}
                >
                  {planConnectAgain.label}
                </Button>
              ) : null}
            </div>
            {upgradesSection}
          </>
        ) : (
          <>
            <div data-testid="deploy-plan-counts">
              <PlanCounts label={PLAN_SHEET_COPY.countsLabel} creates={parts!.creates.length} changes={parts!.changes.length} removes={parts!.removes.length} />
            </div>
            <SheetSection title={PLAN_SHEET_COPY.checksTitle}>
              {data.lastDeployDidNotPass ? (
                <div data-testid="deploy-plan-not-passed">
                  <Callout variant="warn" title={PLAN_SHEET_COPY.notPassed(env)}>
                    {PLAN_SHEET_COPY.notPassedBody}
                  </Callout>
                </div>
              ) : data.deployRunning ? (
                <div data-testid="deploy-plan-may-run">
                  <Callout variant="info" title={PLAN_SHEET_COPY.mayRun(env)} />
                </div>
              ) : data.accountChanged ? (
                <div data-testid="deploy-plan-account-changed">
                  <Callout variant="warn" title={PLAN_SHEET_COPY.accountChanged(env)}>
                    {PLAN_SHEET_COPY.accountChangedBody}
                    {data.databaseNotRead ? ` ${PLAN_SHEET_COPY.databaseNotRead}` : null}
                  </Callout>
                </div>
              ) : data.action === "noop" ? (
                <div data-testid="deploy-plan-noop">
                  <Callout variant="info" title={PLAN_SHEET_COPY.noop(env, data.revision ?? data.deployedRev ?? 0)} />
                </div>
              ) : null}
              {data.d1.notes && data.d1.notes.length > 0 ? (
                <div data-testid="deploy-plan-database-notes">
                  <Callout variant="info" title={PLAN_SHEET_COPY.databaseNotes}>
                    {data.d1.notes.map((note) => (
                      <p key={note}>{note}</p>
                    ))}
                  </Callout>
                </div>
              ) : null}
              {data.action === "hot_apply_graphs" ? (
                <div data-testid="deploy-plan-hot-apply">
                  <Callout variant="info" title={PLAN_SHEET_COPY.hotApply.title}>
                    {PLAN_SHEET_COPY.hotApply.body}
                  </Callout>
                </div>
              ) : null}
              {data.action !== "noop" && (data.workflowCount ?? 0) > 0 ? (
                <p data-testid="deploy-plan-workflows" className="type-body text-text-secondary">
                  {PLAN_SHEET_COPY.workflowsNote}
                </p>
              ) : null}
              {envName === "production" && data.promotedFromEnv === "preview" ? (
                <p data-testid="deploy-plan-reused-build" className="type-body text-text-secondary">
                  {PLAN_SHEET_COPY.reusedBuild(data.worker.nextBuildHash.slice(0, 12))}
                </p>
              ) : null}
              {data.promotedFromEnv === "preview" && data.revision !== undefined && (data.headRevision ?? 0) > data.revision ? (
                <p data-testid="deploy-plan-draft-ahead" className="type-body text-text-secondary">
                  {PLAN_SHEET_COPY.draftAhead(data.revision, data.headRevision!)}
                </p>
              ) : null}
              {data.accountPlan ? (
                <div data-testid="deploy-plan-account-plan">
                  <Callout variant="info" title={data.accountPlan.summary}>
                    {data.accountPlan.suggestions.length > 0 ? (
                      <ul className="flex min-w-0 flex-col gap-1">
                        {data.accountPlan.suggestions.map((s) => (
                          <li key={`${s.brick}.${s.setting}`} data-testid={`deploy-plan-account-plan-suggestion-${s.brick}`}>
                            {s.message}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </Callout>
                </div>
              ) : null}
              <CheckList label={PLAN_SHEET_COPY.checksLabel} items={[...(tokenItem ? [tokenItem] : []), ...checks.map(checkItem)]} />
            </SheetSection>
            {upgradesSection}
            {destructiveSection}
            {deployed ? null : (
              <TimedJobsConfirm
                question={timedJobs}
                title={TIMED_JOBS_COPY.titles.deploy}
                where={env}
                cronTriggers={data?.cronTriggers.nextCrons.length ?? 0}
                {...(deploying ? { disabledReason: PLAN_SHEET_COPY.deployingReason } : {})}
              />
            )}
            <SheetSection title={PLAN_SHEET_COPY.changesTitle}>
              <BoundPlan
                label={PLAN_SHEET_COPY.planLabel}
                facts={[
                  { label: PLAN_SHEET_COPY.facts.environment, value: env },
                  { label: PLAN_SHEET_COPY.facts.revision, value: data.revision !== undefined ? `r${data.revision}` : PLAN_SHEET_COPY.facts.notDeployed },
                  {
                    label: PLAN_SHEET_COPY.facts.live,
                    value: data.deployedRev !== undefined && data.deployedRev !== null ? `r${data.deployedRev}` : PLAN_SHEET_COPY.facts.notDeployed,
                  },
                  { label: PLAN_SHEET_COPY.facts.build, value: data.worker.nextBuildHash.slice(0, 12) },
                ]}
                creates={parts!.creates}
                changes={parts!.changes}
                removes={parts!.removes}
                sql={parts!.sql}
                nothing={PLAN_SHEET_COPY.nothingListed}
                sqlNotStored={PLAN_SHEET_COPY.sqlNotStored}
                headingLevel={4}
              />
            </SheetSection>
          </>
        )}
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Sandbox: no plan and no Cloudflare token of the user's; the project's readiness, then the sandbox deploy.

function SandboxSheet({ open, project, orgId, onClose, onFix, onConnectCloudflare }: DeployPlanSheetProps) {
  const env = environmentName("sandbox");
  const reasonId = useId();
  const deployGate = useDeployGate();
  const editGate = useCan("edit_blueprint");
  const revision = useStudioStore((s) => s.currentRevision);
  const projectState = useStudioStore((s) => s.projectState);
  const issues = useReadinessIssues().filter((issue) => issue.severity === "error");
  const start = useTryYourApp(project, orgId);
  // A sandbox deploy still running from a sheet closed since (or Overview's Try your app): shown, never started twice.
  const tryState = useTryYourAppState(project);
  const running = start.isPending || Boolean(tryState?.pending);

  const items: CheckListItem[] =
    issues.length === 0
      ? [{ id: "readiness", testId: "deploy-plan-check-readiness", status: "ok", word: PLAN_SHEET_COPY.words.ready, sentence: PLAN_SHEET_COPY.readinessOk }]
      : issues.map((issue, index) => {
          const copy = readinessCopy(issue.code, subjectOfIssue(issue, projectState), { withDetails: false });
          return {
            id: `readiness-${issue.code}-${index}`,
            testId: `deploy-plan-check-readiness-${issue.code}-${index}`,
            status: "danger",
            word: PLAN_SHEET_COPY.words.needsFix,
            sentence: copy.fix ? `${copy.sentence} ${copy.fix}` : copy.sentence,
            action: {
              label: copy.action ?? PLAN_SHEET_COPY.openFix,
              icon: WrenchIcon,
              onClick: () => onFix(issueTarget(issue, project)),
              disabledReason: editGate.reason,
            },
          };
        });

  const reason = deployGate.reason ?? (running ? PLAN_SHEET_COPY.deployingReason : issues.length > 0 ? PLAN_SHEET_COPY.blockedReason : null);
  const done = start.isSuccess ? start.data : null;
  const progress: ProgressStep[] | null = running
    ? [{ id: "sandbox", title: PLAN_SHEET_COPY.title(env), sentence: PLAN_SHEET_COPY.sandbox.runningSentence, state: "running" }]
    : done
      ? [{ id: "sandbox", title: PLAN_SHEET_COPY.title(env), sentence: noted(PLAN_SHEET_COPY.sandbox.doneSentence(done.revision), done), state: "done" }]
      : start.isError
        ? (() => {
            return [
              {
                id: "sandbox",
                title: PLAN_SHEET_COPY.title(env),
                state: "failed" as const,
                fix: { label: PLAN_SHEET_COPY.planAgain, onClick: () => start.reset() },
                ...describeFailedStep(start.error),
              },
            ];
          })()
        : null;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={PLAN_SHEET_COPY.title(env)}
      description={PLAN_SHEET_COPY.description(env)}
      width="wide"
      footer={
        <div data-testid="deploy-plan-sheet-footer" className="flex min-w-0 flex-1 items-center justify-end gap-2">
          <p id={reasonId} data-testid="deploy-plan-reason" className="mr-auto min-w-0 type-caption text-text-secondary">
            {done ? "" : (reason ?? PLAN_SHEET_COPY.readyReason(env, revision))}
          </p>
          <Button onClick={onClose} data-testid="deploy-plan-cancel">
            {done ? PLAN_SHEET_COPY.close : PLAN_SHEET_COPY.cancel}
          </Button>
          {done ? null : (
            <Button
              variant="primary"
              icon={RocketLaunchIcon}
              loading={running}
              onClick={() => {
                if (deployGate.allowed && reason === null && !running) start.mutate({ previousDeployId: null, lastTryMs: null });
              }}
              aria-describedby={reasonId}
              reasonPlacement="tooltip"
              data-testid="deploy-plan-deploy"
              disabled={reason !== null && !running}
              disabledReason={reason ?? ""}
            >
              {PLAN_SHEET_COPY.title(env)}
            </Button>
          )}
        </div>
      }
    >
      <div
        data-testid="deploy-plan-sheet"
        data-env="sandbox"
        data-state={running ? "deploying" : done ? "deployed" : "ready"}
        className="flex min-w-0 flex-col gap-6"
      >
        {onConnectCloudflare ? <NoAccountNote onConnect={onConnectCloudflare} /> : null}
        {progress ? (
          <SheetSection title={PLAN_SHEET_COPY.progressTitle}>
            <div data-testid="deploy-plan-progress">
              <ProgressSteps label={PLAN_SHEET_COPY.progress.label(env)} steps={progress} />
            </div>
          </SheetSection>
        ) : null}
        <SheetSection title={PLAN_SHEET_COPY.checksTitle}>
          <CheckList label={PLAN_SHEET_COPY.checksLabel} items={items} />
        </SheetSection>
        <SheetSection title={PLAN_SHEET_COPY.changesTitle}>
          <p data-testid="deploy-plan-sandbox-note" className="type-body text-text-secondary">
            {PLAN_SHEET_COPY.sandbox.noPlan(revision)}
          </p>
        </SheetSection>
      </div>
    </Sheet>
  );
}
