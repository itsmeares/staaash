import { queryOptions } from "@tanstack/react-query";

import { api, read } from "@/lib/api";

import { loadRecent } from "../list-actions";
import type { RecentClientItem } from "../recent/recent-helpers";
import type { WorkspaceItemFilterType } from "../workspace-item-helpers";
import { reasonsOf } from "./copy-order";

const cleanUp = api.api.views["clean-up"];

export const duplicatesQuery = queryOptions({
  queryKey: ["clean-up", "duplicates"],
  queryFn: () => read(cleanUp.duplicates.$get()),
});

const BIG_FILES = 1000;

/**
 * The files of this type that take the most: 1,000 that are not in the
 * duplicates, which the page leaves out.
 */
export const bigFilesQuery = (filter: WorkspaceItemFilterType) =>
  queryOptions({
    queryKey: ["clean-up", "big", filter],
    queryFn: async ({ client }) => {
      const { groups } = await client.ensureQueryData(duplicatesQuery);
      const elsewhere = new Set(
        groups.flatMap(({ kept, items }) =>
          kept ? [] : items.map(({ id }) => id),
        ),
      );
      const files: Row[] = [];
      for (let offset = 0; ; offset += BIG_FILES) {
        const { items, total } = await loadRecent("added", {
          sort: "size",
          direction: "desc",
          filter,
          filesOnly: true,
          liveOnly: true,
          usableOnly: true,
          limit: BIG_FILES,
          offset,
        });
        files.push(...items);
        const found = files.filter(({ id }) => !elsewhere.has(id)).length;
        if (found >= BIG_FILES || offset + BIG_FILES >= total) return files;
      }
    },
  });

export const saveKeepAll = (ids: string[], keep: boolean) =>
  read(cleanUp["keep-all"].$post({ json: { ids, keep } }));

export type Row = RecentClientItem;
type Group = Awaited<
  ReturnType<NonNullable<typeof duplicatesQuery.queryFn>>
>["groups"][number];
/** One copy of a duplicated file. */
export type Copy = Group["items"][number];
/** One file and every place it is in. */
export type CopySet = ReturnType<typeof toSets>[number];

/** The files that still have copies without the ones on their way to trash. */
export const toSets = (groups: Group[], trashed: ReadonlySet<string>) =>
  groups.flatMap((group) => {
    const items = group.items.filter((item) => !trashed.has(item.id));
    const [main, ...others] = items;
    if (!main || !others.length) return [];
    return [
      {
        ...group,
        items,
        /** The copy that names and pictures the file. The server puts the
         * one to keep first. */
        main,
        /** What can go without asking. None when more than one is in use. */
        extras: others.some((item) => reasonsOf(item).length) ? [] : others,
        frees: group.sizeBytes * others.length,
      },
    ];
  });

export const copies = (count: number) =>
  `${count} ${count === 1 ? "copy" : "copies"}`;

export const sum = (rows: Row[]) =>
  rows.reduce((total, row) => total + (row.sizeBytes ?? 0), 0);

/** The folder a file is in, or "Files". */
export const folderOf = (item: Row) => item.locationLabel.split(" / ").at(-1)!;
