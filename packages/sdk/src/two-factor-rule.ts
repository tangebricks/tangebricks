import type { D1Like } from "./d1.ts";

// A workspace's two-factor rule (stories 14.8 and 14.32), for the bricks that keep to it: multi-workspace asks about the
// person who is signed in (`secondFactorOf`), public-api-keys about the person behind a key, who has no session then.

/** Which members must have two-factor sign-in on to use the workspace. */
export type TwoFactorRule = "off" | "admins" | "everyone";

/** Whether the rule asks two-factor sign-in of a member with this role. No rule stored counts as off. */
export function twoFactorRuleCovers(rule: string | null | undefined, role: string): boolean {
  return Boolean(rule) && rule !== "off" && !(rule === "admins" && role === "member");
}

/**
 * True when the workspace registry has no such column: a database from before multi-workspace's migration 0003, or an app
 * that exposes its own workspace tables as views (docs/adopting-existing-tables.md). No rule can have been saved there.
 */
export function noTwoFactorRuleColumn(error: unknown): boolean {
  return /no such column: \S*two_factor_rule/i.test(error instanceof Error ? error.message : String(error));
}

/** Runs a query that reads `mw_workspaces.two_factor_rule`, and again without that column when there is none. */
export async function readWithTwoFactorRule<T>(read: (hasRule: boolean) => Promise<T>): Promise<T> {
  try {
    return await read(true);
  } catch (error) {
    if (noTwoFactorRuleColumn(error)) return read(false);
    throw error;
  }
}

/**
 * The ones of these users who have two-factor sign-in on, from core-auth's table (its own `twoFactorOn`, without a request).
 * None in an app without that table; any other database error is thrown, never read as an answer.
 */
export async function usersWithTwoFactor(db: D1Like, userIds: readonly string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  try {
    const { results } = await db
      .prepare("SELECT userId AS id FROM two_factor WHERE enabledAt IS NOT NULL AND userId IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify([...new Set(userIds)]))
      .all<{ id: string }>();
    return new Set(results.map((row) => row.id));
  } catch (error) {
    if (/no such table: \W*two_factor\b/i.test(error instanceof Error ? error.message : String(error))) return new Set();
    throw error;
  }
}

/** Something that stops working when a workspace's two-factor rule changes, such as an API key. */
export interface StoppedByRule {
  id: string;
  name: string;
  /** The user who has to turn on two-factor sign-in for it to work again. */
  createdBy: string;
}

/**
 * The `two-factor-rule-impact` capability (story 14.32): what would stop working if a workspace's rule became `rule`, so
 * that whoever changes it is told first.
 */
export interface TwoFactorRuleImpact {
  stoppedBy(db: D1Like, workspaceId: string, rule: TwoFactorRule): Promise<StoppedByRule[]>;
}
