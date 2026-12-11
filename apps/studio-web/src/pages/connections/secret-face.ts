import { isValidSecretRefHandle } from "@tangebricks/blueprint";
import type { CloudflareTokenMetadataSummary } from "../../api.ts";
import { KIND_WORDS, STATUS_WORDS } from "../../copy/connections.ts";
import type { StudioIntegrationsCatalog } from "./bind-options.ts";
import type { StudioSecretKind, StudioSecretStatus } from "../../types.ts";
import type { Status } from "../../ui/tag.tsx";
import { statusFace } from "../_shared/status-map.ts";

// Story 11.10 (DESIGN.md: a status colour always sits beside a word): how the Connections page shows a secret's, a
// connection's and the Cloudflare token's status, how old a check is, and the handle a new secret's name suggests.

export interface Face {
  status: Status;
  word: string;
}

/** A secret's or a connection's status: valid and connected are "Connected"; a handle with no saved value is "No value yet". */
export function secretFace(status: StudioSecretStatus | string): Face {
  switch (status) {
    case "valid":
    case "connected":
      return { status: "ok", word: STATUS_WORDS.connected };
    case "expired":
      return { status: "warn", word: STATUS_WORDS.expired };
    case "revoked":
      return { status: "danger", word: STATUS_WORDS.revoked };
    case "missing":
      return { status: "warn", word: STATUS_WORDS.missing };
    default:
      return { status: "danger", word: STATUS_WORDS.error };
  }
}

/**
 * A typed secret's status. Studio can only open the sealed value (nothing signs in with it), so a held value is "Saved",
 * never "Connected"; the other statuses read as they do for a connection.
 */
export function typedSecretFace(status: StudioSecretStatus | string): Face {
  if (status === "valid" || status === "connected") return { status: "ok", word: STATUS_WORDS.saved };
  return secretFace(status);
}

/** The Cloudflare token's status, or "Not connected" without one. */
export function cloudflareFace(token: Pick<CloudflareTokenMetadataSummary, "status"> | null | undefined): Face {
  if (!token) return { status: "neutral", word: STATUS_WORDS.notConnected };
  // Story 13.4: from the shared status table, so a status Studio doesn't know reads "Unknown", not "Revoked".
  const face = statusFace("token", token.status);
  return { status: face.status, word: face.word };
}

export function kindWord(kind: StudioSecretKind | string): string {
  return KIND_WORDS[kind as StudioSecretKind] ?? KIND_WORDS.api_key;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5 min ago", "3 h ago", "2 d ago"; nothing for a time that doesn't parse. */
export function relativeAge(iso: string | null | undefined, now: number): string {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  return `${Math.floor(elapsed / DAY)} d ago`;
}

/** The handle a name suggests: `sec_` and the name in lowercase words joined by underscores. */
export function suggestedHandle(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return slug ? `sec_${slug}` : "sec_";
}

/** A handle Studio can save: it starts with `sec_` and passes the blueprint's handle rule. */
export function isValidHandle(handle: string): boolean {
  const trimmed = handle.trim();
  return trimmed.startsWith("sec_") && trimmed.length > "sec_".length && isValidSecretRefHandle(trimmed).ok;
}

/** An app's name as the catalog shows it ("Slack"), or its id. */
export function appName(integrations: StudioIntegrationsCatalog, app: string): string {
  const ui = integrations[app]?.manifest.ui;
  return ui?.displayName ?? ui?.title ?? app;
}

/** Who asked: an agent's name without its `agent:` prefix. */
export function requesterName(requestedBy: string): string {
  return requestedBy.replace(/^agent:/, "") || requestedBy;
}
