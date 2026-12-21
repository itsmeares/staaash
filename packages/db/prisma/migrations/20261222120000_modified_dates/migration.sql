BEGIN;

-- The storage check saved storageCheckedAt through Prisma, which also moved
-- updatedAt a moment later. Those files get back the date their content was
-- last replaced, or their upload date.
UPDATE "File" file SET "updatedAt" = COALESCE((
  SELECT max(mutation."metadataCommittedAt") FROM "StorageMutationEntity" entity
  JOIN "StorageMutation" mutation ON mutation.id = entity."mutationId"
  WHERE entity."entityType" = 'file' AND entity."entityId" = file.id
    AND mutation.kind IN ('upload_replace', 'file_version_restore', 'file_keep_mine')
), file."createdAt")
WHERE file."updatedAt" - file."storageCheckedAt" BETWEEN interval '0' AND interval '1 minute'
  AND file."updatedAt" > file."createdAt" + interval '1 minute';

-- Prisma no longer writes these dates, so the database fills them for a new
-- row and only a real change moves them.
ALTER TABLE "File" ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "File" ADD COLUMN "modifiedAt" TIMESTAMP(3)
  GENERATED ALWAYS AS (COALESCE("clientModifiedAt", "updatedAt")) VIRTUAL NOT NULL;

ALTER TABLE "Folder" RENAME COLUMN "updatedAt" TO "modifiedAt";
ALTER TABLE "Folder" ALTER COLUMN "modifiedAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER INDEX "Folder_ownerUserId_deletedAt_updatedAt_idx" RENAME TO "Folder_ownerUserId_deletedAt_modifiedAt_idx";

CREATE OR REPLACE FUNCTION staaash_touch_folder_ancestors(folder_ids TEXT[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(array_length(folder_ids, 1), 0) = 0 THEN RETURN; END IF;
  WITH RECURSIVE ancestors(id, parent_id, visited) AS (
    SELECT id, "parentId", ARRAY[id] FROM "Folder"
    WHERE id = ANY(folder_ids) AND "deletedAt" IS NULL
    UNION ALL
    SELECT parent.id, parent."parentId", ancestors.visited || parent.id
    FROM ancestors JOIN "Folder" parent ON parent.id = ancestors.parent_id
    WHERE parent."deletedAt" IS NULL AND NOT parent.id = ANY(ancestors.visited)
  ), locked AS MATERIALIZED (
    SELECT folder.id FROM "Folder" folder WHERE folder.id IN (SELECT id FROM ancestors)
    ORDER BY folder.id FOR NO KEY UPDATE
  )
  UPDATE "Folder" folder SET "modifiedAt" = GREATEST(folder."modifiedAt", timezone('UTC', now()))
  FROM locked WHERE folder.id = locked.id;
END $$;

-- The app never sends a folder date now, so there is no wrong date to undo.
CREATE OR REPLACE FUNCTION staaash_folder_own_date() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."modifiedAt" := GREATEST(OLD."modifiedAt", timezone('UTC', now()));
  RETURN NEW;
END $$;
DROP TRIGGER "Folder_own_date" ON "Folder";
CREATE TRIGGER "Folder_own_date" BEFORE UPDATE OF "parentId", "name" ON "Folder"
FOR EACH ROW WHEN ((NEW."parentId", NEW.name) IS DISTINCT FROM (OLD."parentId", OLD.name))
EXECUTE FUNCTION staaash_folder_own_date();

COMMIT;
