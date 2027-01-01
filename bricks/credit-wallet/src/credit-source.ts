import type { D1Like } from "./d1.ts";

/**
 * Credits a workspace has a right to that are not in its wallet yet, such as its plan's credits for this month. The function adds
 * them to the wallet, each at most once (an idempotency key of its own), and does nothing when none are due.
 */
export type CreditSource = (db: D1Like, workspaceId: string) => Promise<void>;

// One per Worker: an app's bricks are wired once, when the Worker starts, and a workflow step has no options to take it from.
let source: CreditSource | undefined;

/** Sets the app's credit source. The last one wins. */
export function useCreditSource(next: CreditSource | undefined): void {
  source = next;
}

/** Asks the source for what is due. False when the app has none. A source that fails is logged, and the wallet stays as it is. */
export async function askCreditSource(db: D1Like, workspaceId: string): Promise<boolean> {
  if (!source) return false;
  try {
    await source(db, workspaceId);
  } catch (error) {
    console.error(JSON.stringify({ brick: "credit-wallet", event: "credit_source_error", message: error instanceof Error ? error.message : String(error) }));
  }
  return true;
}
