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
 * Removes one row just written unless `condition` (SQL and its values) holds; true when it is gone. What ends such a row for
 * others writes first and removes afterwards, so a row written meanwhile goes with that or is found here. After an error
 * nobody gets the row, so it goes too.
 */
export async function dropUnless(db: D1Like, table: "session" | "account", id: string, condition: { sql: string; values: unknown[] }): Promise<boolean> {
  const drop = db.prepare(`DELETE FROM "${table}" WHERE "id" = ? AND NOT EXISTS (${condition.sql})`).bind(id, ...condition.values);
  let runs = 0;
  const dropped = await withD1Retry(() => (runs++, drop.run())).catch(async (error: unknown) => {
    await db.prepare(`DELETE FROM "${table}" WHERE "id" = ?`).bind(id).run();
    throw error;
  });
  if (Number(dropped.meta?.changes ?? 0) > 0) return true;
  // A run whose answer was lost may have removed it already.
  return runs > 1 && !(await db.prepare(`SELECT 1 AS "kept" FROM "${table}" WHERE "id" = ?`).bind(id).first());
}

/** What a sign-in rests on. A session it makes stays only while each of these is still the user's. */
export interface SignInGrounds {
  /** The email the sign-in began with. */
  email?: string | undefined;
  /** The stored hash its password was checked against, or stored as. */
  password?: string | undefined;
  /** The provider it came through, and the id of its account there. */
  provider?: string | undefined;
  accountId?: string | undefined;
  /** The credential id of its passkey. */
  passkey?: string | undefined;
}

/** The SQL of `grounds` for the user `u`, for use after a WHERE. */
export function groundsSql(grounds: SignInGrounds): { sql: string; values: unknown[] } {
  const parts: Array<[string, ...unknown[]]> = [
    ['u."email" = ?', grounds.email],
    [`EXISTS (SELECT 1 FROM "account" WHERE "userId" = u."id" AND "providerId" = 'credential' AND "password" = ?)`, grounds.password],
    [
      'EXISTS (SELECT 1 FROM "account" WHERE "userId" = u."id" AND "providerId" = ? AND "accountId" = COALESCE(?, "accountId"))',
      grounds.provider,
      grounds.accountId ?? null,
    ],
    ['EXISTS (SELECT 1 FROM "passkey" WHERE "userId" = u."id" AND "credentialID" = ?)', grounds.passkey],
  ];
  const asked = parts.filter(([, value]) => value !== undefined);
  return { sql: ['u."id" = ?', ...asked.map(([sql]) => sql)].join(" AND "), values: asked.flatMap(([, ...values]) => values) };
}

/** Run after a sign-in made a session: removes it when what the sign-in rests on is no longer the user's. True when it is gone. */
export function dropSessionWithout(db: D1Like, session: { id: string; userId: string }, grounds: SignInGrounds): Promise<boolean> {
  const { sql, values } = groundsSql(grounds);
  return dropUnless(db, "session", session.id, { sql: `SELECT 1 FROM "user" u WHERE ${sql}`, values: [session.userId, ...values] });
}
