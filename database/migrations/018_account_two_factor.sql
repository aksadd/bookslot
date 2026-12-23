-- Native Better Auth TOTP and one-time recovery codes.
ALTER TABLE "user"
 ADD COLUMN "twoFactorEnabled" boolean NOT NULL DEFAULT false;

CREATE TABLE "twoFactor" (
 id text PRIMARY KEY,
 "userId" text NOT NULL UNIQUE REFERENCES "user"(id) ON DELETE CASCADE,
 secret text NOT NULL,
 "backupCodes" text NOT NULL,
 verified boolean NOT NULL DEFAULT false,
 "failedVerificationCount" integer NOT NULL DEFAULT 0 CHECK ("failedVerificationCount" BETWEEN 0 AND 1000000),
 "lockedUntil" timestamptz,
 "createdAt" timestamptz NOT NULL DEFAULT now(),
 "updatedAt" timestamptz NOT NULL DEFAULT now()
);
