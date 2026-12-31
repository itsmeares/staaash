DELETE FROM "File" AS target USING jsonb_to_recordset($1::jsonb) AS source("entityId" text, "preRevision" integer) WHERE target.id = source."entityId" AND target."storageRevision" = source."preRevision";

DELETE FROM "FileVersion" AS target USING jsonb_to_recordset($1::jsonb) AS source("entityId" text, "preRevision" integer) WHERE target.id = source."entityId" AND target."storageRevision" = source."preRevision";

DELETE FROM "StorageMutationOperation" WHERE "mutationId" = $1 AND ordinal = ANY(ARRAY( SELECT ordinal FROM "StorageMutationOperation" WHERE "mutationId" = $2 ORDER BY ordinal LIMIT $3 ));

INSERT INTO "StorageMutationEntity" ( id, "mutationId", "entityType", "entityId", "preRevision", "postRevision", "beforeJson", "afterJson" ) SELECT gen_random_uuid()::text, $1, entity->>'entityType', entity->>'entityId', (entity->>'preRevision')::integer, (entity->>'postRevision')::integer, entity->'beforeJson', entity->'afterJson' FROM jsonb_array_elements($2::jsonb) AS inputs(entity);

INSERT INTO "StorageMutationResource" (id, "resourceKey", "mutationId", "fenceToken") SELECT gen_random_uuid()::text, requested.key, $1, $2 FROM unnest($3::text[]) AS requested(key) WHERE NOT EXISTS ( SELECT 1 FROM "StorageMutationResource" active WHERE active."resourceKey" = requested.key AND active."releasedAt" IS NULL );

SELECT "id" FROM "StorageMutation" WHERE "id" = $1 AND "leaseOwner" = $2 AND "leaseToken" = $3 AND "leaseExpiresAt" > $4 AND "status" IN ('running', 'metadata_committed', 'finalizing') FOR UPDATE NOWAIT;

SELECT "mutationId" FROM "StorageMutationResource" WHERE "releasedAt" IS NULL AND NOT ("mutationId" = ANY($1::text[])) -- Also folded here: a lock taken before keys were folded may still be -- held. The plain match stays, so this only ever finds more. AND EXISTS ( SELECT 1 FROM unnest(ARRAY["resourceKey", lower(upper("resourceKey"))]) AS held(key) WHERE held.key = ANY($2::text[]) OR EXISTS ( SELECT 1 FROM unnest($3::text[]) AS requested(key) WHERE starts_with(held.key, requested.key || '/') ) ) LIMIT 1;

SELECT "storageLimitBytes", "committedStorageBytes" FROM "User" WHERE "id" = $1 FOR UPDATE NOWAIT;

SELECT 1 FROM "StorageUsedKey" WHERE key IN (SELECT md5(k)::uuid FROM unnest($1::text[]) AS k) LIMIT 1;

SELECT id, "storageKey", "sizeBytes", "storageRevision" FROM "MediaDerivative" WHERE "fileId" = ANY($1::text[]) AND "storageKey" IS NOT NULL;

SELECT pg_advisory_xact_lock($1);

SELECT pg_notify("staaash_job_state_changed", $2);

SELECT pg_notify("storage_changes", $2);

SELECT pg_try_advisory_xact_lock( hashtext($1) ) AS acquired;

SELECT pg_try_advisory_xact_lock_shared(hashtext('staaash:storage-mutation-resource-acquisition')) AS acquired;

SELECT set_config('transaction_timeout', $1, true), set_config('statement_timeout', $2, true), set_config('lock_timeout', $3, true);

SELECT staaash_rebuild_folder_sizes(array_agg(id))::text FROM "Folder";

SELECT u."deletingAt", parent.id AS "parentId" FROM "User" u LEFT JOIN "StorageMutation" parent ON parent.id = $1 AND parent."ownerUserId" = u.id AND parent.status NOT IN ('succeeded', 'aborted') WHERE u.id = $2;

SELECT u.id FROM "User" u LEFT JOIN ( SELECT "ownerUserId", SUM("sizeBytes") AS bytes FROM ( SELECT "ownerUserId", "sizeBytes" FROM "File" UNION ALL SELECT "ownerUserId", "sizeBytes" FROM "FileVersion" ) rows GROUP BY "ownerUserId" ) totals ON totals."ownerUserId" = u.id WHERE u."committedStorageBytes" IS DISTINCT FROM COALESCE(totals.bytes, 0);

UPDATE "File" AS target SET "storageRevision" = source."preRevision" + 1, "clientModifiedAt" = source."clientModifiedAt", "contentChecksum" = source."contentChecksum", "deletedAt" = source."deletedAt", "folderId" = source."folderId", "mimeType" = source."mimeType", "sizeBytes" = source."sizeBytes", "storageCheckedAt" = source."storageCheckedAt", "storageDamagedAt" = source."storageDamagedAt", "storageMissingAt" = source."storageMissingAt", "storageStatus" = source."storageStatus", "updatedAt" = source."updatedAt" FROM (VALUES ($1::text, $2::integer, $3::timestamptz(3), $4::text, $5::timestamptz(3), $6::text, $7::text, $8::bigint, $9::timestamptz(3), $10::timestamptz(3), $11::timestamptz(3), "available"::"FileStorageStatus", $13::timestamptz(3))) AS source("id", "preRevision", "clientModifiedAt", "contentChecksum", "deletedAt", "folderId", "mimeType", "sizeBytes", "storageCheckedAt", "storageDamagedAt", "storageMissingAt", "storageStatus", "updatedAt") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "File" AS target SET "storageRevision" = source."preRevision" + 1, "deletedAt" = source."deletedAt", "folderId" = source."folderId", "storageKey" = source."storageKey", "trashEntryId" = source."trashEntryId" FROM (VALUES ($1::text, $2::integer, $3::timestamptz(3), $4::text, $5::text, $6::text)) AS source("id", "preRevision", "deletedAt", "folderId", "storageKey", "trashEntryId") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "File" AS target SET "storageRevision" = source."preRevision" + 1, "deletedAt" = source."deletedAt", "storageKey" = source."storageKey", "trashEntryId" = source."trashEntryId" FROM (VALUES ($1::text, $2::integer, $3::timestamptz(3), $4::text, $5::text)) AS source("id", "preRevision", "deletedAt", "storageKey", "trashEntryId") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "File" AS target SET "storageRevision" = source."preRevision" + 1, "folderId" = source."folderId", "storageKey" = source."storageKey" FROM (VALUES ($1::text, $2::integer, $3::text, $4::text)) AS source("id", "preRevision", "folderId", "storageKey") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "File" AS target SET "storageRevision" = source."preRevision" + 1, "originalName" = source."originalName", "storageKey" = source."storageKey" FROM (VALUES ($1::text, $2::integer, $3::text, $4::text)) AS source("id", "preRevision", "originalName", "storageKey") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "Folder" AS target SET "storageRevision" = source."preRevision" + 1, "deletedAt" = source."deletedAt", "parentId" = source."parentId", "trashEntryId" = source."trashEntryId" FROM (VALUES ($1::text, $2::integer, $3::timestamptz(3), $4::text, $5::text)) AS source("id", "preRevision", "deletedAt", "parentId", "trashEntryId") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "Folder" AS target SET "storageRevision" = source."preRevision" + 1, "deletedAt" = source."deletedAt", "trashEntryId" = source."trashEntryId" FROM (VALUES ($1::text, $2::integer, $3::timestamptz(3), $4::text)) AS source("id", "preRevision", "deletedAt", "trashEntryId") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "Folder" AS target SET "storageRevision" = source."preRevision" + 1, "name" = source."name" FROM (VALUES ($1::text, $2::integer, $3::text)) AS source("id", "preRevision", "name") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "Folder" AS target SET "storageRevision" = source."preRevision" + 1, "parentId" = source."parentId" FROM (VALUES ($1::text, $2::integer, $3::text)) AS source("id", "preRevision", "parentId") WHERE target."id" = source."id" AND target."storageRevision" = source."preRevision";

UPDATE "StorageMutation" SET "status" = 'running', "leaseOwner" = $1, "leaseToken" = "leaseToken" + 1, "leaseExpiresAt" = $2, "attemptCount" = "attemptCount" + 1, "lastAttemptAt" = $3, "nextAttemptAt" = NULL, "lastError" = NULL, "updatedAt" = $4 WHERE "id" = $5 AND ( ( "status" IN ('prepared', 'retrying') AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= $6) AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= $7) ) OR ( "status" = 'running' AND "leaseExpiresAt" <= $8 ) ) RETURNING "id", "leaseToken";

WITH RECURSIVE active AS ( SELECT mutation.id, mutation.kind, mutation.status, mutation."ownerUserId", mutation."intentJson"->'tree'->>'folderId' AS "folderId" FROM "StorageMutation" mutation WHERE mutation.kind IN ('folder_rename', 'folder_move', 'folder_trash', 'folder_restore', 'folder_purge') AND mutation.status IN ('prepared', 'running', 'retrying', 'metadata_committed', 'finalizing', 'recovery_required') AND mutation."intentJson" ? 'tree'), up AS ( SELECT item.id AS "entityId", item."folderId" AS "folderId" FROM "File" item WHERE item.id = ANY($1::text[]) AND EXISTS (SELECT 1 FROM active) UNION SELECT up."entityId", folder."parentId" FROM up JOIN "Folder" folder ON folder.id = up."folderId" WHERE folder."parentId" IS NOT NULL ) SELECT DISTINCT ON (up."entityId") up."entityId", active.id, active.kind, active.status FROM up JOIN active ON active."folderId" = up."folderId";

WITH RECURSIVE active AS ( SELECT mutation.id, mutation.kind, mutation.status, mutation."ownerUserId", mutation."intentJson"->'tree'->>'folderId' AS "folderId" FROM "StorageMutation" mutation WHERE mutation.kind IN ('folder_rename', 'folder_move', 'folder_trash', 'folder_restore', 'folder_purge') AND mutation.status IN ('prepared', 'running', 'retrying', 'metadata_committed', 'finalizing', 'recovery_required') AND mutation."intentJson" ? 'tree'), up AS ( SELECT item.id AS "entityId", item.id AS "folderId" FROM "Folder" item WHERE item.id = ANY($1::text[]) AND EXISTS (SELECT 1 FROM active) UNION SELECT up."entityId", folder."parentId" FROM up JOIN "Folder" folder ON folder.id = up."folderId" WHERE folder."parentId" IS NOT NULL ) SELECT DISTINCT ON (up."entityId") up."entityId", active.id, active.kind, active.status FROM up JOIN active ON active."folderId" = up."folderId";

WITH RECURSIVE ancestors AS ( SELECT id, "parentId" FROM "Folder" WHERE id = ANY($1::text[]) AND "ownerUserId" = $2 UNION SELECT parent.id, parent."parentId" FROM "Folder" parent JOIN ancestors child ON parent.id = child."parentId" WHERE parent."ownerUserId" = $3 ) SELECT id FROM ancestors;

WITH RECURSIVE inside AS ( SELECT $1::text AS id UNION SELECT child.id FROM "Folder" child JOIN inside ON child."parentId" = inside.id ) UPDATE "File" SET "storageKey" = $2 || substr("storageKey", char_length($3::text) + 1), "storageRevision" = "storageRevision" + 1 WHERE id = ANY(ARRAY( SELECT id FROM "File" WHERE "folderId" = ANY(ARRAY(SELECT id FROM inside)) AND starts_with("storageKey", $4) LIMIT $5 ));

WITH RECURSIVE inside AS ( SELECT $1::text AS id UNION SELECT child.id FROM "Folder" child JOIN inside ON child."parentId" = inside.id ) UPDATE "File" SET "storageKey" = $2 || substr("storageKey", char_length($3::text) + 1), "storageRevision" = "storageRevision" + 1, "deletedAt" = $4::timestamptz(3), "trashEntryId" = $5 WHERE id = ANY(ARRAY( SELECT id FROM "File" WHERE "folderId" = ANY(ARRAY(SELECT id FROM inside)) AND starts_with("storageKey", $6) LIMIT $7 ));

WITH RECURSIVE inside AS ( SELECT id, "trashEntryId" FROM "Folder" WHERE "parentId" = $1 AND ("trashEntryId" IS NOT DISTINCT FROM $2::text OR "trashEntryId" IS NOT DISTINCT FROM $3::text) UNION SELECT child.id, child."trashEntryId" FROM "Folder" child JOIN inside ON child."parentId" = inside.id WHERE child."trashEntryId" IS NOT DISTINCT FROM $4::text OR child."trashEntryId" IS NOT DISTINCT FROM $5::text ), marked AS ( UPDATE "Folder" SET "storageRevision" = "storageRevision" + 1 WHERE id = ANY(ARRAY( SELECT id FROM inside WHERE id COLLATE "C" > $6 AND "trashEntryId" IS NOT DISTINCT FROM $7::text ORDER BY id COLLATE "C" LIMIT $8 )) RETURNING id ) SELECT count(*)::integer AS count, max(id COLLATE "C") AS last FROM marked;

WITH RECURSIVE inside AS ( SELECT id, "trashEntryId" FROM "Folder" WHERE "parentId" = $1 AND ("trashEntryId" IS NOT DISTINCT FROM $2::text OR "trashEntryId" IS NOT DISTINCT FROM $3::text) UNION SELECT child.id, child."trashEntryId" FROM "Folder" child JOIN inside ON child."parentId" = inside.id WHERE child."trashEntryId" IS NOT DISTINCT FROM $4::text OR child."trashEntryId" IS NOT DISTINCT FROM $5::text ), marked AS ( UPDATE "Folder" SET "storageRevision" = "storageRevision" + 1, "deletedAt" = $6::timestamptz(3), "trashEntryId" = $7 WHERE id = ANY(ARRAY( SELECT id FROM inside WHERE id COLLATE "C" > $8 AND "trashEntryId" IS NOT DISTINCT FROM $9::text ORDER BY id COLLATE "C" LIMIT $10 )) RETURNING id ) SELECT count(*)::integer AS count, max(id COLLATE "C") AS last FROM marked;

WITH RECURSIVE inside AS ( SELECT id, 0 AS bytes FROM "Folder" WHERE id = $1 UNION ALL SELECT child.id, inside.bytes + 1 + octet_length(child.name) FROM "Folder" child JOIN inside ON child."parentId" = inside.id WHERE child."trashEntryId" IS NOT DISTINCT FROM $2::text AND inside.bytes < 10000 ), files AS ( SELECT count(*) AS items, max(octet_length("storageKey")) - octet_length($3::text) AS bytes, bool_or(NOT starts_with("storageKey", $4)) AS elsewhere FROM "File" WHERE "folderId" = ANY(ARRAY(SELECT id FROM inside)) AND "trashEntryId" IS NOT DISTINCT FROM $5::text ) SELECT ((SELECT count(*) FROM inside) + files.items)::integer AS items, GREATEST((SELECT max(bytes) FROM inside), files.bytes)::integer AS longest, COALESCE(files.elsewhere, false) AS elsewhere FROM files;

WITH RECURSIVE up AS ( SELECT id AS start, id, "parentId", name, "isFilesRoot", 0 AS depth FROM "Folder" WHERE id = ANY($1::text[]) UNION ALL SELECT up.start, f.id, f."parentId", f.name, f."isFilesRoot", up.depth + 1 FROM "Folder" f JOIN up ON f.id = up."parentId" WHERE up.depth < 1000 ) SELECT start AS id, string_agg(name, '/' ORDER BY depth DESC) FILTER (WHERE NOT "isFilesRoot") AS path FROM up GROUP BY start;

WITH chunk AS ( SELECT id, "entityType", "entityId" FROM "StorageMutationEntity" WHERE "mutationId" = $1 AND ("entityType", "entityId") > ($2, $3) AND ("beforeJson" IS DISTINCT FROM 'null'::jsonb OR "afterJson" IS DISTINCT FROM 'null'::jsonb) ORDER BY "entityType", "entityId" LIMIT $4 ), redacted AS ( UPDATE "StorageMutationEntity" SET "beforeJson" = 'null'::jsonb, "afterJson" = 'null'::jsonb WHERE id = ANY(ARRAY(SELECT id FROM chunk)) ) SELECT "entityType", "entityId", (SELECT count(*) FROM chunk)::integer AS count FROM chunk ORDER BY "entityType" DESC, "entityId" DESC LIMIT 1;

WITH inserted_steps AS ( INSERT INTO "StorageMutationStep" ( id, "mutationId", ordinal, action, "sourceKey", "targetKey", "expectedNodeType", "expectedSizeBytes", "expectedChecksum", "treeManifestDigest", "expectedFileStat", "updatedAt" ) SELECT gen_random_uuid()::text, $1, (ordinal - 1)::integer, step->>'action', step->>'sourceKey', step->>'targetKey', step->>'expectedNodeType', (step->>'expectedSizeBytes')::bigint, step->>'expectedChecksum', step->>'treeManifestDigest', step->>'expectedFileStat', CURRENT_TIMESTAMP FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS inputs(step, ordinal) RETURNING id ) INSERT INTO "StorageMutationResource" (id, "resourceKey", "mutationId", "fenceToken") SELECT gen_random_uuid()::text, key, $3, 0 FROM unnest($4::text[]) AS inputs(key);

WITH redacted_steps AS ( UPDATE "StorageMutationStep" SET "sourceKey" = NULL, "targetKey" = NULL, "expectedChecksum" = NULL, "expectedSizeBytes" = NULL, "treeManifestDigest" = NULL, "expectedFileStat" = NULL, "updatedAt" = $1 WHERE "mutationId" = $2 RETURNING id ) UPDATE "StorageMutationResource" SET "releasedAt" = $3 WHERE "mutationId" = $4 AND "releasedAt" IS NULL;

WITH targets AS ( SELECT * FROM jsonb_to_recordset($1::jsonb) AS target("entityId" text, "parentId" text, name text) ) SELECT EXISTS ( SELECT 1 FROM targets target JOIN "File" file ON file."folderId" = target."parentId" AND file."originalName" = target.name WHERE file."ownerUserId" = $2 AND file."deletedAt" IS NULL AND file."folderId" = ANY($3::text[]) AND file.id <> target."entityId" UNION ALL SELECT 1 FROM targets target JOIN "Folder" folder ON folder."parentId" = target."parentId" AND folder.name = target.name WHERE folder."ownerUserId" = $4 AND folder."deletedAt" IS NULL AND folder."parentId" = ANY($5::text[]) AND folder.id <> target."entityId" UNION ALL SELECT 1 FROM targets target JOIN "File" file ON file."originalName" = target.name WHERE target."parentId" IS NULL AND file."folderId" IS NULL AND file."ownerUserId" = $6 AND file."deletedAt" IS NULL AND file.id <> target."entityId" UNION ALL SELECT 1 FROM targets target JOIN "Folder" folder ON folder.name = target.name WHERE target."parentId" IS NULL AND folder."parentId" IS NULL AND folder."ownerUserId" = $7 AND folder."deletedAt" IS NULL AND folder.id <> target."entityId" );

begin;

commit;

delete from "StorageMutation" where "status" = "preparing" and "updatedAt" < $2;

delete from "TrashEntry" where "id" = $1;

insert into "BackgroundJob" ("kind", "queueName", "priority", "status", "payloadJson", "progressJson", "dedupeKey", "runAt", "maxAttempts") values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *;

insert into "BackgroundJobEvent" ("jobId", "type", "message", "metadataJson", "workerId") values ($1, $2, $3, $4, $5) returning *;

insert into "File" ("id", "folderId", "mimeType", "sizeBytes", "storageKey", "ownerUserId", "originalName", "contentChecksum", "clientModifiedAt", "storageStatus", "storageCheckedAt", "storageRevision") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12);

insert into "FileVersion" ("id", "fileId", "savedAt", "mimeType", "sizeBytes", "storageKey", "ownerUserId", "contentChecksum", "clientModifiedAt", "storageRevision") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);

insert into "Folder" ("id", "name", "parentId", "ownerUserId", "storageRevision") values ($1, $2, $3, $4, $5);

insert into "RestoreReconciliationRun" ("status", "triggeredByUserId", "backgroundJobId", "detailsJson") values ($1, $2, $3, $4) on conflict ("backgroundJobId") do nothing returning *;

insert into "StorageChange" ("ownerUserId", "mutationId", "kind", "itemType", "itemId", "parentId", "previousParentId", "path", "previousPath", "name", "sizeBytes", "contentChecksum", "storageRevision", "clientModifiedAt", "originDeviceId", "reason") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) returning "seq";

insert into "StorageMutation" ("id", "kind", "status", "ownerUserId", "idempotencyKey", "requestHash", "intentJson", "resultJson", "reservedBytes", "originDeviceId", "nextAttemptAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning "id";

insert into "StorageMutation" ("id", "kind", "status", "ownerUserId", "requestHash", "intentJson", "reservedBytes", "originDeviceId", "nextAttemptAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning "id";

insert into "StorageMutation" ("id", "kind", "status", "ownerUserId", "requestHash", "intentJson", "resultJson", "reservedBytes", "originDeviceId", "nextAttemptAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning "id";

insert into "SystemSettings" ("id") values ($1) on conflict ("id") do nothing;

insert into "TrashEntry" ("id", "locked", "rootKind", "deletedAt", "ownerUserId", "rootEntityId", "layoutVersion", "storageRootKey") values ($1, $2, $3, $4, $5, $6, $7, $8);

insert into "TrashEntry" ("id", "locked", "rootKind", "deletedAt", "ownerUserId", "rootEntityId", "layoutVersion", "storageRootKey") values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict ("id") do nothing;

select "File"."id", "File"."folderId", "Folder"."locked" as "folderLocked", "TrashEntry"."locked" as "trashLocked", "File"."originalName", "File"."deletedAt", "File"."sizeBytes", "File"."contentChecksum", "File"."storageRevision", "File"."clientModifiedAt" from "File" left join "Folder" on "Folder"."id" = "File"."folderId" left join "TrashEntry" on "TrashEntry"."id" = "File"."trashEntryId" where "File"."id" = any($1);

select "File"."id", "File"."ownerUserId", "owner"."storageId" as "ownerStorageId", "File"."folderId", "parent"."locked" as "inLocked", "trash"."locked" as "trashedFromLocked", "File"."originalName", "File"."storageKey", "File"."storageStatus", "File"."storageCheckedAt", "File"."storageMissingAt", "File"."storageDamagedAt", "File"."mimeType", "File"."sizeBytes", "File"."contentChecksum", "File"."clientModifiedAt", "File"."deletedAt", "File"."storageRevision", "File"."trashEntryId", "File"."createdAt", "File"."updatedAt", "File"."modifiedAt" from "File" inner join "User" as "owner" on "owner"."id" = "File"."ownerUserId" left join "Folder" as "parent" on "parent"."id" = "File"."folderId" left join "TrashEntry" as "trash" on "trash"."id" = "File"."trashEntryId" where "File"."id" = $1;

select "File"."id", "File"."ownerUserId", "owner"."storageId" as "ownerStorageId", "File"."folderId", "parent"."locked" as "inLocked", "trash"."locked" as "trashedFromLocked", "File"."originalName", "File"."storageKey", "File"."storageStatus", "File"."storageCheckedAt", "File"."storageMissingAt", "File"."storageDamagedAt", "File"."mimeType", "File"."sizeBytes", "File"."contentChecksum", "File"."clientModifiedAt", "File"."deletedAt", "File"."storageRevision", "File"."trashEntryId", "File"."createdAt", "File"."updatedAt", "File"."modifiedAt" from "File" inner join "User" as "owner" on "owner"."id" = "File"."ownerUserId" left join "Folder" as "parent" on "parent"."id" = "File"."folderId" left join "TrashEntry" as "trash" on "trash"."id" = "File"."trashEntryId" where "File"."id" = $1 and "File"."storageStatus" = "available";

select "File"."id", "File"."ownerUserId", "owner"."storageId" as "ownerStorageId", "File"."folderId", "parent"."locked" as "inLocked", "trash"."locked" as "trashedFromLocked", "File"."originalName", "File"."storageKey", "File"."storageStatus", "File"."storageCheckedAt", "File"."storageMissingAt", "File"."storageDamagedAt", "File"."mimeType", "File"."sizeBytes", "File"."contentChecksum", "File"."clientModifiedAt", "File"."deletedAt", "File"."storageRevision", "File"."trashEntryId", "File"."createdAt", "File"."updatedAt", "File"."modifiedAt" from "File" inner join "User" as "owner" on "owner"."id" = "File"."ownerUserId" left join "Folder" as "parent" on "parent"."id" = "File"."folderId" left join "TrashEntry" as "trash" on "trash"."id" = "File"."trashEntryId" where "File"."ownerUserId" = $1 and "File"."id" = any($2) and "File"."deletedAt" is null and "File"."storageStatus" = "available";

select "File"."id", "File"."ownerUserId", "owner"."storageId" as "ownerStorageId", "File"."folderId", "parent"."locked" as "inLocked", "trash"."locked" as "trashedFromLocked", "File"."originalName", "File"."storageKey", "File"."storageStatus", "File"."storageCheckedAt", "File"."storageMissingAt", "File"."storageDamagedAt", "File"."mimeType", "File"."sizeBytes", "File"."contentChecksum", "File"."clientModifiedAt", "File"."deletedAt", "File"."storageRevision", "File"."trashEntryId", "File"."createdAt", "File"."updatedAt", "File"."modifiedAt", "asked"."name" as "askedName" from "File" inner join "User" as "owner" on "owner"."id" = "File"."ownerUserId" left join "Folder" as "parent" on "parent"."id" = "File"."folderId" left join "TrashEntry" as "trash" on "trash"."id" = "File"."trashEntryId" inner join unnest($1::text[]) as asked(name) on "File"."originalName" = asked.name where "File"."ownerUserId" = $2 and "File"."folderId" = $3 and "File"."deletedAt" is null and "File"."id" != $4 order by "File"."createdAt";

select "File"."id", "File"."ownerUserId", "owner"."storageId" as "ownerStorageId", "File"."folderId", "parent"."locked" as "inLocked", "trash"."locked" as "trashedFromLocked", "File"."originalName", "File"."storageKey", "File"."storageStatus", "File"."storageCheckedAt", "File"."storageMissingAt", "File"."storageDamagedAt", "File"."mimeType", "File"."sizeBytes", "File"."contentChecksum", "File"."clientModifiedAt", "File"."deletedAt", "File"."storageRevision", "File"."trashEntryId", "File"."createdAt", "File"."updatedAt", "File"."modifiedAt", "asked"."name" as "askedName" from "File" inner join "User" as "owner" on "owner"."id" = "File"."ownerUserId" left join "Folder" as "parent" on "parent"."id" = "File"."folderId" left join "TrashEntry" as "trash" on "trash"."id" = "File"."trashEntryId" inner join unnest($1::text[]) as asked(name) on "File"."originalName" = asked.name where "File"."ownerUserId" = $2 and "File"."folderId" = $3 and "File"."deletedAt" is null order by "File"."createdAt";

select "File"."id", "File"."storageKey", "File"."contentChecksum", "File"."storageRevision", coalesce("Folder"."locked" OR "TrashEntry"."locked", false) as "locked" from "File" left join "Folder" on "Folder"."id" = "File"."folderId" left join "TrashEntry" on "TrashEntry"."id" = "File"."trashEntryId";

select "Folder"."id", "Folder"."ownerUserId", "owner"."storageId" as "ownerStorageId", "Folder"."parentId", "Folder"."name", "Folder"."isFilesRoot", "Folder"."isLockedRoot", "Folder"."locked", "trash"."locked" as "trashedFromLocked", "Folder"."color", "Folder"."icon", "Folder"."deletedAt", "Folder"."storageRevision", "Folder"."trashEntryId", "Folder"."createdAt", "Folder"."modifiedAt" from "Folder" inner join "User" as "owner" on "owner"."id" = "Folder"."ownerUserId" left join "TrashEntry" as "trash" on "trash"."id" = "Folder"."trashEntryId" where "Folder"."id" = $1;

select "Folder"."id", "Folder"."ownerUserId", "owner"."storageId" as "ownerStorageId", "Folder"."parentId", "Folder"."name", "Folder"."isFilesRoot", "Folder"."isLockedRoot", "Folder"."locked", "trash"."locked" as "trashedFromLocked", "Folder"."color", "Folder"."icon", "Folder"."deletedAt", "Folder"."storageRevision", "Folder"."trashEntryId", "Folder"."createdAt", "Folder"."modifiedAt" from "Folder" inner join "User" as "owner" on "owner"."id" = "Folder"."ownerUserId" left join "TrashEntry" as "trash" on "trash"."id" = "Folder"."trashEntryId" where "Folder"."ownerUserId" = $1 and "Folder"."id" = any($2) order by "Folder"."isFilesRoot" desc, "Folder"."parentId", "Folder"."name", "Folder"."createdAt";

select "Folder"."id", "Folder"."ownerUserId", "owner"."storageId" as "ownerStorageId", "Folder"."parentId", "Folder"."name", "Folder"."isFilesRoot", "Folder"."isLockedRoot", "Folder"."locked", "trash"."locked" as "trashedFromLocked", "Folder"."color", "Folder"."icon", "Folder"."deletedAt", "Folder"."storageRevision", "Folder"."trashEntryId", "Folder"."createdAt", "Folder"."modifiedAt" from "Folder" inner join "User" as "owner" on "owner"."id" = "Folder"."ownerUserId" left join "TrashEntry" as "trash" on "trash"."id" = "Folder"."trashEntryId" where "Folder"."ownerUserId" = $1 and "Folder"."isFilesRoot" = $2;

select "Folder"."id", "Folder"."ownerUserId", "owner"."storageId" as "ownerStorageId", "Folder"."parentId", "Folder"."name", "Folder"."isFilesRoot", "Folder"."isLockedRoot", "Folder"."locked", "trash"."locked" as "trashedFromLocked", "Folder"."color", "Folder"."icon", "Folder"."deletedAt", "Folder"."storageRevision", "Folder"."trashEntryId", "Folder"."createdAt", "Folder"."modifiedAt", "asked"."name" as "askedName" from "Folder" inner join "User" as "owner" on "owner"."id" = "Folder"."ownerUserId" left join "TrashEntry" as "trash" on "trash"."id" = "Folder"."trashEntryId" inner join unnest($1::text[]) as asked(name) on "Folder"."name" = asked.name where "Folder"."ownerUserId" = $2 and "Folder"."parentId" = $3 and "Folder"."deletedAt" is null and "Folder"."id" != $4 order by "Folder"."createdAt";

select "Folder"."id", "Folder"."ownerUserId", "owner"."storageId" as "ownerStorageId", "Folder"."parentId", "Folder"."name", "Folder"."isFilesRoot", "Folder"."isLockedRoot", "Folder"."locked", "trash"."locked" as "trashedFromLocked", "Folder"."color", "Folder"."icon", "Folder"."deletedAt", "Folder"."storageRevision", "Folder"."trashEntryId", "Folder"."createdAt", "Folder"."modifiedAt", "asked"."name" as "askedName" from "Folder" inner join "User" as "owner" on "owner"."id" = "Folder"."ownerUserId" left join "TrashEntry" as "trash" on "trash"."id" = "Folder"."trashEntryId" inner join unnest($1::text[]) as asked(name) on "Folder"."name" = asked.name where "Folder"."ownerUserId" = $2 and "Folder"."parentId" = $3 and "Folder"."deletedAt" is null order by "Folder"."createdAt";

select "Folder"."id", "Folder"."parentId", "Folder"."name", "Folder"."locked", "TrashEntry"."locked" as "trashLocked", "Folder"."deletedAt", "Folder"."storageRevision" from "Folder" left join "TrashEntry" on "TrashEntry"."id" = "Folder"."trashEntryId" where "Folder"."id" = any($1) and "Folder"."isFilesRoot" = $2;

select "dedupeKey" from "BackgroundJob" where "kind" = any($1) and "status" = any(["queued","running"]);

select "entity"."entityId" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "entity"."entityType" = any(["file","version"]) and "mutation"."status" = any(["preparing","prepared","running","retrying","metadata_committed","finalizing","recovery_required"]);

select "entity"."entityId", "mutation"."id", "kind", "status" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "entity"."entityType" = "file" and "entity"."entityId" = any($2) and "mutation"."status" = any(["prepared","running","retrying","metadata_committed","finalizing","recovery_required"]);

select "entity"."entityId", "mutation"."id", "kind", "status" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "entity"."entityType" = "folder" and "entity"."entityId" = any($2) and "mutation"."status" = any(["prepared","running","retrying","metadata_committed","finalizing","recovery_required"]);

select "entity"."mutationId" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "mutation"."status" = "recovery_required" and ("entity"."entityType" = "file" and "entity"."entityId" = any($3)) limit $4;

select "entity"."mutationId" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "mutation"."status" = "recovery_required" and ("entity"."entityType" = "folder" and "entity"."entityId" = any($3)) limit $4;

select "entity"."mutationId" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "mutation"."status" = "recovery_required" and (("entity"."entityType" = "file" and "entity"."entityId" = any($3)) or ("entity"."entityType" = "folder" and "entity"."entityId" = any($5))) limit $6;

select "entity"."mutationId" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "mutation"."status" = "recovery_required" and (("entity"."entityType" = "version" and "entity"."entityId" = any($3)) or ("entity"."entityType" = "file" and "entity"."entityId" = any($5))) limit $6;

select "entityType", "entityId" from "StorageMutationEntity" where "mutationId" = $1 and "entityType" = any(["file","folder"]);

select "filesFolderId" from "Instance" where "id" = "singleton";

select "id" from "TrashEntry" where "storageRootKey" = any($1) limit $2;

select "id", "fileId", "kind", "profile", "storageKey" from "MediaDerivative";

select "id", "fileId", "storageKey", "contentChecksum", "storageRevision" from "FileVersion";

select "id", "fileId", "storageKey", "sizeBytes", "contentChecksum", "storageRevision" from "FileVersion" where "fileId" = any($1) order by "createdAt";

select "id", "folderId", "originalName", "deletedAt" from "File" where "ownerUserId" = $1 and "id" = any($2);

select "id", "kind", "ownerUserId" from "StorageMutation" where "status" = "recovery_required";

select "id", "kind", "status", "ownerUserId", exists (select "held"."id" from "StorageMutationResource" as "held" where "held"."mutationId" = "mutation"."id" and "held"."resourceKey" = $1 and "held"."releasedAt" is null) as "global" from "StorageMutation" as "mutation" where "kind" = "legacy_recovery" and "status" = "recovery_required" and ("ownerUserId" = any($4) or exists (select "held"."id" from "StorageMutationResource" as "held" where "held"."mutationId" = "mutation"."id" and "held"."resourceKey" = $5 and "held"."releasedAt" is null));

select "id", "ownerUserId" from "File" where "id" = any($1);

select "id", "ownerUserId" from "Folder" where "id" = any($1);

select "id", "parentId", "name", "deletedAt" from "Folder" where "ownerUserId" = $1 and "id" = any($2);

select "id", "storageRevision" from "File" where "id" = any($1);

select "id", "storageRevision" from "FileVersion" where "id" = any($1);

select "id", "storageRevision" from "Folder" where "id" = any($1);

select "mutation"."kind", "mutation"."status", "mutation"."ownerUserId", "mutation"."idempotencyKey", "mutation"."requestHash", "mutation"."resultJson" from "StorageMutation" as "mutation" where "idempotencyKey" = any($1);

select "mutation"."kind", "mutation"."status", "mutation"."ownerUserId", "mutation"."idempotencyKey", "mutation"."requestHash", "mutation"."resultJson", "entity"."entityId" from "StorageMutationEntity" as "entity" inner join "StorageMutation" as "mutation" on "mutation"."id" = "entity"."mutationId" where "entity"."entityType" = "file" and "entity"."entityId" = any($2) and "mutation"."kind" = "upload_create" and "mutation"."ownerUserId" = $4;

select "mutationId" from "StorageMutationResource" where "releasedAt" is null and "mutationId" <> all($1) and "resourceKey" = $2 limit $3;

select "originDeviceId" from "StorageMutation" where "id" = $1;

select "step"."action", "step"."expectedNodeType", "step"."sourceKey", "step"."targetKey" from "StorageMutationStep" as "step" inner join "StorageMutation" as "mutation" on "mutation"."id" = "step"."mutationId" where "mutation"."status" = any(["prepared","running","retrying","metadata_committed","finalizing","recovery_required"]);

select "storageKey" from "ZipArchive" where "storageKey" is not null;

select "storageProtocolVersion" from "Instance" where "id" = "singleton";

select "storageRootKey", "layoutVersion" from "TrashEntry" where "id" = $1;

select "tmpPath" from "UploadSession" where "stagingReleasedAt" is null and "status" = any(["allocating","created","receiving","committing"]);

select * from "BackgroundJob" where "kind" = $1 and ("status" = "queued" or ("status" = "running" and ("leaseExpiresAt" >= $4 or ("leaseExpiresAt" is null and "lockedAt" >= $5)))) and "queueName" = "default" and "runAt" <= $7 order by "runAt", "id" limit $8;

select * from "StorageMutation" where "id" = $1;

select * from "StorageMutation" where "idempotencyKey" = $1;

select * from "StorageMutation" where (("status" = any(["prepared","retrying"]) and "nextAttemptAt" <= $2) or ("status" = "prepared" and "updatedAt" <= $4) or ("status" = "running" and "leaseExpiresAt" <= $6) or ("status" = any(["metadata_committed","finalizing"]) and ("nextAttemptAt" is null or "nextAttemptAt" <= $8) and ("leaseExpiresAt" is null or "leaseExpiresAt" <= $9))) order by "attemptCount" = 0, row_number() OVER (PARTITION BY "ownerUserId", "attemptCount" = 0 ORDER BY "nextAttemptAt", "createdAt"), "nextAttemptAt", "createdAt" limit $10;

select * from "StorageMutationEntity" where "mutationId" = any($1);

select * from "StorageMutationResource" where "mutationId" = any($1);

select * from "StorageMutationStep" where "mutationId" = any($1) order by "ordinal";

select * from "SystemSettings" where "id" = "singleton";

start transaction isolation level serializable;

update "File" set "storageCheckedAt" = $1, "storageStatus" = "missing", "storageMissingAt" = $3, "storageDamagedAt" = $4 where "id" = any($5);

update "RestoreReconciliationRun" set "status" = "running", "startedAt" = $2, "completedAt" = $3, "lastError" = $4 where "backgroundJobId" = $5 returning *;

update "RestoreReconciliationRun" set "status" = "succeeded", "completedAt" = $2, "missingOriginalCount" = $3, "orphanedStorageCount" = $4, "detailsJson" = $5, "lastError" = $6 where "backgroundJobId" = $7 returning *;

update "StorageMutation" set "leaseExpiresAt" = $1 where "id" = $2 and "leaseOwner" = $3 and "leaseToken" = $4 and "status" = any(["running","metadata_committed","finalizing"]) and "leaseExpiresAt" > $6;

update "StorageMutation" set "reservedBytes" = $1 where "id" = $2 and "reservedBytes" is not null;

update "StorageMutation" set "resultJson" = $1 where "idempotencyKey" = $2 and "status" = "succeeded";

update "StorageMutation" set "status" = "finalizing" where "id" = $2 and "leaseOwner" = $3 and "leaseToken" = $4 and "status" = "metadata_committed" and "leaseExpiresAt" > $6;

update "StorageMutation" set "status" = "metadata_committed", "metadataCommittedAt" = $2 where "id" = $3 and "leaseOwner" = $4 and "leaseToken" = $5 and "status" = "running" and "leaseExpiresAt" > $7;

update "StorageMutation" set "status" = "metadata_committed", "metadataCommittedAt" = $2, "resultJson" = $3 where "id" = $4 and "leaseOwner" = $5 and "leaseToken" = $6 and "status" = "running" and "leaseExpiresAt" > $8;

update "StorageMutation" set "status" = "prepared" where "id" = $2;

update "StorageMutation" set "status" = "succeeded", "completedAt" = $2, "intentJson" = jsonb_strip_nulls(jsonb_build_object('redacted', true, 'itemCount', "intentJson"->'tree'->'itemCount')), "leaseOwner" = $3, "leaseExpiresAt" = $4, "lastError" = $5 where "id" = $6 and "leaseOwner" = $7 and "leaseToken" = $8 and "leaseExpiresAt" > $9;

update "StorageMutation" set "status" = "succeeded", "resultJson" = $2, "completedAt" = $3, "intentJson" = jsonb_strip_nulls(jsonb_build_object('redacted', true, 'itemCount', "intentJson"->'tree'->'itemCount')), "leaseOwner" = $4, "leaseExpiresAt" = $5, "lastError" = $6 where "id" = $7 and "leaseOwner" = $8 and "leaseToken" = $9 and "leaseExpiresAt" > $10;

update "StorageMutationResource" set "fenceToken" = $1 where "mutationId" = $2 and "releasedAt" is null;

update "StorageMutationResource" set "releasedAt" = $1 where "mutationId" = $2 and "releasedAt" is null;

update "StorageMutationStep" set "status" = "applied", "appliedAt" = $2, "attemptCount" = "attemptCount" + $3, "lastError" = $4 where "id" = any($5) and "mutationId" = $6;
