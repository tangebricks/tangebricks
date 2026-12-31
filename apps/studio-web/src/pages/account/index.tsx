import { TrashIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ACCOUNT_COPY } from "../../copy/account.ts";
import { describeError } from "../../copy/errors.ts";
import { deleteAccount, fetchAccountFacts, whetherPersonIsGone } from "../../data/account.ts";
import type { DeletionAnswer, Outcome } from "../../data/account.ts";
import { changeLeaving, forgetPerson, setLeaving, useLeaving } from "../../shell/deleted.ts";
import { signOutEverywhere } from "../../shell/sign-out.ts";
import { useStudioStore } from "../../store.ts";
import { formatRoleLabel } from "../../types.ts";
import type { StudioUser } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Link } from "../../ui/link.tsx";
import { toast } from "../../ui/toast.tsx";
import { DownloadSection } from "./download.tsx";
import { Lines, OwnFrame, OwnSection, Said, useFocusWhen, useStayWhile } from "./frame.tsx";
import { LeftAtCloudflare, NotDone } from "./outcome.tsx";
import { ChangePasswordSection } from "./password.tsx";

// Story 16.8: the person's own account: who they are, their organizations, their data as a file, and the end of the account.
// Deleting signs them out, so what the server answered is kept in `useLeaving` and shown without a session.

const COPY = ACCOUNT_COPY.person;

/** Signs out, then opens the sign-in page, which says why and comes back to `to`. */
export function useSignInAgain(to: string, why: "download" | "delete"): () => void {
  const queryClient = useQueryClient();
  const router = useRouter();
  const again = () =>
    void signOutEverywhere({
      queryClient,
      toSignIn: async () => {
        await router.navigate({ to: "/sign-in", search: { redirect: to, why }, replace: true });
        return true;
      },
      onFailed: () => toast("Couldn't sign out", { description: "You're still signed in. Check your connection and try again.", tone: "error", retry: again }),
    });
  return again;
}

export function AccountPage({ go }: { go?: "download" | "delete" }) {
  const user = useStudioStore((s) => s.user);
  const orgs = useStudioStore((s) => s.orgs);
  const leaving = useLeaving((s) => s.leaving);
  const signInToDownload = useSignInAgain("/account?go=download", "download");
  const router = useRouter();
  const downloadRef = useFocusWhen<HTMLHeadingElement>(go === "download");
  const deleteRef = useFocusWhen<HTMLHeadingElement>(go === "delete");
  const titleRef = useFocusWhen<HTMLHeadingElement>(go === undefined);
  // The person stays on the page while their session ends under it.
  const [person, setPerson] = useState<StudioUser | null>(user);
  useLayoutEffect(() => {
    if (user) setPerson(user);
  }, [user]);
  // Nothing of a deleted account is left behind for the next person at this computer.
  useEffect(() => () => setLeaving(null), []);

  // The same question as in the section that deletes the account, so it is asked once.
  const facts = useQuery({ queryKey: ["me", person?.id, "account"], queryFn: fetchAccountFacts, staleTime: 0, enabled: person !== null && leaving === null });

  if (!person) return null;
  const mine = leaving?.id === person.id ? leaving : null;
  const over = mine?.outcome;
  if (mine && (over?.kind === "deleted" || over?.kind === "signed-out"))
    return <AccountDeleted answer={over.kind === "deleted" ? over.answer : null} certain={over.kind === "deleted" || mine.heard === true} />;

  return (
    <OwnFrame title={ACCOUNT_COPY.title} titleRef={titleRef} testId="account-page">
      <OwnSection id="who" heading={ACCOUNT_COPY.who.heading}>
        <dl className="flex min-w-0 flex-col gap-2 type-body">
          <dt className="type-label text-text-secondary">{ACCOUNT_COPY.who.name}</dt>
          <dd>{person.name}</dd>
          <dt className="type-label text-text-secondary">{ACCOUNT_COPY.who.email}</dt>
          <dd>{person.email}</dd>
        </dl>
      </OwnSection>
      {orgs.length + (person.suspendedOrgs?.length ?? 0) > 0 ? (
        <OwnSection id="organizations" heading={ACCOUNT_COPY.organizations.heading}>
          <p className="type-body text-text-secondary">{ACCOUNT_COPY.organizations.lead}</p>
          <ul className="flex min-w-0 flex-col gap-3 type-body">
            {orgs.map((org) => (
              <li key={org.id} className="flex min-w-0 flex-col">
                <Link to="/o/$org/settings" params={{ org: org.id }}>
                  {org.name}
                </Link>
                <span className="type-caption text-text-secondary">{ACCOUNT_COPY.organizations.role(formatRoleLabel(org.role).toLowerCase())}</span>
              </li>
            ))}
            {(person.suspendedOrgs ?? []).map((org) => (
              <li key={org.id} className="flex min-w-0 flex-col">
                <span>{org.name}</span>
                <span className="type-caption text-text-secondary">{ACCOUNT_COPY.organizations.suspended}</span>
              </li>
            ))}
          </ul>
        </OwnSection>
      ) : null}
      {facts.data?.hasPassword ? <ChangePasswordSection email={person.email} /> : null}
      <DownloadSection
        orgId={null}
        headingRef={downloadRef}
        onSignInAgain={signInToDownload}
        {...(person.confirmEmail ? { onConfirmEmail: () => void router.navigate({ to: "/" }) } : {})}
      />
      <DeleteAccountSection person={person} headingRef={deleteRef} downloadRef={downloadRef} />
    </OwnFrame>
  );
}

function DeleteAccountSection({
  person,
  headingRef,
  downloadRef,
}: {
  person: StudioUser;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  downloadRef: React.RefObject<HTMLHeadingElement | null>;
}) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const leaving = useLeaving((s) => (s.leaving?.id === person.id ? s.leaving : null));
  const facts = useQuery({ queryKey: ["me", person.id, "account"], queryFn: fetchAccountFacts, staleTime: 0, enabled: leaving === null });
  const signInAgain = useSignInAgain("/account?go=delete", "delete");
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const sending = useRef(false);
  const working = leaving !== null && leaving.step !== "over";
  useStayWhile(working);
  const outcome = leaving?.outcome ?? null;
  const refused = outcome?.kind === "refused" ? outcome : null;
  const contact = facts.data?.contact ?? null;
  const mustSignIn = facts.data?.hasPassword === false && (!facts.data.justSignedIn || refused?.code === "ACCOUNT_SIGN_IN_AGAIN");

  const typedRight = typed.trim().toLowerCase() === person.email.toLowerCase();
  const problem = typed.trim() === "" ? COPY.typeFirst : !typedRight ? COPY.mismatch : facts.data?.hasPassword && password === "" ? COPY.passwordFirst : null;

  const run = (work: (onLost: () => void) => Promise<Outcome>, checking = false) => {
    if (sending.current) return;
    sending.current = true;
    setLeaving({ id: person.id, name: person.name, step: checking ? "checking" : "sending", outcome: checking ? outcome : null });
    void work(() => changeLeaving(person.id, { step: "checking" }))
      .then(async (answered) => {
        setPassword("");
        // Another tab was faster.
        const found: Outcome = answered.kind === "session-ended" && useLeaving.getState().leaving?.heard ? { kind: "signed-out" } : answered;
        // The words first: the page must not turn into the sign-in page when the session goes.
        changeLeaving(person.id, { step: "over", outcome: found });
        if (found.kind === "refused") void facts.refetch();
        if (found.kind === "session-ended") {
          void queryClient.cancelQueries();
          queryClient.clear();
          useStudioStore.getState().signOut();
          await router.navigate({ to: "/sign-in", search: { redirect: "/account?go=delete", why: "delete" }, replace: true });
          return;
        }
        if (found.kind === "deleted" || found.kind === "signed-out") await forgetPerson(queryClient, person.id);
      })
      .finally(() => {
        sending.current = false;
      });
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (problem || !facts.data || mustSignIn) return;
    const secret = facts.data.hasPassword ? password : null;
    const told = facts.data.onlyMemberOf.map((org) => org.id);
    run((onLost) => deleteAccount(person.id, secret, told, onLost));
  };

  return (
    <OwnSection id="delete" heading={COPY.heading} headingRef={headingRef}>
      <Lines title={ACCOUNT_COPY.remove.goesTitle} lines={COPY.goes} />
      <Lines title={ACCOUNT_COPY.remove.staysTitle} lines={COPY.stays} />
      <Lines title={ACCOUNT_COPY.remove.runsTitle} lines={[ACCOUNT_COPY.remove.runs]} />
      {facts.data && facts.data.onlyMemberOf.length > 0 ? (
        <div data-testid="delete-alone">
          <Lines title={COPY.alone(facts.data.onlyMemberOf.map((org) => org.name))} lines={facts.data.onlyMemberOf.map((org) => org.name)} />
        </div>
      ) : null}
      <Callout
        variant="warn"
        title={ACCOUNT_COPY.remove.downloadFirst}
        action={{ label: ACCOUNT_COPY.remove.goToDownload, onClick: () => downloadRef.current?.focus() }}
      />
      {facts.isPending && !leaving ? <p className="type-body text-text-secondary">{COPY.loading}</p> : null}
      {facts.isError ? (
        <Callout variant="danger" title={COPY.loadFailed} action={{ label: ACCOUNT_COPY.remove.checkAgain, onClick: () => void facts.refetch() }}>
          {describeError(facts.error).text}
        </Callout>
      ) : null}
      {refused && !mustSignIn ? <Refusal refused={refused} contact={contact} /> : null}
      {outcome?.kind === "still-there" || outcome?.kind === "unknown" ? (
        <NotDone on={outcome} unknown={outcome.kind === "unknown"} checking={working} onCheck={() => run(() => whetherPersonIsGone(person.id), true)} />
      ) : null}
      {mustSignIn ? (
        <SignInFirst refused={refused} onSignIn={signInAgain} />
      ) : facts.data && outcome?.kind !== "unknown" ? (
        <form data-testid="delete-form" className="flex min-w-0 flex-col gap-4" onSubmit={onSubmit} noValidate>
          <Field label={COPY.confirmLabel(person.email)} helper={COPY.confirmHelper}>
            <Input
              data-testid="delete-confirm"
              value={typed}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              onChange={(e) => setTyped(e.target.value)}
            />
          </Field>
          {facts.data.hasPassword ? (
            <Field label={COPY.password} helper={facts.data.passwordReset ? COPY.forgotReset : COPY.forgot(contact)}>
              <Input
                data-testid="delete-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
          ) : null}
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
      ) : null}
      <p role="status" data-testid="delete-status" className="type-body text-text-secondary empty:hidden">
        {working ? (leaving.step === "checking" ? ACCOUNT_COPY.remove.checking : ACCOUNT_COPY.remove.deleting) : ""}
      </p>
    </OwnSection>
  );
}

/** Said aloud and focused when it is the answer to a try; just there when the page knew before. */
function SignInFirst({ refused, onSignIn }: { refused: Outcome | null; onSignIn: () => void }) {
  const callout = (
    <Callout variant="info" title={COPY.signInTitle} action={{ label: ACCOUNT_COPY.download.signInButton, onClick: onSignIn }}>
      {refused ? `${ACCOUNT_COPY.remove.failedTitle} ` : ""}
      {COPY.signIn}
    </Callout>
  );
  return refused ? (
    <Said on={refused} testId="delete-sign-in">
      {callout}
    </Said>
  ) : (
    <div data-testid="delete-sign-in">{callout}</div>
  );
}

function Refusal({ refused, contact }: { refused: Extract<Outcome, { kind: "refused" }>; contact: string | null }) {
  const words: Record<string, string> = {
    ACCOUNT_PASSWORD_WRONG: COPY.wrongPassword,
    ACCOUNT_PASSWORD_NEEDED: COPY.passwordFirst,
    ACCOUNT_ONLY_OWNER: COPY.onlyOwner,
    ACCOUNT_ORGANIZATION_SUSPENDED: COPY.suspended(contact),
    ACCOUNT_DEPLOY_RUNNING: COPY.deployRunning,
    ACCOUNT_CHANGED: COPY.changed,
    ACCOUNT_OTHER: COPY.otherAccount,
    ACCOUNT_ORGANIZATIONS_CHANGED: COPY.organizationsChanged,
    RATE_LIMITED: COPY.tooMany,
  };
  const { code, organizations } = refused;
  return (
    <Said on={refused} testId="delete-refused">
      <Callout variant="danger" title={ACCOUNT_COPY.remove.failedTitle}>
        {words[code] ?? describeError({ code }).text}
      </Callout>
      {organizations.length > 0 ? (
        <ul className="mt-3 flex min-w-0 list-disc flex-col gap-1 pl-5 type-body">
          {organizations.map((org) => (
            <li key={org.id}>
              {code === "ACCOUNT_ORGANIZATION_SUSPENDED" || org.suspended ? (
                org.name
              ) : (
                <Link to="/o/$org/settings" params={{ org: org.id }}>
                  {org.name}
                </Link>
              )}
              {org.otherMembers ? <span className="text-text-secondary">, {COPY.others(org.otherMembers)}</span> : null}
              {code !== "ACCOUNT_ORGANIZATION_SUSPENDED" && org.suspended ? (
                <span className="block text-text-secondary">{COPY.suspendedToo(contact)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </Said>
  );
}

/** Shown without a session. `answer` is missing when it got lost; then `certain` says whether another tab confirmed it. */
function AccountDeleted({ answer, certain }: { answer: DeletionAnswer | null; certain: boolean }) {
  const titleRef = useFocusWhen<HTMLHeadingElement>(true);
  return (
    <OwnFrame title={certain ? COPY.doneTitle : COPY.likelyTitle} titleRef={titleRef} back={false} testId="account-deleted">
      <div role="status" className="flex min-w-0 flex-col gap-4">
        <p className="type-body text-text-secondary">{answer ? COPY.done : certain ? COPY.otherTab : COPY.likely}</p>
        {answer && !answer.finished ? (
          <p data-testid="delete-unfinished" className="type-body text-text-secondary">
            {COPY.unfinished}
          </p>
        ) : null}
        {answer?.deletedOrganizations?.length ? <Lines title={COPY.deletedOrganizations} lines={answer.deletedOrganizations.map((org) => org.name)} /> : null}
        {answer?.leftOrganizations?.length ? <Lines title={COPY.leftOrganizations} lines={answer.leftOrganizations.map((org) => org.name)} /> : null}
        {answer?.cloudflareAccountsKept?.length ? (
          <div data-testid="kept-accounts">
            <Lines
              title={COPY.accountsKept}
              lines={answer.cloudflareAccountsKept.map((kept) =>
                COPY.account(kept.accountName, answer.leftOrganizations?.find((org) => org.id === kept.orgId)?.name ?? kept.orgId),
              )}
            />
          </div>
        ) : null}
        <LeftAtCloudflare answer={answer ?? { finished: false }} />
        {answer ? <p className="type-body text-text-secondary">{COPY.readNow}</p> : null}
      </div>
      <p>
        <Link to="/sign-in">{COPY.toSignIn}</Link>
      </p>
    </OwnFrame>
  );
}
