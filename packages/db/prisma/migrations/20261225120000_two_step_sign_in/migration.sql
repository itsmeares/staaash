-- Two-step sign-in with codes from an authenticator app.
ALTER TABLE "User"
  -- Set while two-step sign-in is on. The server needs it to check a code, so
  -- it is not hashed.
  ADD COLUMN "twoStepSecret" TEXT,
  -- The time slot of the last code that was used. No code works twice.
  ADD COLUMN "twoStepLastSlot" INTEGER,
  ADD COLUMN "recoveryCodeHashes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "SystemSettings"
  ADD COLUMN "requireTwoStep" BOOLEAN NOT NULL DEFAULT false;

-- The provider does its own second step.
ALTER TABLE "Session"
  ADD COLUMN "viaOidc" BOOLEAN NOT NULL DEFAULT false;

-- Nobody wrote down how the sessions from before this were made. Someone who
-- has single sign-on is taken to have used it.
UPDATE "Session" SET "viaOidc" = true
FROM "User"
WHERE "User".id = "Session"."userId" AND "User"."oidcSubject" IS NOT NULL;
