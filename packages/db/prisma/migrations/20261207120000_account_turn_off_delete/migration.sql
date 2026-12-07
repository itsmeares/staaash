-- The owner can turn an account off and delete it.
ALTER TABLE "User" ADD COLUMN "disabledAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "deletingAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "deleteStopJson" JSONB;
