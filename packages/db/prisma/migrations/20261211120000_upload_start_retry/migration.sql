-- A retried upload start returns the session it already made.
ALTER TABLE "UploadSession" ADD COLUMN "idempotencyKey" TEXT,
ADD COLUMN "requestHash" TEXT;

CREATE UNIQUE INDEX "UploadSession_ownerUserId_idempotencyKey_key" ON "UploadSession"("ownerUserId", "idempotencyKey");
