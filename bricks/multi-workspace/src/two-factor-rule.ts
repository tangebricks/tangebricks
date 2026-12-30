import { readWithTwoFactorRule, secondFactorOf, systemScope, twoFactorRuleCovers } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";

// Story 14.8: a workspace may require two-factor sign-in of its owners and admins, or of everyone. The rule is a column of
// `mw_workspaces`; whether the caller has a second factor comes from the identity brick (sdk `secondFactorOf`).

export const TWO_FACTOR_RULES = ["off", "admins", "everyone"] as const;

export interface MembershipWithRule {
  role: "owner" | "admin" | "member";
  suspended: number;
  two_factor_rule?: string;
}

/** The caller's membership with the workspace's rule, in one query; null for a non-member. */
export async function membershipWithRule(db: D1Like, reason: string, workspaceId: string, userId: string): Promise<MembershipWithRule | null> {
  return readWithTwoFactorRule((hasRule) =>
    systemScope(db, reason)
      .raw(
        `SELECT m.role AS role, w.suspended AS suspended${hasRule ? ", w.two_factor_rule AS two_factor_rule" : ""} FROM mw_members m JOIN mw_workspaces w ON m.workspace_id = w.id WHERE m.workspace_id = ? AND m.user_id = ?`,
        [workspaceId, userId],
      )
      .first<MembershipWithRule>(),
  );
}

/** The 403 for a member the rule covers who has no second factor (or whose identity step cannot say), or null. */
export async function twoFactorRefusal(c: unknown, userId: string, member: MembershipWithRule): Promise<Response | null> {
  if (!twoFactorRuleCovers(member.two_factor_rule, member.role)) return null;
  if (await secondFactorOf(c, userId)?.enabled()) return null;
  return new Response(
    JSON.stringify({ error: "This workspace requires two-factor sign-in: turn it on for your account first", code: "TWO_FACTOR_SETUP_REQUIRED" }),
    { status: 403, headers: { "content-type": "application/json; charset=UTF-8" } },
  );
}
