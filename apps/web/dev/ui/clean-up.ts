import type { Hono } from "hono";
import { z } from "zod";

import type { getDuplicates } from "../../server/files/clean-up";
import { orderCopies } from "../../src/workspace/clean-up/copy-order";
import { jsonBody } from "./request";
import {
  folderOf,
  recentItem,
  type File,
  type Folder,
  type PreviewEnv,
  type State,
} from "./state";
import { ownedItems, shareStatus } from "./views";

const ownedFiles = (state: State) =>
  ownedItems(state).filter(
    (item): item is File =>
      "asset" in item && item.sizeBytes > 0 && !item.contentMissing,
  );

// The server compares checksums; uploaded samples settle for the same size.
const contentOf = (state: State, file: File) =>
  `${state.blobs.has(file.id) ? "upload" : file.asset}:${file.sizeBytes}`;

const sharedBy = (state: State, file: File) => {
  const links = new Set(
    state.shares
      .filter(
        (share) =>
          share.access !== "upload" && shareStatus(state, share) === "active",
      )
      .map((share) => share.targetId),
  );
  if (links.has(file.id)) return "link";
  let folder: Folder | null = folderOf(state, file.folderId!);
  while (folder && !links.has(folder.id))
    folder = folder.parentId ? folderOf(state, folder.parentId) : null;
  return folder && "folder";
};

const listDuplicates = (
  state: State,
): Awaited<ReturnType<typeof getDuplicates>> => {
  const groups = new Map<string, File[]>();
  for (const file of ownedFiles(state)) {
    const content = contentOf(state, file);
    groups.set(content, [...(groups.get(content) ?? []), file]);
  }
  return {
    groups: [...groups]
      .filter(([, files]) => files.length > 1)
      .map(([checksum, files]) => ({
        checksum,
        sizeBytes: files[0]!.sizeBytes,
        kept: files.every((file) => state.keptCopies.get(file.id) === checksum),
        items: orderCopies(
          files
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .map((file) => ({
              ...recentItem(state, file),
              at: file.createdAt,
              modifiedAt: file.modifiedAt,
              shared: sharedBy(state, file),
              isPinned: file.pinned,
              versions: state.versions.get(file.id)?.length ?? 0,
            })),
        ),
      }))
      .sort(
        (a, b) =>
          b.sizeBytes * (b.items.length - 1) -
          a.sizeBytes * (a.items.length - 1),
      ),
    more: false,
  };
};

export function mountCleanUp(app: Hono<PreviewEnv>) {
  app.get("/api/views/clean-up/duplicates", (c) =>
    c.json(listDuplicates(c.var.state)),
  );
  app.post("/api/views/clean-up/keep-all", async (c) => {
    const { state } = c.var;
    const { ids, keep } = z
      .object({ ids: z.array(z.string()), keep: z.boolean() })
      .parse(await jsonBody(c.req.raw));
    for (const file of ownedFiles(state))
      if (ids.includes(file.id))
        if (keep) state.keptCopies.set(file.id, contentOf(state, file));
        else state.keptCopies.delete(file.id);
    return c.json({ ok: true });
  });
}
