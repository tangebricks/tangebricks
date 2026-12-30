import { APIError, createAuthMiddleware } from "better-auth/api";
import type { OAuthProvider } from "better-auth/oauth2";
import type { hashedSessionDatabase } from "@tangebricks/sdk";

// Story 14.23: Studio's sign-in with GitHub. The same rules as the core-auth brick (its provider-tokens.ts, one-link.ts and
// provider-links.ts), in short: Studio never calls GitHub for a user, so it has no use for core-auth's options. A copy
// because core-auth does not export them, and the sdk does not depend on better-auth.

type Database = ReturnType<typeof hashedSessionDatabase>;
type Adapter = ReturnType<Database>;
type Row = Record<string, unknown>;
interface Identity {
  providerId: string;
  accountId: string;
}

const NO_TOKENS = { idToken: null, accessToken: null, refreshToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };
const withoutTokens = async () => ({ data: NO_TOKENS });

const RETURN_ADDRESSES = ["callbackURL", "errorCallbackURL", "newUserCallbackURL", "redirectTo"];

/** `/.//host` is a path of Studio until something writes it out again: then it is `//host`, another site. */
function ambiguous(value: unknown): boolean {
  if (typeof value !== "string" || URL.canParse(value)) return false;
  const base = "https://studio.invalid";
  return URL.canParse(value, base) && new URL(value, base).pathname.startsWith("//");
}

/** What a client may add to the address of a sign-in: how GitHub's page looks, never what it asks for. */
const PAGE_PARAMS = new Set(["prompt", "login", "allow_signup"]);

/** A provider that asks for Studio's own scopes, whatever the client that starts the sign-in adds. */
const withOwnScopes = (provider: OAuthProvider): OAuthProvider => ({
  ...provider,
  createAuthorizationURL: (data) =>
    provider.createAuthorizationURL({
      ...data,
      scopes: undefined,
      additionalParams: Object.fromEntries(Object.entries(data.additionalParams ?? {}).filter(([name]) => PAGE_PARAMS.has(name))),
    }),
});

/** Better Auth's options for the above, for `createStudioBetterAuth`. */
export const providerSignInOptions = {
  // They hand a provider's token to the browser, or need a stored one.
  disabledPaths: ["/get-access-token", "/refresh-token", "/account-info"],
  databaseHooks: { account: { create: { before: withoutTokens }, update: { before: withoutTokens } } },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      const named = [ctx.body, ctx.query] as Array<Row | undefined>;
      if (named.some((from) => RETURN_ADDRESSES.some((name) => ambiguous(from?.[name])))) {
        throw new APIError("BAD_REQUEST", { code: "INVALID_CALLBACK_URL", message: "the path of a return address may not start with //" });
      }
    }),
  },
};

export const ownScopesPlugin = {
  id: "studio-own-scopes",
  init: (ctx: { socialProviders: OAuthProvider[] }) => ({ context: { socialProviders: ctx.socialProviders.map(withOwnScopes) } }),
};

/** What the trigger of provider-link-schema.ts says, and what SQLite says about a second user with one email. */
const LINKED = /PROVIDER_ACCOUNT_LINKED/;
const EMAIL_TAKEN = /UNIQUE constraint failed: user\.email/i;
/** How long to wait for the sign-in that made the user to write its link too. */
const WAITS = 20;
const WAIT_MS = 50;

const says = (error: unknown, what: RegExp): boolean => error instanceof Error && (what.test(error.message) || says(error.cause, what));

/** The provider account a lookup asks for; null for any other lookup. */
function identityOf(query: { model?: unknown; where?: Array<{ field: string; value: unknown }> }): Identity | null {
  if (query.model !== "account") return null;
  const value = (field: string) => query.where?.find((clause) => clause.field === field)?.value;
  const [providerId, accountId] = [value("providerId"), value("accountId")];
  return typeof providerId === "string" && typeof accountId === "string" && providerId !== "credential" ? { providerId, accountId } : null;
}

/**
 * Of two sign-ins with one provider account at the same moment, the second to write finds the link made and goes on with it.
 * Wraps the database of ONE request's Better Auth instance: it remembers which provider account signs in.
 */
export function linkedOnce(database: Database): Database {
  return (options) => {
    let signingIn: Identity | null = null;
    let madeUser: unknown = null;

    const wrap = (inner: Adapter): Adapter => {
      const linkOf = async ({ providerId, accountId }: Identity): Promise<Row | null> => {
        const where = [
          { field: "providerId", value: providerId },
          { field: "accountId", value: accountId },
        ];
        const rows = (await inner.findMany({ model: "account", where })) as Row[];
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
        findMany: (query: Parameters<typeof identityOf>[0]) => {
          signingIn = identityOf(query) ?? signingIn;
          return inner.findMany(query);
        },
        create: async (input: { model: string; data: Row }) => {
          const { model, data } = input;
          try {
            const created = await inner.create(input);
            if (model === "user") madeUser = (created as Row).id;
            return created;
          } catch (error) {
            if (model === "account" && says(error, LINKED)) {
              const link = await linkOf(data as unknown as Identity);
              if (link?.userId === data.userId) return link;
              // Better Auth takes null for "not linked" and says so on the page the user came from. A new user would get a
              // session from it, without a way to sign in again, so there it is an error, and the user goes: D1 has no
              // transaction to undo, and the email would stay taken.
              if (madeUser === null || madeUser !== data.userId) return null;
              const others = await inner.findMany({ model: "account", where: [{ field: "userId", value: madeUser }] });
              if (others.length === 0) await inner.delete({ model: "user", where: [{ field: "id", value: madeUser }] });
              throw new APIError("CONFLICT", { code: "account_already_linked_to_different_user", message: "this provider account is linked to another user" });
            }
            const user = model === "user" && signingIn && says(error, EMAIL_TAKEN) ? await justSignedUp(signingIn, data.email) : null;
            if (user) return user;
            throw error;
          }
        },
        transaction: (callback) => inner.transaction((trx) => callback(wrap(trx as Adapter))),
      };
    };

    return wrap(database(options));
  };
}
