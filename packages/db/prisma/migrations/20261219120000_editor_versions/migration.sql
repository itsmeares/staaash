-- The browser office editor keeps one version per sitting, and the content
-- from before its first save until the file is deleted.
ALTER TABLE "FileVersion" ADD COLUMN "editSessionId" TEXT;
ALTER TABLE "FileVersion" ADD COLUMN "keptUntilDeleted" BOOLEAN NOT NULL DEFAULT false;
