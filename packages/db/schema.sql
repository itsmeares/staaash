-- Made by `pnpm db:schema` from the migrations. Do not edit.

CREATE COLLATION public.staaash_natural (provider = icu, deterministic = false, locale = 'en-u-kn-ks-level1');

CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA public;

COMMENT ON EXTENSION btree_gin IS 'support for indexing common datatypes in GIN';

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';

CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;

COMMENT ON EXTENSION unaccent IS 'text search dictionary that removes accents';

CREATE TYPE public."FileStorageStatus" AS ENUM (
    'available',
    'missing'
);

CREATE TYPE public."FileTextStatus" AS ENUM (
    'pending',
    'ready',
    'failed',
    'skipped'
);

CREATE TYPE public."JobStatus" AS ENUM (
    'queued',
    'running',
    'succeeded',
    'failed',
    'dead',
    'cancelled'
);

CREATE TYPE public."RecentAction" AS ENUM (
    'opened',
    'uploaded',
    'created',
    'renamed',
    'moved',
    'downloaded',
    'trashed',
    'restored',
    'edited'
);

CREATE TYPE public."RestoreReconciliationStatus" AS ENUM (
    'queued',
    'running',
    'succeeded',
    'failed'
);

CREATE TYPE public."ShareAccess" AS ENUM (
    'view',
    'upload',
    'view_upload'
);

CREATE TYPE public."ShareSenderName" AS ENUM (
    'off',
    'optional',
    'required'
);

CREATE TYPE public."ShareTargetType" AS ENUM (
    'file',
    'folder'
);

CREATE FUNCTION public.staaash_add_file_folder_sizes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE changes JSONB;
BEGIN
  SELECT jsonb_agg(delta) INTO changes FROM (
    SELECT "folderId" AS folder_id, SUM("sizeBytes") AS bytes FROM new_files
    WHERE "deletedAt" IS NULL AND "folderId" IS NOT NULL GROUP BY "folderId"
  ) delta;
  PERFORM staaash_apply_folder_size_deltas(COALESCE(changes, '[]'::jsonb));
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_add_file_storage_usage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE delta RECORD;
BEGIN
  FOR delta IN SELECT "ownerUserId", SUM("sizeBytes") AS bytes FROM new_files GROUP BY "ownerUserId" ORDER BY "ownerUserId" LOOP
    UPDATE "User" SET "committedStorageBytes" = "committedStorageBytes" + delta.bytes
      WHERE id = delta."ownerUserId" AND "committedStorageBytes" IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Committed storage usage is unavailable'; END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_apply_folder_size_deltas(changes jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  WITH RECURSIVE ancestors(id, parent_id, bytes, visited) AS (
    SELECT folder.id, folder."parentId", change.bytes, ARRAY[folder.id]
    FROM jsonb_to_recordset(changes) AS change(folder_id TEXT, bytes BIGINT)
    JOIN "Folder" folder ON folder.id = change.folder_id AND folder."deletedAt" IS NULL
    WHERE change.bytes <> 0
    UNION ALL
    SELECT parent.id, parent."parentId", ancestors.bytes, ancestors.visited || parent.id
    FROM ancestors JOIN "Folder" parent ON parent.id = ancestors.parent_id
    WHERE parent."deletedAt" IS NULL AND NOT parent.id = ANY(ancestors.visited)
  ), deltas AS MATERIALIZED (
    SELECT id, SUM(bytes) AS bytes FROM ancestors GROUP BY id HAVING SUM(bytes) <> 0
  ), locked AS MATERIALIZED (
    SELECT folder.id FROM "Folder" folder JOIN deltas USING (id) ORDER BY folder.id FOR NO KEY UPDATE OF folder
  )
  UPDATE "Folder" folder SET "treeSizeBytes" = folder."treeSizeBytes" + delta.bytes
  FROM deltas delta JOIN locked USING (id) WHERE folder.id = delta.id;
END $$;

CREATE FUNCTION public.staaash_delete_folder_sizes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE before_nodes JSONB; changed_ids TEXT[];
BEGIN
  SELECT jsonb_agg(to_jsonb(before)), array_agg(id) INTO before_nodes, changed_ids FROM old_folders before;
  PERFORM staaash_refresh_changed_folder_sizes(before_nodes, changed_ids);
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_folder_locked_keep() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF pg_trigger_depth() = 1 THEN
    NEW.locked := OLD.locked;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.staaash_folder_locked_on_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.locked := NEW."isLockedRoot"
    OR COALESCE((SELECT locked FROM "Folder" WHERE id = NEW."parentId"), false);
  RETURN NEW;
END $$;

CREATE FUNCTION public.staaash_folder_locked_on_move() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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

CREATE FUNCTION public.staaash_folder_own_date() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW."modifiedAt" := GREATEST(OLD."modifiedAt", now());
  RETURN NEW;
END $$;

CREATE FUNCTION public.staaash_list_search_text(value text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  SELECT lower(btrim(regexp_replace(normalize(value, NFKD), '[̀-ͯ҃-҉֑-ֽֿׁ-ׂׄ-ׇׅؐ-ًؚ-ٰٟۖ-ۜ۟-ۤۧ-۪ۨ-ܑۭܰ-݊ަ-ް߫-߽߳ࠖ-࠙ࠛ-ࠣࠥ-ࠧࠩ-࡙࠭-࡛ࢗ-࢟࣊-ࣣ࣡-ःऺ-़ा-ॏ॑-ॗॢ-ॣঁ-ঃ়া-ৄে-ৈো-্ৗৢ-ৣ৾ਁ-ਃ਼ਾ-ੂੇ-ੈੋ-੍ੑੰ-ੱੵઁ-ઃ઼ા-ૅે-ૉો-્ૢ-ૣૺ-૿ଁ-ଃ଼ା-ୄେ-ୈୋ-୍୕-ୗୢ-ୣஂா-ூெ-ைொ-்ௗఀ-ఄ఼ా-ౄె-ైొ-్ౕ-ౖౢ-ౣಁ-ಃ಼ಾ-ೄೆ-ೈೊ-್ೕ-ೖೢ-ೣೳഀ-ഃ഻-഼ാ-ൄെ-ൈൊ-്ൗൢ-ൣඁ-ඃ්ා-ුූෘ-ෟෲ-ෳัิ-ฺ็-๎ັິ-ຼ່-໎༘-༹༙༵༷༾-༿ཱ-྄྆-྇ྍ-ྗྙ-ྼ࿆ါ-ှၖ-ၙၞ-ၠၢ-ၤၧ-ၭၱ-ၴႂ-ႍႏႚ-ႝ፝-፟ᜒ-᜕ᜲ-᜴ᝒ-ᝓᝲ-ᝳ឴-៓៝᠋-᠍᠏ᢅ-ᢆᢩᤠ-ᤫᤰ-᤻ᨗ-ᨛᩕ-ᩞ᩠-᩿᩼᪰-᫝᫠-᫫ᬀ-ᬄ᬴-᭄᭫-᭳ᮀ-ᮂᮡ-ᮭ᯦-᯳ᰤ-᰷᳐-᳔᳒-᳨᳭᳴᳷-᳹᷀-᷿⃐-⃰⳯-⵿⳱ⷠ-〪ⷿ-゙〯-゚꙯-꙲ꙴ-꙽ꚞ-ꚟ꛰-꛱ꠂ꠆ꠋꠣ-ꠧ꠬ꢀ-ꢁꢴ-ꣅ꣠-꣱ꣿꤦ-꤭ꥇ-꥓ꦀ-ꦃ꦳-꧀ꧥꨩ-ꨶꩃꩌ-ꩍꩻ-ꩽꪰꪲ-ꪴꪷ-ꪸꪾ-꪿꫁ꫫ-ꫯꫵ-꫶ꯣ-ꯪ꯬-꯭ﬞ︀-️︠-𐇽𐋠︯𐍶-𐍺𐨁-𐨃𐨅-𐨆𐨌-𐨏𐨸-𐨿𐨺𐫥-𐫦𐴤-𐴧𐵩-𐵭𐺫-𐺬𐻺-𐻿𐽆-𐽐𐾂-𐾅𑀀-𑀂𑀸-𑁆𑁰𑁳-𑁴𑁿-𑂂𑂰-𑂺𑃂𑄀-𑄂𑄧-𑄴𑅅-𑅆𑅳𑆀-𑆂𑆳-𑇀𑇉-𑇌𑇎-𑇏𑈬-𑈷𑈾𑉁𑋟-𑋪𑌀-𑌃𑌻-𑌼𑌾-𑍄𑍇-𑍈𑍋-𑍍𑍗𑍢-𑍣𑍦-𑍬𑍰-𑍴𑎸-𑏀𑏅𑏅𑎸-𑏊𑏌-𑏐𑏒𑏡-𑏢𑐵-𑑆𑑞𑒰-𑓃𑖯-𑖵𑖸-𑗀𑗜-𑗝𑘰-𑙀𑚫-𑚷𑜝-𑜫𑠬-𑠺𑤰-𑤵𑤷-𑤸𑤻-𑤾𑥀𑥂-𑥃𑧑-𑧗𑧚-𑧠𑧤𑨁-𑨊𑨳-𑨹𑨻-𑨾𑩇𑩑-𑩛𑪊-𑪙𑭠-𑭧𑰯-𑰶𑰸-𑰿𑲒-𑲧𑲩-𑲶𑴱-𑴶𑴺𑴼-𑴽𑴿-𑵅𑵇𑶊-𑶎𑶐-𑶑𑶓-𑶗𑻳-𑻶𑼀-𑼁𑼃𑼴-𑼺𑼾-𑽂𑽚𓑀𓑇-𓑕𖄞-𖫰𖄯-𖫴𖬰-𖬶𖽏𖽑-𖾇𖾏-𖾒𖿤𖿰-𖿱𛲝-𛲞𜼀-𜼭𜼰-𜽆𝅥-𝅩𝅭-𝅲𝅻-𝆂𝆅-𝆋𝆪-𝆭𝉂-𝉄𝨀-𝨶𝨻-𝩬𝩵𝪄𝪛-𝪟𝪡-𝪯𞀀-𞀆𞀈-𞀘𞀛-𞀡𞀣-𞀤𞀦-𞀪𞂏𞄰-𞄶𞊮𞋬-𞋯𞓬-𞓯𞗮-𞗯𞛣𞛦𞛮-𞛯𞛵𞣐-𞣖𞥄-𞥊󠄀-󠇯]', '', 'g'), U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff') COLLATE "en-US-x-icu");
$$;

CREATE FUNCTION public.staaash_lock_folder_size_hierarchy() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('staaash:folder-totals:hierarchy', 0));
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_protect_storage_usage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."committedStorageBytes" := 0;
  ELSIF pg_trigger_depth() = 1 AND NEW."committedStorageBytes" IS NOT NULL
    AND NEW."committedStorageBytes" IS DISTINCT FROM OLD."committedStorageBytes" THEN
    RAISE EXCEPTION 'Committed storage usage is maintained by file metadata';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.staaash_rebuild_folder_sizes(target_ids text[]) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF COALESCE(array_length(target_ids, 1), 0) = 0 THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('staaash:folder-totals:hierarchy', 0));
  PERFORM id FROM "Folder" WHERE id = ANY(target_ids) ORDER BY id FOR NO KEY UPDATE;
  WITH RECURSIVE tree(root_id, id) AS (
    SELECT id, id FROM "Folder" WHERE id = ANY(target_ids) AND "deletedAt" IS NULL
    UNION
    SELECT tree.root_id, child.id FROM tree JOIN "Folder" child ON child."parentId" = tree.id
    WHERE child."deletedAt" IS NULL
  ), totals AS (
    SELECT tree.root_id, SUM(file."sizeBytes") AS bytes FROM tree
    JOIN "File" file ON file."folderId" = tree.id AND file."deletedAt" IS NULL
    GROUP BY tree.root_id
  )
  UPDATE "Folder" folder SET "treeSizeBytes" = COALESCE(totals.bytes, 0)
  FROM (SELECT id FROM "Folder" WHERE id = ANY(target_ids)) targets
  LEFT JOIN totals ON totals.root_id = targets.id
  WHERE folder.id = targets.id;
END $$;

CREATE FUNCTION public.staaash_refresh_changed_folder_sizes(before_nodes jsonb, changed_ids text[]) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE targets TEXT[];
BEGIN
  IF COALESCE(array_length(changed_ids, 1), 0) = 0 THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('staaash:folder-totals:hierarchy', 0));
  WITH RECURSIVE before_parents AS MATERIALIZED (
    SELECT jsonb_object_agg(node->>'id', node->'parentId') AS nodes
    FROM jsonb_array_elements(before_nodes) node
  ), ancestors(id) AS (
    SELECT unnest(changed_ids)
    UNION
    SELECT parents.parent_id FROM ancestors CROSS JOIN before_parents JOIN LATERAL (
      SELECT before_parents.nodes->>ancestors.id AS parent_id
      UNION SELECT "parentId" FROM "Folder" WHERE id = ancestors.id
    ) parents ON parents.parent_id IS NOT NULL
  ) SELECT array_agg(id) INTO targets FROM ancestors;

  PERFORM id FROM "Folder" WHERE id = ANY(targets) ORDER BY id FOR NO KEY UPDATE;
  WITH RECURSIVE before_rows AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(before_nodes)
      AS node(id TEXT, "parentId" TEXT, "deletedAt" TIMESTAMP, "treeSizeBytes" BIGINT)
  ), snapshot AS MATERIALIZED (
    SELECT selected.id,
      CASE WHEN before.id IS NOT NULL THEN before."parentId" ELSE current."parentId" END AS parent_id,
      CASE WHEN before.id IS NOT NULL THEN before."deletedAt" ELSE current."deletedAt" END AS deleted_at,
      COALESCE(before."treeSizeBytes", current."treeSizeBytes") AS bytes
    FROM unnest(targets) AS selected(id)
    LEFT JOIN before_rows before ON before.id = selected.id
    LEFT JOIN "Folder" current ON current.id = selected.id
    WHERE before.id IS NOT NULL OR current.id IS NOT NULL
  ), old_reach(root_id, id) AS (
    SELECT id, id FROM snapshot WHERE deleted_at IS NULL
    UNION
    SELECT old_reach.root_id, child.id FROM old_reach
    JOIN snapshot child ON child.parent_id = old_reach.id AND child.deleted_at IS NULL
  ), old_cycles AS MATERIALIZED (
    SELECT DISTINCT old_reach.root_id AS id FROM old_reach
    JOIN snapshot root ON root.id = old_reach.root_id AND root.parent_id = old_reach.id
  ), old_children AS (
    SELECT parent_id, SUM(bytes) AS bytes FROM snapshot
    WHERE deleted_at IS NULL GROUP BY parent_id
  ), detached_root AS MATERIALIZED (
    -- A cascading delete can unlink the surviving nodes of an old cycle.
    SELECT EXISTS (
      SELECT 1 FROM "Folder" current
      WHERE current.id = ANY(targets) AND current."parentId" IS NULL AND NOT current."isFilesRoot"
        AND NOT EXISTS (SELECT 1 FROM before_rows WHERE id = current.id)
        AND EXISTS (SELECT 1 FROM before_rows deleted WHERE NOT EXISTS (SELECT 1 FROM "Folder" WHERE id = deleted.id))
    ) AS needs_scan
  ), direct_nodes AS MATERIALIZED (
    SELECT current.id FROM "Folder" current JOIN snapshot before ON before.id = current.id
    WHERE current."deletedAt" IS NULL AND (
      before.deleted_at IS NOT NULL OR current.id IN (SELECT id FROM old_cycles)
      OR (SELECT needs_scan FROM detached_root)
    )
  ), direct_files AS MATERIALIZED (
    SELECT file."folderId" AS id, SUM(file."sizeBytes") AS bytes FROM "File" file
    WHERE EXISTS (SELECT 1 FROM direct_nodes)
      AND file."folderId" = ANY(ARRAY(SELECT id FROM direct_nodes)) AND file."deletedAt" IS NULL
    GROUP BY file."folderId"
  ), outside_children AS MATERIALIZED (
    SELECT child."parentId" AS id, SUM(child."treeSizeBytes") AS bytes FROM "Folder" child
    WHERE EXISTS (SELECT 1 FROM direct_nodes)
      AND child."parentId" = ANY(ARRAY(SELECT id FROM direct_nodes))
      AND child."deletedAt" IS NULL AND NOT child.id = ANY(targets)
    GROUP BY child."parentId"
  ), base AS MATERIALIZED (
    SELECT current.id, current."parentId" AS parent_id,
      CASE WHEN direct.id IS NOT NULL
        THEN COALESCE(files.bytes, 0) + COALESCE(outside.bytes, 0)
        ELSE before.bytes - COALESCE(children.bytes, 0)
      END AS bytes
    FROM "Folder" current JOIN snapshot before ON before.id = current.id
    LEFT JOIN old_children children ON children.parent_id = current.id
    LEFT JOIN direct_nodes direct ON direct.id = current.id
    LEFT JOIN direct_files files ON files.id = current.id
    LEFT JOIN outside_children outside ON outside.id = current.id
    WHERE current."deletedAt" IS NULL
  ), tree(root_id, id) AS (
    SELECT id, id FROM base
    UNION
    SELECT tree.root_id, child.id FROM tree JOIN base child ON child.parent_id = tree.id
  ), totals AS (
    SELECT tree.root_id, SUM(base.bytes) AS bytes FROM tree JOIN base ON base.id = tree.id GROUP BY tree.root_id
  )
  UPDATE "Folder" folder SET "treeSizeBytes" = COALESCE(totals.bytes, 0)
  FROM unnest(targets) AS selected(id) LEFT JOIN totals ON totals.root_id = selected.id
  WHERE folder.id = selected.id;
END $$;

CREATE FUNCTION public.staaash_remove_file_folder_sizes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE changes JSONB;
BEGIN
  SELECT jsonb_agg(delta) INTO changes FROM (
    SELECT "folderId" AS folder_id, -SUM("sizeBytes") AS bytes FROM old_files
    WHERE "deletedAt" IS NULL AND "folderId" IS NOT NULL GROUP BY "folderId"
  ) delta;
  PERFORM staaash_apply_folder_size_deltas(COALESCE(changes, '[]'::jsonb));
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_remove_file_storage_usage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE delta RECORD;
BEGIN
  FOR delta IN SELECT "ownerUserId", SUM("sizeBytes") AS bytes FROM old_files GROUP BY "ownerUserId" ORDER BY "ownerUserId" LOOP
    UPDATE "User" SET "committedStorageBytes" = "committedStorageBytes" - delta.bytes
      WHERE id = delta."ownerUserId" AND "committedStorageBytes" IS NOT NULL;
    IF NOT FOUND AND EXISTS (SELECT 1 FROM "User" WHERE id = delta."ownerUserId") THEN
      RAISE EXCEPTION 'Committed storage usage is unavailable';
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_reparent_folder_sizes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE before_nodes JSONB; changed_ids TEXT[];
BEGIN
  SELECT array_agg(before.id) INTO changed_ids
  FROM old_folders before JOIN new_folders after USING (id)
  WHERE before."parentId" IS DISTINCT FROM after."parentId" OR before."deletedAt" IS DISTINCT FROM after."deletedAt";
  IF changed_ids IS NULL THEN RETURN NULL; END IF;
  SELECT jsonb_agg(to_jsonb(before)) INTO before_nodes FROM old_folders before;
  PERFORM staaash_refresh_changed_folder_sizes(before_nodes, changed_ids);
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW."updatedAt" := now();
  RETURN NEW;
END $$;

CREATE FUNCTION public.staaash_share_link_received() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE "ShareLink"
  SET "receivedFiles" = "receivedFiles" + 1,
      "receivedBytes" = "receivedBytes" + NEW."totalSizeBytes",
      "lastReceivedAt" = COALESCE(NEW."terminalAt", CURRENT_TIMESTAMP)
  WHERE "id" = NEW."shareLinkId";
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_sync_file_search_name() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW."searchName" := public.unaccent(lower(NEW."originalName"));
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.staaash_sync_file_text_words() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  keep integer := length(NEW."text");
BEGIN
  LOOP
    BEGIN
      NEW."words" := staaash_text_vector(left(NEW."text", keep));
      EXIT;
    EXCEPTION WHEN program_limit_exceeded THEN
      keep := keep / 2;
      NEW."text" := left(NEW."text", keep);
      NEW."truncated" := true;
    END;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.staaash_text_clean(input text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT regexp_replace(input, '[!-/:-@[-`{-~]+', ' ', 'g')
$$;

CREATE FUNCTION public.staaash_text_query(words text, phrases text[]) RETURNS tsquery
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  -- A cast, not to_tsquery, which would split a lexeme again.
  SELECT CASE WHEN count(*) > 0 THEN string_agg(part, ' & ')::tsquery END
  FROM (
    -- unaccent turns letters like the okina in Hawaiʻi into an apostrophe.
    SELECT '''' || replace(replace(lexeme, '\', '\\'), '''', '''''') || ''':*' AS part
    FROM unnest(tsvector_to_array(staaash_text_vector(words))) lexeme
    WHERE length(lexeme) > 1
    UNION ALL
    SELECT '(' || query::text || ')'
    FROM unnest(phrases) phrase,
      phraseto_tsquery('public.staaash_text', staaash_text_clean(phrase)) query
    WHERE numnode(query) > 0
  ) parts
$$;

CREATE FUNCTION public.staaash_text_vector(input text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT to_tsvector('public.staaash_text', staaash_text_clean(input))
$$;

CREATE FUNCTION public.staaash_touch_file_folders() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE ids TEXT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT "folderId") INTO ids FROM new_files WHERE "deletedAt" IS NULL;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT "folderId") INTO ids FROM old_files WHERE "deletedAt" IS NULL;
  ELSE
    WITH changed AS (
      SELECT before."folderId" AS old_id, before."deletedAt" AS old_deleted,
        after."folderId" AS new_id, after."deletedAt" AS new_deleted
      FROM old_files before JOIN new_files after USING (id)
      WHERE (before."folderId", before."originalName", before."deletedAt", before."sizeBytes", before."contentChecksum", before."clientModifiedAt", before."mimeType")
        IS DISTINCT FROM (after."folderId", after."originalName", after."deletedAt", after."sizeBytes", after."contentChecksum", after."clientModifiedAt", after."mimeType")
    )
    SELECT array_agg(DISTINCT folder_id) INTO ids FROM (
      SELECT old_id FROM changed WHERE old_deleted IS NULL
      UNION SELECT new_id FROM changed WHERE new_deleted IS NULL
    ) touched(folder_id);
  END IF;
  PERFORM staaash_touch_folder_ancestors(ids);
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_touch_folder_ancestors(folder_ids text[]) RETURNS void
    LANGUAGE plpgsql
    AS $$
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

CREATE FUNCTION public.staaash_touch_parent_folders() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE ids TEXT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT "parentId") INTO ids FROM new_folders WHERE "deletedAt" IS NULL;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT "parentId") INTO ids FROM old_folders WHERE "deletedAt" IS NULL;
  ELSE
    WITH changed AS (
      SELECT before."parentId" AS old_id, before."deletedAt" AS old_deleted,
        after."parentId" AS new_id, after."deletedAt" AS new_deleted
      FROM old_folders before JOIN new_folders after USING (id)
      WHERE (before."parentId", before.name, before."deletedAt")
        IS DISTINCT FROM (after."parentId", after.name, after."deletedAt")
    )
    SELECT array_agg(DISTINCT folder_id) INTO ids FROM (
      SELECT old_id FROM changed WHERE old_deleted IS NULL
      UNION SELECT new_id FROM changed WHERE new_deleted IS NULL
    ) touched(folder_id);
  END IF;
  PERFORM staaash_touch_folder_ancestors(ids);
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_truncate_file_storage_usage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE "User" SET "committedStorageBytes" = 0;
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_truncate_folder_sizes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE "Folder" SET "treeSizeBytes" = 0;
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_update_file_folder_sizes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE changes JSONB;
BEGIN
  SELECT jsonb_agg(delta) INTO changes FROM (
    SELECT folder_id, SUM(bytes) AS bytes FROM (
      SELECT "folderId" AS folder_id, "sizeBytes" AS bytes FROM new_files WHERE "deletedAt" IS NULL
      UNION ALL
      SELECT "folderId", -"sizeBytes" FROM old_files WHERE "deletedAt" IS NULL
    ) changed WHERE folder_id IS NOT NULL GROUP BY folder_id HAVING SUM(bytes) <> 0
  ) delta;
  PERFORM staaash_apply_folder_size_deltas(COALESCE(changes, '[]'::jsonb));
  RETURN NULL;
END $$;

CREATE FUNCTION public.staaash_update_file_storage_usage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE delta RECORD;
BEGIN
  FOR delta IN
    SELECT "ownerUserId", SUM(bytes) AS bytes FROM (
      SELECT "ownerUserId", "sizeBytes" AS bytes FROM new_files
      UNION ALL SELECT "ownerUserId", -"sizeBytes" AS bytes FROM old_files
    ) changes GROUP BY "ownerUserId" HAVING SUM(bytes) <> 0 ORDER BY "ownerUserId"
  LOOP
    UPDATE "User" SET "committedStorageBytes" = "committedStorageBytes" + delta.bytes
      WHERE id = delta."ownerUserId" AND "committedStorageBytes" IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Committed storage usage is unavailable'; END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE TEXT SEARCH CONFIGURATION public.staaash_text (
    PARSER = pg_catalog."default" );

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR asciiword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR word WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR numword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR email WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR url WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR host WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR sfloat WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR version WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR hword_numpart WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR hword_part WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR hword_asciipart WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR numhword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR asciihword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR hword WITH public.unaccent, simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR url_path WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR file WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR "float" WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR "int" WITH simple;

ALTER TEXT SEARCH CONFIGURATION public.staaash_text
    ADD MAPPING FOR uint WITH simple;

CREATE TABLE public."BackgroundJob" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    kind text NOT NULL,
    "queueName" text DEFAULT 'default'::text NOT NULL,
    priority integer DEFAULT 0 NOT NULL,
    status public."JobStatus" DEFAULT 'queued'::public."JobStatus" NOT NULL,
    "payloadJson" jsonb NOT NULL,
    "progressJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "dedupeKey" text,
    "runAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lockedAt" timestamp(3) with time zone,
    "lockedBy" text,
    "leaseExpiresAt" timestamp(3) with time zone,
    "timeoutAt" timestamp(3) with time zone,
    "startedAt" timestamp(3) with time zone,
    "completedAt" timestamp(3) with time zone,
    "cancelledAt" timestamp(3) with time zone,
    "cancelledByUserId" text,
    "attemptCount" integer DEFAULT 0 NOT NULL,
    "maxAttempts" integer DEFAULT 5 NOT NULL,
    "lastError" text,
    "errorCode" text,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."BackgroundJobEvent" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "jobId" text NOT NULL,
    type text NOT NULL,
    message text,
    "metadataJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "workerId" text,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."BackupDrive" (
    name text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    "driveId" text,
    status text NOT NULL,
    "freeBytes" bigint,
    "totalBytes" bigint,
    "usedBytes" bigint,
    "neededBytes" bigint,
    "sameDisk" boolean DEFAULT false NOT NULL,
    "backupsJson" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "lastError" text,
    "lastFailedAt" timestamp(3) with time zone,
    "checkedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "BackupDrive_status_check" CHECK ((status = ANY (ARRAY['ready'::text, 'missing'::text, 'unsupported'::text, 'unreadable'::text])))
);

CREATE TABLE public."DeviceAuthCode" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "codeHash" text NOT NULL,
    kind text NOT NULL,
    "userId" text NOT NULL,
    "sessionId" text,
    "codeChallenge" text,
    "redirectUri" text,
    "deviceName" text,
    "expiresAt" timestamp(3) with time zone NOT NULL,
    "usedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."FavoriteFile" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    "fileId" text NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "quickAccessPinnedAt" timestamp(3) with time zone
);

CREATE TABLE public."FavoriteFolder" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    "folderId" text NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "quickAccessPinnedAt" timestamp(3) with time zone
);

CREATE TABLE public."File" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "ownerUserId" text NOT NULL,
    "folderId" text,
    "originalName" text NOT NULL,
    "storageKey" text NOT NULL,
    "storageStatus" public."FileStorageStatus" DEFAULT 'available'::public."FileStorageStatus" NOT NULL,
    "storageCheckedAt" timestamp(3) with time zone,
    "storageMissingAt" timestamp(3) with time zone,
    "mimeType" text NOT NULL,
    "sizeBytes" bigint NOT NULL,
    "contentChecksum" text,
    "deletedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "storageRevision" integer DEFAULT 0 NOT NULL,
    "trashEntryId" text,
    "searchName" text DEFAULT ''::text NOT NULL,
    "clientModifiedAt" timestamp(3) with time zone,
    "modifiedAt" timestamp(3) with time zone GENERATED ALWAYS AS (COALESCE("clientModifiedAt", "updatedAt")) NOT NULL,
    "keptChecksum" text,
    "storageDamagedAt" timestamp(3) with time zone
);

CREATE TABLE public."FileText" (
    "fileId" text NOT NULL,
    "ownerUserId" text NOT NULL,
    "sourceChecksum" text,
    "sourceSize" bigint,
    status public."FileTextStatus" NOT NULL,
    source text,
    text text DEFAULT ''::text NOT NULL,
    words tsvector,
    truncated boolean DEFAULT false NOT NULL,
    "ocrPages" integer[],
    "ocrDone" integer DEFAULT 0 NOT NULL,
    "ocrLanguages" text[],
    error text,
    "wantedAt" timestamp(3) with time zone,
    "readAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."FileVersion" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "fileId" text NOT NULL,
    "ownerUserId" text NOT NULL,
    "storageKey" text NOT NULL,
    "mimeType" text NOT NULL,
    "sizeBytes" bigint NOT NULL,
    "contentChecksum" text NOT NULL,
    "clientModifiedAt" timestamp(3) with time zone,
    "savedAt" timestamp(3) with time zone NOT NULL,
    "storageRevision" integer DEFAULT 0 NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "editSessionId" text,
    "keptUntilDeleted" boolean DEFAULT false NOT NULL
);

CREATE TABLE public."Folder" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "ownerUserId" text NOT NULL,
    "parentId" text,
    name text NOT NULL,
    "isFilesRoot" boolean DEFAULT false NOT NULL,
    "deletedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "modifiedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP CONSTRAINT "Folder_updatedAt_not_null" NOT NULL,
    "storageRevision" integer DEFAULT 0 NOT NULL,
    "trashEntryId" text,
    color text,
    icon text,
    "treeSizeBytes" bigint DEFAULT 0 NOT NULL,
    "isLockedRoot" boolean DEFAULT false NOT NULL,
    locked boolean DEFAULT false NOT NULL,
    CONSTRAINT "Folder_treeSizeBytes_nonnegative" CHECK (("treeSizeBytes" >= 0))
);

CREATE TABLE public."Instance" (
    id text DEFAULT 'singleton'::text NOT NULL,
    name text NOT NULL,
    "authSecret" text,
    "setupCompletedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastUpdateCheckAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "storageProtocolVersion" integer DEFAULT 2 NOT NULL,
    "updateCheckError" text,
    "updateReleases" jsonb,
    "changesStartAt" bigint DEFAULT 0 NOT NULL,
    "filesFolderId" text
);

CREATE TABLE public."MediaDerivative" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "fileId" text NOT NULL,
    kind text NOT NULL,
    profile text NOT NULL,
    status text NOT NULL,
    "storageKey" text,
    "mimeType" text,
    "sizeBytes" bigint,
    width integer,
    height integer,
    "durationSeconds" double precision,
    "videoCodec" text,
    "audioCodec" text,
    error text,
    "lastViewedAt" timestamp(3) with time zone,
    "lastSharedAt" timestamp(3) with time zone,
    "generatedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "storageRevision" integer DEFAULT 0 NOT NULL,
    "generationJobId" text
);

CREATE TABLE public."Passkey" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    "credentialId" text NOT NULL,
    "publicKey" text NOT NULL,
    counter bigint NOT NULL,
    transports text[] NOT NULL,
    host text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastUsedAt" timestamp(3) with time zone
);

CREATE TABLE public."PasswordTry" (
    key text NOT NULL,
    tries integer NOT NULL,
    "retryAt" timestamp(3) with time zone,
    "triedAt" timestamp(3) with time zone NOT NULL
);

CREATE TABLE public."RecentFile" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    "fileId" text NOT NULL,
    "lastInteractedAt" timestamp(3) with time zone NOT NULL,
    "lastAction" public."RecentAction"
);

CREATE TABLE public."RecentFolder" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    "folderId" text NOT NULL,
    "lastInteractedAt" timestamp(3) with time zone NOT NULL,
    "lastAction" public."RecentAction"
);

CREATE TABLE public."RestoreReconciliationRun" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    status public."RestoreReconciliationStatus" DEFAULT 'queued'::public."RestoreReconciliationStatus" NOT NULL,
    "triggeredByUserId" text,
    "backgroundJobId" text,
    "startedAt" timestamp(3) with time zone,
    "completedAt" timestamp(3) with time zone,
    "missingOriginalCount" integer DEFAULT 0 NOT NULL,
    "orphanedStorageCount" integer DEFAULT 0 NOT NULL,
    "detailsJson" jsonb,
    "lastError" text,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."Session" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    "tokenHash" text NOT NULL,
    "expiresAt" timestamp(3) with time zone NOT NULL,
    "revokedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "userAgent" text,
    "ipAddress" text,
    "lastSeenAt" timestamp(3) with time zone,
    "deviceName" text,
    "deviceSessionId" text,
    "keyUse" text,
    "keyReadOnly" boolean DEFAULT false NOT NULL,
    "keyFolderId" text,
    "keyNoEnd" boolean DEFAULT false NOT NULL,
    "lockedUntil" timestamp(3) with time zone,
    "lockedResetUntil" timestamp(3) with time zone,
    "viaOidc" boolean DEFAULT false NOT NULL
);

CREATE TABLE public."ShareLink" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "createdByUserId" text NOT NULL,
    "targetType" public."ShareTargetType" NOT NULL,
    "fileId" text,
    "folderId" text,
    "tokenLookupKey" text NOT NULL,
    "tokenHash" text NOT NULL,
    "passwordHash" text,
    "downloadDisabled" boolean DEFAULT false NOT NULL,
    "expiresAt" timestamp(3) with time zone NOT NULL,
    "revokedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    access public."ShareAccess" DEFAULT 'view'::public."ShareAccess" NOT NULL,
    "uploadTitle" text,
    "uploadNote" text,
    "senderName" public."ShareSenderName" DEFAULT 'optional'::public."ShareSenderName" NOT NULL,
    "uploadLimitBytes" bigint,
    "receivedFiles" integer DEFAULT 0 NOT NULL,
    "receivedBytes" bigint DEFAULT 0 NOT NULL,
    "lastReceivedAt" timestamp(3) with time zone,
    label text
);

CREATE TABLE public."StorageChange" (
    seq bigint NOT NULL,
    "ownerUserId" text NOT NULL,
    "mutationId" text,
    kind text NOT NULL,
    "itemType" text NOT NULL,
    "itemId" text NOT NULL,
    "parentId" text,
    "previousParentId" text,
    path text NOT NULL,
    "previousPath" text,
    name text NOT NULL,
    "sizeBytes" bigint,
    "contentChecksum" text,
    "storageRevision" integer NOT NULL,
    "clientModifiedAt" timestamp(3) with time zone,
    "originDeviceId" text,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    reason text
);

CREATE SEQUENCE public."StorageChange_seq_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public."StorageChange_seq_seq" OWNED BY public."StorageChange".seq;

CREATE TABLE public."StorageMutation" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "parentId" text,
    kind text NOT NULL,
    status text NOT NULL,
    "ownerUserId" text NOT NULL,
    "idempotencyKey" text,
    "requestHash" text,
    "intentJson" jsonb NOT NULL,
    "resultJson" jsonb,
    "leaseOwner" text,
    "leaseToken" bigint DEFAULT 0 NOT NULL,
    "leaseExpiresAt" timestamp(3) with time zone,
    "attemptCount" integer DEFAULT 0 NOT NULL,
    "lastAttemptAt" timestamp(3) with time zone,
    "nextAttemptAt" timestamp(3) with time zone,
    "lastError" text,
    "metadataCommittedAt" timestamp(3) with time zone,
    "completedAt" timestamp(3) with time zone,
    "recoveryRequiredAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "reservedBytes" bigint,
    "originDeviceId" text,
    "claimFailureCount" integer DEFAULT 0 NOT NULL,
    "metadataOperationsApplied" integer DEFAULT 0 NOT NULL,
    "reviewJson" jsonb,
    "reviewedAt" timestamp(3) with time zone,
    "reviewNoticeSeenAt" timestamp(3) with time zone,
    CONSTRAINT "StorageMutation_status_check" CHECK ((status = ANY (ARRAY['preparing'::text, 'prepared'::text, 'running'::text, 'metadata_committed'::text, 'finalizing'::text, 'succeeded'::text, 'aborted'::text, 'retrying'::text, 'recovery_required'::text])))
);

CREATE TABLE public."StorageMutationEntity" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "mutationId" text NOT NULL,
    "entityType" text NOT NULL,
    "entityId" text NOT NULL,
    "preRevision" integer NOT NULL,
    "postRevision" integer NOT NULL,
    "beforeJson" jsonb,
    "afterJson" jsonb,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."StorageMutationOperation" (
    "mutationId" text NOT NULL,
    ordinal integer NOT NULL,
    operation jsonb NOT NULL
);

CREATE TABLE public."StorageMutationResource" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "resourceKey" text NOT NULL,
    "mutationId" text NOT NULL,
    "fenceToken" bigint NOT NULL,
    "acquiredAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "releasedAt" timestamp(3) with time zone
);

CREATE TABLE public."StorageMutationStep" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "mutationId" text NOT NULL,
    ordinal integer NOT NULL,
    action text NOT NULL,
    "sourceKey" text,
    "targetKey" text,
    "expectedNodeType" text,
    "expectedSizeBytes" bigint,
    "expectedChecksum" text,
    "treeManifestDigest" text,
    status text DEFAULT 'pending'::text NOT NULL,
    "attemptCount" integer DEFAULT 0 NOT NULL,
    "lastError" text,
    "appliedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expectedFileStat" text,
    CONSTRAINT "StorageMutationStep_action_check" CHECK ((action = ANY (ARRAY['mkdir'::text, 'rename'::text, 'delete_file'::text, 'delete_tree'::text, 'remove_empty_directory'::text, 'set_aside'::text, 'remove_empty_tree'::text]))),
    CONSTRAINT "StorageMutationStep_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'applied'::text])))
);

CREATE TABLE public."StorageUsedKey" (
    key uuid NOT NULL
);

CREATE TABLE public."SystemSettings" (
    id text DEFAULT 'singleton'::text NOT NULL,
    "sessionMaxAgeDays" integer DEFAULT 30 NOT NULL,
    "maxUploadBytes" bigint DEFAULT '10737418240'::bigint NOT NULL,
    "uploadTimeoutMinutes" integer DEFAULT 60 NOT NULL,
    "uploadStagingRetentionHours" integer DEFAULT 2 NOT NULL,
    "workerHeartbeatMaxAgeSeconds" integer DEFAULT 120 NOT NULL,
    "updateCheckRepository" text DEFAULT 'itsmeares/staaash'::text NOT NULL,
    "timeZone" text DEFAULT 'UTC'::text NOT NULL,
    "maintenanceRunTime" text DEFAULT '02:00'::text NOT NULL,
    "mediaPreviewEnabled" boolean DEFAULT true NOT NULL,
    "mediaPreviewGenerateOnUpload" boolean DEFAULT false NOT NULL,
    "mediaPreviewThresholdBytes" bigint DEFAULT 367001600 NOT NULL,
    "mediaPreviewRetentionDays" integer DEFAULT 14 NOT NULL,
    "mediaPreviewMaxHeight" integer DEFAULT 1080 NOT NULL,
    "zipArchiveRetentionDays" integer DEFAULT 7 NOT NULL,
    "mediaPreviewCrf" integer DEFAULT 22 NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "resumableMaxReservedBytesPerUser" bigint DEFAULT '21474836480'::bigint NOT NULL,
    "resumableMaxReservedBytesInstance" bigint DEFAULT '107374182400'::bigint NOT NULL,
    "mediaPreviewGenerateOnFirstView" boolean DEFAULT true NOT NULL,
    "mediaPreviewGenerateOnShare" boolean DEFAULT true NOT NULL,
    "updateCheckEnabled" boolean DEFAULT true NOT NULL,
    "updateChannel" text,
    "mediaThumbnailsEnabled" boolean DEFAULT true NOT NULL,
    "ocrMode" text,
    "ocrLanguages" text[] DEFAULT ARRAY['eng'::text],
    "fileVersionRetentionDays" integer DEFAULT 30 NOT NULL,
    "trashRetentionDays" integer DEFAULT 30 NOT NULL,
    "backupWeekdays" integer[] DEFAULT '{0,1,2,3,4,5,6}'::integer[] NOT NULL,
    "backupRunTime" text DEFAULT '03:00'::text NOT NULL,
    "backupKeep" integer DEFAULT 7 NOT NULL,
    "requireTwoStep" boolean DEFAULT false NOT NULL,
    CONSTRAINT "SystemSettings_resumable_byte_limits_check" CHECK ((("resumableMaxReservedBytesPerUser" >= "maxUploadBytes") AND ("resumableMaxReservedBytesInstance" >= "resumableMaxReservedBytesPerUser")))
);

CREATE TABLE public."TrashEntry" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "ownerUserId" text NOT NULL,
    "rootKind" text NOT NULL,
    "rootEntityId" text NOT NULL,
    "deletedAt" timestamp(3) with time zone NOT NULL,
    "storageRootKey" text,
    "treeManifestDigest" text,
    "layoutVersion" text NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    locked boolean DEFAULT false NOT NULL,
    CONSTRAINT "TrashEntry_layoutVersion_check" CHECK (("layoutVersion" = ANY (ARRAY['legacy'::text, 'isolated'::text]))),
    CONSTRAINT "TrashEntry_rootKind_check" CHECK (("rootKind" = ANY (ARRAY['file'::text, 'folder'::text])))
);

CREATE TABLE public."UploadChunk" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "sessionId" text NOT NULL,
    "chunkIndex" integer NOT NULL,
    "startByte" bigint NOT NULL,
    "endByte" bigint NOT NULL,
    "sizeBytes" bigint NOT NULL,
    "completedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."UploadSession" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "ownerUserId" text NOT NULL,
    "folderId" text,
    "originalName" text NOT NULL,
    "mimeType" text NOT NULL,
    "totalSizeBytes" bigint NOT NULL,
    "receivedBytes" bigint DEFAULT 0 NOT NULL,
    "expectedChecksum" text,
    "tmpPath" text NOT NULL,
    "conflictStrategy" text NOT NULL,
    status text NOT NULL,
    "expiresAt" timestamp(3) with time zone NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "protocolVersion" integer DEFAULT 1 NOT NULL,
    "chunkSizeBytes" bigint,
    "terminalAt" timestamp(3) with time zone,
    "stagingReleasedAt" timestamp(3) with time zone,
    "cleanupAttemptCount" integer DEFAULT 0 NOT NULL,
    "cleanupLastAttemptAt" timestamp(3) with time zone,
    "cleanupLastError" text,
    "committedFileId" text,
    "storageMutationId" text,
    "clientModifiedAt" timestamp(3) with time zone,
    "shareLinkId" text,
    "idempotencyKey" text,
    "requestHash" text,
    CONSTRAINT "UploadSession_chunkSizeBytes_positive_check" CHECK ((("chunkSizeBytes" IS NULL) OR ("chunkSizeBytes" > 0))),
    CONSTRAINT "UploadSession_cleanupAttemptCount_nonnegative_check" CHECK (("cleanupAttemptCount" >= 0)),
    CONSTRAINT "UploadSession_committedFile_status_check" CHECK ((("committedFileId" IS NULL) OR (status = 'completed'::text))),
    CONSTRAINT "UploadSession_protocolVersion_positive_check" CHECK (("protocolVersion" >= 1)),
    CONSTRAINT "UploadSession_receivedBytes_range_check" CHECK ((("receivedBytes" >= 0) AND ("receivedBytes" <= "totalSizeBytes"))),
    CONSTRAINT "UploadSession_status_check" CHECK ((status = ANY (ARRAY['allocating'::text, 'created'::text, 'receiving'::text, 'committing'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'expired'::text]))),
    CONSTRAINT "UploadSession_terminalAt_status_check" CHECK ((((status = ANY (ARRAY['allocating'::text, 'created'::text, 'receiving'::text, 'committing'::text])) AND ("terminalAt" IS NULL)) OR ((status = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text, 'expired'::text])) AND ("terminalAt" IS NOT NULL)))),
    CONSTRAINT "UploadSession_totalSizeBytes_nonnegative_check" CHECK (("totalSizeBytes" >= 0))
);

CREATE TABLE public."User" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    email text NOT NULL,
    "displayName" text,
    "avatarUrl" text,
    "passwordHash" text,
    "storageLimitBytes" bigint,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "storageId" text NOT NULL,
    "isOwner" boolean DEFAULT false NOT NULL,
    "isAdmin" boolean DEFAULT false NOT NULL,
    "passwordChangeRequiredAt" timestamp(3) with time zone,
    "temporaryPasswordIssuedAt" timestamp(3) with time zone,
    "temporaryPasswordIssuedByUserId" text,
    "committedStorageBytes" bigint DEFAULT 0,
    "oidcIssuer" text,
    "oidcSubject" text,
    "lockedPinHash" text,
    "lockedPinClearedAt" timestamp(3) with time zone,
    "disabledAt" timestamp(3) with time zone,
    "deletingAt" timestamp(3) with time zone,
    "deleteStopJson" jsonb,
    "twoStepSecret" text,
    "twoStepLastSlot" integer,
    "recoveryCodeHashes" text[] DEFAULT ARRAY[]::text[] NOT NULL,
    CONSTRAINT "User_committedStorageBytes_nonnegative" CHECK (("committedStorageBytes" >= 0))
);

CREATE TABLE public."UserPreference" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    theme text DEFAULT 'system'::text NOT NULL,
    "timeZone" text DEFAULT 'UTC'::text NOT NULL,
    "showUpdateNotifications" boolean DEFAULT true NOT NULL,
    "onboardingCompletedAt" timestamp(3) with time zone,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "showFolderPreviews" boolean DEFAULT true NOT NULL,
    "startPage" text DEFAULT 'files'::text NOT NULL,
    "defaultView" text DEFAULT 'list'::text NOT NULL,
    "clockFormat" text DEFAULT '24h'::text NOT NULL,
    "showPinsInSidebar" boolean DEFAULT false NOT NULL,
    "showLockedInSidebar" boolean DEFAULT true NOT NULL
);

CREATE TABLE public."WorkerInstance" (
    id text NOT NULL,
    hostname text NOT NULL,
    pid integer NOT NULL,
    version text,
    "startedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastHeartbeatAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "stoppedAt" timestamp(3) with time zone,
    status text NOT NULL,
    "currentJobId" text,
    "metadataJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."ZipArchive" (
    id text DEFAULT (uuidv7())::text NOT NULL,
    "userId" text NOT NULL,
    "contentKey" text NOT NULL,
    "idsJson" jsonb NOT NULL,
    status text NOT NULL,
    "storageKey" text,
    "fileName" text,
    "sizeBytes" bigint,
    "fileCount" integer,
    error text,
    "expiresAt" timestamp(3) with time zone NOT NULL,
    "createdAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "storageRevision" integer DEFAULT 0 NOT NULL
);

CREATE TABLE public."_UserStorageMigration" (
    "userId" text NOT NULL,
    "oldUsername" text NOT NULL,
    "storageId" text NOT NULL,
    "migratedAt" timestamp(3) with time zone
);

ALTER TABLE ONLY public."StorageChange" ALTER COLUMN seq SET DEFAULT nextval('public."StorageChange_seq_seq"'::regclass);

ALTER TABLE ONLY public."BackgroundJobEvent"
    ADD CONSTRAINT "BackgroundJobEvent_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."BackgroundJob"
    ADD CONSTRAINT "BackgroundJob_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."BackupDrive"
    ADD CONSTRAINT "BackupDrive_pkey" PRIMARY KEY (name);

ALTER TABLE ONLY public."DeviceAuthCode"
    ADD CONSTRAINT "DeviceAuthCode_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FavoriteFile"
    ADD CONSTRAINT "FavoriteFile_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FavoriteFolder"
    ADD CONSTRAINT "FavoriteFolder_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FileText"
    ADD CONSTRAINT "FileText_pkey" PRIMARY KEY ("fileId");

ALTER TABLE ONLY public."FileVersion"
    ADD CONSTRAINT "FileVersion_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."File"
    ADD CONSTRAINT "File_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Folder"
    ADD CONSTRAINT "Folder_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Instance"
    ADD CONSTRAINT "Instance_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."MediaDerivative"
    ADD CONSTRAINT "MediaDerivative_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Passkey"
    ADD CONSTRAINT "Passkey_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PasswordTry"
    ADD CONSTRAINT "PasswordTry_pkey" PRIMARY KEY (key);

ALTER TABLE ONLY public."RecentFile"
    ADD CONSTRAINT "RecentFile_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RecentFolder"
    ADD CONSTRAINT "RecentFolder_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RestoreReconciliationRun"
    ADD CONSTRAINT "RestoreReconciliationRun_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ShareLink"
    ADD CONSTRAINT "ShareLink_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StorageChange"
    ADD CONSTRAINT "StorageChange_pkey" PRIMARY KEY (seq);

ALTER TABLE ONLY public."StorageMutationEntity"
    ADD CONSTRAINT "StorageMutationEntity_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StorageMutationOperation"
    ADD CONSTRAINT "StorageMutationOperation_pkey" PRIMARY KEY ("mutationId", ordinal);

ALTER TABLE ONLY public."StorageMutationResource"
    ADD CONSTRAINT "StorageMutationResource_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StorageMutationStep"
    ADD CONSTRAINT "StorageMutationStep_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StorageMutation"
    ADD CONSTRAINT "StorageMutation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StorageUsedKey"
    ADD CONSTRAINT "StorageUsedKey_pkey" PRIMARY KEY (key);

ALTER TABLE ONLY public."SystemSettings"
    ADD CONSTRAINT "SystemSettings_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."TrashEntry"
    ADD CONSTRAINT "TrashEntry_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."UploadChunk"
    ADD CONSTRAINT "UploadChunk_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."UploadSession"
    ADD CONSTRAINT "UploadSession_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."UserPreference"
    ADD CONSTRAINT "UserPreference_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."User"
    ADD CONSTRAINT "User_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WorkerInstance"
    ADD CONSTRAINT "WorkerInstance_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ZipArchive"
    ADD CONSTRAINT "ZipArchive_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."_UserStorageMigration"
    ADD CONSTRAINT "_UserStorageMigration_pkey" PRIMARY KEY ("userId");

CREATE INDEX "BackgroundJobEvent_jobId_createdAt_idx" ON public."BackgroundJobEvent" USING btree ("jobId", "createdAt");

CREATE INDEX "BackgroundJobEvent_type_idx" ON public."BackgroundJobEvent" USING btree (type);

CREATE INDEX "BackgroundJob_kind_dedupeKey_status_idx" ON public."BackgroundJob" USING btree (kind, "dedupeKey", status);

CREATE INDEX "BackgroundJob_kind_status_runAt_idx" ON public."BackgroundJob" USING btree (kind, status, "runAt");

CREATE INDEX "BackgroundJob_lockedBy_leaseExpiresAt_idx" ON public."BackgroundJob" USING btree ("lockedBy", "leaseExpiresAt");

CREATE INDEX "BackgroundJob_status_queueName_priority_runAt_idx" ON public."BackgroundJob" USING btree (status, "queueName", priority, "runAt");

CREATE INDEX "BackgroundJob_status_runAt_idx" ON public."BackgroundJob" USING btree (status, "runAt");

CREATE UNIQUE INDEX "DeviceAuthCode_codeHash_key" ON public."DeviceAuthCode" USING btree ("codeHash");

CREATE INDEX "DeviceAuthCode_expiresAt_idx" ON public."DeviceAuthCode" USING btree ("expiresAt");

CREATE INDEX "FavoriteFile_userId_createdAt_idx" ON public."FavoriteFile" USING btree ("userId", "createdAt");

CREATE UNIQUE INDEX "FavoriteFile_userId_fileId_key" ON public."FavoriteFile" USING btree ("userId", "fileId");

CREATE INDEX "FavoriteFile_userId_quickAccessPinnedAt_idx" ON public."FavoriteFile" USING btree ("userId", "quickAccessPinnedAt");

CREATE INDEX "FavoriteFolder_userId_createdAt_idx" ON public."FavoriteFolder" USING btree ("userId", "createdAt");

CREATE UNIQUE INDEX "FavoriteFolder_userId_folderId_key" ON public."FavoriteFolder" USING btree ("userId", "folderId");

CREATE INDEX "FavoriteFolder_userId_quickAccessPinnedAt_idx" ON public."FavoriteFolder" USING btree ("userId", "quickAccessPinnedAt");

CREATE INDEX "FileText_owner_words_idx" ON public."FileText" USING gin ("ownerUserId", words);

CREATE INDEX "FileVersion_createdAt_idx" ON public."FileVersion" USING btree ("createdAt");

CREATE INDEX "FileVersion_fileId_createdAt_idx" ON public."FileVersion" USING btree ("fileId", "createdAt");

CREATE UNIQUE INDEX "FileVersion_storageKey_key" ON public."FileVersion" USING btree ("storageKey");

CREATE INDEX "File_live_folder_idx" ON public."File" USING btree ("folderId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "File_live_name_idx" ON public."File" USING btree ("ownerUserId", "folderId", "originalName") WHERE ("deletedAt" IS NULL);

CREATE INDEX "File_ownerUserId_folderId_deletedAt_idx" ON public."File" USING btree ("ownerUserId", "folderId", "deletedAt");

CREATE INDEX "File_ownerUserId_folderId_deletedAt_storageStatus_idx" ON public."File" USING btree ("ownerUserId", "folderId", "deletedAt", "storageStatus");

CREATE INDEX "File_searchName_trgm_idx" ON public."File" USING gin ("searchName" public.gin_trgm_ops) WHERE (("deletedAt" IS NULL) AND ("storageStatus" = 'available'::public."FileStorageStatus"));

CREATE UNIQUE INDEX "File_storageKey_key" ON public."File" USING btree ("storageKey");

CREATE INDEX "File_trashEntryId_idx" ON public."File" USING btree ("trashEntryId");

CREATE UNIQUE INDEX "Folder_one_locked_root_key" ON public."Folder" USING btree ("ownerUserId") WHERE "isLockedRoot";

CREATE INDEX "Folder_ownerUserId_deletedAt_modifiedAt_idx" ON public."Folder" USING btree ("ownerUserId", "deletedAt", "modifiedAt");

CREATE INDEX "Folder_ownerUserId_isFilesRoot_idx" ON public."Folder" USING btree ("ownerUserId", "isFilesRoot");

CREATE INDEX "Folder_ownerUserId_parentId_deletedAt_idx" ON public."Folder" USING btree ("ownerUserId", "parentId", "deletedAt");

CREATE UNIQUE INDEX "Folder_ownerUserId_parentId_name_active_key" ON public."Folder" USING btree ("ownerUserId", "parentId", name) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Folder_parentId_deletedAt_idx" ON public."Folder" USING btree ("parentId", "deletedAt");

CREATE INDEX "Folder_trashEntryId_idx" ON public."Folder" USING btree ("trashEntryId");

CREATE UNIQUE INDEX "MediaDerivative_fileId_kind_profile_key" ON public."MediaDerivative" USING btree ("fileId", kind, profile);

CREATE INDEX "MediaDerivative_status_updatedAt_idx" ON public."MediaDerivative" USING btree (status, "updatedAt");

CREATE UNIQUE INDEX "MediaDerivative_storageKey_key" ON public."MediaDerivative" USING btree ("storageKey");

CREATE UNIQUE INDEX "Passkey_credentialId_key" ON public."Passkey" USING btree ("credentialId");

CREATE INDEX "Passkey_userId_idx" ON public."Passkey" USING btree ("userId");

CREATE UNIQUE INDEX "RecentFile_userId_fileId_key" ON public."RecentFile" USING btree ("userId", "fileId");

CREATE INDEX "RecentFile_userId_lastInteractedAt_idx" ON public."RecentFile" USING btree ("userId", "lastInteractedAt");

CREATE UNIQUE INDEX "RecentFolder_userId_folderId_key" ON public."RecentFolder" USING btree ("userId", "folderId");

CREATE INDEX "RecentFolder_userId_lastInteractedAt_idx" ON public."RecentFolder" USING btree ("userId", "lastInteractedAt");

CREATE UNIQUE INDEX "RestoreReconciliationRun_backgroundJobId_key" ON public."RestoreReconciliationRun" USING btree ("backgroundJobId");

CREATE INDEX "RestoreReconciliationRun_createdAt_idx" ON public."RestoreReconciliationRun" USING btree ("createdAt");

CREATE INDEX "RestoreReconciliationRun_status_createdAt_idx" ON public."RestoreReconciliationRun" USING btree (status, "createdAt");

CREATE INDEX "Session_deviceSessionId_idx" ON public."Session" USING btree ("deviceSessionId");

CREATE UNIQUE INDEX "Session_tokenHash_key" ON public."Session" USING btree ("tokenHash");

CREATE INDEX "Session_userId_expiresAt_idx" ON public."Session" USING btree ("userId", "expiresAt");

CREATE INDEX "ShareLink_createdByUserId_revokedAt_expiresAt_idx" ON public."ShareLink" USING btree ("createdByUserId", "revokedAt", "expiresAt");

CREATE INDEX "ShareLink_fileId_idx" ON public."ShareLink" USING btree ("fileId");

CREATE INDEX "ShareLink_folderId_idx" ON public."ShareLink" USING btree ("folderId");

CREATE UNIQUE INDEX "ShareLink_tokenHash_key" ON public."ShareLink" USING btree ("tokenHash");

CREATE UNIQUE INDEX "ShareLink_tokenLookupKey_key" ON public."ShareLink" USING btree ("tokenLookupKey");

CREATE INDEX "StorageChange_createdAt_idx" ON public."StorageChange" USING btree ("createdAt");

CREATE INDEX "StorageChange_ownerUserId_seq_idx" ON public."StorageChange" USING btree ("ownerUserId", seq);

CREATE INDEX "StorageMutationEntity_entityType_entityId_idx" ON public."StorageMutationEntity" USING btree ("entityType", "entityId");

CREATE UNIQUE INDEX "StorageMutationEntity_mutationId_entityType_entityId_key" ON public."StorageMutationEntity" USING btree ("mutationId", "entityType", "entityId");

CREATE UNIQUE INDEX "StorageMutationResource_active_resource_key" ON public."StorageMutationResource" USING btree ("resourceKey") WHERE ("releasedAt" IS NULL);

CREATE INDEX "StorageMutationResource_mutationId_idx" ON public."StorageMutationResource" USING btree ("mutationId");

CREATE INDEX "StorageMutationResource_resourceKey_releasedAt_idx" ON public."StorageMutationResource" USING btree ("resourceKey", "releasedAt");

CREATE UNIQUE INDEX "StorageMutationStep_mutationId_ordinal_key" ON public."StorageMutationStep" USING btree ("mutationId", ordinal);

CREATE INDEX "StorageMutationStep_mutationId_status_idx" ON public."StorageMutationStep" USING btree ("mutationId", status);

CREATE UNIQUE INDEX "StorageMutation_idempotencyKey_key" ON public."StorageMutation" USING btree ("idempotencyKey");

CREATE INDEX "StorageMutation_leaseExpiresAt_idx" ON public."StorageMutation" USING btree ("leaseExpiresAt");

CREATE INDEX "StorageMutation_ownerUserId_status_idx" ON public."StorageMutation" USING btree ("ownerUserId", status);

CREATE INDEX "StorageMutation_parentId_idx" ON public."StorageMutation" USING btree ("parentId");

CREATE INDEX "StorageMutation_reserved_owner_idx" ON public."StorageMutation" USING btree ("ownerUserId") WHERE ("reservedBytes" IS NOT NULL);

CREATE INDEX "StorageMutation_reviewedAt_idx" ON public."StorageMutation" USING btree ("reviewedAt");

CREATE INDEX "StorageMutation_status_nextAttemptAt_idx" ON public."StorageMutation" USING btree (status, "nextAttemptAt");

CREATE UNIQUE INDEX "TrashEntry_isolated_storageRootKey_key" ON public."TrashEntry" USING btree ("storageRootKey") WHERE ("layoutVersion" = 'isolated'::text);

CREATE INDEX "TrashEntry_ownerUserId_deletedAt_idx" ON public."TrashEntry" USING btree ("ownerUserId", "deletedAt");

CREATE UNIQUE INDEX "TrashEntry_rootKind_rootEntityId_key" ON public."TrashEntry" USING btree ("rootKind", "rootEntityId");

CREATE UNIQUE INDEX "UploadChunk_sessionId_chunkIndex_key" ON public."UploadChunk" USING btree ("sessionId", "chunkIndex");

CREATE INDEX "UploadChunk_sessionId_idx" ON public."UploadChunk" USING btree ("sessionId");

CREATE INDEX "UploadSession_committedFileId_idx" ON public."UploadSession" USING btree ("committedFileId");

CREATE UNIQUE INDEX "UploadSession_ownerUserId_idempotencyKey_key" ON public."UploadSession" USING btree ("ownerUserId", "idempotencyKey");

CREATE INDEX "UploadSession_ownerUserId_status_expiresAt_idx" ON public."UploadSession" USING btree ("ownerUserId", status, "expiresAt");

CREATE INDEX "UploadSession_ownerUserId_status_terminalAt_idx" ON public."UploadSession" USING btree ("ownerUserId", status, "terminalAt");

CREATE INDEX "UploadSession_shareLinkId_status_idx" ON public."UploadSession" USING btree ("shareLinkId", status);

CREATE INDEX "UploadSession_stagingReleasedAt_idx" ON public."UploadSession" USING btree ("stagingReleasedAt");

CREATE INDEX "UploadSession_staging_liability_owner_idx" ON public."UploadSession" USING btree ("ownerUserId") INCLUDE ("totalSizeBytes", "receivedBytes") WHERE ("stagingReleasedAt" IS NULL);

CREATE INDEX "UploadSession_staging_liability_status_idx" ON public."UploadSession" USING btree (status) INCLUDE ("totalSizeBytes", "receivedBytes") WHERE ("stagingReleasedAt" IS NULL);

CREATE INDEX "UploadSession_status_expiresAt_idx" ON public."UploadSession" USING btree (status, "expiresAt");

CREATE INDEX "UploadSession_status_terminalAt_idx" ON public."UploadSession" USING btree (status, "terminalAt");

CREATE UNIQUE INDEX "UploadSession_storageMutationId_key" ON public."UploadSession" USING btree ("storageMutationId");

CREATE INDEX "UploadSession_terminal_owner_idx" ON public."UploadSession" USING btree ("ownerUserId") WHERE (status = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text, 'expired'::text]));

CREATE UNIQUE INDEX "UploadSession_tmpPath_key" ON public."UploadSession" USING btree ("tmpPath");

CREATE INDEX "UploadSession_unreleased_owner_idx" ON public."UploadSession" USING btree ("ownerUserId") WHERE ("stagingReleasedAt" IS NULL);

CREATE UNIQUE INDEX "UserPreference_userId_key" ON public."UserPreference" USING btree ("userId");

CREATE UNIQUE INDEX "User_email_key" ON public."User" USING btree (email);

CREATE INDEX "User_isAdmin_idx" ON public."User" USING btree ("isAdmin");

CREATE INDEX "User_isOwner_idx" ON public."User" USING btree ("isOwner");

CREATE UNIQUE INDEX "User_oidcIssuer_oidcSubject_key" ON public."User" USING btree ("oidcIssuer", "oidcSubject");

CREATE UNIQUE INDEX "User_storageId_key" ON public."User" USING btree ("storageId");

CREATE INDEX "WorkerInstance_lastHeartbeatAt_idx" ON public."WorkerInstance" USING btree ("lastHeartbeatAt");

CREATE INDEX "WorkerInstance_status_idx" ON public."WorkerInstance" USING btree (status);

CREATE UNIQUE INDEX "ZipArchive_contentKey_key" ON public."ZipArchive" USING btree ("contentKey");

CREATE INDEX "ZipArchive_expiresAt_idx" ON public."ZipArchive" USING btree ("expiresAt");

CREATE INDEX "ZipArchive_status_idx" ON public."ZipArchive" USING btree (status);

CREATE UNIQUE INDEX "ZipArchive_storageKey_key" ON public."ZipArchive" USING btree ("storageKey");

CREATE TRIGGER "BackgroundJob_updated_at" BEFORE UPDATE ON public."BackgroundJob" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "FileText_sync_words" BEFORE INSERT OR UPDATE OF text ON public."FileText" FOR EACH ROW EXECUTE FUNCTION public.staaash_sync_file_text_words();

CREATE TRIGGER "FileVersion_add_storage_usage" AFTER INSERT ON public."FileVersion" REFERENCING NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_add_file_storage_usage();

CREATE TRIGGER "FileVersion_remove_storage_usage" AFTER DELETE ON public."FileVersion" REFERENCING OLD TABLE AS old_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_remove_file_storage_usage();

CREATE TRIGGER "FileVersion_update_storage_usage" AFTER UPDATE ON public."FileVersion" REFERENCING OLD TABLE AS old_files NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_update_file_storage_usage();

CREATE TRIGGER "File_add_folder_sizes" AFTER INSERT ON public."File" REFERENCING NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_add_file_folder_sizes();

CREATE TRIGGER "File_add_storage_usage" AFTER INSERT ON public."File" REFERENCING NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_add_file_storage_usage();

CREATE TRIGGER "File_delete_folder_dates" AFTER DELETE ON public."File" REFERENCING OLD TABLE AS old_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_touch_file_folders();

CREATE TRIGGER "File_insert_folder_dates" AFTER INSERT ON public."File" REFERENCING NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_touch_file_folders();

CREATE TRIGGER "File_lock_folder_sizes" BEFORE INSERT OR DELETE OR UPDATE OF "folderId", "sizeBytes", "deletedAt", "originalName", "contentChecksum", "clientModifiedAt", "mimeType" ON public."File" FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_lock_folder_size_hierarchy();

CREATE TRIGGER "File_remove_folder_sizes" AFTER DELETE ON public."File" REFERENCING OLD TABLE AS old_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_remove_file_folder_sizes();

CREATE TRIGGER "File_remove_storage_usage" AFTER DELETE ON public."File" REFERENCING OLD TABLE AS old_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_remove_file_storage_usage();

CREATE TRIGGER "File_sync_search_name" BEFORE INSERT OR UPDATE OF "originalName", "searchName" ON public."File" FOR EACH ROW EXECUTE FUNCTION public.staaash_sync_file_search_name();

CREATE TRIGGER "File_truncate_folder_sizes" AFTER TRUNCATE ON public."File" FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_truncate_folder_sizes();

CREATE TRIGGER "File_truncate_storage_usage" AFTER TRUNCATE ON public."File" FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_truncate_file_storage_usage();

CREATE TRIGGER "File_update_folder_dates" AFTER UPDATE ON public."File" REFERENCING OLD TABLE AS old_files NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_touch_file_folders();

CREATE TRIGGER "File_update_folder_sizes" AFTER UPDATE ON public."File" REFERENCING OLD TABLE AS old_files NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_update_file_folder_sizes();

CREATE TRIGGER "File_update_storage_usage" AFTER UPDATE ON public."File" REFERENCING OLD TABLE AS old_files NEW TABLE AS new_files FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_update_file_storage_usage();

CREATE TRIGGER "Folder_delete_folder_dates" AFTER DELETE ON public."Folder" REFERENCING OLD TABLE AS old_folders FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_touch_parent_folders();

CREATE TRIGGER "Folder_delete_tree_sizes" AFTER DELETE ON public."Folder" REFERENCING OLD TABLE AS old_folders FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_delete_folder_sizes();

CREATE TRIGGER "Folder_insert_folder_dates" AFTER INSERT ON public."Folder" REFERENCING NEW TABLE AS new_folders FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_touch_parent_folders();

CREATE TRIGGER "Folder_lock_tree_sizes" BEFORE INSERT OR DELETE OR UPDATE OF "parentId", "deletedAt", name ON public."Folder" FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_lock_folder_size_hierarchy();

CREATE TRIGGER "Folder_locked_keep" BEFORE UPDATE OF locked ON public."Folder" FOR EACH ROW EXECUTE FUNCTION public.staaash_folder_locked_keep();

CREATE TRIGGER "Folder_locked_on_insert" BEFORE INSERT ON public."Folder" FOR EACH ROW EXECUTE FUNCTION public.staaash_folder_locked_on_insert();

CREATE TRIGGER "Folder_locked_on_move" AFTER UPDATE ON public."Folder" REFERENCING OLD TABLE AS old_folders NEW TABLE AS new_folders FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_folder_locked_on_move();

CREATE TRIGGER "Folder_own_date" BEFORE UPDATE OF "parentId", name ON public."Folder" FOR EACH ROW WHEN (((new."parentId" IS DISTINCT FROM old."parentId") OR (new.name IS DISTINCT FROM old.name))) EXECUTE FUNCTION public.staaash_folder_own_date();

CREATE TRIGGER "Folder_reparent_tree_sizes" AFTER UPDATE ON public."Folder" REFERENCING OLD TABLE AS old_folders NEW TABLE AS new_folders FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_reparent_folder_sizes();

CREATE TRIGGER "Folder_update_folder_dates" AFTER UPDATE ON public."Folder" REFERENCING OLD TABLE AS old_folders NEW TABLE AS new_folders FOR EACH STATEMENT EXECUTE FUNCTION public.staaash_touch_parent_folders();

CREATE TRIGGER "Instance_updated_at" BEFORE UPDATE ON public."Instance" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "MediaDerivative_updated_at" BEFORE UPDATE ON public."MediaDerivative" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "RestoreReconciliationRun_updated_at" BEFORE UPDATE ON public."RestoreReconciliationRun" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "Session_updated_at" BEFORE UPDATE ON public."Session" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "ShareLink_updated_at" BEFORE UPDATE ON public."ShareLink" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "StorageMutationStep_updated_at" BEFORE UPDATE ON public."StorageMutationStep" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "StorageMutation_updated_at" BEFORE UPDATE ON public."StorageMutation" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "SystemSettings_updated_at" BEFORE UPDATE ON public."SystemSettings" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "TrashEntry_updated_at" BEFORE UPDATE ON public."TrashEntry" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "UploadSession_share_link_received" AFTER UPDATE OF status ON public."UploadSession" FOR EACH ROW WHEN (((new.status = 'completed'::text) AND (old.status <> 'completed'::text) AND (new."shareLinkId" IS NOT NULL))) EXECUTE FUNCTION public.staaash_share_link_received();

CREATE TRIGGER "UploadSession_updated_at" BEFORE UPDATE ON public."UploadSession" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "UserPreference_updated_at" BEFORE UPDATE ON public."UserPreference" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "User_protect_storage_usage" BEFORE INSERT OR UPDATE OF "committedStorageBytes" ON public."User" FOR EACH ROW EXECUTE FUNCTION public.staaash_protect_storage_usage();

CREATE TRIGGER "User_updated_at" BEFORE UPDATE ON public."User" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "WorkerInstance_updated_at" BEFORE UPDATE ON public."WorkerInstance" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

CREATE TRIGGER "ZipArchive_updated_at" BEFORE UPDATE ON public."ZipArchive" FOR EACH ROW WHEN (((pg_trigger_depth() = 0) AND (NOT (new."updatedAt" IS DISTINCT FROM old."updatedAt")))) EXECUTE FUNCTION public.staaash_set_updated_at();

ALTER TABLE ONLY public."BackgroundJobEvent"
    ADD CONSTRAINT "BackgroundJobEvent_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES public."BackgroundJob"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FavoriteFile"
    ADD CONSTRAINT "FavoriteFile_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES public."File"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FavoriteFile"
    ADD CONSTRAINT "FavoriteFile_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FavoriteFolder"
    ADD CONSTRAINT "FavoriteFolder_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES public."Folder"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FavoriteFolder"
    ADD CONSTRAINT "FavoriteFolder_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FileText"
    ADD CONSTRAINT "FileText_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES public."File"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FileVersion"
    ADD CONSTRAINT "FileVersion_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES public."File"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."FileVersion"
    ADD CONSTRAINT "FileVersion_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."File"
    ADD CONSTRAINT "File_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES public."Folder"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."File"
    ADD CONSTRAINT "File_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."File"
    ADD CONSTRAINT "File_trashEntryId_fkey" FOREIGN KEY ("trashEntryId") REFERENCES public."TrashEntry"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."Folder"
    ADD CONSTRAINT "Folder_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."Folder"
    ADD CONSTRAINT "Folder_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES public."Folder"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."Folder"
    ADD CONSTRAINT "Folder_trashEntryId_fkey" FOREIGN KEY ("trashEntryId") REFERENCES public."TrashEntry"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."MediaDerivative"
    ADD CONSTRAINT "MediaDerivative_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES public."File"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."Passkey"
    ADD CONSTRAINT "Passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RecentFile"
    ADD CONSTRAINT "RecentFile_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES public."File"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RecentFile"
    ADD CONSTRAINT "RecentFile_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RecentFolder"
    ADD CONSTRAINT "RecentFolder_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES public."Folder"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RecentFolder"
    ADD CONSTRAINT "RecentFolder_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RestoreReconciliationRun"
    ADD CONSTRAINT "RestoreReconciliationRun_triggeredByUserId_fkey" FOREIGN KEY ("triggeredByUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_deviceSessionId_fkey" FOREIGN KEY ("deviceSessionId") REFERENCES public."Session"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ShareLink"
    ADD CONSTRAINT "ShareLink_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ShareLink"
    ADD CONSTRAINT "ShareLink_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES public."File"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ShareLink"
    ADD CONSTRAINT "ShareLink_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES public."Folder"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."StorageMutationEntity"
    ADD CONSTRAINT "StorageMutationEntity_mutationId_fkey" FOREIGN KEY ("mutationId") REFERENCES public."StorageMutation"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."StorageMutationOperation"
    ADD CONSTRAINT "StorageMutationOperation_mutationId_fkey" FOREIGN KEY ("mutationId") REFERENCES public."StorageMutation"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."StorageMutationResource"
    ADD CONSTRAINT "StorageMutationResource_mutationId_fkey" FOREIGN KEY ("mutationId") REFERENCES public."StorageMutation"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."StorageMutationStep"
    ADD CONSTRAINT "StorageMutationStep_mutationId_fkey" FOREIGN KEY ("mutationId") REFERENCES public."StorageMutation"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."StorageMutation"
    ADD CONSTRAINT "StorageMutation_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."StorageMutation"
    ADD CONSTRAINT "StorageMutation_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES public."StorageMutation"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."TrashEntry"
    ADD CONSTRAINT "TrashEntry_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."UploadChunk"
    ADD CONSTRAINT "UploadChunk_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES public."UploadSession"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."UploadSession"
    ADD CONSTRAINT "UploadSession_committedFileId_fkey" FOREIGN KEY ("committedFileId") REFERENCES public."File"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."UploadSession"
    ADD CONSTRAINT "UploadSession_shareLinkId_fkey" FOREIGN KEY ("shareLinkId") REFERENCES public."ShareLink"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."UploadSession"
    ADD CONSTRAINT "UploadSession_storageMutationId_fkey" FOREIGN KEY ("storageMutationId") REFERENCES public."StorageMutation"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."UserPreference"
    ADD CONSTRAINT "UserPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ZipArchive"
    ADD CONSTRAINT "ZipArchive_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE CASCADE;
