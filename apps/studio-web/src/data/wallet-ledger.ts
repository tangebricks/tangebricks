import { useQuery } from "@tanstack/react-query";
import { fetchWorkspaceLedger } from "../api.ts";
import type { WorkspaceLedgerResponse } from "../api.ts";

// Story 10.11 (AD-7; EXPERIENCE.md Data; R11): the wallet ledger as server state, for the Data page's "System ledgers".
// The key starts `['p', projectId, 'wallet-ledger', env, ...]`, so an answer for another project, environment or
// workspace lands in its own entry and is never shown here; a superseded request is aborted. The ledger is read-only:
// the data browser refuses every write to it in every environment (LEDGER_IMMUTABLE_READ_ONLY), and Studio sends none.

/** The newest entries the page loads: the server's page cap. The ui Table pages 25 at a time within them. */
export const LEDGER_WINDOW = 100;

/** A workspace's balance, 30-day net change, usage totals and newest journal entries. */
export function useWalletLedger(projectId: string, env: "preview" | "production", orgId: string | undefined, workspaceId: string) {
  return useQuery({
    queryKey: ["p", projectId, "wallet-ledger", env, workspaceId, orgId ?? ""],
    queryFn: ({ signal }): Promise<WorkspaceLedgerResponse> => fetchWorkspaceLedger(projectId, env, { workspaceId, limit: LEDGER_WINDOW, orgId }, signal),
    enabled: Boolean(projectId) && Boolean(workspaceId),
  });
}

/**
 * Story 2.5: a credit amount as exact decimal text (up to three decimals). Whole thousandths are formatted with integer
 * arithmetic when the server sent them; an older server's plain number is shown as it came.
 */
export function formatCredits(credits: number, milli?: number): string {
  if (typeof milli !== "number" || !Number.isSafeInteger(milli)) return String(credits);
  const abs = Math.abs(milli);
  const fraction = String(abs % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return `${milli < 0 ? "-" : ""}${Math.floor(abs / 1000)}${fraction ? `.${fraction}` : ""}`;
}

/** A change with its sign: "+12.5", "-0.2", "0". */
export function formatCreditChange(credits: number, milli?: number): string {
  const text = formatCredits(credits, milli);
  const positive = typeof milli === "number" && Number.isSafeInteger(milli) ? milli > 0 : credits > 0;
  return positive ? `+${text}` : text;
}
