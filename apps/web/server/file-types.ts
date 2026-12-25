import { sql, type Sql } from "@staaash/db/client";
import {
  GCODE_NAME_PATTERN,
  HEIC_NAME_PATTERN,
  RAW_NAME_PATTERN,
  TIFF_NAME_PATTERN,
  MODEL_NAME_PATTERN,
  TEXT_NAME_PATTERN,
  VIEWER_MIME_PREFIXES,
} from "@staaash/config/media-types";

const viewerMimePattern = `^(${VIEWER_MIME_PREFIXES.map(([prefix]) => prefix).join("|")})`;

/**
 * Matches the viewer's recognition without rewriting stored metadata: 3D
 * files and G-code by name, the rest by MIME type first, then by name.
 * Name patterns may only read the last ending: storage totals pass just that.
 */
export const fileMimeTypeSql = (mime: Sql, name: Sql) => {
  const normalized = sql`btrim(split_part(lower(${mime}), ';', 1))`;
  return sql`CASE
    WHEN lower(${name}) ~ ${MODEL_NAME_PATTERN} THEN 'model/' || substring(lower(${name}) from ${MODEL_NAME_PATTERN})
    WHEN lower(${name}) ~ ${GCODE_NAME_PATTERN} THEN 'text/x-gcode'
    WHEN ${normalized} ~ ${viewerMimePattern} THEN ${normalized}
    WHEN lower(${name}) ~ ${TEXT_NAME_PATTERN} THEN 'text/plain'
    WHEN lower(${name}) ~ ${RAW_NAME_PATTERN} THEN 'image/x-dcraw'
    WHEN lower(${name}) ~ ${HEIC_NAME_PATTERN} THEN 'image/heic'
    WHEN lower(${name}) ~ ${TIFF_NAME_PATTERN} THEN 'image/tiff'
    ELSE ${normalized} END`;
};
