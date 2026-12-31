// Story 16.8: what the account and organization pages ask of the server: the download, and the two deletions. A deletion's answer
// can get lost after it went through, so nothing here calls it failed before it asked who is signed in and what is still there.
import { StudioApiError, fetchAuthMe, studioFetch } from "../api.ts";

export interface AccountFacts {
  hasPassword: boolean;
  /** Signed in within the last ten minutes. */
  justSignedIn: boolean;
  /** How to reach the people who run this Studio, when they set it. */
  contact: string | null;
  /** The sign-in page can set a new password for somebody who forgot theirs. */
  passwordReset: boolean;
  /** These go with the account. */
  onlyMemberOf: Named[];
}

export async function fetchAccountFacts(): Promise<AccountFacts> {
  const res = await studioFetch("/api/me/account", { credentials: "include" });
  const body = (await res.json().catch(() => null)) as (AccountFacts & { error?: { code?: string; message?: string } }) | null;
  if (!res.ok || !body) throw new StudioApiError(res.status, body?.error?.code ?? "REQUEST_FAILED", body?.error?.message ?? "Failed to load the account");
  return body;
}

export const exportPath = (orgId: string | null) => (orgId === null ? "/api/me/export" : `/api/orgs/${encodeURIComponent(orgId)}/export`);

interface KeptEnvironment {
  project: string;
  envName: string;
  accountName: string | null;
}
interface Named {
  id: string;
  name: string;
}
interface BlockingOrganization extends Named {
  otherMembers?: number;
  suspended?: boolean;
}

export interface DeletionAnswer {
  finished: boolean;
  /** Missing when the answer that had them got lost. */
  environmentsKept?: KeptEnvironment[];
  cloudflareNotConfirmed?: number;
  pendingPurges?: string[];
  previewsMayAnswer?: number;
  membersWithoutAccess?: number;
  deletedOrganizations?: Named[];
  leftOrganizations?: Named[];
  cloudflareAccountsKept?: { orgId: string; accountName: string | null }[];
}

export type Outcome =
  | { kind: "deleted"; answer: DeletionAnswer }
  | { kind: "refused"; code: string; organizations: BlockingOrganization[] }
  /** The person is signed out and the answer got lost. */
  | { kind: "signed-out" }
  /** The session had ended before the request came, so it deleted nothing. */
  | { kind: "session-ended" }
  /** The organization is not theirs any more, and they did not delete it. */
  | { kind: "not-theirs" }
  | { kind: "still-there" }
  | { kind: "unknown" };

type Sent = { ok: true; answer: DeletionAnswer } | { ok: false; status: number; code: string; organizations: BlockingOrganization[] } | null;

/** Null when no answer can be read. */
async function send(path: string, init: RequestInit): Promise<Sent> {
  try {
    const res = await studioFetch(path, { ...init, credentials: "include", headers: { "content-type": "application/json" } });
    const body = (await res.json()) as (DeletionAnswer & { ok?: boolean; error?: { code?: string; organizations?: BlockingOrganization[] } }) | null;
    if (res.ok) return body?.ok === true ? { ok: true, answer: body } : null;
    return { ok: false, status: res.status, code: body?.error?.code ?? "REQUEST_FAILED", organizations: body?.error?.organizations ?? [] };
  } catch {
    return null;
  }
}

/** The request may still be on its way when its answer is given up: look a few times before calling it not done. */
const LOOK_AGAIN_MS = [0, 1500, 3500, 5000];

async function lookUntil(gone: (me: Awaited<ReturnType<typeof fetchAuthMe>>) => boolean, times = 1): Promise<"gone" | "there" | "unknown"> {
  let seen = 0;
  let last: "there" | "unknown" = "unknown";
  for (const wait of LOOK_AGAIN_MS) {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const me = await fetchAuthMe();
    if (me.status === "unreachable") {
      last = "unknown";
      continue;
    }
    if (gone(me)) {
      seen += 1;
      if (seen === times) return "gone";
      last = "unknown";
      continue;
    }
    seen = 0;
    last = "there";
  }
  return last;
}

export async function whetherPersonIsGone(personId: string): Promise<Outcome> {
  // Twice: the server also answers "signed out" when it could not read the session.
  const found = await lookUntil((me) => me.status === "signed-out" || (me.status === "signed-in" && me.user.id !== personId), 2);
  return { kind: found === "gone" ? "signed-out" : found === "there" ? "still-there" : "unknown" };
}

export async function deleteAccount(personId: string, password: string | null, told: string[], onLost: () => void): Promise<Outcome> {
  const sent = await send("/api/me/delete", {
    method: "POST",
    body: JSON.stringify({ account: personId, organizations: told, ...(password === null ? {} : { password }) }),
  });
  if (sent?.ok) return { kind: "deleted", answer: sent.answer };
  if (sent?.status === 401 && sent.code === "UNAUTHORIZED") {
    // This request met no session, so it deleted nothing. The server also says so when it could not read the session.
    const me = await fetchAuthMe();
    return { kind: me.status === "signed-out" ? "session-ended" : "still-there" };
  }
  if (sent && sent.status < 500) return { kind: "refused", code: sent.code, organizations: sent.organizations };
  onLost();
  return whetherPersonIsGone(personId);
}

const deleteOnce = (orgId: string) => send(`/api/orgs/${encodeURIComponent(orgId)}`, { method: "DELETE" });

/** For an organization that is not in the person's list any more: the server goes on only when they deleted it themselves. */
async function goOn(orgId: string): Promise<Outcome> {
  const sent = await deleteOnce(orgId);
  if (sent?.ok) return { kind: "deleted", answer: sent.answer };
  return { kind: sent && sent.status < 500 ? "not-theirs" : "unknown" };
}

export async function whetherOrganizationIsGone(orgId: string): Promise<Outcome> {
  const found = await lookUntil(
    (me) => me.status === "signed-in" && !me.user.suspended && ![...me.orgs, ...(me.user.suspendedOrgs ?? [])].some((org) => org.id === orgId),
  );
  return found === "gone" ? goOn(orgId) : { kind: found === "there" ? "still-there" : "unknown" };
}

/** Deletes the organization, and goes on while each round removes something. */
export async function deleteOrganization(orgId: string, onLost: () => void): Promise<Outcome> {
  const first = await deleteOnce(orgId);
  let answer: DeletionAnswer;
  if (first?.ok) answer = first.answer;
  else {
    if (first && first.status < 500 && first.code !== "FORBIDDEN_ORG") return { kind: "refused", code: first.code, organizations: [] };
    onLost();
    const found = await whetherOrganizationIsGone(orgId);
    if (found.kind !== "deleted") return found;
    answer = found.answer;
  }
  return { kind: "deleted", answer: (await finishOrganization(orgId, answer)).answer };
}

/** What the first answer listed stays; how much is left comes from the last one. */
export async function finishOrganization(orgId: string, sofar: DeletionAnswer): Promise<{ answer: DeletionAnswer; failed: boolean }> {
  let answer = sofar;
  while (!answer.finished) {
    const next = await deleteOnce(orgId);
    if (!next?.ok) return { answer, failed: true };
    const before = answer.pendingPurges?.length ?? Infinity;
    answer = { ...answer, ...next.answer };
    if ((answer.pendingPurges?.length ?? Infinity) >= before) return { answer, failed: false };
  }
  return { answer, failed: false };
}
