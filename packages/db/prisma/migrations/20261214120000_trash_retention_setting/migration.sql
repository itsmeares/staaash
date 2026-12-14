-- Trash days move from an environment variable to Admin Settings.
ALTER TABLE "SystemSettings" ADD COLUMN "trashRetentionDays" INTEGER NOT NULL DEFAULT 30;
