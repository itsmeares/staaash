-- Upload links: a folder link that takes files in and shows nothing back.
CREATE TYPE "ShareAccess" AS ENUM ('view', 'upload');
CREATE TYPE "ShareSenderName" AS ENUM ('off', 'optional', 'required');

ALTER TABLE "ShareLink" ADD COLUMN "access" "ShareAccess" NOT NULL DEFAULT 'view',
ADD COLUMN "uploadTitle" TEXT,
ADD COLUMN "uploadNote" TEXT,
ADD COLUMN "senderName" "ShareSenderName" NOT NULL DEFAULT 'optional',
ADD COLUMN "uploadLimitBytes" BIGINT,
ADD COLUMN "receivedFiles" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "receivedBytes" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "lastReceivedAt" TIMESTAMP(3);

ALTER TABLE "UploadSession" ADD COLUMN "shareLinkId" TEXT;
CREATE INDEX "UploadSession_shareLinkId_status_idx" ON "UploadSession"("shareLinkId", "status");
ALTER TABLE "UploadSession" ADD CONSTRAINT "UploadSession_shareLinkId_fkey" FOREIGN KEY ("shareLinkId") REFERENCES "ShareLink"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A visitor's upload completes on the web request or in journal recovery,
-- in the web app or the worker. Counting here, in the same transaction,
-- counts each file once on every one of those paths.
CREATE FUNCTION staaash_share_link_received() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "ShareLink"
  SET "receivedFiles" = "receivedFiles" + 1,
      "receivedBytes" = "receivedBytes" + NEW."totalSizeBytes",
      "lastReceivedAt" = COALESCE(NEW."terminalAt", CURRENT_TIMESTAMP)
  WHERE "id" = NEW."shareLinkId";
  RETURN NULL;
END $$;
CREATE TRIGGER "UploadSession_share_link_received" AFTER UPDATE OF "status" ON "UploadSession"
FOR EACH ROW
WHEN (NEW."status" = 'completed' AND OLD."status" <> 'completed' AND NEW."shareLinkId" IS NOT NULL)
EXECUTE FUNCTION staaash_share_link_received();
