-- Where the change log starts after a restore. A desktop app with an earlier
-- position has seen changes this database does not have.
ALTER TABLE "Instance" ADD COLUMN "changesStartAt" BIGINT NOT NULL DEFAULT 0;
