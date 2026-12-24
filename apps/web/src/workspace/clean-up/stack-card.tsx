import type { ReactNode } from "react";

import {
  ItemPreview,
  thumbnailUrlFor,
  type FileListCard,
  type FileListItem,
} from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import { cn } from "@staaash/ui/utils";

import { formatWorkspaceFileSize } from "../workspace-item-helpers";
import { copies, type CopySet, type Row } from "./data";

type Item = FileListItem & { data: Row };
type Context = {
  setOf: (row: Row) => CopySet | undefined;
  /** Shows the file with its copies, to keep one. */
  open: (row: Row) => void;
};

export function Thumb({
  file,
  className,
  icon,
}: {
  file: Row;
  className?: string;
  icon?: string;
}) {
  return (
    <ItemPreview
      className={className}
      iconClassName={icon}
      item={{ ...file, thumbnailUrl: thumbnailUrlFor(file) }}
    />
  );
}

const onHover =
  "opacity-0 transition-opacity duration-100 group-hover/item:opacity-100 group-aria-selected/item:opacity-100 focus-within:opacity-100";

/** A picture with the check mark and "…" in its corners. */
function Picture({
  row,
  className,
  icon,
  check,
  more,
  children,
}: {
  row: Row;
  className?: string;
  icon?: string;
  check?: ReactNode;
  more?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <span className="relative block">
      <Thumb className={className} file={row} icon={icon} />
      {children}
      {check ? <span className="absolute top-2 left-2">{check}</span> : null}
      {more ? (
        <span
          className={cn(
            "absolute top-1.5 right-1.5 rounded-md bg-card/90 shadow-raised",
            onHover,
          )}
        >
          {more}
        </span>
      ) : null}
    </span>
  );
}

/** How many copies there are, and the way to choose between them. */
export function CopiesButton({
  set,
  open,
  className,
  children,
}: {
  set: CopySet;
  open: () => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <button
      aria-label={`${copies(set.items.length)}, choose which to keep`}
      className={cn(
        "relative shrink-0 cursor-pointer rounded-xs whitespace-nowrap tabular-nums outline-none before:absolute before:-inset-2 focus-visible:ring-2 focus-visible:ring-ring",
        children
          ? ""
          : "text-meta text-muted-foreground hover:text-foreground hover:underline",
        className,
      )}
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        open();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children ?? copies(set.items.length)}
    </button>
  );
}

/** One clean picture, with a paper edge behind it for each copy. */
export const stackCard = ({ setOf, open }: Context): FileListCard<Item> => ({
  className: (selected) =>
    cn(
      "grid content-start gap-2.5 rounded-2xl p-2 sm:p-2.5",
      selected ? "bg-primary/12" : "hover:bg-hover",
    ),
  render: ({ data: row }, { check, more }) => {
    const set = setOf(row);
    const behind = Math.min((set?.items.length ?? 1) - 1, 2);
    return (
      <>
        <span className={cn("relative block", set && "pt-3")}>
          {[2, 1].slice(2 - behind).map((depth) => (
            <span
              aria-hidden
              className={cn(
                "absolute bottom-6 overflow-hidden rounded-xl transition-transform duration-200 ease-out motion-reduce:transition-none",
                depth === 2
                  ? "inset-x-[9%] top-0 group-hover/item:-translate-y-1"
                  : "inset-x-[4.5%] top-1.5 group-hover/item:-translate-y-0.5",
              )}
              key={depth}
            >
              <Thumb
                className={cn(
                  "aspect-auto size-full rounded-none",
                  thumbnailUrlFor(row)
                    ? depth === 2
                      ? "brightness-45"
                      : "brightness-70"
                    : depth === 2
                      ? "bg-foreground/8"
                      : "bg-foreground/14",
                )}
                file={row}
                icon="hidden"
              />
            </span>
          ))}
          <Picture
            check={check}
            className={cn(
              "aspect-4/3 rounded-xl",
              set && "shadow-[0_-3px_8px_rgb(0_0_0/0.35)]",
            )}
            icon="size-12 [&_svg]:size-10"
            more={more}
            row={row}
          >
            {set ? (
              <CopiesButton
                open={() => open(row)}
                className="absolute right-2 bottom-2 grid h-6 min-w-6 place-items-center rounded-full bg-black/70 px-2 text-meta font-semibold text-white ring-1 ring-white/20 hover:bg-black/85"
                set={set}
              >
                {set.items.length}
              </CopiesButton>
            ) : null}
          </Picture>
        </span>
        <span className="flex min-w-0 items-baseline justify-between gap-x-3 px-0.5 text-body max-sm:grid">
          <span className="min-w-0">
            <MiddleName className="font-medium" name={row.name} />
          </span>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {formatWorkspaceFileSize(row.sizeBytes)}
          </span>
        </span>
      </>
    );
  },
});
