// Story 16.9: what a log entry's details say to somebody who does not manage the organization. The members page shows invited
// addresses to owners and admins only, and the activity log follows it.
import { unnamedAccount } from "./security/token-vault.ts";
import { canManageOrg, type StudioCaller, type StudioOrgRole } from "./auth.ts";
import type { CloudflareTokenVerificationReport } from "../../../packages/deploy/src/target.ts";

/** Fields that hold an address, a hint of a key, or the name of a Cloudflare account, which is often its owner's address. */
const FOR_MANAGERS = /e-?mail(?!_?verified)|account_?name|hint|last_?4|network|ip_?(address|hash)|^ip$/i;
/** An address anywhere in a text. With a dot and letters at its end, so `hono@4.1.2` is none. */
const ADDRESS = /[^\s@"<>(),;:\\/[\]{}]+@[^\s@"<>(),;:\\/[\]{}]*\.(?:xn--[a-z0-9-]+|\p{L}{2,})(?:'s)?/giu;

/** An agent never sees them: the members page takes no agent token either. */
export const seesPrivateDetails = (caller: StudioCaller, role: StudioOrgRole | null): boolean => caller.kind === "session" && canManageOrg(role);

interface WithAccount {
  accountId?: unknown;
  accountName?: unknown;
  tokenLast4?: unknown;
  target?: { accountId?: unknown };
}

/**
 * A saved Cloudflare token, an environment or a summary that names an account, as this caller sees it (story 14.15). Without
 * the details the account has the name Studio gives one without a name, by its id, so two accounts can still be told apart, and
 * a token's last characters are left empty. The id itself is no private detail: a deploy and its approval show where it goes.
 */
export function accountAsSeen<T extends object | null>(row: T, privateDetails: boolean): T {
  if (privateDetails || !row) return row;
  const { accountId, accountName, tokenLast4, target }: WithAccount = row;
  const id = accountId ?? target?.accountId;
  return {
    ...row,
    ...(typeof accountName === "string" ? { accountName: typeof id === "string" ? unnamedAccount(id) : "" } : {}),
    ...(typeof tokenLast4 === "string" ? { tokenLast4: "" } : {}),
  };
}

/** A check's report for somebody who may not see the account's name: its sentence says it too, and it can list other accounts. */
export function withoutAccountNames({ accounts: _accounts, ...report }: CloudflareTokenVerificationReport): CloudflareTokenVerificationReport {
  const seen = accountAsSeen(report, false);
  return {
    ...seen,
    summaryMessage: report.accountName ? report.summaryMessage.replaceAll(report.accountName, () => seen.accountName!) : report.summaryMessage,
  };
}

/** `value` without those fields, and without addresses in the rest. */
export function withoutPrivateDetails<T>(value: T): T {
  const clean = (part: unknown): unknown => {
    if (typeof part === "string") return part.includes("@") ? part.replace(ADDRESS, "(email address)") : part;
    if (Array.isArray(part)) return part.map(clean);
    if (part === null || typeof part !== "object") return part;
    return Object.fromEntries(
      Object.entries(part)
        .filter(([key]) => !FOR_MANAGERS.test(key))
        .map(([key, entry]) => [clean(key), clean(entry)]),
    );
  };
  return clean(value) as T;
}
