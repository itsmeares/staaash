-- Every time column held UTC without saying so, so each session had to be in UTC
-- to read it right. Now PostgreSQL knows. The values stay the same, but PostgreSQL
-- writes each table again because of the (3). Without it the database would keep
-- microseconds, and a time read by Staaash would no longer equal the stored one.
SET LOCAL TimeZone TO 'UTC';

-- These name a time column, so PostgreSQL would refuse to change it.
ALTER TABLE "File" DROP COLUMN "modifiedAt";
DROP TRIGGER "File_lock_folder_sizes" ON "File";
DROP TRIGGER "Folder_lock_tree_sizes" ON "Folder";

DO $$
DECLARE change TEXT;
BEGIN
  FOR change IN
    SELECT format('ALTER TABLE %s %s', c.oid::regclass, string_agg(
      format('ALTER COLUMN %I TYPE TIMESTAMPTZ(3)', a.attname), ', ' ORDER BY a.attnum))
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
      AND a.atttypid = 'timestamp'::regtype AND a.attnum > 0 AND NOT a.attisdropped
    GROUP BY c.oid ORDER BY c.relname
  LOOP
    EXECUTE change;
  END LOOP;
END $$;

ALTER TABLE "File" ADD COLUMN "modifiedAt" TIMESTAMPTZ(3)
  GENERATED ALWAYS AS (COALESCE("clientModifiedAt", "updatedAt")) VIRTUAL NOT NULL;

CREATE TRIGGER "File_lock_folder_sizes" BEFORE INSERT OR DELETE OR UPDATE OF
  "folderId", "sizeBytes", "deletedAt", "originalName", "contentChecksum", "clientModifiedAt", "mimeType"
ON "File"
FOR EACH STATEMENT EXECUTE FUNCTION staaash_lock_folder_size_hierarchy();
CREATE TRIGGER "Folder_lock_tree_sizes" BEFORE INSERT OR DELETE OR UPDATE OF "parentId", "deletedAt", name
ON "Folder"
FOR EACH STATEMENT EXECUTE FUNCTION staaash_lock_folder_size_hierarchy();

CREATE OR REPLACE FUNCTION staaash_touch_folder_ancestors(folder_ids text[]) RETURNS void LANGUAGE plpgsql AS $$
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
  UPDATE "Folder" folder SET "modifiedAt" = GREATEST(folder."modifiedAt", now())
  FROM locked WHERE folder.id = locked.id;
END $$;

CREATE OR REPLACE FUNCTION staaash_folder_own_date() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."modifiedAt" := GREATEST(OLD."modifiedAt", now());
  RETURN NEW;
END $$;


-- The database makes new ids. They start with the time, so new rows land at the
-- end of the index. Older ids stay as they are.
DO $$
DECLARE table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'User', 'UserPreference', 'Session', 'DeviceAuthCode',
    'Folder', 'File', 'FileVersion', 'FavoriteFile',
    'FavoriteFolder', 'RecentFile', 'RecentFolder', 'ShareLink',
    'BackgroundJob', 'BackgroundJobEvent', 'RestoreReconciliationRun', 'MediaDerivative',
    'ZipArchive', 'UploadSession', 'StorageMutation', 'StorageMutationStep',
    'StorageMutationEntity', 'StorageMutationResource', 'TrashEntry', 'UploadChunk'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN id SET DEFAULT uuidv7()::text', table_name);
  END LOOP;
END $$;

-- "updatedAt" moves on every update that does not set it itself. An update made by
-- another trigger is bookkeeping and leaves it alone.
CREATE FUNCTION staaash_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."updatedAt" := now();
  RETURN NEW;
END $$;

DO $$
DECLARE table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'BackgroundJob', 'Instance', 'MediaDerivative', 'RestoreReconciliationRun',
    'Session', 'ShareLink', 'StorageMutation', 'StorageMutationStep',
    'SystemSettings', 'TrashEntry', 'UploadSession', 'User',
    'UserPreference', 'WorkerInstance', 'ZipArchive'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP', table_name);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW
       WHEN (pg_trigger_depth() = 0 AND NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt")
       EXECUTE FUNCTION staaash_set_updated_at()',
      table_name || '_updated_at', table_name);
  END LOOP;
END $$;

-- Changing a column's type drops what PostgreSQL knew about its values. It would
-- plan queries blindly until enough rows change for it to look again.
ANALYZE;
