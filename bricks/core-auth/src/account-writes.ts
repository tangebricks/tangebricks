import { APIError } from "better-auth/api";
import { withD1Retry } from "@tangebricks/sdk";
import type { ConnectedAppsEnder, D1Like, hashedSessionDatabase } from "@tangebricks/sdk";
import { revokeWithApps } from "./connected-apps.ts";
import type { Revoking } from "./connected-apps.ts";
import { endAccessStatements } from "./end-access.ts";
import { dropLinkOfOtherEmail } from "./provider-links.ts";

// Story 14.39: Better Auth reads the user, works for a while (a password hash takes time) and then writes. These writes check,
// in the statement that writes, that the account is still the one the request read. A write that proves or changes an
// account's email ends what others had on it in the same batch.

type Database = ReturnType<typeof hashedSessionDatabase>;
type Adapter = ReturnType<Database>;
type Row = Record<string, unknown>;
interface Write {
  model: string;
  where: Array<{ field: string; value: unknown }>;
  update: Row;
}

/** What one request knows of the account it works on. */
export interface AccountWriteRules {
  /** The email the request began with for this user, when it is known. */
  emailOf: (userId: string | null) => string | undefined;
  /** The stored hash the request's password was checked against, if it was. */
  verifiedPassword: () => string | undefined;
  /**
   * Asked when another hash is stored than the one checked: "same" when it is of the password that was checked (its format was
   * renewed), "done" when it is of the new one already (the same change was sent twice).
   */
  replacedBy: (stored: string) => Promise<"same" | "done" | null>;
  /** Told after a password was stored. */
  onPassword: (hash: string) => void;
  /**
   * Story 14.15: how this request's new password ends the user's sessions: "with" it, in the statement batch that writes it (a
   * change that signs the others out), or "before" it (a reset). The connected apps end together with them either way.
   */
  sessionsEnd: () => "with" | "before" | undefined;
  /** Told of each user the request makes. */
  onNewUser: (user: { id: string; email: string; emailVerified: boolean }) => void;
  /** Whether this request made that user, with an email nobody has proven. */
  madeUnproven: (userId: string) => boolean;
  /** Who vouches for the email: whoever reads its mail, or a provider that signs in to the account. */
  provenBy: () => "mailbox" | "provider";
  /** The session an email change was asked in. */
  emailChangeSession: string | undefined;
  /** Ends the apps connected to the account, in the batch that ends its sessions. */
  connectedApps: ConnectedAppsEnder | undefined;
  /** Set for a request to one of the endpoints that revoke sessions, when apps can be connected. */
  revoking: Revoking | undefined;
}

const UNPROVEN = `EXISTS (SELECT 1 FROM "user" WHERE "id" = ? AND "emailVerified" = 0)`;
const noPasskeys = (error: unknown): boolean => /no such table: \W*passkey\b/i.test(error instanceof Error ? error.message : String(error));

/**
 * Marks the email of an account proven, with `also` in the same batch. Until then anyone could have made the account, so what
 * it had goes: passkeys, and with `accounts` its sign-in methods and sessions ("providers" leaves passwords to the caller).
 * An account whose email was proven already keeps everything.
 */
export async function proveEmail(
  db: D1Like,
  userId: string,
  accounts: "all" | "providers" | "none",
  also: ReturnType<D1Like["prepare"]>[] = [],
): Promise<void> {
  const remove = (from: string, only = "") => db.prepare(`DELETE FROM "${from}" WHERE "userId" = ? ${only} AND ${UNPROVEN}`).bind(userId, userId);
  const passkeys = [remove("passkey")];
  const rest = [
    ...(accounts === "none" ? [] : [remove("account", accounts === "providers" ? `AND "providerId" <> 'credential'` : ""), remove("session")]),
    db.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(userId),
    ...also,
  ];
  await withD1Retry(() =>
    db.batch([...passkeys, ...rest]).catch((error: unknown) => {
      // A database from before migration 0002 has no passkeys.
      if (noPasskeys(error)) return db.batch(rest);
      throw error;
    }),
  );
}

/** After a password reset: of two password rows written at the same moment, only the reset's own stays. */
export const onlyPasswordStatement = (db: D1Like, userId: string, hash: string) =>
  db
    .prepare(
      `DELETE FROM "account" WHERE "userId" = ?1 AND "providerId" = 'credential' AND "password" IS NOT ?2 ` +
        `AND EXISTS (SELECT 1 FROM "account" WHERE "userId" = ?1 AND "providerId" = 'credential' AND "password" = ?2)`,
    )
    .bind(userId, hash);

/** What a sign-up answers when the email belongs to an account already. */
export const emailTaken = () =>
  new APIError("UNPROCESSABLE_ENTITY", { code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", message: "User already exists. Use another email." });

const passwordNotSet = () => new APIError("CONFLICT", { code: "PASSWORD_NOT_CHANGED", message: "the account changed meanwhile: sign in again, then retry" });

/** Wraps the database of ONE request's Better Auth instance. */
export function checkedWrites(database: Database, db: D1Like, rules: AccountWriteRules): Database {
  /** Ends the user's sessions but one, and every connected app: those rest on the password and the email. Only when `onlyIf` holds. */
  const endAll = (userId: string, exceptSessionId: string, onlyIf: { sql: string; values: unknown[] }) => [
    ...endAccessStatements(db, userId, exceptSessionId, onlyIf),
    ...(rules.connectedApps?.allButStatements(db, userId, "", onlyIf) ?? []),
  ];

  /** The user whose sessions end with the password this request writes. */
  let signingOut: string | undefined;

  /** Changes a stored password while the account has the email, and the password, the request read. */
  const updatePassword = async (where: Write["where"], hash: string): Promise<number> => {
    const value = (field: string) => where.find((clause) => clause.field === field)?.value;
    const [id, userId] = [value("id") ?? null, value("userId") ?? null];
    const email = rules.emailOf(typeof userId === "string" ? userId : null) ?? null;
    const before = rules.verifiedPassword() ?? null;
    if (id === null && userId === null) throw passwordNotSet();
    const theirs =
      `"providerId" = 'credential' AND "accountId" = "userId" AND (?1 IS NULL OR "id" = ?1) AND (?2 IS NULL OR "userId" = ?2) ` +
      `AND (?3 IS NULL OR EXISTS (SELECT 1 FROM "user" u WHERE u."id" = "account"."userId" AND u."email" = ?3))`;
    // The new hash counts too: it is there when the first answer was lost and the statement runs again.
    const user = signingOut;
    /** The sessions and the connected apps end in the batch that writes, so a change that fails ends nothing. */
    const endOthers = (now: string) =>
      user === undefined ? [] : endAll(user, "", { sql: 'EXISTS (SELECT 1 FROM "account" WHERE "userId" = ? AND "password" = ?)', values: [user, now] });
    const write = async (expected: string | null) => {
      const update = db
        .prepare(`UPDATE "account" SET "password" = ?4, "updatedAt" = ?5 WHERE ${theirs} AND (?6 IS NULL OR "password" IN (?6, ?4))`)
        .bind(id, userId, email, hash, new Date().toISOString(), expected);
      if (user === undefined) return Number((await withD1Retry(() => update.run())).meta?.changes ?? 0);
      const [written] = await withD1Retry(() => db.batch([update, ...endOthers(hash)]));
      return Number(written?.meta?.changes ?? 0);
    };
    let changes = await write(before);
    if (changes === 0 && before !== null) {
      const row = await db.prepare(`SELECT "password" FROM "account" WHERE ${theirs}`).bind(id, userId, email).first<{ password: string | null }>();
      const replaced = row?.password ? await rules.replacedBy(row.password) : null;
      if (replaced === "done") {
        const others = endOthers(row!.password!);
        if (others.length > 0) await withD1Retry(() => db.batch(others));
        rules.onPassword(row!.password!);
        return 1;
      }
      if (replaced === "same") changes = await write(row!.password);
    }
    if (changes === 0) throw passwordNotSet();
    rules.onPassword(hash);
    return changes;
  };

  /** Stores a first password, under the same condition. A sign-up's own user must still be unproven. */
  const createPassword = async (data: Row, hash: string): Promise<string> => {
    const id = typeof data.id === "string" ? data.id : crypto.randomUUID();
    const userId = String(data.userId);
    const madeHere = rules.madeUnproven(userId);
    const now = new Date().toISOString();
    const insert = db
      .prepare(
        `INSERT OR IGNORE INTO "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt") SELECT ?1, ?2, 'credential', ?3, ?4, ?5, ?5 ` +
          `WHERE EXISTS (SELECT 1 FROM "user" WHERE "id" = ?3 AND (?6 IS NULL OR "email" = ?6) AND (?7 = 0 OR "emailVerified" = 0))`,
      )
      .bind(id, String(data.accountId), userId, hash, now, rules.emailOf(userId) ?? null, madeHere ? 1 : 0);
    await withD1Retry(() => insert.run());
    rules.onPassword(hash);
    return id;
  };

  /** Writes the new email while the session that asked is still there, and ends every other way in that rests on the old one. */
  const changeEmail = async (userId: string, email: string, sessionId: string): Promise<void> => {
    const asking = { sql: 'EXISTS (SELECT 1 FROM "session" WHERE "id" = ? AND "userId" = ?)', values: [sessionId, userId] };
    const results = await withD1Retry(() =>
      db.batch([
        ...endAll(userId, sessionId, asking),
        db
          .prepare(`UPDATE "user" SET "email" = ?, "emailVerified" = 1, "updatedAt" = ? WHERE "id" = ? AND ${asking.sql}`)
          .bind(email, new Date().toISOString(), userId, ...asking.values),
      ]),
    );
    if (Number(results.at(-1)?.meta?.changes ?? 0) === 0) throw new APIError("UNAUTHORIZED", { code: "SIGN_IN_FAILED", message: "sign in again" });
  };

  return (options) => {
    const revoking = rules.revoking;
    /** The session a revoke request looks at, unless it is the one it is asked in or somebody else's. */
    const otherSession = (model: string, row: Row | null): string | null =>
      model === "session" && row && row.userId === revoking?.userId && row.id !== revoking?.sessionId ? String(row.id) : null;
    const wrap = (inner: Adapter): Adapter => {
      const { delete: remove } = inner;
      return {
        ...inner,
        findMany: (query: Parameters<Adapter["findMany"]>[0]) =>
          // Better Auth takes a failed read of the session to delete for "none there" and says it was revoked.
          inner.findMany(query).catch((error: unknown) => {
            if (revoking) revoking.failed = true;
            throw error;
          }),
        findOne: async (query: Parameters<Adapter["findOne"]>[0]) => {
          const row = (await inner.findOne(query)) as Row | null;
          const other = revoking?.what === "one" ? otherSession(query.model, row) : null;
          if (other !== null) revoking!.target = other;
          return row as never;
        },
        // Revoked sessions go together with the apps connected in them, before Better Auth's own delete. It also deletes the asking
        // session, one by one, when that has expired: then the request is refused, and nothing else ends.
        delete: async (query: Parameters<Adapter["delete"]>[0]) => {
          if (revoking && revoking.what !== "all" && otherSession(query.model, (await inner.findOne(query)) as Row | null) !== null)
            await revokeWithApps(db, revoking);
          return remove(query);
        },
        deleteMany: async (query: Parameters<Adapter["deleteMany"]>[0]) => {
          if (query.model !== "session") return inner.deleteMany(query);
          const ends = rules.sessionsEnd();
          const userId = query.where.length === 1 && query.where[0]!.field === "userId" ? String(query.where[0]!.value) : undefined;
          if (ends && userId !== undefined) {
            // Better Auth asks for this before it writes the password; what comes between can fail.
            if (ends === "with") signingOut = userId;
            else await withD1Retry(() => db.batch(endAll(userId, "", { sql: "1", values: [] })));
            return 0;
          }
          if (revoking?.what !== "all") return inner.deleteMany(query);
          // Every session went with it. A second delete could only end one made since, without the apps connected in it.
          await revokeWithApps(db, revoking);
          return 0;
        },
        create: async (input: { model: string; data: Row }) => {
          const { model, data } = input;
          if (model === "account" && data.providerId === "credential" && typeof data.password === "string") {
            const id = await createPassword(data, data.password);
            const row = await inner.findOne({ model, where: [{ field: "id", value: id }] });
            // Not written, or removed again already: somebody proved the email.
            if (!row) throw rules.madeUnproven(String(data.userId)) ? emailTaken() : passwordNotSet();
            return row;
          }
          const row = (await inner.create(input)) as Row;
          if (model === "user") rules.onNewUser({ id: String(row.id), email: String(row.email), emailVerified: Boolean(row.emailVerified) });
          if (model === "account" && rules.madeUnproven(String(row.userId))) {
            const account = { id: String(row.id), userId: String(row.userId) };
            const refused = await dropLinkOfOtherEmail(db, account, rules.emailOf(account.userId) ?? "", { unproven: true });
            if (refused) throw new APIError("CONFLICT", { ...refused });
          }
          return row;
        },
        update: async (query: Write) => {
          const { model, where, update } = query;
          if (model === "account" && typeof update.password === "string") {
            await updatePassword(where, update.password);
            return inner.findOne({ model, where });
          }
          const id = where.length === 1 && where[0]!.field === "id" ? where[0]!.value : undefined;
          if (model === "user" && typeof id === "string") {
            if (typeof update.email === "string" && rules.emailChangeSession !== undefined) {
              await changeEmail(id, update.email, rules.emailChangeSession);
              return inner.findOne({ model, where });
            }
            if (update.emailVerified === true) await proveEmail(db, id, rules.provenBy() === "mailbox" ? "all" : "none");
          }
          return inner.update(query);
        },
        updateMany: (query: Write) =>
          query.model === "account" && typeof query.update.password === "string" ? updatePassword(query.where, query.update.password) : inner.updateMany(query),
        transaction: (callback) => inner.transaction((trx) => callback(wrap(trx as Adapter))),
      };
    };
    return wrap(database(options));
  };
}
