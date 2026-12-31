import type { CloudflareTokenMetadataSummary, ConnectedProjectShadowEntry, ConnectedProjectTimelineEntry } from "../../api.ts";
import { CLOUDFLARE_SIGN_IN_COPY } from "../../copy/cloudflare-sign-in.ts";
import { CONNECTED_COPY } from "../../copy/connected.ts";
import { absoluteTime } from "../../copy/time.ts";
import type { Status } from "../../ui/tag.tsx";

// Story 11.19: the Connected apps page's words and numbers, as pure functions (behaviour carried over from story 2.14's
// ConnectedProjectsView unchanged): hours in UTC, shares and error rates as percentages, a group's state and since, and
// the tokens the add and replace sheets offer.

/** `09:00 UTC on 20 Nov 2026`: the hour a group's state began (the server rounds to the hour). */
function formatHour(iso: string): string {
  return absoluteTime(iso) ?? "an unknown time";
}

/** A share as a percentage: whole numbers from 10%, one decimal below; an em dash with nothing to divide by. */
export function percent(part: number, whole: number): string {
  if (whole <= 0) return "—";
  const p = (part / whole) * 100;
  return `${p >= 10 || p === 0 ? Math.round(p) : p.toFixed(1)}%`;
}

/** The shadow comparison of a group, in words, or null when there is none. */
export function shadowText(shadow: ConnectedProjectShadowEntry | undefined): string | null {
  if (!shadow) return null;
  if ("error" in shadow) return "comparison failed to run";
  if (shadow.exact) return `exact over ${shadow.compared} compared${shadow.exactSince ? ` since ${formatHour(shadow.exactSince)}` : ""}`;
  return `${shadow.differing} of ${shadow.compared} differ`;
}

/** Where a group answers from, and since when. */
export function stateText(entry: ConnectedProjectTimelineEntry): string {
  switch (entry.state) {
    case "brick":
      return entry.since ? `On bricks since ${formatHour(entry.since)}` : "On bricks (first brick traffic not seen yet)";
    case "shadow":
      return entry.since ? `Shadow since ${formatHour(entry.since)}` : "Shadow";
    case "app":
      return "Answered by the app";
    default:
      return "Unknown: the status endpoint could not be read";
  }
}

/** The state's tag: a word, and a status colour that is never the only signal. */
export function stateTag(state: ConnectedProjectTimelineEntry["state"]): { status: Status; word: string } {
  switch (state) {
    case "brick":
      return { status: "ok", word: CONNECTED_COPY.states.brick };
    case "shadow":
      return { status: "info", word: CONNECTED_COPY.states.shadow };
    case "app":
      return { status: "neutral", word: CONNECTED_COPY.states.app };
    default:
      return { status: "warn", word: CONNECTED_COPY.states.unknown };
  }
}

/** A token saved with only Analytics scopes (the least-privilege token this page saves); it is never a deploy target. */
function isAnalyticsOnlyToken(token: { scopes: string[] }): boolean {
  return token.scopes.includes("analytics:read") && token.scopes.every((scope) => scope.startsWith("analytics:"));
}

/** The account, and how it is connected: the token's last characters if this person may see them, or signed in (which has none). */
function tokenName(token: CloudflareTokenMetadataSummary): string {
  if (!token.signedIn && !token.tokenLast4) return token.accountName;
  return `${token.accountName} (${token.signedIn ? CLOUDFLARE_SIGN_IN_COPY.signedInShort : `…${token.tokenLast4}`})`;
}

/** The vault's active tokens, as the add sheet lists them (the server's order). */
function activeTokens(tokens: CloudflareTokenMetadataSummary[] | undefined): CloudflareTokenMetadataSummary[] {
  return (tokens ?? []).filter((t) => t.status === "active");
}

/** The replace sheet's choices: active tokens, analytics-only first and labelled, the current one marked. */
export function replaceTokenOptions(tokens: CloudflareTokenMetadataSummary[] | undefined, currentRef: string): Array<{ value: string; label: string }> {
  const sorted = [...activeTokens(tokens)].sort((a, b) => Number(isAnalyticsOnlyToken(b)) - Number(isAnalyticsOnlyToken(a)));
  return [
    { value: "", label: CONNECTED_COPY.keepToken },
    ...sorted.map((t) => ({
      value: t.tokenRef,
      label: `${tokenName(t)}${isAnalyticsOnlyToken(t) ? CONNECTED_COPY.analyticsOnly : ""}${t.tokenRef === currentRef ? CONNECTED_COPY.current : ""}`,
    })),
  ];
}

/** The add sheet's token choices. */
export function addTokenOptions(tokens: CloudflareTokenMetadataSummary[] | undefined): Array<{ value: string; label: string }> {
  return activeTokens(tokens).map((t) => ({ value: t.tokenRef, label: tokenName(t) }));
}

const DATASET = /^[a-z][a-z0-9_]{0,63}$/;
const ACCOUNT_ID = /^[a-fA-F0-9]{32}$/;

/** The add sheet's checks, as the old form's native constraints had them; null when the field is fine. */
export function addAppErrors(draft: { name: string; baseUrl: string; statusKey: string; dataset: string; tokenRef: string }) {
  let baseUrl: string | null = null;
  if (!draft.baseUrl.trim()) baseUrl = CONNECTED_COPY.required(CONNECTED_COPY.baseUrl);
  else {
    try {
      const url = new URL(draft.baseUrl.trim());
      if (url.protocol !== "https:" && url.protocol !== "http:") baseUrl = CONNECTED_COPY.baseUrlInvalid;
    } catch {
      baseUrl = CONNECTED_COPY.baseUrlInvalid;
    }
  }
  return {
    name: draft.name.trim() ? null : CONNECTED_COPY.required(CONNECTED_COPY.name),
    baseUrl,
    statusKey: draft.statusKey ? null : CONNECTED_COPY.required(CONNECTED_COPY.statusKey),
    dataset: !draft.dataset.trim()
      ? CONNECTED_COPY.required(CONNECTED_COPY.dataset)
      : DATASET.test(draft.dataset.trim())
        ? null
        : CONNECTED_COPY.datasetInvalid,
    tokenRef: draft.tokenRef ? null : CONNECTED_COPY.tokenMissing,
  };
}

/** The analytics token sheet's checks. */
export function analyticsTokenErrors(draft: { accountId: string; token: string }) {
  return {
    accountId: ACCOUNT_ID.test(draft.accountId.trim()) ? null : CONNECTED_COPY.accountIdInvalid,
    token: draft.token.trim().length >= 8 ? null : CONNECTED_COPY.tokenValueInvalid,
  };
}
