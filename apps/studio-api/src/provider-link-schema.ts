import type { D1Like, D1Statement } from "@tangebricks/sdk";

// Story 14.23: the part of Studio's schema step (`ensureStudioD1Schema`) about sign-in providers. The same as core-auth's
// migration 0004: no provider token is kept, and a provider account is linked at most once.

const ONCE = "account_identity_once";
/** The trigger is made last, in the same batch, so it says that the clean-up of this database was done. */
const NOT_YET = `NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = '${ONCE}')`;

/** An older Worker that still answers while a new one is deployed, or after a rollback, stores no token either. */
const forgetTokens = (event: "INSERT" | "UPDATE") =>
  `CREATE TRIGGER IF NOT EXISTS "account_no_tokens_${event.toLowerCase()}" AFTER ${event} ON "account"
   WHEN NEW."accessToken" IS NOT NULL OR NEW."refreshToken" IS NOT NULL OR NEW."idToken" IS NOT NULL
   BEGIN
     UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL, "accessTokenExpiresAt" = NULL, "refreshTokenExpiresAt" = NULL
     WHERE rowid = NEW.rowid;
   END`;

/** To run in one batch, in this order, after "account" is there. The first two change rows once per database. */
export const providerLinkStatements = (db: D1Like): D1Statement[] => [
  db.prepare(
    `UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL, "accessTokenExpiresAt" = NULL, "refreshTokenExpiresAt" = NULL
     WHERE ${NOT_YET} AND ("accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL)`,
  ),
  db.prepare('CREATE INDEX IF NOT EXISTS "account_identity_idx" ON "account" ("providerId", "accountId")'),
  // A user's copies of one link say the same once the tokens are gone: the first stays. Passwords are not touched.
  db.prepare(
    `DELETE FROM "account" WHERE ${NOT_YET} AND "providerId" <> 'credential' AND EXISTS (
       SELECT 1 FROM "account" AS "first"
       WHERE "first"."providerId" = "account"."providerId" AND "first"."accountId" = "account"."accountId"
         AND "first"."userId" = "account"."userId" AND "first".rowid < "account".rowid
     )`,
  ),
  db.prepare(forgetTokens("INSERT")),
  db.prepare(forgetTokens("UPDATE")),
  // Not a UNIQUE index: that could not be made while two DIFFERENT users have one provider account, and Studio would have to
  // choose one of them or stop. Those rows stay, the provider account signs in neither (as before), and unlinking settles it.
  db.prepare(
    `CREATE TRIGGER IF NOT EXISTS "${ONCE}" BEFORE INSERT ON "account"
     WHEN NEW."providerId" <> 'credential'
       AND EXISTS (SELECT 1 FROM "account" WHERE "providerId" = NEW."providerId" AND "accountId" = NEW."accountId")
     BEGIN SELECT RAISE(ABORT, 'PROVIDER_ACCOUNT_LINKED'); END`,
  ),
];
