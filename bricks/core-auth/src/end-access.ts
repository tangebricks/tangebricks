import type { D1Like } from "@tangebricks/sdk";

/**
 * Statements that end a user's sessions (all but `exceptSessionId`), every password-reset link still in the mail and every
 * sign-in that waits for its second factor. With `onlyIf` (an SQL condition and its values), only when that holds.
 */
export function endAccessStatements(db: D1Like, userId: string, exceptSessionId: string, onlyIf = { sql: "1", values: [] as unknown[] }) {
  return [
    db.prepare(`DELETE FROM "session" WHERE "userId" = ? AND "id" <> ? AND ${onlyIf.sql}`).bind(userId, exceptSessionId, ...onlyIf.values),
    db
      .prepare(`DELETE FROM "verification" WHERE "value" = ? AND ("identifier" LIKE 'reset-password:%' OR "identifier" LIKE 'two-factor:%') AND ${onlyIf.sql}`)
      .bind(userId, ...onlyIf.values),
  ];
}
