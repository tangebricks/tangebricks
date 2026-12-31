import { SIGN_UP_COPY } from "./copy/auth.ts";
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { QueryClient } from "@tanstack/react-query";
import { errorText } from "./copy/errors.ts";
import { connection, isNetworkFailure, trackSave } from "./sync-status.ts";
import type {
  BlueprintState,
  InboxRisk,
  ProposalRecord,
  ProposalStatus,
  ReadinessResult,
  RevisionSummary,
  SemanticDiffPayload,
  StudioConnectionRequest,
  StudioOrg,
  StudioOrgRole,
  StudioProjectSummary,
  StudioSecretKind,
  StudioSecretMetadata,
  StudioSecretStatus,
  StudioTerms,
  StudioUser,
  WorkflowDefinition,
} from "./types.ts";

/**
 * Every request Studio makes to its server goes through here (story 7.9), so the connection monitor hears about it: an
 * HTTP answer of any status means the server is reachable, and a fetch that rejects with no response (a TypeError, not
 * an abort) is a network failure that can make Studio say Offline. A 5xx is an answer, never offline.
 */
export async function studioFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await globalThis.fetch(input, init);
  } catch (error) {
    if (isNetworkFailure(error)) connection.requestFailed();
    throw error;
  }
  connection.answered();
  if (res.status === 401 && unauthorizedListener && !isAuthRequest(input)) unauthorizedListener();
  return res;
}

let unauthorizedListener: (() => void) | null = null;

/**
 * Story 13.6: hears every 401 from a route outside `/api/auth/` (session-expiry.ts decides whether the session ended).
 * The auth routes answer 401 as part of their job (a wrong password, no session yet), so they never count.
 */
export function setUnauthorizedListener(listener: (() => void) | null): void {
  unauthorizedListener = listener;
}

function isAuthRequest(input: RequestInfo | URL): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return url.includes("/api/auth/");
}

export function createStudioQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
      },
    },
  });
}

/**
 * What the session check found (story 7.14 review). Only a 401 or 403 means signed out. Any other failure (a network
 * error, a 5xx, an answer that is not a session) is "unreachable": Studio does not know, so it must not sign anyone out.
 */
export type SessionCheck = { status: "signed-in"; user: StudioUser; orgs: StudioOrg[] } | { status: "signed-out" } | { status: "unreachable"; detail: string };

export async function fetchAuthMe(): Promise<SessionCheck> {
  let res: Response;
  try {
    res = await studioFetch("/api/auth/me", { credentials: "include" });
  } catch (error) {
    return { status: "unreachable", detail: error instanceof Error ? error.message : String(error) };
  }
  if (res.status === 401 || res.status === 403) return { status: "signed-out" };
  if (!res.ok) return { status: "unreachable", detail: `GET /api/auth/me answered ${res.status}` };
  try {
    const data = (await res.json()) as {
      user?: { id: string; email?: string; name?: string; displayName?: string; confirmEmail?: boolean } & Pick<StudioUser, "suspended" | "acceptTerms">;
      orgs?: StudioOrg[];
      suspendedOrgs?: StudioUser["suspendedOrgs"];
      contact?: string | null;
    };
    if (!data.user?.id) return { status: "signed-out" };
    return {
      status: "signed-in",
      user: {
        id: data.user.id,
        email: data.user.email ?? "",
        name: data.user.name ?? data.user.displayName ?? data.user.email ?? "User",
        ...(data.user.confirmEmail ? { confirmEmail: true } : {}),
        ...(data.user.acceptTerms ? { acceptTerms: data.user.acceptTerms } : {}),
        ...(data.user.suspended ? { suspended: data.user.suspended } : {}),
        ...(data.suspendedOrgs?.length ? { suspendedOrgs: data.suspendedOrgs, suspendedOrgsContact: data.contact ?? null } : {}),
      },
      orgs: data.orgs ?? [],
    };
  } catch (error) {
    return { status: "unreachable", detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function signInWithEmail(input: { email: string; password: string }): Promise<{ user: StudioUser }> {
  const res = await studioFetch("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string };
      message?: string;
    } | null;
    throw new Error(body?.error?.message ?? body?.message ?? `Sign-in failed (${res.status})`);
  }
  const data = (await res.json()) as { user?: StudioUser };
  return {
    user: data.user ?? {
      id: "user_session",
      email: input.email,
      name: input.email.split("@")[0] ?? "User",
    },
  };
}

export interface SignInMethods {
  github: boolean;
  /** Set when an emailed code comes before the account: "invite-only" also has a waiting list. */
  signUp?: "invite-only" | "code";
  botCheck?: { siteKey: string; action: string };
  /** What somebody who signs up has to accept, and the privacy policy, where this Studio has them. */
  terms?: StudioTerms;
  privacyUrl?: string;
  /** This Studio can send a code for a new password. Without it `contact`, if set, says whom to ask. */
  passwordReset?: boolean;
  /** Studio has not answered, so what is missing here is not known. */
  unknown?: true;
  contact?: string;
}

/** What this Studio's sign-in page offers and asks for. No answer counts as nothing special: the email form works without it. */
export async function fetchSignInMethods(): Promise<SignInMethods> {
  try {
    const res = await studioFetch("/api/auth/methods");
    if (!res.ok) return { github: false, unknown: true };
    const body = (await res.json()) as Partial<SignInMethods> & { social?: unknown } as (Partial<SignInMethods> & { social?: unknown }) | null;
    return {
      github: Array.isArray(body?.social) && body.social.includes("github"),
      signUp: body?.signUp,
      botCheck: body?.botCheck,
      terms: body?.terms,
      privacyUrl: body?.privacyUrl,
      passwordReset: body?.passwordReset === true,
      contact: body?.contact,
    };
  } catch {
    return { github: false, unknown: true };
  }
}

async function postOrThrow(path: string, body: unknown, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await studioFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (res.ok) return res.json().catch(() => null);
  const answer = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (res.status === 429) throw new Error(SIGN_UP_COPY.tooMany);
  throw new Error(answer?.error?.message ?? `The request failed (${res.status})`);
}

const botHeader = (botToken: string | null | undefined): Record<string, string> => (botToken ? { "x-captcha-response": botToken } : {});

/** Asks for a code by email, or for a place on the waiting list. The answer is the same for every address. */
export const startSignUp = (email: string, botToken: string | null) => postOrThrow("/api/sign-up/start", { email }, botHeader(botToken));
/** False when there is nothing to confirm any more, so no code was sent. */
export const sendConfirmCode = async () => ((await postOrThrow("/api/me/email/start", {})) as { needed?: boolean } | null)?.needed !== false;
export const confirmEmail = (code: string) => postOrThrow("/api/me/email/confirm", { code });
/** The answer is the same for every address. */
export const askForNewPassword = async (email: string, botToken: string | null) =>
  ((await postOrThrow("/api/password/forgot", { email }, botHeader(botToken))) as { request?: string } | null)?.request ?? "";
/** False when Studio did not answer: the password may be changed or not. A refusal is thrown. */
export async function setNewPassword(input: { email: string; request: string; code: string; newPassword: string }): Promise<boolean> {
  const res = await studioFetch("/api/password/reset", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(input),
  }).catch(() => null);
  // 503 is Studio's own refusal (closed, or it can't count the tries): nothing was changed then.
  if (!res || (res.status >= 500 && res.status !== 503)) return false;
  if (res.ok) return true;
  if (res.status === 429) throw new Error(SIGN_UP_COPY.tooMany);
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(body?.error?.message ?? `The request failed (${res.status})`);
}
/** Never throws: without an answer nobody knows whether the password was changed. */
export async function changePassword(input: {
  currentPassword: string;
  newPassword: string;
}): Promise<{ kind: "changed" } | { kind: "refused"; code: string } | { kind: "unknown" }> {
  try {
    const res = await studioFetch("/api/auth/change-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ ...input, revokeOtherSessions: true }),
    });
    if (res.ok) return { kind: "changed" };
    if (res.status === 429) return { kind: "refused", code: "RATE_LIMITED" };
    const body = (await res.json().catch(() => null)) as { code?: string; error?: { code?: string } } | null;
    const code = body?.error?.code ?? body?.code;
    return code && res.status < 500 ? { kind: "refused", code } : { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}
/** `version`: the one this page showed. */
export const acceptTerms = (version: string) => postOrThrow("/api/me/terms", { version });

/**
 * Starts the sign-in with GitHub and answers GitHub's address for it. GitHub sends the browser back to `redirect`, a path
 * of Studio (whose address is `origin`), or to the sign-in page with `?error=` when the sign-in was cancelled or refused.
 */
export async function startGitHubSignIn(origin: string, redirect: string | undefined, why?: string): Promise<string> {
  const res = await studioFetch("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      provider: "github",
      callbackURL: `${origin}${redirect ?? "/"}`,
      errorCallbackURL: `${origin}/sign-in${redirect ? `?${new URLSearchParams({ redirect, ...(why ? { why } : {}) })}` : ""}`,
    }),
  });
  const body = (await res.json().catch(() => null)) as { url?: string; message?: string; error?: { message?: string } } | null;
  if (!res.ok || !body?.url) throw new Error(body?.error?.message ?? body?.message ?? `Sign-in failed (${res.status})`);
  return body.url;
}

export async function signUpWithEmail(
  input: { name: string; email: string; password: string },
  proof: { code?: string; botToken?: string | null; terms?: string } = {},
): Promise<{ user: StudioUser }> {
  const res = await studioFetch("/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...botHeader(proof.botToken),
      ...(proof.code ? { "x-sign-up-code": proof.code.trim() } : {}),
      ...(proof.terms ? { "x-terms-accepted": proof.terms } : {}),
    },
    credentials: "include",
    body: JSON.stringify(input),
  });
  if (res.status === 429) throw new Error(SIGN_UP_COPY.tooMany);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string };
      message?: string;
    } | null;
    throw new Error(body?.error?.message ?? body?.message ?? `Sign-up failed (${res.status})`);
  }
  const data = (await res.json()) as { user?: StudioUser };
  return {
    user: data.user ?? {
      id: "user_session",
      email: input.email,
      name: input.name,
    },
  };
}

/**
 * Ends the session on the server (story 7.14): Better Auth's own sign-out, which studio-api serves under `/api/auth/*`.
 * It deletes the session and clears the cookie. Throws when it did not happen (offline, or any non-2xx answer), so the
 * caller keeps the user signed in rather than pretend.
 */
export async function signOutSession(): Promise<void> {
  const res = await studioFetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: "{}",
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string }; message?: string } | null;
    throw new Error(body?.error?.message ?? body?.message ?? `Sign-out failed (${res.status})`);
  }
}

export async function fetchStudioOrgs(): Promise<StudioOrg[]> {
  const res = await studioFetch("/api/orgs", { credentials: "include" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string };
      message?: string;
    } | null;
    throw new Error(body?.error?.message ?? body?.message ?? `Failed to load organizations (${res.status})`);
  }
  const data = (await res.json()) as { orgs?: StudioOrg[] };
  return data.orgs ?? [];
}

export async function fetchStudioProjects(): Promise<StudioProjectSummary[]> {
  const res = await studioFetch("/api/projects", { credentials: "include" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string };
      message?: string;
    } | null;
    throw new Error(body?.error?.message ?? body?.message ?? `Failed to load projects (${res.status})`);
  }
  const data = (await res.json()) as { projects?: StudioProjectSummary[] };
  return data.projects ?? [];
}

export async function createOrgProject(
  orgId: string,
  project: string,
): Promise<{
  project: string;
  orgId: string;
  revision: number;
  state: BlueprintState;
  readiness?: ReadinessResult;
}> {
  const res = await studioFetch(`/api/orgs/${encodeURIComponent(orgId)}/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ project }),
  });
  if (!res.ok) {
    // Story 13.2: with the server's code, so the New project dialog words it (AD-10).
    const err = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new StudioApiError(res.status, err?.error?.code ?? "REQUEST_FAILED", err?.error?.message ?? `Failed to create project (${res.status})`);
  }
  const data = (await res.json()) as {
    project: string;
    orgId: string;
    revision: number;
    state?: BlueprintState;
    readiness?: ReadinessResult;
  };
  return {
    project: data.project,
    orgId: data.orgId,
    revision: data.revision ?? 0,
    state: data.state ?? createEmptyBlueprint(project),
    readiness: data.readiness,
  };
}

export async function fetchProjectDetail(project: string): Promise<{
  project: string;
  revision: number;
  state: BlueprintState;
  semanticHash: string;
  readiness: ReadinessResult;
  revisions?: RevisionSummary[];
}> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}`, {
    credentials: "include",
  });
  if (!res.ok) {
    throw new Error(`Failed to load project "${project}" (${res.status})`);
  }
  const data = (await res.json()) as {
    project: string;
    revision: number;
    state: BlueprintState;
    semanticHash: string;
    readiness: ReadinessResult;
  };
  return data;
}

export async function fetchProjectRevisions(project: string, limit = 50): Promise<RevisionSummary[]> {
  try {
    const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/revisions?limit=${limit}`, { credentials: "include" });
    if (!res.ok) return [];
    const data = (await res.json()) as { revisions?: RevisionSummary[] };
    return data.revisions ?? [];
  } catch {
    return [];
  }
}

export interface CommitOpsResponse {
  project: string;
  revision: number;
  parentRevision?: number;
  state: BlueprintState;
  semanticHash: string;
  readiness: ReadinessResult;
}

interface CommitOpsConflictDetail {
  code?: string;
  message?: string;
  baseRevision?: number;
  currentRevision?: number;
  conflicts?: Array<{
    opIndex: number;
    incomingOp: Record<string, unknown>;
    conflictingRevision: number;
    conflictingOp: Record<string, unknown>;
    target: string;
  }>;
  currentState?: BlueprintState;
  interveningOps?: Array<{
    revision: number;
    author: { type: "human" | "agent"; id: string; client?: string };
    ops: Array<Record<string, unknown>>;
  }>;
}

export interface CommitOpsError extends Error {
  status?: number;
  /** The server's error code, kept for Details (the message is the copy's sentence when the server sent none). */
  code?: string;
  conflict?: CommitOpsConflictDetail;
}

export async function commitProjectOps(
  project: string,
  input: {
    ops: Array<Record<string, unknown>>;
    baseRevision?: number;
    summary?: string;
  },
): Promise<CommitOpsResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/ops`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      ops: input.ops,
      ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
    }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: CommitOpsConflictDetail & {
        issues?: Array<{ code?: string; path?: string; message?: string }>;
      };
      message?: string;
    } | null;
    const issueMessages = body?.error?.issues?.map((iss) => `${iss.path ? `${iss.path}: ` : ""}${iss.message ?? iss.code ?? "Invalid"}`).join("; ");
    const detail =
      issueMessages || body?.error?.message || body?.message || (body?.error?.code ? errorText(body.error.code) : `Request failed (${res.status})`);
    const err = new Error(detail) as CommitOpsError;
    err.status = res.status;
    if (body?.error?.code) err.code = body.error.code;
    if (res.status === 409 && body?.error) {
      err.conflict = body.error;
    }
    throw err;
  }
  return (await res.json()) as CommitOpsResponse;
}

export async function fetchProjectRevisionState(
  project: string,
  revision: number,
): Promise<{
  project: string;
  revision: number;
  state: BlueprintState;
  semanticHash: string;
  readiness: ReadinessResult;
}> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/revisions/${revision}`, { credentials: "include" });
  if (!res.ok) {
    throw new Error(`Failed to load revision r${revision} (${res.status})`);
  }
  return (await res.json()) as {
    project: string;
    revision: number;
    state: BlueprintState;
    semanticHash: string;
    readiness: ReadinessResult;
  };
}

export async function revertProjectToRevision(project: string, targetRevision: number, baseRevision?: number): Promise<CommitOpsResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/revert`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      targetRevision,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
    }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string; code?: string };
      message?: string;
    } | null;
    // The message is the server's, or the copy's sentence for its code; the code stays on the error for Details.
    throw Object.assign(
      new Error(
        body?.error?.message ?? body?.message ?? (body?.error?.code ? errorText(body.error.code) : `Revert to r${targetRevision} failed (${res.status})`),
      ),
      body?.error?.code ? { code: body.error.code } : {},
    );
  }
  return (await res.json()) as CommitOpsResponse;
}

/** A refused connections or secrets call: the server's code (or REQUEST_FAILED) and message, for the copy module (AD-10). */
export async function connectionsError(res: Response, fallback: string): Promise<StudioApiError> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string; code?: string }; message?: string } | null;
  return new StudioApiError(res.status, body?.error?.code ?? "REQUEST_FAILED", body?.error?.message ?? body?.message ?? `${fallback} (${res.status})`);
}

export async function fetchProjectSecrets(project: string, signal?: AbortSignal): Promise<StudioSecretMetadata[]> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/secrets`, { credentials: "include", ...(signal ? { signal } : {}) });
  if (!res.ok) throw await connectionsError(res, "Failed to load secrets");
  const data = (await res.json()) as { secrets?: StudioSecretMetadata[] };
  return data.secrets ?? [];
}

export interface UpsertSecretInput {
  ref: string;
  kind: StudioSecretKind;
  label: string;
  appOrBrick: string;
  envScope?: string;
  value: string;
  /** Seal a new handle only: the server refuses one in use with 409 SECRET_HANDLE_IN_USE rather than overwrite it. */
  createOnly?: boolean;
  bindTarget?: {
    targetKind: "brick" | "node" | "connection";
    targetId: string;
    secretName: string;
    workflowId?: string;
  };
}

export interface UpsertSecretResponse {
  secret: StudioSecretMetadata;
  revision?: number;
  state?: BlueprintState;
  semanticHash?: string;
  readiness?: ReadinessResult;
}

export async function upsertProjectSecret(project: string, input: UpsertSecretInput): Promise<UpsertSecretResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/secrets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string; code?: string };
      message?: string;
    } | null;
    // The code stays on the error, so a caller can tell a handle in use (SECRET_HANDLE_IN_USE) from a failure.
    throw Object.assign(
      new Error(body?.error?.message ?? body?.message ?? `Failed to save secret (${res.status})`),
      body?.error?.code ? { code: body.error.code } : {},
    );
  }
  return (await res.json()) as UpsertSecretResponse;
}

export interface DeleteSecretResponse {
  deleted: boolean;
  ref: string;
  revision?: number;
  state?: BlueprintState;
  semanticHash?: string;
  readiness?: ReadinessResult;
}

export async function deleteProjectSecret(project: string, ref: string, unbind = true): Promise<DeleteSecretResponse> {
  const url = `/api/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(ref)}${unbind ? "?unbind=true" : ""}`;
  const res = await studioFetch(url, {
    method: "DELETE",
    credentials: "include",
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string };
      message?: string;
    } | null;
    throw new Error(body?.error?.message ?? body?.message ?? `Failed to delete secret (${res.status})`);
  }
  return (await res.json()) as DeleteSecretResponse;
}

export interface ProjectConnectionsPayload {
  connections: StudioSecretMetadata[];
  connectionRequests: StudioConnectionRequest[];
}

/** Story 11.10: the project's connections and the agents' pending connection requests; a refusal throws (AD-10). */
export async function fetchProjectConnections(project: string, signal?: AbortSignal): Promise<ProjectConnectionsPayload> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/connections`, { credentials: "include", ...(signal ? { signal } : {}) });
  if (!res.ok) throw await connectionsError(res, "Failed to load connections");
  const data = (await res.json()) as Partial<ProjectConnectionsPayload>;
  return {
    connections: data.connections ?? [],
    connectionRequests: data.connectionRequests ?? [],
  };
}

export interface ConnectionTestResult {
  ok: boolean;
  ref: string;
  status: StudioSecretStatus;
  lastCheckedAt: string;
  keyHint?: string;
}

export async function testProjectConnection(project: string, ref: string): Promise<ConnectionTestResult> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/connections/${encodeURIComponent(ref)}/test`, {
    method: "POST",
    credentials: "include",
  });
  if (!res.ok) throw await connectionsError(res, "Connection test failed");
  return (await res.json()) as ConnectionTestResult;
}

export interface ConnectionReauthorizeResult {
  ok: boolean;
  ref: string;
  status: StudioSecretStatus | "pending";
  /** Where to sign in again; the server answers `authorizationUrl` (older answers `authorizeUrl`). */
  authorizeUrl?: string;
  state?: string;
  /** The server's time when the new sign-in began; it is done once the connection's `authorizedAt` is later. */
  serverTime?: string;
}

/** A sign-in URL Studio sends a person to: https, or http only to localhost. */
function isSignInUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"));
  } catch {
    return false;
  }
}

export async function reauthorizeProjectConnection(
  project: string,
  ref: string,
  input?: { value?: string; accessToken?: string; refreshToken?: string },
): Promise<ConnectionReauthorizeResult> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/connections/${encodeURIComponent(ref)}/reauthorize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(input ?? {}),
  });
  if (!res.ok) throw await connectionsError(res, "Connection re-authorization failed");
  const data = (await res.json()) as ConnectionReauthorizeResult & { authorizationUrl?: string };
  const authorizeUrl = data.authorizationUrl ?? data.authorizeUrl;
  if (authorizeUrl !== undefined && !isSignInUrl(authorizeUrl)) {
    throw new StudioApiError(0, "REQUEST_FAILED", "The sign-in address Studio got back isn't a secure one");
  }
  return {
    ok: data.ok,
    ref: data.ref,
    status: data.status,
    ...(authorizeUrl ? { authorizeUrl } : {}),
    ...(data.state ? { state: data.state } : {}),
    ...(data.serverTime ? { serverTime: data.serverTime } : {}),
  };
}

export interface OAuthStartResult {
  /** The handle the connection is saved under once the sign-in finishes. */
  ref: string;
  state: string;
  /** Where the person signs in to the app: https (http only to localhost). */
  authorizeUrl: string;
  /** The server's time when the sign-in began; the connection counts once its `authorizedAt` is later. */
  serverTime: string;
}

/** Story 11.10: starts an app's OAuth sign-in for the project (`POST .../connections/oauth/:app/start`). */
export async function startProjectOAuth(project: string, app: string, options: { ref?: string; orgId?: string } = {}): Promise<OAuthStartResult> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/connections/oauth/${encodeURIComponent(app)}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ ...(options.ref ? { ref: options.ref } : {}), ...(options.orgId ? { orgId: options.orgId } : {}) }),
  });
  if (!res.ok) throw await connectionsError(res, "Couldn't start the sign-in");
  const data = (await res.json()) as {
    ref?: string;
    connectionRef?: string;
    state?: string;
    authorizeUrl?: string;
    authorizationUrl?: string;
    serverTime?: string;
  };
  const ref = data.ref ?? data.connectionRef ?? options.ref ?? "";
  const authorizeUrl = data.authorizeUrl ?? data.authorizationUrl;
  // An answer with no handle, no secure sign-in address or no start time can't be followed or checked: it is a failure.
  if (!ref || !isSignInUrl(authorizeUrl) || !data.serverTime) {
    throw new StudioApiError(0, "REQUEST_FAILED", "The sign-in didn't start: Studio's answer was incomplete");
  }
  return { ref, state: data.state ?? "", authorizeUrl, serverTime: data.serverTime };
}

/** Story 11.10: deletes one of the project's connections (`DELETE .../connections/:ref`). */
export async function deleteProjectConnection(project: string, ref: string): Promise<{ deleted: boolean; ref: string }> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/connections/${encodeURIComponent(ref)}`, {
    method: "DELETE",
    credentials: "include",
  });
  if (!res.ok) throw await connectionsError(res, "Failed to delete the connection");
  return (await res.json()) as { deleted: boolean; ref: string };
}

export interface TestStepStructuredError {
  message: string;
  whatHappened: string;
  why: string;
  whatToDo: string;
  field?: string | null;
  stack?: string | null;
}

export interface TestStepResponse {
  ok: boolean;
  runId: string;
  workflowId: string;
  revision: number;
  nodeId: string;
  nodeType: string;
  status: "succeeded" | "failed";
  /**
   * Story 9.2: "dry" when the step is a brick action that was tested without running: `output.out` holds what it would
   * do (summary, wouldDo, note) and `sent` is false. "run" when the step really ran.
   */
  mode?: "run" | "dry";
  /** Present, and always false, for a dry step: nothing was sent. */
  sent?: false;
  durationMs: number;
  inputPreview: string;
  outputPreview: string;
  output: Record<string, unknown>;
  error?: TestStepStructuredError;
}

export interface RunNodeTestStepInput {
  nodeType?: string;
  config?: Record<string, unknown>;
  input?: unknown;
  workspaceId?: string;
  upstreamSteps?: Record<string, Record<string, unknown>>;
  env?: string;
  orgId?: string;
}

export async function runNodeTestStep(project: string, workflowId: string, nodeId: string, body: RunNodeTestStepInput): Promise<TestStepResponse> {
  const res = await studioFetch(
    `/api/projects/${encodeURIComponent(project)}/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/test-step`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { message?: string; code?: string };
      message?: string;
    } | null;
    const msg = errBody?.error?.message ?? errBody?.message ?? `Test step failed (${res.status})`;
    // Story 9.7 (AD-10): the code stays with the error, so the Test tab shows its copy.
    throw new StudioApiError(res.status, errBody?.error?.code ?? "REQUEST_FAILED", msg);
  }
  return (await res.json()) as TestStepResponse;
}

export type TelemetryStepStatus = "queued" | "running" | "succeeded" | "failed" | "skipped";

export interface WorkflowRunStepEvent {
  eventId: string;
  runId: string;
  workflowId: string;
  revision: number;
  nodeId: string;
  status: TelemetryStepStatus;
  durationMs: number;
  retries: number;
  inputPreview: string;
  outputPreview: string;
  errorStack?: string | null;
  createdAt: string;
  cursor?: number;
  fromPinned?: boolean;
  reused?: boolean;
}

export interface WorkflowRunApiResponse {
  ok: boolean;
  runId: string;
  workflowId: string;
  revision: number;
  triggerType: string;
  workspaceId: string;
  env?: "preview" | "production";
  status: "queued" | "running" | "succeeded" | "failed";
  runStatus?: "succeeded" | "failed";
  /** Story 9.2: "test" for a test run (brick actions checked and described, not sent), "run" for a real run. */
  mode?: "run" | "test";
  /** Story 11.25: the project data store the run wrote to: "test" is its own test data, apart from the preview. */
  dataStore?: "test" | "preview";
  /** Story 9.2: the steps of a test run whose action was not run (each step's output says `sent: false`). */
  notSent?: string[];
  /** Story 9.2: test-run steps not run because they depend on a step that was not sent. */
  notRun?: string[];
  /** Story 9.2: test-run steps that did run and reached outside Studio (HTTP, app operations, writes). */
  sentForReal?: string[];
  /** Story 9.2, test runs only: each failed step's error as what happened, why and what to do. */
  stepErrors?: Record<string, TestStepStructuredError>;
  durationMs: number;
  outputs: Record<string, Record<string, unknown>>;
  failed: Record<string, string>;
  skipped: string[];
  stepEvents: WorkflowRunStepEvent[];
  retryOfRunId?: string | null;
  sourceRunId?: string;
  fromNodeId?: string;
}

export interface TriggerWorkflowRunInput {
  triggerPayload?: unknown;
  env?: "preview" | "production";
  workspaceId?: string;
  triggerType?: string;
  usePinnedOutputs?: boolean;
  /** Story 9.2: "test" runs the workflow as a test (brick actions are not sent); absent or "run" is a real run. */
  mode?: "run" | "test";
  /** Story 14.29: the steps that may use a saved connection: the ones the page listed before the run. Any other is refused one. */
  connectionSteps?: string[];
  /** Story 14.29: the workflow whose steps the page listed; the server runs nothing when the one that would run is different. */
  listedWorkflow?: Pick<WorkflowDefinition, "nodes" | "edges">;
}

export async function triggerWorkflowRun(project: string, workflowId: string, body: TriggerWorkflowRunInput = {}): Promise<WorkflowRunApiResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/workflows/${encodeURIComponent(workflowId)}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { message?: string; code?: string };
      message?: string;
    } | null;
    const msg = errBody?.error?.message ?? errBody?.message ?? `Workflow run failed (${res.status})`;
    throw new StudioApiError(res.status, errBody?.error?.code ?? "REQUEST_FAILED", msg);
  }
  return (await res.json()) as WorkflowRunApiResponse;
}

export interface TelemetryEventsPage {
  project: string;
  events: WorkflowRunStepEvent[];
  nextCursor: number;
  hasMore: boolean;
}

export async function fetchTelemetryEvents(project: string, params: { after?: number; runId?: string; limit?: number } = {}): Promise<TelemetryEventsPage> {
  const search = new URLSearchParams();
  if (params.after !== undefined) search.set("after", String(params.after));
  if (params.runId) search.set("runId", params.runId);
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  const qs = search.toString();
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/telemetry/events${qs ? `?${qs}` : ""}`, { credentials: "include" });
  if (!res.ok) {
    throw new Error(`Failed to fetch telemetry events (${res.status})`);
  }
  return (await res.json()) as TelemetryEventsPage;
}

export interface RunHistoryItem {
  runId: string;
  workflowId: string;
  revision: number;
  triggerType: string;
  workspaceId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  durationMs: number;
  retries: number;
  retryOfRunId?: string | null;
  errorStack?: string | null;
  startedAt: string;
  endedAt?: string | null;
  failedNodeId?: string | null;
  stepCount?: number;
  resolvedByRunId?: string | null;
}

export interface RunHistoryFilterParams {
  env?: "preview" | "production";
  workflowId?: string;
  status?: string;
  trigger?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

export interface RunHistoryPageResponse {
  project: string;
  env: "preview" | "production";
  runs: RunHistoryItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export async function fetchProjectRuns(project: string, filters: RunHistoryFilterParams = {}, signal?: AbortSignal): Promise<RunHistoryPageResponse> {
  const search = new URLSearchParams();
  if (filters.env) search.set("env", filters.env);
  if (filters.workflowId && filters.workflowId !== "all") {
    search.set("workflowId", filters.workflowId);
  }
  if (filters.status && filters.status !== "all") {
    search.set("status", filters.status);
  }
  if (filters.trigger && filters.trigger !== "all") {
    search.set("trigger", filters.trigger);
  }
  if (filters.from) search.set("from", filters.from);
  if (filters.to) search.set("to", filters.to);
  if (filters.cursor) search.set("cursor", filters.cursor);
  if (filters.limit !== undefined) search.set("limit", String(filters.limit));

  const qs = search.toString();
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/runs${qs ? `?${qs}` : ""}`, {
    credentials: "include",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
      message?: string;
    } | null;
    // Story 9.8: the code is kept, so the runs drawer says what happened in plain words (AD-10).
    throw new StudioApiError(
      res.status,
      errBody?.error?.code ?? "REQUEST_FAILED",
      errBody?.error?.message ?? errBody?.message ?? `Failed to load run history (${res.status})`,
    );
  }
  return (await res.json()) as RunHistoryPageResponse;
}

export interface RunReplayDetailResponse {
  project: string;
  env: "preview" | "production";
  run: RunHistoryItem;
  stepEvents: WorkflowRunStepEvent[];
  currentRevision: number;
  historicalRevision: number;
  isHistoricalRevision: boolean;
  historicalState: BlueprintState;
  historicalWorkflow: WorkflowDefinition | null;
}

export async function fetchProjectRunDetail(project: string, runId: string, env: "preview" | "production" = "preview"): Promise<RunReplayDetailResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(runId)}?env=${encodeURIComponent(env)}`, {
    credentials: "include",
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
      message?: string;
    } | null;
    throw new StudioApiError(
      res.status,
      errBody?.error?.code ?? "REQUEST_FAILED",
      errBody?.error?.message ?? errBody?.message ?? `Failed to load run replay detail (${res.status})`,
    );
  }
  return (await res.json()) as RunReplayDetailResponse;
}

export interface PinnedNodeOutputRecord {
  output: unknown;
  sourceRunId?: string | null;
  pinnedAt: string;
}

export interface WorkflowPinsResponse {
  project: string;
  workflowId: string;
  pinnedOutputs: Record<string, PinnedNodeOutputRecord>;
}

export async function fetchWorkflowPins(project: string, workflowId: string): Promise<WorkflowPinsResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/workflows/${encodeURIComponent(workflowId)}/pins`, { credentials: "include" });
  if (!res.ok) {
    throw new Error(`Failed to fetch pinned outputs (${res.status})`);
  }
  return (await res.json()) as WorkflowPinsResponse;
}

/** Story 7.9: a save outside the store's commit path, so Studio shows Saving while it is in flight. */
export function pinWorkflowNodeOutput(...args: Parameters<typeof pinWorkflowNodeOutputRequest>): ReturnType<typeof pinWorkflowNodeOutputRequest> {
  return trackSave(() => pinWorkflowNodeOutputRequest(...args));
}

async function pinWorkflowNodeOutputRequest(
  project: string,
  workflowId: string,
  nodeId: string,
  body: { output: unknown; sourceRunId?: string | null },
): Promise<{
  ok: true;
  project: string;
  workflowId: string;
  nodeId: string;
  pin: PinnedNodeOutputRecord;
  pinnedOutputs: Record<string, PinnedNodeOutputRecord>;
}> {
  const res = await studioFetch(
    `/api/projects/${encodeURIComponent(project)}/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/pin`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { message?: string; code?: string };
      message?: string;
    } | null;
    // Story 9.7: a refusal (DRY_OUTPUT_NOT_PINNABLE) keeps its code, so the store can undo the optimistic pin and say why.
    throw new StudioApiError(
      res.status,
      errBody?.error?.code ?? "REQUEST_FAILED",
      errBody?.error?.message ?? errBody?.message ?? `Failed to pin the step's output (${res.status})`,
    );
  }
  return (await res.json()) as {
    ok: true;
    project: string;
    workflowId: string;
    nodeId: string;
    pin: PinnedNodeOutputRecord;
    pinnedOutputs: Record<string, PinnedNodeOutputRecord>;
  };
}

/** Story 7.9: a save outside the store's commit path, so Studio shows Saving while it is in flight. */
export function unpinWorkflowNodeOutput(...args: Parameters<typeof unpinWorkflowNodeOutputRequest>): ReturnType<typeof unpinWorkflowNodeOutputRequest> {
  return trackSave(() => unpinWorkflowNodeOutputRequest(...args));
}

async function unpinWorkflowNodeOutputRequest(
  project: string,
  workflowId: string,
  nodeId: string,
): Promise<{
  ok: true;
  project: string;
  workflowId: string;
  nodeId: string;
  pinnedOutputs: Record<string, PinnedNodeOutputRecord>;
}> {
  const res = await studioFetch(
    `/api/projects/${encodeURIComponent(project)}/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/pin`,
    {
      method: "DELETE",
      credentials: "include",
    },
  );
  if (!res.ok) {
    throw new Error(`Failed to unpin the step's output (${res.status})`);
  }
  return (await res.json()) as {
    ok: true;
    project: string;
    workflowId: string;
    nodeId: string;
    pinnedOutputs: Record<string, PinnedNodeOutputRecord>;
  };
}

export async function rerunWorkflowFromNode(
  project: string,
  runId: string,
  body: {
    fromNodeId: string;
    useCurrentDraftRev?: boolean;
    env?: "preview" | "production";
    /** Story 14.29: the steps that may use a saved connection (see TriggerWorkflowRunInput). */
    connectionSteps?: string[];
    listedWorkflow?: Pick<WorkflowDefinition, "nodes" | "edges">;
  },
): Promise<WorkflowRunApiResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(runId)}/rerun`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { message?: string; code?: string };
      message?: string;
    } | null;
    throw new StudioApiError(
      res.status,
      errBody?.error?.code ?? "REQUEST_FAILED",
      errBody?.error?.message ?? errBody?.message ?? `Failed to re-run from the step (${res.status})`,
    );
  }
  return (await res.json()) as WorkflowRunApiResponse;
}

export interface CloudflarePermissionStatusRow {
  id: "account_settings_read" | "workers_scripts_edit" | "d1_edit" | "queues_edit";
  label: string;
  required: boolean;
  granted: boolean;
  remediationUrl: string;
  plainError?: string;
}

export interface CloudflareAccountChoice {
  id: string;
  name: string;
  subdomain?: string | null;
}

export interface CloudflareTokenMetadataSummary {
  tokenRef: string;
  orgId: string;
  accountId: string;
  accountName: string;
  /** Empty for an account connected by signing in at Cloudflare, and for people who are neither owner nor admin. */
  tokenLast4: string;
  /** Story 16.6: connected by signing in at Cloudflare, not with a pasted token. */
  signedIn?: true;
  scopes: string[];
  status: "active" | "revoked" | "expired";
  createdAt: string;
  lastVerifiedAt: string | null;
  revokedAt?: string | null;
  /** Story 11.3: the last Re-check's result, passed or not (absent from an older Studio, null before any Re-check). */
  lastCheck?: CloudflareTokenLastCheck | null;
  /** Story 11.11: saved by the connect sheet while a permission was missing; connected once a Re-check passes. */
  pending?: true;
}

/** Story 11.3: one Re-check of a deploy token. `lastVerifiedAt` moves only when a check passes; this keeps a failed one. */
interface CloudflareTokenLastCheck {
  at: string;
  ok: boolean;
  status: "active" | "disabled" | "expired" | "invalid";
  isGlobalApiKey: boolean;
  missingPermissions: string[];
}

interface BlueprintDriftReportPayload {
  hasCodeDrift: boolean;
  hasGraphDrift: boolean;
  deployedRev: number | null;
  currentRev: number;
  deployedBuildHash: string | null;
  currentBuildHash: string;
  deployedCodeHash: string | null;
  currentCodeHash: string;
  deployedGraphHash: string | null;
  currentGraphHash: string;
}

interface OutOfBandDriftItemPayload {
  resource: "worker" | "d1" | "queue" | "cron";
  expected: string;
  actual: string | null;
  message: string;
}

export interface DriftReportPayload {
  inSync: boolean;
  blueprintDrift: BlueprintDriftReportPayload;
  outOfBandDrift: OutOfBandDriftItemPayload[];
  checkedAt: string;
}

export interface EnvironmentDeploymentRecordPayload {
  deployId: string;
  versionNumber: number;
  versionLabel: string;
  projectId: string;
  orgId: string;
  envName: "preview" | "production";
  revision: number;
  buildHash: string;
  codeHash: string;
  graphHash: string;
  action: string;
  status: string;
  reusedCachedBuild: boolean;
  liveWithoutRedeploy: boolean;
  noChanges: boolean;
  rollbackFromDeploymentId: string | null;
  workerUrl: string;
  versionId: string;
  databaseId: string;
  actorId: string;
  steps?: DeploymentStepPayload[];
  createdAt: string;
}

export interface ProjectDeployEnvironmentRecord {
  projectId: string;
  orgId: string;
  envName: "preview" | "production";
  target: {
    type: "byoc";
    accountId: string;
    tokenRef: string;
    envName: "preview" | "production";
  };
  accountName: string;
  deployedRev: number | null;
  currentRev?: number;
  buildHash: string | null;
  codeHash: string | null;
  graphHash: string | null;
  deployedAt?: string | null;
  deployedBy?: string | null;
  rollbackFromDeploymentId?: string | null;
  driftReport?: DriftReportPayload;
  /** Whether Studio could read the account for the report; `code` when its access to the account is the reason it could not. */
  drift?: { status: "checked" } | { status: "unknown"; error: string; code?: string };
  deployments?: EnvironmentDeploymentRecordPayload[];
  status: string;
  updatedAt: string;
}

export interface CloudflareVerificationReportPayload {
  ok: boolean;
  status: "active" | "disabled" | "expired" | "invalid";
  isGlobalApiKey: boolean;
  accountId?: string;
  accountName?: string;
  accounts?: CloudflareAccountChoice[];
  permissions: CloudflarePermissionStatusRow[];
  missingPermissionIds: string[];
  missingPermissionLabels: string[];
  remediationUrl: string;
  summaryMessage: string;
}

export interface CloudflareTemplateUrlPayload {
  orgId: string;
  templateUrl: string;
  dashboardUrl: string;
  tokenName: string;
  explanation: string;
  permissions: Array<{
    id: string;
    label: string;
    key: string;
    access: "read" | "edit";
    description: string;
  }>;
}

export const DEFAULT_CLOUDFLARE_TEMPLATE_URL =
  "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22queues%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%5D&name=Tangebricks+Studio+Deploy";

export async function fetchCloudflareTokenTemplate(orgId: string): Promise<CloudflareTemplateUrlPayload> {
  const res = await studioFetch(`/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens/template-url`, { credentials: "include" });
  if (!res.ok) {
    throw new Error(`Failed to fetch Cloudflare token template (${res.status})`);
  }
  return (await res.json()) as CloudflareTemplateUrlPayload;
}

export interface StudioSandboxSummaryPayload {
  sandboxId: string;
  projectId: string;
  orgId: string;
  status: "active" | "expired" | "promoted" | "destroyed";
  previewUrl: string;
  buildHash: string;
  codeHash: string;
  graphHash: string;
  revision: number;
  /** Story 8.11: what studio-api's summary actually names the revision it runs (`revision` is not sent). */
  deployedRev?: number;
  createdAt: string;
  expiresAt: string;
  remainingDays: number;
  dailyRequestCount: number;
  dailyRequestLimit: number;
  d1RowCount: number;
  d1RowLimit: number;
}

export async function fetchProjectEnvironments(
  project: string,
  orgId?: string,
  signal?: AbortSignal,
): Promise<{
  project: string;
  orgId: string;
  activeToken: CloudflareTokenMetadataSummary | null;
  environments: ProjectDeployEnvironmentRecord[];
  /** Story 14.30: saved environments recorded under another organization, which Studio does not use; absent when none. */
  environmentsToRepair?: Array<"preview" | "production">;
  sandbox?: StudioSandboxSummaryPayload | null;
}> {
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments${qs}`, { credentials: "include", ...(signal ? { signal } : {}) });
  if (!res.ok) {
    // Story 11.1 (AD-10): a refusal keeps its code, so the Deploys page words it.
    const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (body?.error?.code) throw new StudioApiError(res.status, body.error.code, body.error.message ?? `Failed to fetch project environments (${res.status})`);
    throw new Error(`Failed to fetch project environments (${res.status})`);
  }
  return (await res.json()) as {
    project: string;
    orgId: string;
    activeToken: CloudflareTokenMetadataSummary | null;
    environments: ProjectDeployEnvironmentRecord[];
    environmentsToRepair?: Array<"preview" | "production">;
    sandbox?: StudioSandboxSummaryPayload | null;
  };
}

/** Story 14.30: the saved environments a repair would remove (`GET .../environment-repair`), and what goes and stays. */
export type EnvironmentRepairReview = {
  project: string;
  needed: boolean;
  environments: Array<"preview" | "production">;
  lost: string[];
  kept: string[];
};

export async function fetchEnvironmentRepair(project: string, signal?: AbortSignal): Promise<EnvironmentRepairReview> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environment-repair`, { credentials: "include", ...(signal ? { signal } : {}) });
  const data = await readJsonOrThrow<Partial<EnvironmentRepairReview>>(res, "Failed to load what the repair removes");
  return {
    project,
    needed: data.needed === true,
    environments: data.environments ?? [],
    lost: data.lost ?? [],
    kept: data.kept ?? [],
  };
}

/** Removes exactly `environments`, the ones the review named; refused when others need it by now. */
export async function repairEnvironments(project: string, environments: ReadonlyArray<"preview" | "production">): Promise<{ removed: string[] }> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environment-repair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ confirm: true, environments }),
  });
  return readJsonOrThrow<{ removed: string[] }>(res, "The settings weren't removed");
}

/** Story 11.1: an environment's deploy history (`GET .../environments/:env/deployments`), newest first. */
export async function fetchEnvironmentDeployments(
  project: string,
  envName: "preview" | "production",
  orgId?: string,
  signal?: AbortSignal,
): Promise<EnvironmentDeploymentRecordPayload[]> {
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/deployments${qs}`, {
    credentials: "include",
    ...(signal ? { signal } : {}),
  });
  const data = await readJsonOrThrow<{ deployments?: EnvironmentDeploymentRecordPayload[] }>(res, "Failed to load the deploy history");
  return data.deployments ?? [];
}

/**
 * Story 11.1: the part of an environment's health summary (`GET .../environments/:env/health`) the Deploys cards read;
 * story 11.6 adds what the Monitor page's health cards read. The optional fields are read defensively.
 */
export interface EnvironmentHealthPayload {
  window: "1h" | "24h" | "7d";
  generatedAt: string;
  requestCount: number;
  error5xxCount: number;
  workflows: {
    totalRuns: number;
    succeededRuns: number;
    failedRuns: number;
    successRatePercent?: number;
    /** Story 11.7: the workflows with the most failed runs in the window. */
    topFailingWorkflows?: Array<{ workflowId: string; failedCount: number; lastFailedRunId: string | null }>;
  };
  requestsPerMinute?: number;
  errorRatePercent?: number;
  latencyP50Ms?: number;
  latencyP95Ms?: number;
  latencyP99Ms?: number;
  d1?: { queryCount: number; p50Ms: number; p95Ms: number; errorCount: number };
  queues?: Array<{ queueName: string; depth: number; dlqCount: number; updatedAt: string }>;
  /** Where the numbers come from: the app's own records alone, or those reconciled with Cloudflare's analytics. */
  analyticsReconciliation?: { source: "d1-sovereign" | "cloudflare-graphql+d1" };
}

/** Story 11.1: an environment's health over `window`; a refusal keeps its code (AD-10). */
export async function fetchEnvironmentHealth(
  project: string,
  envName: "preview" | "production",
  window: "1h" | "24h" | "7d",
  orgId?: string,
  signal?: AbortSignal,
): Promise<EnvironmentHealthPayload> {
  const qs = new URLSearchParams({ window });
  if (orgId) qs.set("orgId", orgId);
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/health?${qs.toString()}`, {
    credentials: "include",
    ...(signal ? { signal } : {}),
  });
  return readJsonOrThrow<EnvironmentHealthPayload>(res, "Failed to load the environment's health");
}

/** Story 8.10: one step of the latest sandbox deploy, with its recorded times (null on rows written before them). */
export interface SandboxLastDeployStepPayload {
  stepOrder: number;
  stepName: string;
  resourceKind: string;
  resourceName: string;
  action: string;
  status: string;
  summary: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

/** Story 8.10: the project's latest sandbox deploy (`lastDeploy` of `GET /api/projects/:project/sandbox`). */
export interface SandboxLastDeployPayload {
  deployId: string;
  status: "succeeded" | "failed" | "running";
  startedAt: string | null;
  finishedAt: string | null;
  failedAt: string | null;
  durationMs: number | null;
  errorCode: string | null;
  steps: SandboxLastDeployStepPayload[];
  /**
   * Story 8.11, client only (never sent): when this tab last saw the deploy move (a frame, or a read that showed new
   * progress), on this computer's clock; and this computer's clock minus the server's, from the first frame it received.
   */
  seenAt?: number;
  offsetMs?: number;
}

export interface ProjectSandboxPayload {
  project: string;
  orgId: string;
  /** The sandbox now running (or expired, or promoted), if the project ever had one. */
  sandbox: StudioSandboxSummaryPayload | null;
  /** The latest sandbox deploy, or null when none was ever recorded. */
  lastDeploy: SandboxLastDeployPayload | null;
}

/** Story 8.8: the project's sandbox summary and its latest recorded sandbox deploy; a refusal keeps its code (AD-10). */
export async function fetchProjectSandbox(project: string, orgId?: string): Promise<ProjectSandboxPayload> {
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/sandbox${qs}`, { credentials: "include" });
  const data = await readJsonOrThrow<Partial<ProjectSandboxPayload>>(res, "Failed to load the project's sandbox");
  return { project: data.project ?? project, orgId: data.orgId ?? orgId ?? "", sandbox: data.sandbox ?? null, lastDeploy: data.lastDeploy ?? null };
}

/** Story 11.25: the project's test data (where test runs write): whether it is there yet, and until when it is kept. */
export type TestDataStatus = { exists: false } | { exists: true; createdAt: string; lastUsedAt: string; expiresAt: string };

export async function fetchTestData(project: string, orgId?: string): Promise<TestDataStatus> {
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/test-data${qs}`, { credentials: "include" });
  const data = await readJsonOrThrow<{ testData?: TestDataStatus }>(res, "Failed to load the project's test data");
  return data.testData ?? { exists: false };
}

/**
 * Story 8.11: starts a sandbox deploy for Try your app. Resolves when the deploy has finished (its steps arrive on the
 * project socket meanwhile); a refusal or a failure keeps its code (AD-10).
 */
export async function startSandboxDeploy(project: string, orgId?: string): Promise<{ deployId: string; revision: number; notRecorded?: true }> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/sandbox/deploy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(orgId ? { orgId } : {}),
  });
  return readJsonOrThrow<{ deployId: string; revision: number }>(res, "The sandbox deploy didn't finish");
}

/** Story 8.11: a data table Try your app's sample request can read: the entity's name and its table. */
export interface SandboxAppTablePayload {
  entity: string;
  table: string;
}

/** Story 8.11: the app's data tables the sample request can read, in the blueprint's order. */
export async function fetchSandboxAppTables(project: string, orgId?: string): Promise<SandboxAppTablePayload[]> {
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/sandbox/app/data${qs}`, { credentials: "include" });
  const data = await readJsonOrThrow<{ tables?: SandboxAppTablePayload[] }>(res, "Failed to load the app's data tables");
  return Array.isArray(data.tables) ? data.tables : [];
}

/** Story 8.11: the path of Try your app's sample request: a read of one of the app's data tables in its sandbox. */
export function sandboxSampleRequestPath(project: string, table: string): string {
  return `/api/projects/${encodeURIComponent(project)}/sandbox/app/data/${encodeURIComponent(table)}`;
}

/** Story 8.11: runs Try your app's sample request and answers its status and JSON; a refusal keeps its code (AD-10). */
export async function runSandboxSampleRequest(path: string): Promise<{ status: number; body: unknown }> {
  const res = await studioFetch(path, { credentials: "include" });
  const body = await readJsonOrThrow<unknown>(res, "The sample request didn't get an answer");
  return { status: res.status, body };
}

/** Story 6.1: one brick's move from the environment's deployed version to the catalog's. */
export interface EnvironmentBrickUpgrade {
  id: string;
  from: string;
  to: string;
  kind: "patch" | "minor" | "major" | "downgrade";
}

/** Story 6.1: GET /environments/:envName/upgrades, the deployed lock against Studio's current catalog. */
export interface EnvironmentUpgradesPayload {
  project: string;
  envName: string;
  catalogVersion: string | null;
  deployed: { buildHash: string | null; revision: number | null } | null;
  upgradeAvailable: boolean;
  highest: "patch" | "minor" | "major" | null;
  bricks: EnvironmentBrickUpgrade[];
  requiresAcknowledgement: string[];
  /** Bricks the deployed lock has at a newer version than the catalog (a deploy would downgrade them, and is refused). */
  downgrades?: EnvironmentBrickUpgrade[];
  /** Bricks of the deployed lock the catalog no longer has. */
  missing?: string[];
  /** Story 10.5: the bricks the deployed lock holds, none without a deploy (absent from an older Studio). */
  deployedBricks?: string[];
  /** Story 6.3: what the next deploy changes, brick by brick (absent from an older Studio). */
  review?: UpgradeReviewPayload;
}

/** Story 6.3: one brick of the upgrade review: its version change and the four parts the builder reads before preview. */
export interface UpgradeReviewBrickPayload {
  id: string;
  from: string;
  to: string;
  kind: "patch" | "minor" | "major";
  /** A major's acknowledgement (`<brick>@<major>`) and whether it was given; null for a patch or minor. */
  acknowledgement: { key: string; acknowledged: boolean } | null;
  /** Release notes for each version after `from` up to `to` (markdown, shown as text); null: the changelog has no section for it. */
  changelog: Array<{ version: string; notes: string | null }>;
  /** The migrations the brick adds that have not run here (null: not known, Studio's catalog does not serve `to`). */
  migrations: Array<{ name: string; destructive?: string }> | null;
  settings: Array<{
    setting: string;
    change: "added" | "removed" | "changed" | "default-changed" | "needs-value" | "invalid";
    from?: unknown;
    to?: unknown;
    needsValue?: true;
    problem?: string;
    /** Story 6.17: the default new apps get, when this upgraded app gets another value (the old behaviour). */
    newAppsDefault?: unknown;
  }>;
  /** The settings cannot be told: Studio's catalog does not serve `to`. */
  settingsUnknown?: true;
  /** Saved settings the new version refuses. */
  settingErrors: string[];
}

export interface UpgradeReviewPayload {
  bricks: UpgradeReviewBrickPayload[];
}

/** Story 10.5: a refusal is a StudioApiError with the server's code (copy words it), and a caller can abort it. */
export async function fetchEnvironmentUpgrades(project: string, envName: string, orgId?: string, signal?: AbortSignal): Promise<EnvironmentUpgradesPayload> {
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/upgrades${qs}`, {
    credentials: "include",
    ...(signal ? { signal } : {}),
  });
  return readJsonOrThrow<EnvironmentUpgradesPayload>(res, "Failed to fetch environment upgrades");
}

/** Story 6.1: the top bar's indicator text for an upgrade report, or null when nothing can be upgraded. */
export function describeUpgradeIndicator(upgrades: Pick<EnvironmentUpgradesPayload, "upgradeAvailable" | "highest" | "bricks"> | null): {
  label: string;
  title: string;
  major: boolean;
} | null {
  if (!upgrades || !upgrades.upgradeAvailable || !upgrades.highest) return null;
  const moves = upgrades.bricks.filter((b) => b.kind !== "downgrade");
  return {
    label: `Upgrade available (${upgrades.highest})`,
    title: moves.map((b) => `${b.id} ${b.from} → ${b.to} (${b.kind})`).join("\n"),
    major: upgrades.highest === "major",
  };
}

export async function promoteSandboxToByoc(
  project: string,
  body: {
    orgId?: string;
    token?: string;
    accountId?: string;
    accountName?: string;
    confirmTimedJobs?: string[];
    /** What the sandbox ran when the move was confirmed; refused when it runs something else now. */
    shown?: ShownPlanPayload;
  } = {},
): Promise<{
  ok: true;
  project: string;
  orgId: string;
  sandboxId: string;
  sandboxBuildHash: string;
  byocBuildHash: string;
  buildHash: string;
  codeHash: string;
  graphHash: string;
  assembleCalledDuringPromote: boolean;
  assembleCount: number;
  oldSandboxDestroyed: boolean;
  byocDeploy: {
    scriptName: string;
    versionId: string;
    databaseId: string;
    databaseName: string;
    url: string;
    buildHash: string;
    codeHash: string;
    graphHash: string;
    deployedAt: string;
  };
  environment: ProjectDeployEnvironmentRecord;
  token: CloudflareTokenMetadataSummary;
}> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/sandbox/promote-to-byoc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !data?.ok) {
    const errObj = data?.error as { code?: string; message?: string; timedJobs?: TimedJobPayload[] } | undefined;
    if (errObj?.code === "TIMED_JOBS_CONFIRMATION_REQUIRED" && errObj.timedJobs)
      throw new TimedJobsRefusal(res.status, errObj.code, errObj.message ?? "The app's timed jobs would start", errObj.timedJobs);
    if (errObj?.code === "PLAN_OUTDATED") throw new StudioApiError(res.status, errObj.code, errObj.message ?? "The sandbox changed");
    throw new Error(errObj?.message ?? `Failed to move the sandbox to your Cloudflare account (${res.status})`);
  }
  return data as unknown as {
    ok: true;
    project: string;
    orgId: string;
    sandboxId: string;
    sandboxBuildHash: string;
    byocBuildHash: string;
    buildHash: string;
    codeHash: string;
    graphHash: string;
    assembleCalledDuringPromote: boolean;
    assembleCount: number;
    oldSandboxDestroyed: boolean;
    byocDeploy: {
      scriptName: string;
      versionId: string;
      databaseId: string;
      databaseName: string;
      url: string;
      buildHash: string;
      codeHash: string;
      graphHash: string;
      deployedAt: string;
    };
    environment: ProjectDeployEnvironmentRecord;
    token: CloudflareTokenMetadataSummary;
  };
}

export async function postCloudflareFunnelEvent(
  orgId: string,
  body: {
    step: "wizard_opened" | "template_link_clicked" | "token_submitted" | "verification_failed" | "verification_succeeded" | "token_disconnected";
    projectId?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await studioFetch(`/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens/funnel-event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    });
  } catch {
    // Non-blocking funnel telemetry
  }
}

/** What connecting a token could not do: projects whose environments were not written, and a replaced token still active. */
export interface CloudflareConnectLeftovers {
  notConnected: string[];
  oldTokenKept: boolean;
  /** Story 16.6: the replaced sign-in is gone from Studio, but Cloudflare did not confirm that its access ended. */
  oldAccessLeft: boolean;
}

export function connectLeftovers(answer: { notConnected?: unknown; replacedTokenNotRevoked?: { code?: string } | null }): CloudflareConnectLeftovers {
  return {
    notConnected: Array.isArray(answer.notConnected) ? answer.notConnected.map(String) : [],
    oldTokenKept: Boolean(answer.replacedTokenNotRevoked) && !["TOKEN_NOT_FOUND", "CLOUDFLARE_NOT_TOLD"].includes(answer.replacedTokenNotRevoked?.code ?? ""),
    oldAccessLeft: answer.replacedTokenNotRevoked?.code === "CLOUDFLARE_NOT_TOLD",
  };
}

export async function verifyAndSaveCloudflareToken(
  orgId: string,
  body: {
    token: string;
    accountId?: string;
    accountName?: string;
    projectId?: string;
    replaceTokenRef?: string;
    /** Story 11.11: keep a working token that only lacks a permission, pending, for the sheet's Re-check. */
    keepPending?: boolean;
  },
): Promise<
  | {
      ok: true;
      status: number;
      token: CloudflareTokenMetadataSummary;
      tokenRef: string;
      accountId: string;
      accountName: string;
      verification: CloudflareVerificationReportPayload;
      environments: ProjectDeployEnvironmentRecord[];
      leftovers: CloudflareConnectLeftovers;
    }
  | {
      ok: false;
      status: number;
      verification?: CloudflareVerificationReportPayload;
      /** Story 11.11: the token saved pending (keepPending), which Re-check checks again server-side. */
      pendingTokenRef?: string;
      error: {
        code: string;
        message: string;
        missingPermissionIds?: string[];
        missingPermissionLabels?: string[];
        remediationUrl?: string;
        permissions?: CloudflarePermissionStatusRow[];
      };
    }
> {
  const res = await studioFetch(`/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens/verify-and-save`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok && data.ok) {
    return {
      ok: true,
      status: res.status,
      token: data.token as CloudflareTokenMetadataSummary,
      tokenRef: String(data.tokenRef),
      accountId: String(data.accountId),
      accountName: String(data.accountName),
      verification: data.verification as CloudflareVerificationReportPayload,
      environments: (data.environments ?? []) as ProjectDeployEnvironmentRecord[],
      leftovers: connectLeftovers(data),
    };
  }

  const verification = data.verification as CloudflareVerificationReportPayload | undefined;
  const errObj = (data.error ?? {}) as {
    code?: string;
    message?: string;
    missingPermissionIds?: string[];
    missingPermissionLabels?: string[];
    remediationUrl?: string;
    permissions?: CloudflarePermissionStatusRow[];
  };

  return {
    ok: false,
    status: res.status,
    verification,
    ...(typeof data.pendingTokenRef === "string" ? { pendingTokenRef: data.pendingTokenRef } : {}),
    error: {
      code: errObj.code ?? "VERIFICATION_FAILED",
      message: errObj.message ?? verification?.summaryMessage ?? "Cloudflare token verification failed",
      missingPermissionIds: errObj.missingPermissionIds,
      missingPermissionLabels: errObj.missingPermissionLabels,
      remediationUrl: errObj.remediationUrl ?? verification?.remediationUrl,
      permissions: errObj.permissions ?? verification?.permissions,
    },
  };
}

export async function recheckCloudflareToken(
  orgId: string,
  tokenRef: string,
  body: {
    /** Story 11.11: for a pending token whose check passes: the project the sheet was opened on, and the token it replaces. */
    projectId?: string;
    replaceTokenRef?: string;
  } = {},
): Promise<{
  ok: boolean;
  token: CloudflareTokenMetadataSummary;
  verification: CloudflareVerificationReportPayload;
  /** Story 11.11: a pending token connected by this check: the environments it now deploys to. */
  environments?: ProjectDeployEnvironmentRecord[];
  notConnected?: string[];
  replacedTokenNotRevoked?: { tokenRef: string; code: string };
}> {
  const res = await studioFetch(`/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens/${encodeURIComponent(tokenRef)}/recheck`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await connectionsError(res, "Failed to re-verify Cloudflare token");
  return (await res.json()) as {
    ok: boolean;
    token: CloudflareTokenMetadataSummary;
    verification: CloudflareVerificationReportPayload;
    environments?: ProjectDeployEnvironmentRecord[];
    notConnected?: string[];
    replacedTokenNotRevoked?: { tokenRef: string; code: string };
  };
}

export async function disconnectCloudflareToken(
  orgId: string,
  tokenRef: string,
  /** Story 11.11: delete it only while it is still pending (the connect sheet's clean-up). */
  options: { onlyIfPending?: boolean } = {},
): Promise<{
  ok: boolean;
  tokenRef: string;
  status: "revoked";
  revokedAt: string;
  cloudflareDashboardUrl: string;
  workersKeepRunningMessage?: string;
  /** `onlyIfPending`: it is connected by now, so it stays. */
  kept?: boolean;
  /** Story 16.6: for a sign-in, whether Cloudflare confirmed that its access ended. */
  revokedAtCloudflare?: boolean;
}> {
  const res = await studioFetch(
    `/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens/${encodeURIComponent(tokenRef)}${options.onlyIfPending ? "?pending=only" : ""}`,
    {
      method: "DELETE",
      credentials: "include",
    },
  );
  if (!res.ok) throw await connectionsError(res, "Failed to disconnect Cloudflare token");
  return (await res.json()) as {
    ok: boolean;
    tokenRef: string;
    status: "revoked";
    revokedAt: string;
    cloudflareDashboardUrl: string;
    workersKeepRunningMessage?: string;
    kept?: boolean;
    revokedAtCloudflare?: boolean;
  };
}

export interface DestructiveMigrationWarningPayload {
  migrationName: string;
  statement: string;
  kind: "drop_table" | "drop_column" | "type_narrowing" | "truncate";
  affectedTable: string;
  affectedColumn?: string;
  message: string;
}

interface DeployPlanSecretCheckPayload {
  name: string;
  ref?: string;
  requiredByBrick: string;
  /** Story 1.19: "will_generate" is made by Studio on the approved preview deploy; "optional_missing" never blocks. */
  status: "present" | "missing" | "will_generate" | "optional_missing";
  optional?: boolean;
  generate?: "random-32-bytes";
  /** The secret has a value, saved for this environment only ("production", say), so this one doesn't get it. */
  savedFor?: string;
}

interface DeployPlanBlockerPayload {
  code: string;
  message: string;
  remediation: string;
}

/**
 * Story 6.2: one brick move behind an upgrade refusal (story 6.1). A major nobody acknowledged
 * (UPGRADE_MAJOR_REQUIRES_ACK) carries the acknowledgement that allows it (`<brick>@<major>`).
 */
export interface UpgradeRefusalPayload {
  code: "UPGRADE_MAJOR_REQUIRES_ACK" | "BRICK_DOWNGRADE_REFUSED";
  brick: string;
  from: string;
  to: string;
  acknowledge?: string;
  message: string;
}

/** Story 14.54: a timed job of the app, in the server's words. */
export interface TimedJobPayload {
  id: string;
  does: string;
}
/** The timed jobs of what is deployed; `confirm`: they have not run in this environment, so the request must name them. */
export interface TimedJobsPlanPayload {
  jobs: TimedJobPayload[];
  confirm: boolean;
}

/** Story 6.2: what a plan, deploy, promote or rollback answers when it is refused (the `error` of a 4xx answer). */
interface StudioActionErrorPayload {
  code?: string;
  message?: string;
  remediation?: string;
  blockers?: DeployPlanBlockerPayload[];
  destructiveWarnings?: DestructiveMigrationWarningPayload[];
  requiredMigrationNames?: string[];
  timedJobs?: TimedJobPayload[];
  refusals?: UpgradeRefusalPayload[];
  requiresAcknowledgement?: string[];
  /** Story 11.5: a rollback whose code went back while its data restore failed or is unknown. */
  codeRolledBack?: boolean;
  dataRestored?: boolean | "unknown";
  previous_bookmark?: string;
  deployId?: string;
}

/** Story 6.2: a refused plan, with the refusal's code and, for an unacknowledged major, its per-brick details. */
export class DeployPlanError extends Error {
  readonly code: string | undefined;
  readonly refusals: UpgradeRefusalPayload[];
  readonly requiresAcknowledgement: string[];

  constructor(message: string, error: StudioActionErrorPayload | undefined) {
    super(message);
    this.name = "DeployPlanError";
    this.code = error?.code;
    this.refusals = Array.isArray(error?.refusals) ? error.refusals : [];
    this.requiresAcknowledgement = Array.isArray(error?.requiresAcknowledgement) ? error.requiresAcknowledgement : [];
  }
}

export interface ShownPlanPayload {
  buildHash: string;
  revision?: number;
  accountId?: string;
  migrations?: string;
}

export interface DeployPlanPayload {
  timedJobs?: TimedJobsPlanPayload;
  project?: string;
  orgId?: string;
  envName?: "preview" | "production";
  revision?: number;
  deployedRev?: number | null;
  codeHash?: string;
  graphHash?: string;
  reusedCachedBuild?: boolean;
  /** Story 14.52: how many workflows the revision that ships has. */
  workflowCount?: number;
  /** Story 11.4: a Production plan of Preview's deployed build (what promoting ships). */
  promotedFromEnv?: "preview";
  /** Story 14.15: what this plan shows (build, revision, account, migrations); the deploy sends it back as it came. */
  shown?: ShownPlanPayload;
  /** Story 14.43: the draft's revision; a promotion ships Preview's, which can be older. */
  headRevision?: number;
  assembleCount?: number;
  liveWithoutRedeploy?: boolean;
  identity?: string;
  /** Story 6.1/6.3: the upgrade this plan deploys; `review` describes exactly this plan's build (cached or promoted too). */
  upgrades?: Pick<EnvironmentUpgradesPayload, "upgradeAvailable" | "highest" | "review">;
  /**
   * Story 6.18: the account's Cloudflare plan, read only when a brick's plan hint applies (a setting left unset), and the
   * suggestions for it. Shown, never applied, never blocking.
   */
  accountPlan?: {
    plan: "workers-paid" | "not-workers-paid" | "unknown";
    reason?: string;
    summary: string;
    suggestions: Array<{ brick: string; setting: string; suggest: string | number | boolean; message: string }>;
  };
  /** The last deploy or rollback changed the app and did not end well: deploying again sends everything once more. */
  lastDeployDidNotPass?: { since: string };
  /** What is on record was deployed to the Cloudflare account this environment was connected to before. */
  accountChanged?: true;
  /** That account's database could not be read, so the plan lists every migration, also one that ran there before. */
  databaseNotRead?: true;
  /** A deploy or rollback runs, or was cut off less than five minutes ago. */
  deployRunning?: true;
  action: "create" | "update" | "hot_apply_graphs" | "noop";
  noChanges?: boolean;
  worker: {
    scriptName: string;
    currentBuildHash: string | null;
    nextBuildHash: string;
    currentCodeHash?: string | null;
    nextCodeHash?: string;
    currentGraphHash?: string | null;
    nextGraphHash?: string;
    changed: boolean;
  };
  d1: {
    databaseName: string;
    createDatabase: boolean;
    pendingMigrations: string[];
    pendingMigrationSql?: Record<string, string>;
    destructiveWarnings: DestructiveMigrationWarningPayload[];
    /** What to know about the rows that are there; nothing to confirm. */
    notes?: string[];
  };
  queues: Array<{
    queueName: string;
    action: "create" | "update" | "unchanged";
  }>;
  cronTriggers: {
    currentCrons: string[];
    nextCrons: string[];
    schedulesCount: number;
    changed: boolean;
  };
  workflows: Array<{
    workflowName: string;
    className: string;
    action: "create" | "update" | "unchanged";
  }>;
  secrets: DeployPlanSecretCheckPayload[];
  blockers: DeployPlanBlockerPayload[];
  preflight?: {
    tokenPermissions: {
      ok: boolean;
      accountId: string;
      accountName: string;
      tokenRef: string;
      scopes: string[];
    };
    readiness: {
      ok: boolean;
      ready: boolean;
      issues: Array<{ code: string; message: string; path?: string }>;
    };
    secrets: {
      ok: boolean;
      items: DeployPlanSecretCheckPayload[];
    };
  };
  environment?: ProjectDeployEnvironmentRecord;
}

interface DeploymentStepPayload {
  stepOrder: number;
  stepName: string;
  resourceKind: "token" | "d1" | "migration" | "queue" | "worker" | "workflow" | "graph";
  resourceName: string;
  action: "create" | "update" | "hot_apply" | "noop" | "verify";
  status: "succeeded" | "skipped";
  summary: string;
  timestamp: string;
  /** Story 8.10: when the step's work began and ended, and the difference in ms (sandbox deploys; null on older rows). */
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  /** Story 8.10: in a sandbox deploy's response, the step's number in the deploy frames and lastDeploy (build = 1). */
  reportedStepOrder?: number | null;
}

export type DeployExecutionResponse =
  | {
      ok: true;
      /** The app was changed, but not everything Studio keeps about it could be saved. */
      notRecorded?: true;
      deployId: string;
      project: string;
      envName: "preview" | "production";
      revision: number;
      buildHash: string;
      codeHash: string;
      graphHash: string;
      action: "create" | "update" | "hot_apply_graphs" | "noop";
      statusMessage: string;
      reusedCachedBuild: boolean;
      assembleCount: number;
      liveWithoutRedeploy: boolean;
      noChanges: boolean;
      mutatingCallCount?: number;
      scriptUploadCount?: number;
      promotedFromEnv?: "preview" | "production";
      steps: DeploymentStepPayload[];
      deployment: {
        scriptName: string;
        versionId: string;
        databaseId: string;
        databaseName: string;
        url: string;
        buildHash: string;
        codeHash?: string;
        graphHash: string;
        deployedAt: string;
        action?: "create" | "update" | "hot_apply_graphs" | "noop";
        liveWithoutRedeploy?: boolean;
        noChanges?: boolean;
        reusedCachedBuild?: boolean;
        statusMessage?: string;
      };
      plan: DeployPlanPayload;
      environment: ProjectDeployEnvironmentRecord;
    }
  | {
      ok: false;
      status: number;
      error: {
        code: string;
        message: string;
        remediation?: string;
        blockers?: DeployPlanBlockerPayload[];
        destructiveWarnings?: DestructiveMigrationWarningPayload[];
        requiredMigrationNames?: string[];
        timedJobs?: TimedJobPayload[];
        refusals?: UpgradeRefusalPayload[];
        requiresAcknowledgement?: string[];
      };
      plan?: DeployPlanPayload;
    };

export async function fetchEnvironmentDeployPlan(
  project: string,
  envName: "preview" | "production",
  body: {
    orgId?: string;
    rev?: number;
    migrations?: Array<{ name?: string; sql: string }>;
    /** Story 6.2: the major brick upgrades acknowledged (`<brick>@<major>`). */
    acknowledgeUpgrades?: string[];
  } = {},
): Promise<DeployPlanPayload> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/plan`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: StudioActionErrorPayload;
      message?: string;
    } | null;
    throw new DeployPlanError(errBody?.error?.message ?? errBody?.message ?? `Failed to compute deploy plan (${res.status})`, errBody?.error);
  }
  return (await res.json()) as DeployPlanPayload;
}

export async function executeEnvironmentDeploy(
  project: string,
  envName: "preview" | "production",
  body: {
    orgId?: string;
    confirmDestructive?: boolean;
    confirmedMigrationNames?: string[];
    confirmTimedJobs?: string[];
    migrations?: Array<{ name?: string; sql: string }>;
    /** Story 6.2: the major brick upgrades acknowledged (`<brick>@<major>`). */
    acknowledgeUpgrades?: string[];
    /** The `shown` of the plan this was confirmed on; refused (PLAN_OUTDATED) when something else would ship. */
    shown?: ShownPlanPayload;
  } = {},
): Promise<DeployExecutionResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/deploy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok && data.ok) {
    return data as unknown as Extract<DeployExecutionResponse, { ok: true }>;
  }

  const errObj = (data.error ?? {}) as StudioActionErrorPayload;

  return {
    ok: false,
    status: res.status,
    error: {
      code: errObj.code ?? "DEPLOY_FAILED",
      message: errObj.message ?? "Deployment failed",
      remediation: errObj.remediation,
      blockers: errObj.blockers,
      destructiveWarnings: errObj.destructiveWarnings,
      requiredMigrationNames: errObj.requiredMigrationNames,
      ...(errObj.timedJobs ? { timedJobs: errObj.timedJobs } : {}),
      ...(errObj.refusals ? { refusals: errObj.refusals } : {}),
      ...(errObj.requiresAcknowledgement ? { requiresAcknowledgement: errObj.requiresAcknowledgement } : {}),
    },
    plan: data.plan as DeployPlanPayload | undefined,
  };
}

export async function promoteEnvironmentDeployment(
  project: string,
  envName: "preview" | "production" = "production",
  body: {
    orgId?: string;
    confirmDestructive?: boolean;
    confirmedMigrationNames?: string[];
    confirmTimedJobs?: string[];
    migrations?: Array<{ name?: string; sql: string }>;
    /** Story 6.2: the major brick upgrades acknowledged (`<brick>@<major>`). */
    acknowledgeUpgrades?: string[];
    /** The `shown` of the plan this was confirmed on; refused (PLAN_OUTDATED) when something else would ship. */
    shown?: ShownPlanPayload;
  } = {},
): Promise<DeployExecutionResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/promote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok && data.ok) {
    return data as unknown as Extract<DeployExecutionResponse, { ok: true }>;
  }

  const errObj = (data.error ?? {}) as StudioActionErrorPayload;

  return {
    ok: false,
    status: res.status,
    error: {
      code: errObj.code ?? "PROMOTE_FAILED",
      message: errObj.message ?? "Promotion failed",
      remediation: errObj.remediation,
      blockers: errObj.blockers,
      destructiveWarnings: errObj.destructiveWarnings,
      requiredMigrationNames: errObj.requiredMigrationNames,
      ...(errObj.timedJobs ? { timedJobs: errObj.timedJobs } : {}),
      ...(errObj.refusals ? { refusals: errObj.refusals } : {}),
      ...(errObj.requiresAcknowledgement ? { requiresAcknowledgement: errObj.requiresAcknowledgement } : {}),
    },
    plan: data.plan as DeployPlanPayload | undefined,
  };
}

/**
 * Asks Cloudflare whether an environment still matches what Studio deployed. The answer is returned only: Studio
 * records nothing (the environments list works drift out again each time it loads).
 */
export async function checkProjectEnvironmentDrift(
  project: string,
  envName: "preview" | "production",
  body: {
    orgId?: string;
  } = {},
): Promise<{
  ok: boolean;
  project: string;
  orgId: string;
  envName: "preview" | "production";
  driftReport: DriftReportPayload;
  environment: ProjectDeployEnvironmentRecord;
}> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/check-drift`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await connectionsError(res, "Failed to check environment drift");
  return (await res.json()) as {
    ok: boolean;
    project: string;
    orgId: string;
    envName: "preview" | "production";
    driftReport: DriftReportPayload;
    environment: ProjectDeployEnvironmentRecord;
  };
}

/** Story 6.4: what a rollback does to the data, as Studio's plan states it before anything runs. */
export interface RollbackReviewPayload {
  /** "code" (the default: the data is kept) or "code_and_data" (the opt-in data restore). */
  kind: "code" | "code_and_data";
  dataKept: boolean;
  /** The plain sentence: code only with the data kept, or the restore and its loss window. */
  summary: string;
  schema: {
    migrationsSinceTarget: Array<{ name: string; additive: boolean; reason?: string }>;
    /** False when a migration since the target is not purely additive: only a rollback with the data restore runs. */
    codeOnlyAllowed: boolean;
    /** Story 6.4 review: the target's migrations the database does not have; any makes rollbackAllowed false. */
    targetMigrationsMissing?: string[];
    /** False when the target needs migrations the database does not have: no rollback runs (deploy it forward instead). */
    rollbackAllowed?: boolean;
    note: string;
  };
  dataRestore:
    | {
        available: true;
        restorePointDeploymentId: string;
        takenAt: string;
        minutesAgo: number;
        ago: string;
        /** "Restoring data loses every write made since 14:02 UTC on 2026-11-30 (about 37 minutes ago)." */
        lossWindow: string;
        retentionWarning?: string;
      }
    | { available: false; code: "NO_RESTORE_POINT" | "RESTORE_POINT_EXPIRED"; reason: string };
}

export type RollbackExecutionResponse =
  | {
      ok: true;
      /** The app was changed, but not everything Studio keeps about it could be saved. */
      notRecorded?: true;
      dryRun?: boolean;
      deployId?: string;
      rollbackFromDeploymentId: string | null;
      targetDeploymentId: string;
      project: string;
      orgId: string;
      envName: "preview" | "production";
      revision?: number;
      currentRevision?: number;
      targetRevision?: number;
      buildHash?: string;
      codeHash?: string;
      graphHash?: string;
      action?: "rollback";
      statusMessage?: string;
      reusedCachedBuild: boolean;
      assembleCount: number;
      liveWithoutRedeploy?: boolean;
      steps?: DeploymentStepPayload[];
      plan: DeployPlanPayload;
      /** Story 6.4: code only (data kept) or with the data restore, its loss window, and whether older code fits the schema. */
      rollback?: RollbackReviewPayload;
      timedJobs?: TimedJobsPlanPayload;
      /** Story 14.29: the secrets the rollback does not send, so the app keeps the value it has; `savedFor` null: no longer saved. */
      secretsLeft?: Array<{ name: string; ref: string; savedFor: string | null }>;
      /** Story 6.4: set when the data was restored (the bookmark it went back to). */
      restoreData?: { restored?: boolean; fromDeploymentId: string; bookmark?: string; takenAt?: string; lossWindow?: string };
      deployment?: EnvironmentDeploymentRecordPayload;
      environment?: ProjectDeployEnvironmentRecord;
    }
  | {
      ok: false;
      status: number;
      error: {
        code: string;
        message: string;
        timedJobs?: TimedJobPayload[];
        refusals?: UpgradeRefusalPayload[];
        requiresAcknowledgement?: string[];
        /** Story 11.5: the code went back, but the data restore failed (false) or its outcome is unknown. */
        codeRolledBack?: boolean;
        dataRestored?: boolean | "unknown";
        /** The database just before a data restore whose outcome is unknown (a D1 bookmark). */
        previousBookmark?: string;
        deployId?: string;
      };
      plan?: DeployPlanPayload;
      rollback?: RollbackReviewPayload;
    };

export async function rollbackProjectEnvironment(
  project: string,
  envName: "preview" | "production",
  body: {
    targetDeploymentId: string;
    dryRun?: boolean;
    /** Story 6.4: opt-in, also restore the data to the bookmark taken before the migrations of the deployment undone. */
    restoreData?: boolean;
    /** Story 6.4: the owner's typed confirmation of the data restore (the environment's name). */
    confirmDataLoss?: string;
    orgId?: string;
    /** Story 6.2: the major brick upgrades a roll forward acknowledges (`<brick>@<major>`). */
    acknowledgeUpgrades?: string[];
    confirmTimedJobs?: string[];
    /** Story 11.5: the deploy the dry run showed as live; a newer one live now is refused (ROLLBACK_LIVE_CHANGED). */
    expectedCurrentDeploymentId?: string | null;
  },
): Promise<RollbackExecutionResponse> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/rollback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok && data.ok) {
    return data as unknown as Extract<RollbackExecutionResponse, { ok: true }>;
  }

  const errObj = (data.error ?? {}) as StudioActionErrorPayload;

  return {
    ok: false,
    status: res.status,
    error: {
      code: errObj.code ?? "ROLLBACK_FAILED",
      message: errObj.message ?? "Rollback failed",
      ...(errObj.timedJobs ? { timedJobs: errObj.timedJobs } : {}),
      ...(errObj.refusals ? { refusals: errObj.refusals } : {}),
      ...(errObj.requiresAcknowledgement ? { requiresAcknowledgement: errObj.requiresAcknowledgement } : {}),
      ...(errObj.codeRolledBack !== undefined ? { codeRolledBack: errObj.codeRolledBack } : {}),
      ...(errObj.dataRestored !== undefined ? { dataRestored: errObj.dataRestored } : {}),
      ...(errObj.previous_bookmark ? { previousBookmark: errObj.previous_bookmark } : {}),
      ...(errObj.deployId ? { deployId: errObj.deployId } : {}),
    },
    plan: data.plan as DeployPlanPayload | undefined,
    ...(data.rollback ? { rollback: data.rollback as RollbackReviewPayload } : {}),
  };
}

// ============================================================================
// CP6 Story 6.1 — Workspace-Scoped Data Browser API Client
// ============================================================================

export interface DataBrowserColumnPayload {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  readOnly: boolean;
}

export interface DataBrowserTablePayload {
  name: string;
  tableName: string;
  label: string;
  category: "entity" | "brick";
  readOnly: boolean;
  isLedger: boolean;
  columns: DataBrowserColumnPayload[];
  rowCount?: number;
}

export interface DataBrowserWorkspacesResponse {
  ok: boolean;
  envName: "preview" | "production";
  workspaces: string[];
}

export interface DataBrowserTablesResponse {
  ok: boolean;
  envName: "preview" | "production";
  readOnly: boolean;
  tables: DataBrowserTablePayload[];
}

export interface DataBrowserRowsResponse {
  ok: boolean;
  envName: "preview" | "production";
  readOnly: boolean;
  workspaceId: string;
  tableName: string;
  sqlTable: string;
  category: "entity" | "brick";
  columns: DataBrowserColumnPayload[];
  rows: Array<Record<string, unknown>>;
  totalCount: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor: string | null;
  sortCol: string;
  sortDir: "asc" | "desc";
  compiledSql: string;
}

export interface DataBrowserWriteResponse {
  ok: boolean;
  operation?: "insert" | "update" | "delete";
  envName?: "preview" | "production";
  workspaceId?: string;
  tableName?: string;
  rowId?: string;
  row?: Record<string, unknown> | null;
  beforeSnapshot?: Record<string, unknown> | null;
  afterSnapshot?: Record<string, unknown> | null;
  auditId?: string;
  auditedAt?: string;
  status?: number;
  error?: {
    code: string;
    message: string;
  };
}

export interface DataBrowserAuditEntryPayload {
  auditId: string;
  orgId: string;
  projectId: string;
  envName: "preview" | "production";
  workspaceId: string;
  tableName: string;
  rowId: string;
  operation: "insert" | "update" | "delete";
  actor: string;
  beforeSnapshot: Record<string, unknown> | null;
  afterSnapshot: Record<string, unknown> | null;
  createdAt: string;
}

/**
 * Story 17: the environment has no data store Studio can reach (no active preview sandbox, or production). The API
 * answers 503 PREVIEW_NOT_DEPLOYED (story 11.25) for a preview with no sandbox and NOT_CONFIGURED otherwise; the data
 * browser and ledger views show a dedicated state for either.
 */
export class DataStoreNotConfiguredError extends Error {
  readonly code: "NOT_CONFIGURED" | "PREVIEW_NOT_DEPLOYED";
  constructor(message: string, code: "NOT_CONFIGURED" | "PREVIEW_NOT_DEPLOYED" = "NOT_CONFIGURED") {
    super(message);
    this.name = "DataStoreNotConfiguredError";
    this.code = code;
  }
}

export function isDataStoreNotConfiguredError(err: unknown): err is DataStoreNotConfiguredError {
  return err instanceof DataStoreNotConfiguredError;
}

async function throwDataBrowserReadError(res: Response, fallback: string): Promise<never> {
  const errBody = (await res.json().catch(() => null)) as {
    error?: { message?: string; code?: string };
  } | null;
  const message = errBody?.error?.message ?? `${fallback} (${res.status})`;
  if (errBody?.error?.code === "NOT_CONFIGURED" || errBody?.error?.code === "PREVIEW_NOT_DEPLOYED") {
    throw new DataStoreNotConfiguredError(message, errBody.error.code);
  }
  // Story 10.8 (AD-10): the wire code rides along, so the Records tab maps it to copy.
  throw new StudioApiError(res.status, errBody?.error?.code ?? "REQUEST_FAILED", message);
}

export async function fetchDataBrowserWorkspaces(
  project: string,
  envName: "preview" | "production",
  orgId?: string,
  signal?: AbortSignal,
): Promise<DataBrowserWorkspacesResponse> {
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/data/workspaces${qs}`, {
    credentials: "include",
    signal,
  });
  if (!res.ok) {
    await throwDataBrowserReadError(res, "Failed to load workspaces");
  }
  return (await res.json()) as DataBrowserWorkspacesResponse;
}

export async function fetchDataBrowserTables(
  project: string,
  envName: "preview" | "production",
  params: { workspaceId?: string; orgId?: string } = {},
  signal?: AbortSignal,
): Promise<DataBrowserTablesResponse> {
  const search = new URLSearchParams();
  if (params.workspaceId) search.set("workspaceId", params.workspaceId);
  if (params.orgId) search.set("orgId", params.orgId);
  const qs = search.toString();
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/data/tables${qs ? `?${qs}` : ""}`, {
    credentials: "include",
    signal,
  });
  if (!res.ok) {
    await throwDataBrowserReadError(res, "Failed to load tables");
  }
  return (await res.json()) as DataBrowserTablesResponse;
}

export async function fetchDataBrowserRows(
  project: string,
  envName: "preview" | "production",
  tableName: string,
  params: {
    workspaceId: string;
    orgId?: string;
    filterCol?: string;
    filterOp?: "eq" | "contains" | "gt" | "lt";
    filterVal?: string;
    sortCol?: string;
    sortDir?: "asc" | "desc";
    limit?: number;
    offset?: number;
  },
  signal?: AbortSignal,
): Promise<DataBrowserRowsResponse> {
  const search = new URLSearchParams();
  search.set("workspaceId", params.workspaceId);
  if (params.orgId) search.set("orgId", params.orgId);
  if (params.filterCol && params.filterVal !== undefined && params.filterVal !== "") {
    search.set("filterCol", params.filterCol);
    search.set("filterOp", params.filterOp ?? "eq");
    search.set("filterVal", params.filterVal);
  }
  if (params.sortCol) search.set("sortCol", params.sortCol);
  if (params.sortDir) search.set("sortDir", params.sortDir);
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  if (params.offset !== undefined) search.set("offset", String(params.offset));

  const res = await studioFetch(
    `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/data/tables/${encodeURIComponent(tableName)}/rows?${search.toString()}`,
    { credentials: "include", signal },
  );
  if (!res.ok) {
    await throwDataBrowserReadError(res, "Failed to load rows");
  }
  return (await res.json()) as DataBrowserRowsResponse;
}

export async function mutateDataBrowserRow(
  project: string,
  envName: "preview" | "production",
  tableName: string,
  input: {
    method: "POST" | "PATCH" | "DELETE";
    workspaceId: string;
    confirmWrite: boolean;
    rowId?: string;
    row?: Record<string, unknown>;
    patch?: Record<string, unknown>;
    orgId?: string;
  },
): Promise<DataBrowserWriteResponse> {
  const rowSuffix = input.rowId && (input.method === "PATCH" || input.method === "DELETE") ? `/${encodeURIComponent(input.rowId)}` : "";
  const res = await studioFetch(
    `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/data/tables/${encodeURIComponent(tableName)}/rows${rowSuffix}`,
    {
      method: input.method,
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        confirmWrite: input.confirmWrite,
        ...(input.rowId ? { rowId: input.rowId } : {}),
        ...(input.row ? { row: input.row } : {}),
        ...(input.patch ? { patch: input.patch } : {}),
        ...(input.orgId ? { orgId: input.orgId } : {}),
      }),
    },
  );
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok && data.ok) {
    return {
      ...(data as unknown as DataBrowserWriteResponse),
      ok: true,
      status: res.status,
    };
  }
  const errObj = (data.error ?? {}) as { code?: string; message?: string };
  return {
    ok: false,
    status: res.status,
    error: {
      code: errObj.code ?? "DATA_BROWSER_WRITE_FAILED",
      message: errObj.message ?? `Write failed (${res.status})`,
    },
  };
}

export async function fetchDataBrowserAuditLog(
  project: string,
  envName: "preview" | "production",
  params: { workspaceId?: string; tableName?: string; orgId?: string } = {},
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  entries: DataBrowserAuditEntryPayload[];
}> {
  const search = new URLSearchParams();
  if (params.workspaceId) search.set("workspaceId", params.workspaceId);
  if (params.tableName) search.set("tableName", params.tableName);
  if (params.orgId) search.set("orgId", params.orgId);
  const qs = search.toString();
  const res = await studioFetch(
    `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/data/audit-log${qs ? `?${qs}` : ""}`,
    {
      credentials: "include",
      signal,
    },
  );
  if (!res.ok) {
    await throwDataBrowserReadError(res, "Failed to load data browser audit log");
  }
  return (await res.json()) as {
    ok: boolean;
    entries: DataBrowserAuditEntryPayload[];
  };
}

interface WorkspaceUsageSummaryItemPayload {
  metricKey: string;
  periodStart: string;
  periodEnd: string;
  totalQuantity: number;
}

export interface WorkspaceLedgerEntryPayload {
  entryId: string;
  workspaceId: string;
  delta: number;
  balanceAfter: number;
  /** Story 2.5: the same amounts in whole thousandths of a credit (exact); absent from an older data browser. */
  deltaMilli?: number;
  balanceAfterMilli?: number;
  reason: string;
  idempotencyKey: string | null;
  runId?: string | null;
  nodeId?: string | null;
  createdAt: string;
}

export interface WorkspaceLedgerResponse {
  ok: boolean;
  envName: "preview" | "production";
  readOnly: boolean;
  immutable: boolean;
  workspaceId: string;
  wallet: {
    balance: number;
    /** Story 2.5: whole thousandths of a credit (exact); absent from an older data browser. */
    balanceMilli?: number;
    currencyOrUnit: string;
    updatedAt: string;
    /** The sum of every entry's change (all time, despite its name). */
    netChange30d: number;
    netChange30dMilli?: number;
    /** Story 10.11: the last 30 days' net change and entry count; absent from an older data browser. */
    netChangeLast30Days?: number;
    netChangeLast30DaysMilli?: number;
    entriesLast30Days?: number;
  };
  usageSummary: WorkspaceUsageSummaryItemPayload[];
  journalEntries: WorkspaceLedgerEntryPayload[];
  totalCount: number;
  nextCursor: string | null;
}

export async function fetchWorkspaceLedger(
  project: string,
  envName: "preview" | "production",
  params: {
    workspaceId: string;
    cursor?: string;
    limit?: number;
    orgId?: string;
  },
  signal?: AbortSignal,
): Promise<WorkspaceLedgerResponse> {
  const search = new URLSearchParams();
  search.set("workspaceId", params.workspaceId);
  if (params.cursor) search.set("cursor", params.cursor);
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  if (params.orgId) search.set("orgId", params.orgId);
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/ledger?${search.toString()}`, {
    credentials: "include",
    signal,
  });
  if (!res.ok) {
    await throwDataBrowserReadError(res, "Failed to load workspace ledger");
  }
  return (await res.json()) as WorkspaceLedgerResponse;
}

// ============================================================================
// CP6 Story 6.3 — Structured Logs & Errors Panel API Client
// ============================================================================

type StructuredLogLevelPayload = "debug" | "info" | "warn" | "error";

export interface StructuredLogEntryPayload {
  seq?: number;
  logId: string;
  ts: string;
  level: StructuredLogLevelPayload;
  message: string;
  runId?: string | null;
  workflowId?: string | null;
  revision?: number | null;
  nodeId?: string | null;
  brickId?: string | null;
  workspaceId?: string | null;
  requestId?: string | null;
  fields: Record<string, unknown>;
  fieldsJson: string;
  errorStack?: string | null;
  envName?: string;
}

export interface EnvironmentLogsResponse {
  ok: boolean;
  project?: string;
  envName?: "preview" | "production";
  env?: string;
  after: number;
  limit: number;
  nextCursor: number;
  hasMore: boolean;
  logs: StructuredLogEntryPayload[];
}

export async function fetchEnvironmentLogs(
  project: string,
  envName: "preview" | "production",
  params: {
    level?: string;
    workspaceId?: string;
    brickId?: string;
    workflowId?: string;
    runId?: string;
    nodeId?: string;
    q?: string;
    after?: number;
    limit?: number;
    orgId?: string;
  } = {},
  signal?: AbortSignal,
): Promise<EnvironmentLogsResponse> {
  const search = new URLSearchParams();
  if (params.level && params.level !== "all") search.set("level", params.level);
  if (params.workspaceId && params.workspaceId !== "all") {
    search.set("workspaceId", params.workspaceId);
  }
  if (params.brickId && params.brickId !== "all") {
    search.set("brickId", params.brickId);
  }
  if (params.workflowId && params.workflowId !== "all") {
    search.set("workflowId", params.workflowId);
  }
  if (params.runId && params.runId !== "all") {
    search.set("runId", params.runId);
  }
  if (params.nodeId && params.nodeId !== "all") {
    search.set("nodeId", params.nodeId);
  }
  if (params.q && params.q.trim()) {
    search.set("q", params.q.trim());
  }
  if (params.after !== undefined) {
    search.set("after", String(params.after));
  }
  if (params.limit !== undefined) {
    search.set("limit", String(params.limit));
  }
  if (params.orgId) {
    search.set("orgId", params.orgId);
  }
  const qs = search.toString();
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/logs${qs ? `?${qs}` : ""}`, {
    credentials: "include",
    ...(signal ? { signal } : {}),
  });
  // Story 11.8: a refusal keeps its code (AD-10: the Logs tab says why in words).
  return readJsonOrThrow<EnvironmentLogsResponse>(res, "Failed to load the logs");
}

// ============================================================================
// CP6 Story 6.4 — Backend Health & Metrics Panel API Client
// ============================================================================

// ============================================================================
// CP7 Story 7.2 — Draft-Branch Proposal Mode & Unified Activity Feed API Client
// ============================================================================

export interface ActivityFeedEventPayload {
  id: string;
  type: "revision" | "proposal" | "build" | "deploy" | "connection" | "run";
  action: string;
  project: string;
  revision?: number | null;
  proposalId?: string;
  proposalStatus?: ProposalStatus;
  runId?: string;
  workflowId?: string;
  timestamp: string;
  actor: {
    type: "human" | "agent";
    id: string;
    displayId: string;
    client?: string;
    onBehalfOf?: string;
  };
  summary: string;
  details: Record<string, unknown>;
}

export interface ProjectActivityFeedResponse {
  project: string;
  events: ActivityFeedEventPayload[];
  total: number;
  filters: {
    author: string;
    type: string;
    window: string;
  };
}

export async function fetchProjectProposals(project: string, status?: ProposalStatus): Promise<ProposalRecord[]> {
  try {
    const search = new URLSearchParams();
    if (status) search.set("status", status);
    const qs = search.toString();
    const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/proposals${qs ? `?${qs}` : ""}`, { credentials: "include" });
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as { proposals?: ProposalRecord[] };
    return data.proposals ?? [];
  } catch {
    return [];
  }
}

/**
 * Every suggested change of a project, any status (story 8.1: the Inbox's react-query hook). Unlike
 * fetchProjectProposals, a failure throws a StudioApiError, so the Inbox can show its error state with Retry.
 */
export async function listProjectProposals(project: string): Promise<ProposalRecord[]> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/proposals`, { credentials: "include" });
  const data = await readJsonOrThrow<{ proposals?: ProposalRecord[] }>(res, "Failed to load suggested changes");
  return Array.isArray(data.proposals) ? data.proposals : [];
}

/** Story 12.5: the header the phone sets on its accepts and approves, so studio-api refuses a risky one (RISKY_NEEDS_DESKTOP). */
const FROM_PHONE: Record<string, string> = { "x-studio-client": "phone" };

export async function acceptProjectProposal(
  project: string,
  proposalId: string,
  opIds?: string[],
  fromPhone = false,
): Promise<
  | {
      ok: true;
      status: 200;
      revision: number;
      state: BlueprintState;
      semanticHash: string;
      readiness: ReadinessResult;
      proposal: ProposalRecord;
    }
  | {
      ok: false;
      status: number;
      /** The wire code (AD-10), for the copy module; absent when the answer had none. */
      code?: string;
      message: string;
      issues?: Array<{ code: string; path: string; message: string; suggestedFix?: string }>;
    }
> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/proposals/${encodeURIComponent(proposalId)}/accept`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(fromPhone ? FROM_PHONE : {}) },
    credentials: "include",
    body: JSON.stringify(opIds !== undefined ? { opIds } : {}),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !data) {
    const errObj = data?.error as
      | {
          code?: string;
          message?: string;
          issues?: Array<{ code: string; path: string; message: string; suggestedFix?: string }>;
        }
      | undefined;
    const message = errObj?.issues?.map((i) => i.message).join("; ") ?? errObj?.message ?? `Failed to accept proposal (${res.status})`;
    return {
      ok: false,
      status: res.status,
      ...(typeof errObj?.code === "string" ? { code: errObj.code } : {}),
      message,
      ...(errObj?.issues ? { issues: errObj.issues } : {}),
    };
  }
  return {
    ok: true,
    status: 200,
    revision: Number(data.revision ?? 0),
    state: data.state as BlueprintState,
    semanticHash: String(data.semanticHash ?? ""),
    readiness: data.readiness as ReadinessResult,
    proposal: data.proposal as ProposalRecord,
  };
}

export async function rejectProjectProposal(
  project: string,
  proposalId: string,
  reason?: string,
): Promise<{
  ok: true;
  proposal: ProposalRecord;
  revision: number;
}> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/proposals/${encodeURIComponent(proposalId)}/reject`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(reason ? { reason } : {}),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !data) {
    const errObj = data?.error as { code?: string; message?: string } | undefined;
    throw new StudioApiError(res.status, errObj?.code ?? "REQUEST_FAILED", errObj?.message ?? `Failed to reject proposal (${res.status})`);
  }
  return {
    ok: true,
    proposal: data.proposal as ProposalRecord,
    revision: Number(data.revision ?? 0),
  };
}

export async function fetchProjectActivity(
  project: string,
  filters: {
    author?: string;
    type?: string;
    window?: string;
    limit?: number;
  } = {},
): Promise<ProjectActivityFeedResponse> {
  try {
    const search = new URLSearchParams();
    if (filters.author) search.set("author", filters.author);
    if (filters.type) search.set("type", filters.type);
    if (filters.window) search.set("window", filters.window);
    if (filters.limit !== undefined) search.set("limit", String(filters.limit));
    const qs = search.toString();
    const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/activity${qs ? `?${qs}` : ""}`, { credentials: "include" });
    if (!res.ok) {
      return {
        project,
        events: [],
        total: 0,
        filters: {
          author: filters.author ?? "all",
          type: filters.type ?? "all",
          window: filters.window ?? "all",
        },
      };
    }
    return (await res.json()) as ProjectActivityFeedResponse;
  } catch {
    return {
      project,
      events: [],
      total: 0,
      filters: {
        author: filters.author ?? "all",
        type: filters.type ?? "all",
        window: filters.window ?? "all",
      },
    };
  }
}

export function getProjectOpenApiUrl(project: string, rev?: number): string {
  const base = `/api/projects/${encodeURIComponent(project)}/openapi.json`;
  return rev !== undefined && rev > 0 ? `${base}?rev=${encodeURIComponent(String(rev))}` : base;
}

export async function downloadProjectOpenApiSpec(
  project: string,
  rev?: number,
): Promise<{ ok: boolean; spec: Record<string, unknown> | null; url: string; filename: string }> {
  const url = getProjectOpenApiUrl(project, rev);
  const filename = `${project}-openapi.json`;
  try {
    const res = await studioFetch(url, { credentials: "include" });
    if (!res.ok) {
      return { ok: false, spec: null, url, filename };
    }
    const spec = (await res.json()) as Record<string, unknown>;
    if (typeof window !== "undefined" && typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      try {
        const blob = new Blob([JSON.stringify(spec, null, 2) + "\n"], {
          type: "application/json; charset=utf-8",
        });
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore DOM download errors in headless test environments
      }
    }
    return { ok: true, spec, url, filename };
  } catch {
    return { ok: false, spec: null, url, filename };
  }
}

// ============================================================================
// CP8 Story 8.2 — Immutable Audit Log & Retention / Privacy Settings API Client
// ============================================================================

export interface StudioAuditLogEntry {
  id: string;
  ts: string;
  createdAt: string;
  orgId: string;
  projectId: string | null;
  actor: string;
  actorType: string;
  actorId: string;
  action: string;
  targetRef: string | null;
  metadata: Record<string, unknown>;
}

interface StudioAuditLogsResponse {
  project?: string;
  orgId: string;
  auditLogs: StudioAuditLogEntry[];
  entries: StudioAuditLogEntry[];
}

export interface ProjectRetentionSettingsPayload {
  projectId: string;
  orgId: string;
  runRetentionDays: number;
  telemetryRetentionDays: number;
  captureStepIoInProd: boolean;
  additionalRedactKeys: string[];
  updatedAt: string;
  updatedBy: string | null;
  /** When the daily clean-up last deleted all old data of the project; null: never. Absent when Studio did not say. */
  oldDataDeletedAt?: string | null;
}

export async function fetchProjectRetentionSettings(project: string): Promise<ProjectRetentionSettingsPayload> {
  const fallback: ProjectRetentionSettingsPayload = {
    projectId: project,
    orgId: "org_default",
    runRetentionDays: 14,
    telemetryRetentionDays: 7,
    captureStepIoInProd: true,
    additionalRedactKeys: [],
    updatedAt: new Date(0).toISOString(),
    updatedBy: null,
  };
  try {
    const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/settings/retention`, { credentials: "include" });
    if (!res.ok) {
      return fallback;
    }
    const data = (await res.json()) as {
      settings?: ProjectRetentionSettingsPayload;
      runRetentionDays?: number;
      telemetryRetentionDays?: number;
      captureStepIoInProd?: boolean;
      additionalRedactKeys?: string[];
    };
    if (data.settings) {
      return data.settings;
    }
    return {
      ...fallback,
      ...(typeof data.runRetentionDays === "number" ? { runRetentionDays: data.runRetentionDays } : {}),
      ...(typeof data.telemetryRetentionDays === "number" ? { telemetryRetentionDays: data.telemetryRetentionDays } : {}),
      ...(typeof data.captureStepIoInProd === "boolean" ? { captureStepIoInProd: data.captureStepIoInProd } : {}),
      ...(Array.isArray(data.additionalRedactKeys) ? { additionalRedactKeys: data.additionalRedactKeys } : {}),
    };
  } catch {
    return fallback;
  }
}

/** Story 7.9: a save outside the store's commit path, so Studio shows Saving while it is in flight. */
export function updateProjectRetentionSettings(
  ...args: Parameters<typeof updateProjectRetentionSettingsRequest>
): ReturnType<typeof updateProjectRetentionSettingsRequest> {
  return trackSave(() => updateProjectRetentionSettingsRequest(...args));
}

async function updateProjectRetentionSettingsRequest(
  project: string,
  body: {
    runRetentionDays?: number;
    telemetryRetentionDays?: number;
    captureStepIoInProd?: boolean;
    additionalRedactKeys?: string[];
  },
): Promise<ProjectRetentionSettingsPayload> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/settings/retention`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as {
    settings?: ProjectRetentionSettingsPayload;
    error?: { message?: string };
  } | null;
  if (!res.ok || !data?.settings) {
    throw new Error(data?.error?.message ?? `Failed to update retention settings (${res.status})`);
  }
  return data.settings;
}

// ============================================================================
// AD-V8 — Approval requests for destructive actions an MCP agent asked for
// ============================================================================

export type ApprovalRequestStatus = "pending" | "approved" | "rejected" | "consumed" | "expired";

export interface ApprovalRequestRecord {
  approvalId: string;
  projectId: string;
  action: "deploy" | "promote" | "rollback" | "revert" | "sandbox_deploy" | "promote_to_byoc" | "import";
  env: string | null;
  target: string | null;
  blueprintRev: number;
  planFingerprint: string | null;
  status: ApprovalRequestStatus;
  requestedBy: { tokenId: string; clientName: string | null; userId: string | null };
  decidedBy: string | null;
  summary: Record<string, unknown>;
  createdAt: string;
  decidedAt: string | null;
  consumedAt: string | null;
  expiresAt: string;
  /** AD-9: from the server (risky for a production deploy or a destructive migration); Studio never works it out. */
  risk?: InboxRisk;
}

/**
 * Story 8.5 (review fix 2) and 8.8 (review fix 2): a listing that fails throws (a `StudioApiError`), so the Inbox can
 * say so and retry, and Overview can say the Inbox wasn't checked. One behaviour for every caller.
 */
export async function fetchProjectApprovals(project: string, status?: ApprovalRequestStatus): Promise<ApprovalRequestRecord[]> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : "";
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/approvals${qs}`, { credentials: "include" });
  const data = await readJsonOrThrow<{ approvals?: ApprovalRequestRecord[] } | null>(res, "Failed to load the approval requests");
  return data?.approvals ?? [];
}

/** Approves or rejects a pending request as the signed-in Studio user (editor+). */
export async function decideProjectApproval(
  project: string,
  approvalId: string,
  decision: "approve" | "reject",
  fromPhone = false,
): Promise<{ ok: true; approval: ApprovalRequestRecord } | { ok: false; status: number; code: string; message: string }> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}/approvals/${encodeURIComponent(approvalId)}/${decision}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(fromPhone ? FROM_PHONE : {}) },
    credentials: "include",
    body: "{}",
  });
  const data = (await res.json().catch(() => null)) as { approval?: ApprovalRequestRecord; error?: { code?: string; message?: string } } | null;
  if (!res.ok || !data?.approval) {
    return {
      ok: false,
      status: res.status,
      code: data?.error?.code ?? "APPROVAL_DECISION_FAILED",
      message: data?.error?.message ?? `Failed to ${decision} the request (${res.status})`,
    };
  }
  return { ok: true, approval: data.approval };
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 2.14: connected projects. Studio's server fetches the app's status and reads its traffic; the browser only ever
// talks to Studio, and never sees the status key or the Cloudflare token.
// ---------------------------------------------------------------------------------------------------------------------

export type ConnectedProjectWindow = "24h" | "7d" | "30d";
type RouteHandlerName = "app" | "brick" | "shadow";

export interface ConnectedProjectSummary {
  id: string;
  orgId: string;
  name: string;
  baseUrl: string;
  statusKeyHint: string;
  tokenRef: string;
  dataset: string;
  createdBy: string;
  createdAt: string;
}

export type ConnectedProjectShadowEntry =
  { group: string; exact: boolean; compared: number; differing: number; checkedAt: string; exactSince?: string } | { group: string; error: true };

interface ConnectedProjectStatus {
  version: 1;
  project?: string;
  generatedAt: string;
  bricks: Array<{ id: string; version: string }>;
  switch: { variable: string; groups: Record<string, RouteHandlerName> };
  shadow: ConnectedProjectShadowEntry[];
}

export interface ConnectedProjectGroupTraffic {
  group: string;
  handlers: Record<RouteHandlerName, { total: number; errors: number }>;
}

export interface ConnectedProjectTimelineEntry {
  group: string;
  state: RouteHandlerName | "unknown";
  since: string | null;
  shadow?: ConnectedProjectShadowEntry;
}

export interface ConnectedProjectOverview {
  project: ConnectedProjectSummary;
  window: ConnectedProjectWindow;
  status: ConnectedProjectStatus | { error: string };
  traffic: { window: ConnectedProjectWindow; groups: ConnectedProjectGroupTraffic[] } | { error: string };
  timeline: ConnectedProjectTimelineEntry[];
}

/** An API refusal with its wire code (AD-10): `describeError` maps the code to copy. */
export class StudioApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "StudioApiError";
    this.status = status;
    this.code = code;
  }
}

/** Story 14.54: a move that would start timed jobs nobody said yes to. */
export class TimedJobsRefusal extends StudioApiError {
  readonly timedJobs: TimedJobPayload[];
  constructor(status: number, code: string, message: string, timedJobs: TimedJobPayload[]) {
    super(status, code, message);
    this.timedJobs = timedJobs;
  }
}

async function readJsonOrThrow<T>(res: Response, fallback: string): Promise<T> {
  const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  if (!res.ok) {
    throw new StudioApiError(res.status, data?.error?.code ?? "REQUEST_FAILED", data?.error?.message ?? `${fallback} (${res.status})`);
  }
  return data as T;
}

const orgPath = (orgId: string) => `/api/orgs/${encodeURIComponent(orgId)}`;

/** The organization's saved tokens, and whether this Studio offers to sign in at Cloudflare (story 16.6). */
export async function fetchOrgCloudflareTokens(orgId: string): Promise<{ tokens: CloudflareTokenMetadataSummary[]; signIn: boolean }> {
  const res = await studioFetch(`${orgPath(orgId)}/cloudflare-tokens`, { credentials: "include" });
  const data = await readJsonOrThrow<{ tokens?: CloudflareTokenMetadataSummary[]; signIn?: boolean }>(res, "Failed to load Cloudflare tokens");
  return { tokens: data.tokens ?? [], signIn: data.signIn === true };
}

/**
 * Saves a Cloudflare token in the org's vault with the plain token route: no deploy-permission check and no deploy
 * environment is connected (unlike verify-and-save). For the Connected screen's least-privilege analytics token.
 */
export async function saveAnalyticsToken(
  orgId: string,
  body: { accountId: string; accountName?: string; token: string },
): Promise<CloudflareTokenMetadataSummary> {
  const res = await studioFetch(`${orgPath(orgId)}/cloudflare-tokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ ...body, scopes: ["analytics:read"] }),
  });
  return readJsonOrThrow<CloudflareTokenMetadataSummary>(res, "Failed to save the token");
}

export async function fetchConnectedProjects(orgId: string): Promise<ConnectedProjectSummary[]> {
  const res = await studioFetch(`${orgPath(orgId)}/connected-projects`, { credentials: "include" });
  return (await readJsonOrThrow<{ projects: ConnectedProjectSummary[] }>(res, "Failed to load connected projects")).projects ?? [];
}

export async function createConnectedProject(
  orgId: string,
  body: { name: string; baseUrl: string; statusKey: string; tokenRef: string; dataset: string },
): Promise<ConnectedProjectSummary> {
  const res = await studioFetch(`${orgPath(orgId)}/connected-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  return readJsonOrThrow<ConnectedProjectSummary>(res, "Failed to connect the project");
}

/**
 * Story 3.10: replaces a connected project's status key and/or analytics token reference in place; its saved flip dates
 * stay. Only the fields given change. The answer carries the new key hint, never the key.
 */
export async function updateConnectedProjectSecrets(
  orgId: string,
  id: string,
  body: { statusKey?: string; tokenRef?: string },
): Promise<ConnectedProjectSummary> {
  const res = await studioFetch(`${orgPath(orgId)}/connected-projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  return readJsonOrThrow<ConnectedProjectSummary>(res, "Failed to replace the key or token");
}

export async function deleteConnectedProject(orgId: string, id: string): Promise<void> {
  const res = await studioFetch(`${orgPath(orgId)}/connected-projects/${encodeURIComponent(id)}`, { method: "DELETE", credentials: "include" });
  await readJsonOrThrow<{ ok: true }>(res, "Failed to remove the connected project");
}

export async function fetchConnectedProjectOverview(orgId: string, id: string, window: ConnectedProjectWindow): Promise<ConnectedProjectOverview> {
  const res = await studioFetch(`${orgPath(orgId)}/connected-projects/${encodeURIComponent(id)}/overview?window=${encodeURIComponent(window)}`, {
    credentials: "include",
  });
  return readJsonOrThrow<ConnectedProjectOverview>(res, "Failed to load the overview");
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 6.13: import your own API (the same import service as the MCP import_api tool)
// ---------------------------------------------------------------------------------------------------------------------

export type IntegrationImportSource = { kind: "url"; url: string } | { kind: "upload"; text: string; filename?: string };

export interface IntegrationImportRequest {
  app: string;
  source: IntegrationImportSource;
  baseUrl?: string;
  operations?: string[];
  expectedSpecHash?: string;
  summary?: string;
}

type ImportReportStatus = "mapped" | "normalized" | "curated" | "approximated" | "unsupported";

interface ImportReportEntry {
  op: string | null;
  element: string;
  pointer: string;
  status: ImportReportStatus;
  code: string;
  reason?: string;
  blocking: boolean;
}

/** What the preview route answers (apps/studio-api/src/integration-import.ts ImportPreview). */
export interface IntegrationImportPreview {
  app: string;
  format: string;
  specHash: string;
  source: { kind: "url"; url: string } | { kind: "upload"; filename?: string };
  baseUrl: string;
  allowedHosts: string[];
  authType: string;
  operations: Array<{ operationId: string; method: string; path: string; label: string; selected: boolean; blocking: boolean; losses: number }>;
  selection: string[];
  cap: { max: number; total: number; capped: boolean; reason: string | null };
  report: {
    app: string;
    format: string;
    specHash: string;
    importerVersion: string;
    summary: Record<ImportReportStatus, number>;
    excludedByCuration: number;
    entries: ImportReportEntry[];
  };
  blockingOperations: string[];
  acknowledgements: Array<{ op: string | null; code: string; pointer: string; status: "approximated" | "unsupported" }>;
}

/** A refused import: the stable code (IMPORT_URL_FORBIDDEN, IMPORT_SPEC_TOO_LARGE, INTEGRATION_APP_EXISTS, ...) and message. */
export class IntegrationImportApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "IntegrationImportApiError";
    this.code = code;
    this.status = status;
  }
}

async function postIntegrationImport<T>(project: string, route: "preview" | "proposal", body: IntegrationImportRequest, signal?: AbortSignal): Promise<T> {
  const path = `/api/projects/${encodeURIComponent(project)}/integrations/import/${route}`;
  // An uploaded spec is sent as the raw body (the rest in the query), so Studio caps the spec's own bytes as they stream.
  const src = body.source;
  const res =
    src.kind === "upload"
      ? await studioFetch(
          `${path}?${new URLSearchParams({
            app: body.app,
            ...(src.filename ? { filename: src.filename } : {}),
            ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
            ...(body.operations ? { operations: body.operations.join(",") } : {}),
            ...(body.expectedSpecHash ? { expectedSpecHash: body.expectedSpecHash } : {}),
            ...(body.summary ? { summary: body.summary } : {}),
          }).toString()}`,
          { method: "POST", headers: { "content-type": "application/octet-stream" }, credentials: "include", body: src.text, ...(signal ? { signal } : {}) },
        )
      : await studioFetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        });
  const data = (await res.json().catch(() => null)) as (Record<string, unknown> & { error?: { code?: string; message?: string } }) | null;
  if (!res.ok || !data) {
    throw new IntegrationImportApiError(data?.error?.code ?? "IMPORT_FAILED", data?.error?.message ?? `Import request failed (${res.status})`, res.status);
  }
  return data as T;
}

export function previewIntegrationImport(
  project: string,
  body: IntegrationImportRequest,
  signal?: AbortSignal,
): Promise<{ project: string; preview: IntegrationImportPreview }> {
  return postIntegrationImport(project, "preview", body, signal);
}

export function proposeIntegrationImport(
  project: string,
  body: IntegrationImportRequest,
): Promise<{ project: string; proposalId: string; status: string; revision?: number; proposal?: ProposalRecord; preview: IntegrationImportPreview }> {
  return postIntegrationImport(project, "proposal", body);
}

// ============================================================================
// Story 8.7 — History as one timeline: the reads and the revert the History page's hooks (src/data/) use. Unlike the
// legacy fetchers above, a refusal is thrown with its wire code (AD-10), so the page shows a sentence, Retry and Details.
// ============================================================================

const projectPath = (project: string) => `/api/projects/${encodeURIComponent(project)}`;

/** One page of a project's revisions, newest first, as the server pages them (`beforeRevision` asks for older ones). */
export interface RevisionHistoryPage {
  revisions: RevisionSummary[];
  hasMore: boolean;
  nextBeforeRevision: number | null;
}

export async function fetchRevisionHistory(project: string, params: { limit?: number; beforeRevision?: number } = {}): Promise<RevisionHistoryPage> {
  const search = new URLSearchParams();
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  if (params.beforeRevision !== undefined) search.set("beforeRevision", String(params.beforeRevision));
  const qs = search.toString();
  const res = await studioFetch(`${projectPath(project)}/revisions${qs ? `?${qs}` : ""}`, { credentials: "include" });
  const data = await readJsonOrThrow<Partial<RevisionHistoryPage>>(res, "Failed to load the project's revisions");
  return { revisions: data.revisions ?? [], hasMore: data.hasMore === true, nextBeforeRevision: data.nextBeforeRevision ?? null };
}

/** The project's activity feed, filtered as the server filters it (`type` takes a comma-separated list). */
export async function fetchActivityEvents(
  project: string,
  filters: { type?: string; author?: string; window?: string; limit?: number } = {},
): Promise<ActivityFeedEventPayload[]> {
  const search = new URLSearchParams();
  if (filters.type) search.set("type", filters.type);
  if (filters.author) search.set("author", filters.author);
  if (filters.window) search.set("window", filters.window);
  if (filters.limit !== undefined) search.set("limit", String(filters.limit));
  const qs = search.toString();
  const res = await studioFetch(`${projectPath(project)}/activity${qs ? `?${qs}` : ""}`, { credentials: "include" });
  const data = await readJsonOrThrow<Partial<ProjectActivityFeedResponse>>(res, "Failed to load the project's activity");
  return data.events ?? [];
}

/** The semantic diff between two revisions of the project. */
export async function fetchRevisionDiff(project: string, fromRevision: number, toRevision: number): Promise<SemanticDiffPayload> {
  const res = await studioFetch(`${projectPath(project)}/diff?from=${fromRevision}&to=${toRevision}`, { credentials: "include" });
  return readJsonOrThrow<SemanticDiffPayload>(res, `Failed to load the changes between revisions ${fromRevision} and ${toRevision}`);
}

/** The newest `limit` entries of the project's audit log (the server pages by limit only, at most 500). */
export async function fetchAuditLogPage(project: string, params: { limit: number }): Promise<StudioAuditLogEntry[]> {
  const res = await studioFetch(`${projectPath(project)}/audit-logs?limit=${params.limit}`, { credentials: "include" });
  const data = await readJsonOrThrow<Partial<StudioAuditLogsResponse>>(res, "Failed to load the audit log");
  return data.auditLogs ?? data.entries ?? [];
}

/**
 * Makes a new revision that puts the project back the way it was at `targetRevision` (the existing revert endpoint).
 * `baseRevision` is the latest revision the person saw: when someone changed the project since, the server refuses with
 * CONFLICT. A refusal keeps its wire code; a validation refusal's issue messages are its message.
 */
export function revertProject(project: string, targetRevision: number, baseRevision: number): Promise<CommitOpsResponse> {
  return trackSave(async () => {
    const res = await studioFetch(`${projectPath(project)}/revert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ targetRevision, baseRevision }),
    });
    const data = (await res.json().catch(() => null)) as
      (CommitOpsResponse & { error?: { code?: string; message?: string; issues?: Array<{ message?: string }> } }) | null;
    if (!res.ok || !data) {
      const issues = data?.error?.issues?.map((issue) => issue.message).filter((m): m is string => Boolean(m)) ?? [];
      const message = issues.length > 0 ? issues.join("; ") : (data?.error?.message ?? `Revert to revision ${targetRevision} failed (${res.status})`);
      throw new StudioApiError(res.status, data?.error?.code ?? "REQUEST_FAILED", message);
    }
    return data;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 8.9: starter templates (`GET /api/templates`) and applying one to a project through the import endpoint.
// ---------------------------------------------------------------------------------------------------------------------

/** A starter template as the server lists it: what Studio's template cards show. */
export interface StarterTemplate {
  id: string;
  name: string;
  /** The preset's own description (long and technical). */
  description: string;
  /** What you get, in one line of plain words; older servers may not send it. */
  summary?: string;
  /** The brick ids it turns on, in order. */
  bricks: string[];
  entities: string[];
  workflows: string[];
  /** The template's blueprint, as the server builds it. */
  blueprint?: BlueprintState;
}

/** The starter templates, in the server's order. */
export async function fetchStarterTemplates(): Promise<StarterTemplate[]> {
  const res = await studioFetch("/api/templates", { credentials: "include" });
  const data = await readJsonOrThrow<{ templates?: StarterTemplate[] }>(res, "Failed to load the templates");
  return data.templates ?? [];
}

/** What the import endpoint answers: the one new revision the template made. */
export interface ApplyTemplateResult {
  project: string;
  revision: number;
  parentRevision?: number;
  state: BlueprintState;
  readiness?: ReadinessResult;
}

/**
 * Applies a template's blueprint to the project through the import endpoint, as the old Overview's preset buttons did
 * (mode "replace", with the template id for the onboarding funnel). The server makes exactly one revision. A refusal
 * keeps its wire code; a validation refusal's issue messages are its message.
 */
export function applyTemplate(project: string, blueprint: BlueprintState, templateId: string): Promise<ApplyTemplateResult> {
  return trackSave(async () => {
    const res = await studioFetch(`${projectPath(project)}/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ bundle: { ...blueprint, project }, mode: "replace", templateId }),
    });
    const data = (await res.json().catch(() => null)) as
      (ApplyTemplateResult & { error?: { code?: string; message?: string; issues?: Array<{ message?: string }> } }) | null;
    if (!res.ok || !data) {
      const issues = data?.error?.issues?.map((issue) => issue.message).filter((m): m is string => Boolean(m)) ?? [];
      const message = issues.length > 0 ? issues.join("; ") : (data?.error?.message ?? `Adding the template failed (${res.status})`);
      throw new StudioApiError(res.status, data?.error?.code ?? "REQUEST_FAILED", message);
    }
    return data;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 11.16: the org's members and invites (the 11.15 members API, with invites), and the signed-in person's own
// invites. Adding someone who is not a member is an invite they accept in Studio.

interface OrgMember {
  userId: string;
  name: string | null;
  /** Only owners and admins get emails. */
  email?: string | null;
  role: StudioOrgRole;
  joinedAt: string;
}

interface OrgInvite {
  id: string;
  /** The email the admin typed. */
  email: string;
  role: StudioOrgRole;
  invitedBy: { userId: string; name: string | null };
  createdAt: string;
  expiresAt: string;
}

export interface OrgMembersPayload {
  members: OrgMember[];
  /** Open invites; only owners and admins get them. */
  invites?: OrgInvite[];
}

/** `GET /api/orgs/:orgId/members`: any member. */
export async function fetchOrgMembers(orgId: string): Promise<OrgMembersPayload> {
  const res = await studioFetch(`${orgPath(orgId)}/members`, { credentials: "include" });
  const data = await readJsonOrThrow<OrgMembersPayload>(res, "Failed to load members");
  return { members: data.members ?? [], ...(data.invites ? { invites: data.invites } : {}) };
}

/**
 * `POST /api/orgs/:orgId/members` by email: an existing member's role changes (201); anyone else gets an invite (202),
 * the same answer whether or not the email has an account.
 */
export async function inviteOrgMember(orgId: string, email: string, role: StudioOrgRole): Promise<{ kind: "invited" | "member" }> {
  const res = await studioFetch(`${orgPath(orgId)}/members`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, role }),
  });
  await readJsonOrThrow<unknown>(res, "Failed to add the member");
  return { kind: res.status === 202 ? "invited" : "member" };
}

/** `PATCH /api/orgs/:orgId/members/:userId`. */
export async function changeOrgMemberRole(orgId: string, userId: string, role: StudioOrgRole): Promise<void> {
  const res = await studioFetch(`${orgPath(orgId)}/members/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role }),
  });
  await readJsonOrThrow<unknown>(res, "Failed to change the role");
}

/** `DELETE /api/orgs/:orgId/members/:userId`. */
export async function removeOrgMember(orgId: string, userId: string): Promise<void> {
  const res = await studioFetch(`${orgPath(orgId)}/members/${encodeURIComponent(userId)}`, { method: "DELETE", credentials: "include" });
  await readJsonOrThrow<unknown>(res, "Failed to remove the member");
}

/** `DELETE /api/orgs/:orgId/invites/:inviteId`. */
export async function cancelOrgInvite(orgId: string, inviteId: string): Promise<void> {
  const res = await studioFetch(`${orgPath(orgId)}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE", credentials: "include" });
  await readJsonOrThrow<unknown>(res, "Failed to cancel the invite");
}

/**
 * Story 11.17: `PATCH /api/projects/:project`: the project's display name (a person only, builder or higher). An empty
 * name clears it (the slug is shown). The slug never changes.
 */
export async function renameProject(project: string, displayName: string): Promise<{ project: string; orgId: string; displayName: string | null }> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}`, {
    method: "PATCH",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName }),
  });
  return readJsonOrThrow<{ project: string; orgId: string; displayName: string | null }>(res, "Failed to rename the project");
}

/**
 * Story 11.18: `DELETE /api/projects/:project`: deletes the project and Studio's state for it (owner or admin, a person
 * only). `confirmProject` is the slug as typed; the server compares it exactly. The app on Cloudflare keeps running.
 */
export async function deleteProject(project: string, confirmProject: string): Promise<{ deletedProject: string; orgId: string; pendingPurge: boolean }> {
  const res = await studioFetch(`/api/projects/${encodeURIComponent(project)}`, {
    method: "DELETE",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmProject }),
  });
  return readJsonOrThrow<{ deletedProject: string; orgId: string; pendingPurge: boolean }>(res, "Failed to delete the project");
}

export interface MyInvite {
  id: string;
  orgId: string;
  orgName: string;
  role: StudioOrgRole;
  invitedByName: string | null;
  createdAt: string;
  expiresAt: string;
}

/** `GET /api/me/invites`: the signed-in person's open invites. */
export async function fetchMyInvites(): Promise<MyInvite[]> {
  const res = await studioFetch("/api/me/invites", { credentials: "include" });
  return (await readJsonOrThrow<{ invites: MyInvite[] }>(res, "Failed to load invites")).invites ?? [];
}

/**
 * `POST /api/me/invites/:inviteId/accept` or `/decline`. An accept names the role the person saw (`expectedRole`); if
 * the invite changed meanwhile the server answers 409 INVITE_CHANGED and nothing happens.
 */
export async function answerMyInvite(inviteId: string, answer: "accept" | "decline", expectedRole: StudioOrgRole): Promise<void> {
  const res = await studioFetch(`/api/me/invites/${encodeURIComponent(inviteId)}/${answer}`, {
    method: "POST",
    credentials: "include",
    ...(answer === "accept" ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRole }) } : {}),
  });
  await readJsonOrThrow<unknown>(res, answer === "accept" ? "Failed to accept the invite" : "Failed to decline the invite");
}

// Story 11.13: the org's agents (MCP tokens), from the 11.12 API: the list, a scope change and a revoke.

export type AgentScope = "read" | "edit" | "deploy" | "connect";

export interface AgentTokenSummary {
  id: string;
  orgId: string;
  /** The agent's name, as the client gave it when it was connected. */
  clientName: string;
  projectId: string | null;
  scopes: AgentScope[];
  /** The member the token acts for, and their role now (null once they left the org). */
  userId: string;
  userName: string | null;
  userRole?: "owner" | "admin" | "builder" | "viewer" | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** `GET /api/orgs/:orgId/mcp-tokens?projectId=`: owner or admin only (the server refuses everyone else). */
export async function fetchProjectAgents(orgId: string, projectId: string): Promise<AgentTokenSummary[]> {
  const res = await studioFetch(`${orgPath(orgId)}/mcp-tokens?projectId=${encodeURIComponent(projectId)}`, { credentials: "include" });
  return (await readJsonOrThrow<{ tokens: AgentTokenSummary[] }>(res, "Failed to load agents")).tokens ?? [];
}

/** Story 11.14: a token just issued. `token` is the secret itself: shown once, never stored or logged. */
export interface IssuedAgentToken {
  token: string;
  id: string;
  clientName: string;
  projectId: string;
  scopes: AgentScope[];
}

/**
 * `POST /api/orgs/:orgId/mcp-tokens`: issues a token bound to one project that acts for the signed-in person (owner or
 * admin; the server refuses anyone else). The answer is the only time the token is ever sent.
 */
export async function issueAgentToken(orgId: string, input: { projectId: string; scopes: AgentScope[]; clientName: string }): Promise<IssuedAgentToken> {
  const res = await studioFetch(`${orgPath(orgId)}/mcp-tokens`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await readJsonOrThrow<{ token?: unknown; id?: unknown; clientName?: unknown; projectId?: unknown; scopes?: unknown }>(
    res,
    "Failed to connect the agent",
  );
  if (typeof body.token !== "string" || typeof body.id !== "string") throw new StudioApiError(res.status, "REQUEST_FAILED", "The answer had no token");
  return {
    token: body.token,
    id: body.id,
    clientName: typeof body.clientName === "string" ? body.clientName : input.clientName,
    projectId: typeof body.projectId === "string" ? body.projectId : input.projectId,
    scopes: Array.isArray(body.scopes) ? (body.scopes.filter((s) => typeof s === "string") as AgentScope[]) : input.scopes,
  };
}

/** `PATCH /api/orgs/:orgId/mcp-tokens/:tokenId`: replaces the agent's scopes (one to four). */
export async function updateAgentScopes(orgId: string, tokenId: string, scopes: AgentScope[]): Promise<AgentTokenSummary> {
  const res = await studioFetch(`${orgPath(orgId)}/mcp-tokens/${encodeURIComponent(tokenId)}`, {
    method: "PATCH",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopes }),
  });
  return (await readJsonOrThrow<{ mcpToken: AgentTokenSummary }>(res, "Failed to change the agent's scopes")).mcpToken;
}

/** `DELETE /api/orgs/:orgId/mcp-tokens/:tokenId`: the agent's token stops working at once. */
export async function revokeAgent(orgId: string, tokenId: string): Promise<void> {
  const res = await studioFetch(`${orgPath(orgId)}/mcp-tokens/${encodeURIComponent(tokenId)}`, { method: "DELETE", credentials: "include" });
  await readJsonOrThrow<unknown>(res, "Failed to revoke the agent");
}
