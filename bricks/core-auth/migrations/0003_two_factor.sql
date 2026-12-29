-- core-auth 0003 (story 14.8): two-factor sign-in with an authenticator app. Only adds: users without it are unaffected.
--
-- One row per user who set it up. Global like the other identity tables, and gone with its user.
--   * secret: the authenticator secret, encrypted (AES-GCM under BETTER_AUTH_SECRET, bound to the user id).
--   * enabledAt: null until a correct code confirmed the set-up; only then does sign-in ask for a code.
--   * lastUsedStep: the 30-second step of the last accepted code. Only a later step is accepted, so no code works twice.
--   * recoveryCodes: SHA-256 digests of the unused recovery codes, separated by spaces. A used one is removed.

CREATE TABLE IF NOT EXISTS "two_factor" (
  "userId" text NOT NULL PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  "secret" text NOT NULL,
  "enabledAt" date,
  "lastUsedStep" integer NOT NULL DEFAULT 0,
  "recoveryCodes" text NOT NULL DEFAULT '',
  "createdAt" date NOT NULL
);

-- When this session passed the second factor; null for a user without one.
ALTER TABLE "session" ADD COLUMN "secondFactorAt" date;

-- The rule itself, in the database: no code path, present or future, can open a session for a user with two-factor on
-- unless it says the second factor was passed.
CREATE TRIGGER IF NOT EXISTS "session_needs_second_factor" BEFORE INSERT ON "session"
WHEN NEW."secondFactorAt" IS NULL
  AND EXISTS (SELECT 1 FROM "two_factor" WHERE "userId" = NEW."userId" AND "enabledAt" IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'TWO_FACTOR_REQUIRED');
END;
