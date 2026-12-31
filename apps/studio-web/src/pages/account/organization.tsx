import { TrashIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ACCOUNT_COPY } from "../../copy/account.ts";
import { describeError } from "../../copy/errors.ts";
import { deleteOrganization, finishOrganization, whetherOrganizationIsGone } from "../../data/account.ts";
import type { DeletionAnswer, Outcome } from "../../data/account.ts";
import { useMembers } from "../../data/members.ts";
import { changeLeaving, forgetOrganization, setLeaving, useLeaving } from "../../shell/deleted.ts";
import { useStudioStore } from "../../store.ts";
import type { StudioOrg } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Link } from "../../ui/link.tsx";
import { NotFoundPage } from "../not-found/index.tsx";
import { MembersSection } from "../settings/index.tsx";
import { DownloadSection } from "./download.tsx";
import { Lines, OwnFrame, OwnSection, Said, useFocusWhen, useStayWhile } from "./frame.tsx";
import { useSignInAgain } from "./index.tsx";
import { LeftAtCloudflare, NotDone } from "./outcome.tsx";

// Story 16.8: an organization's own page, also for one without a project and on a phone: its members, its data as a file, and
// its end. Only an owner gets the last two; the others read whom to ask.

const COPY = ACCOUNT_COPY.organization;

export function OrganizationPage({ orgId, go }: { orgId: string; go?: "download" | "delete" }) {
  const org = useStudioStore((s) => s.orgs.find((o) => o.id === orgId));
  const active = useStudioStore((s) => s.activeOrgId === orgId);
  const leaving = useLeaving((s) => (s.leaving?.id === orgId ? s.leaving : null));
  const [shown, setShown] = useState<StudioOrg | undefined>(org);
  useLayoutEffect(() => {
    if (org) setShown(org);
  }, [org]);
  // The members below are those of the store's organization.
  useLayoutEffect(() => {
    if (!org || active) return;
    const { projects, applyRoute } = useStudioStore.getState();
    applyRoute({ org: orgId, project: projects.find((p) => p.orgId === orgId)?.project ?? null });
  }, [org, active, orgId]);
  useEffect(() => () => setLeaving(null), []);

  const titleRef = useFocusWhen<HTMLHeadingElement>(go === undefined && Boolean(org) && active);
  const outcome = leaving?.outcome;
  if (outcome?.kind === "deleted") return <OrganizationDeleted orgId={orgId} name={leaving!.name} answer={outcome.answer} working={leaving!.step !== "over"} />;
  if (outcome?.kind === "not-theirs") return <NotTheirs />;
  if (!shown || (!org && !leaving)) return <NotFoundPage kind="org" name={orgId} />;
  if (org && !active) return null;
  const owner = shown.role === "owner";
  return (
    <OwnFrame title={COPY.title(shown.name)} description={COPY.description} titleRef={titleRef} testId="organization-page">
      <OwnSection id="members" heading={COPY.membersHeading}>
        {org ? <MembersSection /> : null}
      </OwnSection>
      {owner ? <OwnerSections org={shown} {...(go ? { go } : {})} /> : <AskAnOwner orgId={orgId} />}
    </OwnFrame>
  );
}

/** Whom to ask, by name. */
export function AskAnOwner({ orgId }: { orgId: string }) {
  const members = useMembers(orgId);
  const owners = (members.data?.members ?? [])
    .filter((m) => m.role === "owner")
    .map((m) => m.name ?? "")
    .filter(Boolean);
  return (
    <div data-testid="owners-only">
      <Callout variant="info" title={COPY.ownersOnlyTitle}>
        {COPY.ownersOnly(owners)}
      </Callout>
    </div>
  );
}

const plain = (name: string) => name.trim().replace(/\s+/g, " ");

function OwnerSections({ org, go }: { org: StudioOrg; go?: "download" | "delete" }) {
  const queryClient = useQueryClient();
  const signInAgain = useSignInAgain(`/o/${encodeURIComponent(org.id)}/settings?go=download`, "download");
  const downloadRef = useFocusWhen<HTMLHeadingElement>(go === "download");
  const deleteRef = useFocusWhen<HTMLHeadingElement>(go === "delete");
  const leaving = useLeaving((s) => (s.leaving?.id === org.id ? s.leaving : null));
  const [typed, setTyped] = useState("");
  const sending = useRef(false);
  const working = leaving !== null && leaving.step !== "over";
  useStayWhile(working);
  const outcome = leaving?.outcome ?? null;
  // Shown and compared with single spaces; a name of nothing but spaces is confirmed by the id.
  const name = plain(org.name) || org.id;
  const problem = plain(typed) === "" ? COPY.typeFirst : plain(typed) === name ? null : COPY.mismatch;

  const run = (work: (onLost: () => void) => Promise<Outcome>, checking = false) => {
    if (sending.current) return;
    sending.current = true;
    setLeaving({ id: org.id, name: org.name, step: checking ? "checking" : "sending", outcome: checking ? outcome : null });
    void work(() => changeLeaving(org.id, { step: "checking" }))
      .then(async (found) => {
        changeLeaving(org.id, { step: "over", outcome: found });
        if (found.kind === "deleted" || found.kind === "not-theirs") await forgetOrganization(queryClient, org.id);
      })
      .finally(() => {
        sending.current = false;
      });
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!problem) run((onLost) => deleteOrganization(org.id, onLost));
  };
  const refusal: Record<string, string> = {
    ORG_DEPLOY_RUNNING: COPY.deployRunning,
    ORGANIZATION_SUSPENDED: COPY.suspended,
    FORBIDDEN_ROLE: COPY.notOwner,
  };

  return (
    <>
      <DownloadSection orgId={org.id} headingRef={downloadRef} onSignInAgain={signInAgain} />
      <OwnSection id="delete" heading={COPY.heading} headingRef={deleteRef}>
        <Lines title={ACCOUNT_COPY.remove.goesTitle} lines={COPY.goes} />
        <Lines title={ACCOUNT_COPY.remove.staysTitle} lines={COPY.stays} />
        <Lines title={ACCOUNT_COPY.remove.runsTitle} lines={[ACCOUNT_COPY.remove.runs]} />
        <Callout
          variant="warn"
          title={ACCOUNT_COPY.remove.downloadFirst}
          action={{ label: ACCOUNT_COPY.remove.goToDownload, onClick: () => downloadRef.current?.focus() }}
        />
        {outcome?.kind === "refused" ? (
          <Said on={outcome} testId="delete-refused">
            <Callout variant="danger" title={ACCOUNT_COPY.remove.failedTitle}>
              {refusal[outcome.code] ?? describeError({ code: outcome.code }).text}
            </Callout>
          </Said>
        ) : null}
        {outcome?.kind === "still-there" || outcome?.kind === "unknown" ? (
          <NotDone on={outcome} unknown={outcome.kind === "unknown"} checking={working} onCheck={() => run(() => whetherOrganizationIsGone(org.id), true)} />
        ) : null}
        {outcome?.kind === "unknown" ? null : (
          <form data-testid="delete-form" className="flex min-w-0 flex-col gap-4" onSubmit={onSubmit} noValidate>
            <Field label={COPY.confirmLabel(name)} helper={COPY.confirmHelper}>
              <Input data-testid="delete-confirm" value={typed} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
            </Field>
            <div className="flex min-w-0 justify-end">
              <Button
                type="submit"
                data-testid="delete-submit"
                variant="danger"
                icon={TrashIcon}
                loading={working}
                disabled={working || problem !== null}
                disabledReason={working ? ACCOUNT_COPY.remove.deleting : (problem ?? "")}
              >
                {COPY.submit}
              </Button>
            </div>
          </form>
        )}
        <p role="status" data-testid="delete-status" className="type-body text-text-secondary empty:hidden">
          {working ? (leaving.step === "checking" ? ACCOUNT_COPY.remove.checking : ACCOUNT_COPY.remove.deleting) : ""}
        </p>
      </OwnSection>
    </>
  );
}

function OrganizationDeleted({ orgId, name, answer, working }: { orgId: string; name: string; answer: DeletionAnswer; working: boolean }) {
  const titleRef = useFocusWhen<HTMLHeadingElement>(answer);
  const others = answer.membersWithoutAccess ?? 0;
  const [failed, setFailed] = useState(0);
  useStayWhile(working);
  const goOn = () => {
    if (working) return;
    setFailed(0);
    changeLeaving(orgId, { step: "sending" });
    void finishOrganization(orgId, answer).then((next) => {
      changeLeaving(orgId, { step: "over", ...(next.failed ? {} : { outcome: { kind: "deleted", answer: { ...next.answer } } }) });
      if (next.failed) setFailed((n) => n + 1);
    });
  };
  return (
    <OwnFrame title={answer.finished ? COPY.doneTitle(name) : COPY.unfinishedTitle(name)} titleRef={titleRef} testId="organization-deleted">
      <div role="status" className="flex min-w-0 flex-col gap-4">
        <p className="type-body text-text-secondary">{answer.finished ? COPY.done : COPY.unfinished(answer.pendingPurges?.length ?? 0)}</p>
        {others > 0 ? <p className="type-body text-text-secondary">{COPY.others(others)}</p> : null}
        <LeftAtCloudflare answer={answer} />
      </div>
      {failed ? (
        <Said on={failed} testId="finish-failed">
          <Callout variant="danger" title={COPY.finishFailedTitle}>
            {COPY.finishFailed}
          </Callout>
        </Said>
      ) : null}
      {answer.finished ? null : (
        <div>
          <Button data-testid="delete-finish" variant="primary" loading={working} onClick={goOn}>
            {COPY.finish}
          </Button>
        </div>
      )}
      <p>
        <Link to="/account">{COPY.toAccount}</Link>
      </p>
    </OwnFrame>
  );
}

function NotTheirs() {
  const titleRef = useFocusWhen<HTMLHeadingElement>(true);
  return (
    <OwnFrame title={COPY.goneTitle} titleRef={titleRef} testId="organization-gone">
      <p role="status" className="type-body text-text-secondary">
        {COPY.gone}
      </p>
    </OwnFrame>
  );
}
