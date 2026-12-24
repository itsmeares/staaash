import { AppLink } from "@/components/app-link";
import { confirmAction } from "@/components/confirm-dialog";
import { TypeFilter } from "@/components/file-list/type-filter";
import { Button } from "@staaash/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyTitle,
} from "@staaash/ui/components/empty";
import { Tabs, TabsList, TabsTab } from "@staaash/ui/components/tabs";

import {
  formatWorkspaceFileSize,
  WORKSPACE_ITEM_FILTERS,
} from "../workspace-item-helpers";
import { copies, folderOf, type Copy } from "./data";
import { SIZES, type CleanUp } from "./use-clean-up";

export function Filters({ filters }: Pick<CleanUp, "filters">) {
  return (
    <>
      <Tabs
        value={filters.minSize}
        onValueChange={(next) => filters.setMinSize(String(next))}
      >
        <TabsList aria-label="Size" size="sm">
          {SIZES.map((option) => (
            <TabsTab
              aria-label={option.label}
              className="px-2 tabular-nums"
              key={option.id}
              value={option.id}
            >
              {option.short}
            </TabsTab>
          ))}
        </TabsList>
      </Tabs>
      <TypeFilter
        options={WORKSPACE_ITEM_FILTERS.filter(({ id }) => id !== "folder")}
        value={filters.type}
        onValueChange={filters.setType}
      />
    </>
  );
}

const extraCopies = (count: number) => copies(count).replace(" ", " extra ");

const names = new Intl.ListFormat("en", { type: "conjunction" });

/** "9 come from Phone backup, 7 from Photo archive, and 3 from Files." */
const whereFrom = (extras: Copy[]) => {
  const counts = new Map<string, number>();
  for (const item of extras)
    counts.set(folderOf(item), (counts.get(folderOf(item)) ?? 0) + 1);
  const folders = [...counts].sort((a, b) => b[1] - a[1]);
  const rest = folders.slice(3).reduce((sum, [, count]) => sum + count, 0);
  const [first, ...others] = [
    ...folders.slice(0, 3).map(([folder, count]) => [count, folder] as const),
    ...(rest ? [[rest, "other folders"] as const] : []),
  ];
  return `${names.format([
    `${first![0]} ${first![0] === 1 ? "comes" : "come"} from ${first![1]}`,
    ...others.map(([count, folder]) => `${count} from ${folder}`),
  ])}.`;
};

/** What the extra copies take, and the two ways to be rid of them. */
export function ExtrasLine({
  cleanUp,
  onReview,
}: {
  cleanUp: CleanUp;
  onReview: () => void;
}) {
  const { sets, frees, trashExtras } = cleanUp;
  const extras = sets.flatMap((set) => set.extras);
  const count = sets.reduce((sum, set) => sum + set.items.length - 1, 0);
  if (!count) return null;
  const yours = sets.filter((set) => !set.extras.length).length;
  const trashAll = async () => {
    if (
      await confirmAction({
        title: `Trash ${extraCopies(extras.length)}?`,
        description: `${whereFrom(extras)} One copy of each file stays${
          yours
            ? `, and ${yours} ${yours === 1 ? "file is" : "files are"} left for you to choose`
            : ""
        }.`,
        confirmLabel: "Trash extra copies",
      })
    )
      trashExtras(sets);
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-hover py-2.5 pr-2.5 pl-4 max-sm:p-3">
      <span className="text-body max-sm:px-1">
        {extraCopies(count)} {count === 1 ? "takes" : "take"}{" "}
        <b className="font-semibold tabular-nums">
          {formatWorkspaceFileSize(frees)}
        </b>
      </span>
      <span className="flex gap-2 max-sm:w-full max-sm:*:flex-1">
        <Button
          size="sm"
          variant={extras.length ? "outline" : "default"}
          onClick={onReview}
        >
          Go one by one
        </Button>
        {extras.length ? (
          <Button size="sm" onClick={() => void trashAll()}>
            Trash extra copies
          </Button>
        ) : null}
      </span>
    </div>
  );
}

/** What an empty list says, with the ways on from there. */
export function Nothing({
  title,
  cleaned,
  onShowSmaller,
}: {
  title: string;
  /** Something was trashed on this visit. */
  cleaned?: boolean;
  onShowSmaller?: () => void;
}) {
  return (
    <Empty className="min-h-64">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
      {cleaned || onShowSmaller ? (
        <EmptyContent className="flex-row justify-center">
          {onShowSmaller ? (
            <Button size="sm" variant="outline" onClick={onShowSmaller}>
              Show smaller duplicates
            </Button>
          ) : null}
          {cleaned ? (
            <Button render={<AppLink href="/trash" />} size="sm">
              Open trash
            </Button>
          ) : null}
        </EmptyContent>
      ) : null}
    </Empty>
  );
}
