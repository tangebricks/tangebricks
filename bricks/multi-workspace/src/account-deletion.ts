import type { AccountDeletionGuard } from "@tangebricks/sdk";

/**
 * Story 14.7: what deleting a user's account means for their workspaces (capability `account-deletion-guard`, taken by
 * core-auth). The same rule as leaving a workspace: nobody removes the last owner, so such a user first deletes the
 * workspace or has another owner. Every other membership goes with the account.
 */
export const accountDeletionGuard: AccountDeletionGuard = {
  async refusal(db, userId) {
    // tenant-lint: allow counts the workspaces the departing user alone owns, across all of theirs; bound to their user_id
    const owned = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM mw_members m WHERE m.user_id = ? AND m.role = 'owner' " +
          "AND NOT EXISTS (SELECT 1 FROM mw_members o WHERE o.workspace_id = m.workspace_id AND o.role = 'owner' AND o.user_id <> m.user_id)",
      )
      .bind(userId)
      .first<{ n: number }>();
    const count = Number(owned?.n ?? 0);
    if (count === 0) return null;
    return {
      code: "LAST_OWNER",
      message: `You are the last owner of ${count} workspace${count === 1 ? "" : "s"}: delete ${count === 1 ? "it" : "them"} or add another owner first (a suspended workspace: contact support)`,
    };
  },
  statements(db, userId) {
    return [
      // The rule again, inside the batch: for a last owner this inserts a NULL role, which the column refuses, so the
      // whole batch is undone. Two co-owners deleting their accounts at once cannot leave a workspace without one.
      // tenant-lint: allow the same rule across all of the departing user's workspaces; bound to their user_id
      db
        .prepare(
          "INSERT INTO mw_members (workspace_id, user_id, role) SELECT m.workspace_id, m.user_id, NULL FROM mw_members m WHERE m.user_id = ? AND m.role = 'owner' " +
            "AND NOT EXISTS (SELECT 1 FROM mw_members o WHERE o.workspace_id = m.workspace_id AND o.role = 'owner' AND o.user_id <> m.user_id)",
        )
        .bind(userId),
      // tenant-lint: allow the account is being deleted, so the user leaves every workspace; bound to their user_id
      db.prepare("DELETE FROM mw_members WHERE user_id = ?").bind(userId),
    ];
  },
};
