import { ShieldCheck } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

import { DetailsRows } from "@/components/file-list/details-panel";
import { ItemIcon } from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import { useTime } from "@/components/time-provider";
import { formatDateTime } from "@/lib/time";
import { Button } from "@staaash/ui/components/button";
import { cn } from "@staaash/ui/utils";

import { formatWorkspaceFileSize } from "../workspace-item-helpers";
import { reasonsOf } from "./copy-order";
import { folderOf, type Copy, type CopySet, type Row } from "./data";

/**
 * The next file's button lands under the pointer, so the second half of a
 * double-click must not answer for a file nobody has seen yet.
 */
function useFreshPress() {
  const readyAt = useRef(Infinity);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      readyAt.current = performance.now() + 400;
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (act: () => void) => (event: { timeStamp: number }) => {
    // When the click was made: a busy browser can hand it over much later.
    if (event.timeStamp < readyAt.current) return;
    readyAt.current = Infinity;
    act();
  };
}

/** The copies of one file. Keeping one sends the others to trash. */
export function CopyPicker({
  set,
  shown,
  onShow,
  onKeep,
  onKeepAll,
  onSkip,
}: {
  set: CopySet;
  /** The copy being looked at. */
  shown: Copy;
  onShow: (item: Copy) => void;
  onKeep: (item: Copy) => void;
  /** Off for a file whose copies all stay already. */
  onKeepAll: (on: boolean) => void;
  onSkip: () => void;
}) {
  const { timeZone, clock } = useTime();
  const { items } = set;
  // One copy in use is the one to keep. With more, or none, it is a choice.
  const inUse = items.filter((item) => reasonsOf(item).length);
  const suggested = inUse.length === 1 ? inUse[0] : null;
  const press = useFreshPress();
  // Read aloud, copies with the same name need their folder to tell them
  // apart. On screen the details under the list say it.
  const sameName = ({ name }: Copy) =>
    items.filter((item) => item.name === name).length > 1;
  return (
    <section className="flex min-h-0 flex-col gap-3">
      <PanelHeader title={`Keep 1, trash ${items.length - 1}`}>
        <Button
          size="sm"
          variant="ghost"
          onClick={press(() => onKeepAll(!set.kept))}
        >
          {set.kept ? "Stop keeping all" : "Keep all"}
        </Button>
        {set.kept ? null : <SkipButton onClick={press(onSkip)} />}
      </PanelHeader>
      <ul className="-mx-2 my-0 grid min-h-0 list-none content-start gap-0.5 overflow-y-auto overscroll-contain p-0 pointer-fine:has-[[data-keep]:hover]:[&>li:not(:has([data-keep]:hover))]:opacity-40">
        {items.map((item) => {
          const reasons = reasonsOf(item);
          return (
            <li
              className={cn(
                "rounded-xl transition-opacity duration-100",
                item === shown ? "bg-foreground/8" : "hover:bg-foreground/4",
              )}
              key={item.id}
            >
              <div className="flex items-center gap-2 pr-2.5">
                <button
                  aria-pressed={item === shown}
                  className="flex min-h-14 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl py-2 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  type="button"
                  onClick={() => onShow(item)}
                >
                  <ItemIcon item={item} />
                  <span className="grid min-w-0 flex-1">
                    <MiddleName
                      className="text-body font-medium"
                      name={item.name}
                    />
                    {sameName(item) ? (
                      <span className="sr-only">{folderOf(item)}</span>
                    ) : null}
                    {reasons.length ? (
                      <span className="flex items-center gap-1 text-meta text-primary-ink">
                        <ShieldCheck
                          aria-hidden
                          className="size-3.5 shrink-0"
                        />
                        {reasons
                          .map((reason, at) =>
                            at ? reason.toLowerCase() : reason,
                          )
                          .join(", ")}
                      </span>
                    ) : null}
                  </span>
                </button>
                <Button
                  aria-label={`Keep ${item.name}${sameName(item) ? ` in ${folderOf(item)}` : ""}`}
                  className="max-sm:h-10 max-sm:px-4"
                  data-keep
                  size="sm"
                  variant={item === suggested ? "default" : "outline"}
                  onClick={press(() => onKeep(item))}
                >
                  Keep
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {/* Under the list, not inside it, so the Keep buttons never move. */}
      <div
        aria-live="polite"
        className="shrink-0 border-t border-border px-1 pt-3 [&_dd]:wrap-anywhere [&_dd]:whitespace-normal"
      >
        <DetailsRows
          rows={[
            ["Location", shown.locationLabel],
            ["Size", formatWorkspaceFileSize(shown.sizeBytes)],
            ["Added", formatDateTime(shown.at, timeZone, clock)],
            ["Modified", formatDateTime(shown.modifiedAt, timeZone, clock)],
          ]}
        />
      </div>
    </section>
  );
}

/** A file on its own, from the biggest ones. */
export function FilePanel({
  file,
  onTrash,
  onSkip,
}: {
  file: Row;
  onTrash: () => void;
  onSkip: () => void;
}) {
  const { timeZone, clock } = useTime();
  const press = useFreshPress();
  return (
    <section className="grid gap-4">
      <PanelHeader title={formatWorkspaceFileSize(file.sizeBytes)}>
        <SkipButton onClick={press(onSkip)} />
      </PanelHeader>
      <div className="px-1 [&_dd]:wrap-anywhere [&_dd]:whitespace-normal">
        <DetailsRows
          rows={[
            ["Location", file.locationLabel],
            ["Added", formatDateTime(file.at, timeZone, clock)],
          ]}
        />
      </div>
      <Button onClick={press(onTrash)}>Move to trash</Button>
    </section>
  );
}

function SkipButton({
  onClick,
}: {
  onClick: ReturnType<ReturnType<typeof useFreshPress>>;
}) {
  return (
    <Button size="sm" variant="ghost" onClick={onClick}>
      Skip
    </Button>
  );
}

function PanelHeader({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 pl-1">
      <h2 className="m-0 font-sans text-base font-semibold tabular-nums">
        {title}
      </h2>
      <div className="flex shrink-0">{children}</div>
    </div>
  );
}
