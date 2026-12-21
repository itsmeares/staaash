-- New share links start at a fixed 30 days and people pick the end date
-- per link, so the admin limit goes away.
ALTER TABLE "SystemSettings" DROP COLUMN "shareMaxAgeDays";
