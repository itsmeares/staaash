BEGIN;

ALTER TABLE "SystemSettings" ADD COLUMN "fileVersionRetentionDays" INTEGER NOT NULL DEFAULT 30;

CREATE TABLE "FileVersion" (
    "id" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "contentChecksum" TEXT NOT NULL,
    "clientModifiedAt" TIMESTAMP(3),
    "savedAt" TIMESTAMP(3) NOT NULL,
    "storageRevision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileVersion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FileVersion_storageKey_key" ON "FileVersion"("storageKey");
CREATE INDEX "FileVersion_fileId_createdAt_idx" ON "FileVersion"("fileId", "createdAt");
CREATE INDEX "FileVersion_createdAt_idx" ON "FileVersion"("createdAt");

ALTER TABLE "FileVersion" ADD CONSTRAINT "FileVersion_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FileVersion" ADD CONSTRAINT "FileVersion_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Old versions count toward their owner's storage, maintained the same way
-- as file sizes: one statement trigger per write, owners in stable order.
CREATE TRIGGER "FileVersion_add_storage_usage" AFTER INSERT ON "FileVersion"
REFERENCING NEW TABLE AS new_files FOR EACH STATEMENT
EXECUTE FUNCTION staaash_add_file_storage_usage();

CREATE TRIGGER "FileVersion_remove_storage_usage" AFTER DELETE ON "FileVersion"
REFERENCING OLD TABLE AS old_files FOR EACH STATEMENT
EXECUTE FUNCTION staaash_remove_file_storage_usage();

CREATE TRIGGER "FileVersion_update_storage_usage" AFTER UPDATE ON "FileVersion"
REFERENCING OLD TABLE AS old_files NEW TABLE AS new_files FOR EACH STATEMENT
EXECUTE FUNCTION staaash_update_file_storage_usage();

COMMIT;
