import { withD1Retry } from "@tangebricks/sdk";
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

/**
 * Run after a sign-in made a session: removes it when `email`, the one the sign-in began with, is no longer the user's. An
 * email change writes the email and then ends the user's sessions in a batch, so a session made meanwhile goes with that
 * batch or is found here. True when it was removed. After an error nobody gets the session, so it goes too.
 */
export async function dropSessionOfOtherEmail(db: D1Like, session: { id: string; userId: string }, email: string): Promise<boolean> {
  const drop = db
    .prepare('DELETE FROM "session" WHERE "id" = ? AND NOT EXISTS (SELECT 1 FROM "user" WHERE "id" = ? AND "email" = ?)')
    .bind(session.id, session.userId, email);
  let runs = 0;
  const dropped = await withD1Retry(() => (runs++, drop.run())).catch(async (error: unknown) => {
    await db.prepare('DELETE FROM "session" WHERE "id" = ?').bind(session.id).run();
    throw error;
  });
  if (Number(dropped.meta?.changes ?? 0) > 0) return true;
  // A run whose answer was lost may have removed it already.
  return runs > 1 && !(await db.prepare('SELECT 1 AS "kept" FROM "session" WHERE "id" = ?').bind(session.id).first());
}
