import { APIError } from "better-auth/api";
import type { hashedSessionDatabase } from "@tangebricks/sdk";

// Story 14.21: a provider account is linked to one user (migration 0004's trigger), and two sign-ins at the same moment
// both work: the one that comes second to the write finds the link made and goes on with it.

type Database = ReturnType<typeof hashedSessionDatabase>;
type Adapter = ReturnType<Database>;
type Row = Record<string, unknown>;
interface Identity {
  providerId: string;
  accountId: string;
}

/** What the trigger says, and what SQLite says about a second user with one email. */
const LINKED = /PROVIDER_ACCOUNT_LINKED/;
const EMAIL_TAKEN = /UNIQUE constraint failed: user\.email/i;
/** How long to wait for the sign-in that made the user to write its link too. */
const WAITS = 20;
const WAIT_MS = 50;

const says = (error: unknown, what: RegExp): boolean => error instanceof Error && (what.test(error.message) || says(error.cause, what));

const whereOf = (identity: Identity) => (["providerId", "accountId"] as const).map((field) => ({ field, value: identity[field] }));

/** The provider account a lookup asks for; null for any other lookup. */
function identityOf(query: { model?: unknown; where?: Array<{ field: string; value: unknown }> }): Identity | null {
  if (query.model !== "account") return null;
  const value = (field: string) => query.where?.find((clause) => clause.field === field)?.value;
  const [providerId, accountId] = [value("providerId"), value("accountId")];
  return typeof providerId === "string" && typeof accountId === "string" && providerId !== "credential" ? { providerId, accountId } : null;
}

/** What a request is told while it signs in. */
export interface SignInEvents {
  /** Each user it looks up, with the email they had then. */
  onUser: (user: { id: string; email: string }) => void;
  /** The user another request just made, taken instead of one of its own; `emailVerified` is what this request would have stored. */
  onTakenUser: (user: { id: string; email: string; emailVerified: boolean }) => void;
  /** The provider account it signs in with. */
  onIdentity: (identity: { providerId: string; accountId: string }) => void;
}

/** Wraps the database of ONE request's Better Auth instance: it remembers which provider account signs in. */
export function linkedOnce(database: Database, events: SignInEvents): Database {
  return (options) => {
    let signingIn: Identity | null = null;

    const wrap = (inner: Adapter): Adapter => {
      const linkOf = async (identity: Identity): Promise<Row | null> => {
        const rows = (await inner.findMany({ model: "account", where: whereOf(identity) })) as Row[];
        return rows.length === 1 ? rows[0]! : null;
      };

      /** The user the same provider account was just signed up as. Found by the provider's id, never by the email alone. */
      const justSignedUp = async (identity: Identity, email: unknown): Promise<Row | null> => {
        for (let wait = 0; wait < WAITS; wait++) {
          const link = await linkOf(identity);
          if (link) {
            const user = (await inner.findOne({ model: "user", where: [{ field: "id", value: link.userId }] })) as Row | null;
            return user && user.email === email ? user : null;
          }
          await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
        }
        return null;
      };

      return {
        ...inner,
        findOne: async (query: Parameters<Adapter["findOne"]>[0]) => {
          const row = await inner.findOne(query);
          const { id, email } = (query.model === "user" && row ? row : {}) as Row;
          if (typeof id === "string" && typeof email === "string") events.onUser({ id, email });
          return row as never;
        },
        findMany: (query: Parameters<typeof identityOf>[0]) => {
          signingIn = identityOf(query) ?? signingIn;
          if (signingIn) events.onIdentity(signingIn);
          return inner.findMany(query);
        },
        create: async (input: { model: string; data: Row }) => {
          try {
            return await inner.create(input);
          } catch (error) {
            const { model, data } = input;
            if (model === "account" && says(error, LINKED)) {
              const link = await linkOf(data as unknown as Identity);
              if (link?.userId === data.userId) return link;
              throw new APIError("CONFLICT", { code: "account_already_linked_to_different_user", message: "this provider account is linked to another user" });
            }
            const user = model === "user" && signingIn && says(error, EMAIL_TAKEN) ? await justSignedUp(signingIn, data.email) : null;
            if (user) {
              events.onTakenUser({ id: String(user.id), email: String(user.email), emailVerified: Boolean(data.emailVerified) });
              return user;
            }
            throw error;
          }
        },
        transaction: (callback) => inner.transaction((trx) => callback(wrap(trx as Adapter))),
      };
    };

    return wrap(database(options));
  };
}
