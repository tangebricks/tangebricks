import { useQuery } from "@tanstack/react-query";
import { create } from "zustand";
import { StudioApiError, connectLeftovers, connectionsError, disconnectCloudflareToken, studioFetch } from "../api.ts";
import type { CloudflareAccountChoice, CloudflareConnectLeftovers, CloudflarePermissionStatusRow } from "../api.ts";
import { isSafeRedirect } from "../navigation.ts";
import { useStudioStore } from "../store.ts";

// Story 16.6: connecting Cloudflare by signing in there. The browser leaves Studio for Cloudflare's page and comes back to
// `/?wizard=connect-cloudflare&signIn=<ref>` or `&signInError=<code>` (apps/studio-api/src/routes/cloudflare-sign-in.ts).
//
// What must survive that trip is kept in this tab's sessionStorage: the page the person started from and what they were
// connecting, and after the return the reference of the unfinished sign-in, so a reload shows the choice again. It holds
// no secret: the reference works only for the same person in the same session. `useCloudflareConnect` says which sheet the
// host (shell/cloudflare-connect.tsx) shows, on whatever page the person is.

const JOURNEY_KEY = "studio:cloudflareSignIn"; // the prefix signing out clears
/** Studio's API gives up an unfinished sign-in after an hour. */
const JOURNEY_MS = 60 * 60 * 1000;

/** The connection a new one takes the place of. */
export interface CloudflareReplacing {
  tokenRef: string;
  accountName: string | null;
  /** Its access has ended already. */
  ended?: boolean;
}

export interface CloudflareConnectTarget {
  projectId: string | null;
  orgId: string | null;
  replacing: CloudflareReplacing | null;
}

interface Journey extends CloudflareConnectTarget {
  /** Whose it is: another person who signs in to Studio in this tab does not get it. */
  userId: string | null;
  /** The page the person started from; "" when this tab does not know it. */
  returnTo: string;
  at: number;
  /** The unfinished sign-in, once Cloudflare sent the person back with one. */
  tokenRef?: string;
}

export type CloudflareConnectView =
  | (CloudflareConnectTarget & { kind: "connect"; failure?: { code: string | null; accessLeft: boolean } })
  | (CloudflareConnectTarget & { kind: "choose"; tokenRef: string; /** The page the person started from is known. */ placed: boolean });

export const useCloudflareConnect = create<{
  view: CloudflareConnectView | null;
  /** Who the view is for: the next person who signs in to Studio in this tab never sees it. */
  userId: string | null;
  /** A sign-in was ended, but nobody confirmed that its access at Cloudflare ended too. */
  accessLeft: boolean;
}>(() => ({ view: null, userId: null, accessLeft: false }));

const personNow = (): string | null => useStudioStore.getState().user?.id ?? null;

function show(view: CloudflareConnectView): void {
  useCloudflareConnect.setState({ view, userId: personNow() });
}

/** Ends an unfinished sign-in, in Studio and at Cloudflare; the host says so when Cloudflare's end of it is not certain. */
export function endUnfinishedCloudflareSignIn(orgId: string | null, tokenRef: string): Promise<unknown> {
  return disconnectCloudflareToken(orgId ?? "", tokenRef, { onlyIfPending: true }).then(
    // `kept`: it was connected meanwhile, so nothing was to end.
    (answer) => answer.kept || answer.revokedAtCloudflare === true || useCloudflareConnect.setState({ accessLeft: true }),
    // Not found: it was ended before.
    (error: unknown) => (error instanceof StudioApiError && error.status === 404) || useCloudflareConnect.setState({ accessLeft: true }),
  );
}

function readJourney(): Journey | null {
  try {
    const journey = JSON.parse(globalThis.sessionStorage?.getItem(JOURNEY_KEY) ?? "null") as Journey | null;
    if (!journey || typeof journey.at !== "number" || Date.now() - journey.at > JOURNEY_MS || typeof journey.returnTo !== "string") return null;
    if (journey.userId !== personNow()) return null;
    return journey;
  } catch {
    return null;
  }
}

function writeJourney(journey: Journey | null): void {
  try {
    if (journey) globalThis.sessionStorage?.setItem(JOURNEY_KEY, JSON.stringify(journey));
    else globalThis.sessionStorage?.removeItem(JOURNEY_KEY);
  } catch {
    // Storage refused: the person comes back to the Connections page instead of the page they started from.
  }
}

/** Opens the connect sheet over the page the person is on ("Connect again"). */
export function connectCloudflareHere(target: CloudflareConnectTarget): void {
  show({ kind: "connect", ...target });
}

/** An unfinished sign-in this tab still remembers ends: the page came back from the browser's cache, before it was made. */
async function endRemembered(except: string | null = null): Promise<void> {
  const journey = readJourney();
  if (journey?.tokenRef && journey.tokenRef !== except) await endUnfinishedCloudflareSignIn(journey.orgId, journey.tokenRef);
}

/** Closes the sheet the host shows; nothing of the sign-in is remembered any more. `ended`: the one the host has ended. */
export function closeCloudflareConnect(ended: string | null = null): void {
  void endRemembered(ended);
  // The connect sheet has said it.
  if (useCloudflareConnect.getState().view?.kind === "connect") useCloudflareConnect.setState({ accessLeft: false });
  writeJourney(null);
  useCloudflareConnect.setState({ view: null });
}

/** The account is connected: a reload must not look for an unfinished sign-in any more. */
export function forgetCloudflareSignIn(): void {
  writeJourney(null);
}

/** After a reload: the sign-in whose account is not chosen yet. */
export function resumeCloudflareSignIn(): void {
  const journey = readJourney();
  const shown = useCloudflareConnect.getState();
  if (!journey?.tokenRef || (shown.view && shown.userId === personNow())) return;
  const { tokenRef, projectId, orgId, replacing } = journey;
  show({ kind: "choose", tokenRef, projectId, orgId, replacing, placed: journey.returnTo !== "" });
}

/**
 * Takes what Cloudflare's return put in the address, or null when this address is not such a return. The caller then goes
 * to `returnTo` with a replace, so the parameters leave the address bar. The error's code is only ever looked up
 * (copy/errors.ts, cloudflareReturnCopy): nothing of the address is shown.
 */
export function takeCloudflareReturn(
  search: Record<string, unknown>,
  here: { projectId: string | null; orgId: string | null },
): { returnTo: string | null } | null {
  if (search.wizard !== "connect-cloudflare" || (typeof search.signIn !== "string" && typeof search.signInError !== "string")) return null;
  const journey = readJourney();
  const target: CloudflareConnectTarget = {
    projectId: journey?.projectId ?? here.projectId,
    orgId: journey?.orgId ?? here.orgId,
    replacing: journey?.replacing ?? null,
  };
  const returnTo = journey && isSafeRedirect(journey.returnTo) ? journey.returnTo : null;
  const tokenRef = typeof search.signIn === "string" && /^[\w-]{1,128}$/.test(search.signIn) ? search.signIn : null;
  if (tokenRef && search.signInError === undefined) {
    writeJourney({ ...target, userId: personNow(), returnTo: returnTo ?? "", at: Date.now(), tokenRef });
    show({ kind: "choose", ...target, tokenRef, placed: returnTo !== null });
  } else {
    // The page to come back to stays known until the sheet closes: this effect may run twice (React's StrictMode).
    // An earlier sign-in this tab had not finished (the person went back to Cloudflare's page) ends here.
    if (journey?.tokenRef) {
      void endUnfinishedCloudflareSignIn(journey.orgId, journey.tokenRef);
      writeJourney({ ...target, userId: journey.userId, returnTo: journey.returnTo, at: journey.at });
    }
    const code = typeof search.signInError === "string" ? search.signInError : null;
    show({ kind: "connect", ...target, failure: { code, accessLeft: search.accessLeft === "1" } });
  }
  return { returnTo };
}

function coded(error: unknown): StudioApiError {
  return error instanceof StudioApiError ? error : new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "No answer");
}

/** Begins a sign-in and remembers where the person was; resolves to the address of Cloudflare's page. */
export async function startCloudflareSignIn(target: CloudflareConnectTarget, returnTo: string): Promise<string> {
  try {
    const res = await studioFetch(`/api/orgs/${encodeURIComponent(target.orgId ?? "")}/cloudflare-sign-in/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        ...(target.projectId ? { projectId: target.projectId } : {}),
        ...(target.replacing ? { replaceTokenRef: target.replacing.tokenRef } : {}),
      }),
    });
    if (!res.ok) throw await connectionsError(res, "The sign-in didn't start");
    const { authorizeUrl } = (await res.json()) as { authorizeUrl: string };
    if (new URL(authorizeUrl).protocol !== "https:") throw new Error("Not an https address");
    // The browser leaves next, which could cut the request off; it waits no longer than this.
    await Promise.race([endRemembered(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    writeJourney({ ...target, userId: personNow(), returnTo, at: Date.now() });
    return authorizeUrl;
  } catch (error) {
    throw coded(error);
  }
}

export interface UnfinishedCloudflareSignIn {
  tokenRef: string;
  orgId: string;
  accounts: CloudflareAccountChoice[];
  projectId: string | null;
  replaceTokenRef: string | null;
}

/** The accounts the person let Studio into. Asked once: it changes only when the sign-in ends. */
export function useUnfinishedCloudflareSignIn(tokenRef: string) {
  return useQuery({
    queryKey: ["cloudflare-sign-in", tokenRef],
    queryFn: async (): Promise<UnfinishedCloudflareSignIn> => {
      try {
        const res = await studioFetch(`/api/cloudflare/sign-in/${encodeURIComponent(tokenRef)}`, { credentials: "include" });
        if (!res.ok) throw await connectionsError(res, "The sign-in didn't load");
        return (await res.json()) as UnfinishedCloudflareSignIn;
      } catch (error) {
        throw coded(error);
      }
    },
    retry: false,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export type ChooseAccountAnswer =
  | { ok: true; accountName: string; leftovers: CloudflareConnectLeftovers }
  | { ok: false; error: StudioApiError; permissions: CloudflarePermissionStatusRow[] | null };

/** Has Studio check the account and connect it. */
export async function chooseCloudflareAccount(tokenRef: string, accountId: string): Promise<ChooseAccountAnswer> {
  try {
    const res = await studioFetch(`/api/cloudflare/sign-in/${encodeURIComponent(tokenRef)}/account`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ accountId }),
    });
    if (res.ok) {
      const data = (await res.json()) as { accountName: string } & Parameters<typeof connectLeftovers>[0];
      return { ok: true, accountName: data.accountName, leftovers: connectLeftovers(data) };
    }
    const body = (await res
      .clone()
      .json()
      .catch(() => null)) as { error?: { permissions?: CloudflarePermissionStatusRow[] } } | null;
    return { ok: false, error: await connectionsError(res, "The account wasn't connected"), permissions: body?.error?.permissions ?? null };
  } catch (error) {
    return { ok: false, error: coded(error), permissions: null };
  }
}
