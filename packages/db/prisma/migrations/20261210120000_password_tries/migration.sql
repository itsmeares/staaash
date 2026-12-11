-- Wrong passwords and PINs: one counter for sign-in, share links, and Locked.
CREATE TABLE "PasswordTry" (
    "key" TEXT NOT NULL,
    "tries" INTEGER NOT NULL,
    "retryAt" TIMESTAMP(3),
    "triedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PasswordTry_pkey" PRIMARY KEY ("key")
);

-- Locked's counts move over, so a running wait keeps running.
INSERT INTO "PasswordTry" ("key", "tries", "retryAt", "triedAt")
SELECT 'locked:' || "id", "lockedPinFailures", "lockedPinRetryAt", CURRENT_TIMESTAMP
FROM "User"
WHERE "lockedPinFailures" > 0 OR "lockedPinRetryAt" IS NOT NULL;

ALTER TABLE "User" DROP COLUMN "lockedPinFailures",
DROP COLUMN "lockedPinRetryAt";
