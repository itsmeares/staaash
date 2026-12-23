-- Scheduled backups to other drives. Off until the owner picks a drive.
ALTER TABLE "SystemSettings"
  ADD COLUMN "backupSchedule" TEXT NOT NULL DEFAULT 'daily',
  ADD COLUMN "backupWeekdays" INTEGER[] NOT NULL DEFAULT ARRAY[1],
  ADD COLUMN "backupRunTime" TEXT NOT NULL DEFAULT '03:00',
  ADD COLUMN "backupKeepDays" INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN "backupKeepWeeks" INTEGER NOT NULL DEFAULT 4,
  ADD COLUMN "backupKeepMonths" INTEGER NOT NULL DEFAULT 6,
  ADD CONSTRAINT "SystemSettings_backupSchedule_check"
    CHECK ("backupSchedule" IN ('daily', 'weekly', 'custom'));

-- What the worker last saw on each backup drive. The backups themselves are
-- described by files on the drive, so a drive still explains itself after this
-- database is gone.
CREATE TABLE "BackupDrive" (
  "name" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  -- Written to the drive too. An unplugged drive leaves an empty folder
  -- without it, and nothing is ever copied there.
  "driveId" TEXT,
  "status" TEXT NOT NULL,
  "freeBytes" BIGINT,
  "totalBytes" BIGINT,
  "usedBytes" BIGINT,
  "neededBytes" BIGINT,
  "sameDisk" BOOLEAN NOT NULL DEFAULT false,
  "backupsJson" JSONB NOT NULL DEFAULT '[]',
  "lastError" TEXT,
  "lastFailedAt" TIMESTAMPTZ(3),
  "checkedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BackupDrive_pkey" PRIMARY KEY ("name"),
  CONSTRAINT "BackupDrive_status_check"
    CHECK ("status" IN ('ready', 'missing', 'unsupported', 'unreadable'))
);
