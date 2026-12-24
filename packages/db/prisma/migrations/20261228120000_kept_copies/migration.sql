-- "Keep all copies" in Clean up space: the content every copy was kept for.
-- It counts only while it is still the file's content, so an edit ends it.
ALTER TABLE "File" ADD COLUMN "keptChecksum" TEXT;
