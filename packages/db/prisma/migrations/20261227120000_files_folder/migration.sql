-- The ID that the `.staaash` file in the files folder has to hold. Null until
-- the folder is marked, which happens on the first look after setup or update.
ALTER TABLE "Instance" ADD COLUMN "filesFolderId" TEXT;
