-- Folder.locked follows the folder tree. Only the Locked triggers write it,
-- from inside another trigger; a direct write keeps the old mark.
CREATE FUNCTION staaash_folder_locked_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() = 1 THEN
    NEW.locked := OLD.locked;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Folder_locked_keep" BEFORE UPDATE OF locked ON "Folder"
FOR EACH ROW EXECUTE FUNCTION staaash_folder_locked_keep();
