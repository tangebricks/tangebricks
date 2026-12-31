import { createWallet, walletCharger } from "@tangebricks/credit-wallet/service";
import type { D1Like } from "@tangebricks/sdk";

// Amounts are whole thousandths of a credit: 1000 is one credit.

/** Call it when your app makes a workspace: the wallet starts with 10 credits. A second call changes nothing. */
export async function openWallet(db: D1Like, workspaceId: string): Promise<void> {
  await createWallet(db, undefined).openWallet(workspaceId, 10_000);
}

/**
 * Called by your queue consumer when a render is finished. The message names only the job. Whose credits to take comes
 * from your own row, written when a member you had checked started the job.
 */
export async function chargeRender(db: D1Like, jobId: string): Promise<"charged" | "no_job" | "no_credits"> {
  const job = await db.prepare("SELECT workspace_id, user_id FROM render_jobs WHERE id = ?").bind(jobId).first<{ workspace_id: string; user_id: string }>();
  if (!job) return "no_job";
  // The key makes a retried message take the credits once.
  const result = await walletCharger.debit(db, job.workspace_id, 1_500, `render:${jobId}`, "Render", job.user_id);
  if (result.ok) return "charged";
  if (result.code === "INSUFFICIENT_CREDITS") return "no_credits";
  throw new Error(`render ${jobId} was not charged: ${result.code}`);
}
