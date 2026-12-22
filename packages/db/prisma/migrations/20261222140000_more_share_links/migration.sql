-- A folder link that shows the folder and takes files in, names only the
-- owner sees, and more than one link per file or folder.
ALTER TYPE "ShareAccess" ADD VALUE 'view_upload';

ALTER TABLE "ShareLink" ADD COLUMN "label" TEXT;

DROP INDEX "ShareLink_fileId_key";
DROP INDEX "ShareLink_folderId_key";
CREATE INDEX "ShareLink_fileId_idx" ON "ShareLink"("fileId");
CREATE INDEX "ShareLink_folderId_idx" ON "ShareLink"("folderId");
