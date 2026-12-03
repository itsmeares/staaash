-- Locked: one PIN-gated top folder per person, a child of their Files root.
-- Folder.locked marks it and everything under it. Locked starts empty, so
-- nothing needs a backfill.
ALTER TABLE "User" ADD COLUMN "lockedPinHash" TEXT,
ADD COLUMN "lockedPinFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "lockedPinRetryAt" TIMESTAMP(3),
ADD COLUMN "lockedPinClearedAt" TIMESTAMP(3);
ALTER TABLE "UserPreference" ADD COLUMN "showLockedInSidebar" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Session" ADD COLUMN "lockedUntil" TIMESTAMP(3),
ADD COLUMN "lockedResetUntil" TIMESTAMP(3);
ALTER TABLE "Folder" ADD COLUMN "isLockedRoot" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "locked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "TrashEntry" ADD COLUMN "locked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "StorageChange" ADD COLUMN "reason" TEXT;
CREATE UNIQUE INDEX "Folder_one_locked_root_key" ON "Folder"("ownerUserId") WHERE "isLockedRoot";

CREATE FUNCTION staaash_folder_locked_on_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.locked := NEW."isLockedRoot"
    OR COALESCE((SELECT locked FROM "Folder" WHERE id = NEW."parentId"), false);
  RETURN NEW;
END $$;
CREATE TRIGGER "Folder_locked_on_insert" BEFORE INSERT ON "Folder"
FOR EACH ROW EXECUTE FUNCTION staaash_folder_locked_on_insert();

-- A trigger with transition tables can't name columns, so this one runs on
-- every folder update and returns early unless a folder moved. Its own update
-- below would otherwise fire it again without end.
CREATE FUNCTION staaash_folder_locked_on_move() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM new_folders after_rows JOIN old_folders before_rows USING (id)
    WHERE (before_rows."parentId", before_rows."isLockedRoot")
      IS DISTINCT FROM (after_rows."parentId", after_rows."isLockedRoot")
  ) THEN
    RETURN NULL;
  END IF;
  -- Each moved folder reads its mark from its real ancestors, so a statement
  -- that moves a folder and its child gives both the same answer.
  WITH RECURSIVE moved AS (
    SELECT after_rows.id FROM new_folders after_rows JOIN old_folders before_rows USING (id)
    WHERE (before_rows."parentId", before_rows."isLockedRoot")
      IS DISTINCT FROM (after_rows."parentId", after_rows."isLockedRoot")
  ), up(start_id, id, parent_id, is_root, visited) AS (
    SELECT folder.id, folder.id, folder."parentId", folder."isLockedRoot", ARRAY[folder.id]
    FROM moved JOIN "Folder" folder ON folder.id = moved.id
    UNION ALL
    SELECT up.start_id, parent.id, parent."parentId", parent."isLockedRoot", up.visited || parent.id
    FROM up JOIN "Folder" parent ON parent.id = up.parent_id
    WHERE NOT parent.id = ANY(up.visited)
  ), starts AS (
    SELECT start_id AS id, bool_or(is_root) AS flag FROM up GROUP BY start_id
  ), tree(id, flag, visited) AS (
    SELECT id, flag, ARRAY[id] FROM starts
    UNION ALL
    SELECT child.id, tree.flag OR child."isLockedRoot", tree.visited || child.id
    FROM tree JOIN "Folder" child ON child."parentId" = tree.id
    WHERE NOT child.id = ANY(tree.visited)
  )
  UPDATE "Folder" folder SET locked = tree.flag FROM tree
  WHERE folder.id = tree.id AND folder.locked IS DISTINCT FROM tree.flag;
  RETURN NULL;
END $$;
CREATE TRIGGER "Folder_locked_on_move" AFTER UPDATE ON "Folder"
REFERENCING OLD TABLE AS old_folders NEW TABLE AS new_folders
FOR EACH STATEMENT EXECUTE FUNCTION staaash_folder_locked_on_move();
