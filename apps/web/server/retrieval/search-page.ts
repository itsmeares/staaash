import { storageReadPredicate } from "@/server/storage-read-guard";
import { getDb, sql } from "@staaash/db/client";
import { fileTextIsCurrent } from "@staaash/db/file-text";
import { normalizeSearchText, splitSearchWords } from "@/server/search";
import type { SearchMatchKind } from "@/server/types";
import { hydrateRetrievalPage } from "./page";

/** Only the newest text matches are ranked, so a common word stays fast. */
const RANKED_TEXT_MATCHES = 1000;
/** Snippets come from the start of the text; ts_headline reads every byte it gets. */
const SNIPPET_SOURCE_CHARS = 100_000;
/** What staaash_list_search_text trims, except the spaces it turns into " ". */
const TRIMMED_SPACES = " \t\n\v\f\r\u1680\u2028\u2029\ufeff";

export async function getSearchPage(
  userId: string,
  text: string,
  {
    offset = 0,
    limit = 50,
    kind,
    usableOnly = false,
    withinFolderId,
    locked = false,
  }: {
    offset?: number;
    limit?: number;
    kind?: "folder" | "file";
    usableOnly?: boolean;
    /** Only what is inside this folder, not the folder itself. */
    withinFolderId?: string;
    /** Search Locked instead of everything outside it. */
    locked?: boolean;
  } = {},
) {
  const { words, phrases } = splitSearchWords(text);
  const query = normalizeSearchText(text.replaceAll('"', ""));
  if (!query) return { items: [], total: 0 };
  const textQuery = sql`staaash_text_query(${words}, ${phrases}::text[])`;
  // Paths run through folders above the limit, so they don't count.
  const nameHit = withinFolderId
    ? sql`position(${query} in n) > 0`
    : sql`(position(${query} in n) > 0 OR position(${query} in p) > 0)`;
  const pattern = query
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/[σς]/g, "[σς]");
  // Words are runs of a-z and 0-9, so a query with anything else starts none.
  const wordStart = /^[a-z0-9]+$/.test(query) ? `(^|[^a-z0-9])${query}` : null;
  const wholeWord = wordStart && `${wordStart}([^a-z0-9]|$)`;
  const { rows } = await sql<{
    id: string;
    kind: "folder" | "file";
    rank: number;
    snippet: string | null;
    total: bigint;
  }>`
    WITH RECURSIVE paths(id, path, visited) AS (
      SELECT f.id, CASE WHEN f."isFilesRoot" THEN f.name ELSE COALESCE((SELECT name FROM "Folder" WHERE "ownerUserId" = ${userId} AND "isFilesRoot" LIMIT 1), 'Files') || ' / ' || f.name END, ARRAY[f.id]
      FROM "Folder" f WHERE f."ownerUserId" = ${userId} AND f."deletedAt" IS NULL
      AND (f."isFilesRoot" OR NOT EXISTS (SELECT 1 FROM "Folder" parent WHERE parent.id = f."parentId" AND parent."ownerUserId" = ${userId} AND parent."deletedAt" IS NULL))
      UNION ALL
      SELECT child.id, CASE WHEN child."isLockedRoot" THEN 'Locked' ELSE paths.path || ' / ' || child.name END, visited || child.id
      FROM paths JOIN "Folder" child ON child."parentId" = paths.id
      WHERE child."ownerUserId" = ${userId} AND child."deletedAt" IS NULL AND NOT child.id = ANY(visited)
    ), path_matches(id) AS (
      SELECT id FROM "Folder" WHERE "ownerUserId" = ${userId} AND "deletedAt" IS NULL AND NOT "isFilesRoot"
      AND position(${query} in staaash_list_search_text(name)) > 0
      UNION
      SELECT child.id FROM path_matches JOIN "Folder" child ON child."parentId" = path_matches.id
      WHERE child."ownerUserId" = ${userId} AND child."deletedAt" IS NULL
    ), file_ids AS (
      SELECT id FROM "File" WHERE "ownerUserId" = ${userId} AND "deletedAt" IS NULL AND "storageStatus" = 'available'
      AND "searchName" ~* unaccent(lower(${pattern}))
      UNION
      SELECT id FROM "File" WHERE "ownerUserId" = ${userId} AND "deletedAt" IS NULL AND "storageStatus" = 'available'
      AND "folderId" IN (SELECT id FROM path_matches)
    ), text_hits AS MATERIALIZED (
      SELECT t."fileId" AS id, row_number() OVER (ORDER BY f."modifiedAt" DESC, f.id) AS recency
      FROM "FileText" t JOIN "File" f ON f.id = t."fileId"
      WHERE ${kind !== "folder"} AND ${textQuery} IS NOT NULL
      AND t."ownerUserId" = ${userId} AND t.words @@ ${textQuery}
      AND f."ownerUserId" = ${userId} AND f."deletedAt" IS NULL AND f."storageStatus" = 'available'
      AND ${fileTextIsCurrent("t", "f")}
    ), text_ids AS (
      SELECT h.id, CASE WHEN h.recency <= ${RANKED_TEXT_MATCHES} THEN ts_rank(t.words, ${textQuery}) ELSE 0 END AS score
      FROM text_hits h JOIN "FileText" t ON t."fileId" = h.id
    )${
      withinFolderId
        ? sql`, within(id) AS (
      SELECT id FROM "Folder" WHERE id = ${withinFolderId} AND "ownerUserId" = ${userId} AND "deletedAt" IS NULL
      UNION
      SELECT child.id FROM within JOIN "Folder" child ON child."parentId" = within.id
      WHERE child."ownerUserId" = ${userId} AND child."deletedAt" IS NULL
    )`
        : sql``
    }, candidates AS (
      SELECT f.id, 'folder'::text AS kind, staaash_list_search_text('/ ' || f.name) AS tail, f."modifiedAt" AS updated, f."parentId" AS parent, NULL::real AS score
      FROM "Folder" f
      WHERE ${kind !== "file"} AND f."ownerUserId" = ${userId} AND NOT f."isFilesRoot" AND f."deletedAt" IS NULL
        AND NOT f."isLockedRoot" AND f.locked = ${locked}
      UNION ALL
      SELECT f.id, 'file', staaash_list_search_text('/ ' || f."originalName"), f."modifiedAt", f."folderId", t.score
      FROM (SELECT id FROM file_ids UNION SELECT id FROM text_ids) selected JOIN "File" f ON f.id = selected.id
      LEFT JOIN text_ids t ON t.id = f.id
      LEFT JOIN "Folder" parent ON parent.id = f."folderId"
      WHERE ${kind !== "folder"} AND f."ownerUserId" = ${userId} AND f."deletedAt" IS NULL AND f."storageStatus" = 'available'
        AND COALESCE(parent.locked, FALSE) = ${locked}
    ), parent_paths AS MATERIALIZED (
      SELECT id, staaash_list_search_text(path || ' /') AS path FROM paths WHERE id IN (SELECT parent FROM candidates)
    ), normalized AS MATERIALIZED (
      SELECT c.*, ltrim(substr(c.tail, 3), ${TRIMMED_SPACES}) AS n, COALESCE(parent.path, 'files /') || substr(c.tail, 2) AS p
      FROM candidates c LEFT JOIN parent_paths parent ON parent.id = c.parent
    ), ranked AS (
      SELECT *, CASE
        WHEN NOT ${nameHit} THEN 3
        WHEN n = ${query} OR p ~ ${wholeWord} THEN 0
        WHEN starts_with(n, ${query}) OR starts_with(p, ${query}) OR p ~ ${wordStart} THEN 1
        ELSE 2 END AS rank
      FROM normalized WHERE (${nameHit} OR score IS NOT NULL)
      ${kind ? sql`AND kind = ${kind}` : sql``}
      ${withinFolderId ? sql`AND parent IN (SELECT id FROM within)` : sql``}
      ${usableOnly ? sql`AND (${storageReadPredicate(userId, sql`normalized.id`, sql`normalized.kind`)})` : sql``}
    )
    SELECT page.id, page.kind, page.rank, totals.total, CASE WHEN page.rank = 3 THEN (
      SELECT ts_headline('public.staaash_text', left(t.text, ${SNIPPET_SOURCE_CHARS}), ${textQuery},
        'MaxFragments=1, MaxWords=24, MinWords=10, StartSel="", StopSel=""')
      FROM "FileText" t WHERE t."fileId" = page.id
    ) END AS snippet
    FROM (SELECT COUNT(*) AS total FROM ranked) totals
    LEFT JOIN LATERAL (
      SELECT id, kind, rank FROM ranked
      ORDER BY rank, CASE WHEN rank = 3 THEN score END DESC NULLS LAST, updated DESC, p COLLATE "en-US-x-icu", n COLLATE "en-US-x-icu", id COLLATE "en-US-x-icu"
      OFFSET ${Math.max(0, Math.trunc(offset))} LIMIT ${Math.max(1, Math.min(50, Math.trunc(limit)))}
    ) page ON TRUE`.execute(getDb());
  const refs = rows.filter((row) => row.id !== null);
  const page = await hydrateRetrievalPage(userId, {
    items: refs,
    total: Number(rows[0]?.total ?? 0),
  });
  const matches = new Map(refs.map((row) => [row.id, row]));
  return {
    ...page,
    items: page.items.map((item) => {
      const match = matches.get(item.id);
      return {
        ...item,
        matchKind: (
          ["exact", "prefix", "substring", "text"] satisfies SearchMatchKind[]
        )[match?.rank ?? 2],
        ...(match?.snippet ? { snippet: tidySnippet(match.snippet) } : {}),
      };
    }),
  };
}

const tidySnippet = (snippet: string) => snippet.replace(/\s+/g, " ").trim();
