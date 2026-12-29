-- core-auth 0004 (story 14.21): a provider account signs in to one user, and the provider's tokens are no longer kept.
--
-- 1. The access, refresh and ID tokens of sign-in providers are cleared: a sign-in does not need them. An app that calls a
--    provider's API for its users turns `providerTokens` on, and gets new ones, encrypted, the next time each user signs in
--    with that provider. The links themselves stay.
UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL, "accessTokenExpiresAt" = NULL, "refreshTokenExpiresAt" = NULL
WHERE "accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL;

-- 2. Two sign-ins at the same moment could write the same link twice. Once the tokens are gone the copies say the same, so
--    the first one of each user stays. Passwords ('credential') are not touched.
CREATE INDEX IF NOT EXISTS "account_identity_idx" ON "account" ("providerId", "accountId");
DELETE FROM "account" WHERE "providerId" <> 'credential' AND EXISTS (
  SELECT 1 FROM "account" AS "first"
  WHERE "first"."providerId" = "account"."providerId" AND "first"."accountId" = "account"."accountId"
    AND "first"."userId" = "account"."userId" AND "first".rowid < "account".rowid
);

-- 3. No second link from now on. A trigger and not a UNIQUE index: where one provider account is linked to two DIFFERENT
--    users, an index could not be made, so the deploy would stop, or this file would have to choose a user. With a trigger
--    those rows stay as they are, that provider account signs in to neither user (as before), and they settle it by
--    unlinking (README, "One provider account, two users").
CREATE TRIGGER IF NOT EXISTS "account_identity_once" BEFORE INSERT ON "account"
WHEN NEW."providerId" <> 'credential'
  AND EXISTS (SELECT 1 FROM "account" WHERE "providerId" = NEW."providerId" AND "accountId" = NEW."accountId")
BEGIN
  SELECT RAISE(ABORT, 'PROVIDER_ACCOUNT_LINKED');
END;
