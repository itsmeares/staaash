-- When the bytes on the disk were found to differ from the file's checksum.
-- New content, or a later look that finds the right bytes, clears it.
ALTER TABLE "File" ADD COLUMN "storageDamagedAt" TIMESTAMPTZ(3);
