import { useSuspenseQuery } from "@tanstack/react-query";
import { Copy, File, History, Trash2 } from "lucide-react";
import type { ReactNode } from "react";

import { AppLink } from "@/components/app-link";
import { PageHeader } from "@/components/page-header";
import { formatBytes } from "@/lib/format-bytes";
import { settingsQuery } from "@/src/queries";
import { cn } from "@staaash/ui/utils";

import { deleteAllVersions, StorageBar } from "../settings/preferences-form";
import { sum, type Row } from "./data";
import { Thumb } from "./stack-card";
import type { CleanUp } from "./use-clean-up";

const iconProps = {
  "aria-hidden": true,
  className: "size-13 text-muted-foreground",
  strokeWidth: 1.25,
};

const cardClass =
  "group/card grid cursor-pointer content-between justify-items-center gap-4 rounded-2xl border border-border px-3 pt-7 pb-3 text-center outline-none transition-colors duration-150 hover:border-input hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none";

function CardBody({
  art,
  title,
  size,
  action,
}: {
  art: ReactNode;
  title: string;
  size: string;
  action?: string;
}) {
  return (
    <>
      <span className="grid h-20 place-items-center">{art}</span>
      <span className="grid gap-0.5">
        <span className="text-body font-semibold">{title}</span>
        <span className="text-body text-muted-foreground tabular-nums">
          {size}
        </span>
      </span>
      <span className="grid h-9 w-full place-items-center rounded-lg text-body font-semibold text-primary-ink">
        {action}
      </span>
    </>
  );
}

/** The same picture three times, like the files behind it. */
function CopiesArt({ file }: { file: Row }) {
  return (
    <span className="relative block h-16 w-24">
      {["-translate-x-3 -rotate-8", "translate-x-3 rotate-8", ""].map(
        (turn, index) => (
          <Thumb
            className={cn(
              "absolute inset-0 aspect-auto size-full rounded-lg shadow-raised ring-2 ring-card",
              turn,
              index < 2 && "brightness-60",
            )}
            file={file}
            key={turn}
          />
        ),
      )}
    </span>
  );
}

function DuplicatesCard({ sets, frees, more }: CleanUp) {
  const file = sets[0]?.main;
  return (
    <AppLink className={cardClass} href="/clean-up?in=duplicates">
      <CardBody
        action={file && "Review"}
        art={file ? <CopiesArt file={file} /> : <Copy {...iconProps} />}
        size={file ? `${formatBytes(frees)}${more ? "+" : ""}` : "None"}
        title="Duplicates"
      />
    </AppLink>
  );
}

function BiggestCard({ files }: CleanUp) {
  const file =
    files.find(({ mimeType }) => mimeType?.startsWith("video")) ?? files[0];
  return (
    <AppLink className={cardClass} href="/clean-up?in=big">
      <CardBody
        action={file && "Review"}
        art={
          file ? (
            <Thumb className="aspect-auto h-18 w-28 rounded-lg" file={file} />
          ) : (
            <File {...iconProps} />
          )
        }
        size={file ? formatBytes(sum(files)) : "None"}
        title="Biggest files"
      />
    </AppLink>
  );
}

/** What is used, then the four things that can go. */
export function Overview({ cleanUp }: { cleanUp: CleanUp }) {
  const { data } = useSuspenseQuery(settingsQuery);
  const { storage } = data;
  return (
    <div className="grid min-h-0 content-start">
      <PageHeader title="Clean up space" />
      <div className="mx-auto grid w-full max-w-4xl gap-9 pt-7 sm:gap-12 sm:pt-14">
        <div className="grid gap-4">
          <p className="m-0 text-center font-heading text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">
            {formatBytes(storage.usedBytes)} used
          </p>
          <StorageBar storage={storage} title={false} />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          <DuplicatesCard {...cleanUp} />
          <BiggestCard {...cleanUp} />
          <AppLink className={cardClass} href="/trash">
            <CardBody
              action={storage.trashItems ? "Review" : undefined}
              art={<Trash2 {...iconProps} />}
              size={
                storage.trashItems ? formatBytes(storage.byKind.trash) : "Empty"
              }
              title="Trash"
            />
          </AppLink>
          <button
            className={cn(cardClass, "bg-transparent disabled:opacity-60")}
            disabled={!storage.versionCount}
            type="button"
            onClick={() =>
              void deleteAllVersions(storage, cleanUp.actions.refresh)
            }
          >
            <CardBody
              action={storage.versionCount ? "Delete all" : undefined}
              art={<History {...iconProps} />}
              size={
                storage.versionCount
                  ? formatBytes(storage.byKind.versions)
                  : "None"
              }
              title="Older versions"
            />
          </button>
        </div>
      </div>
    </div>
  );
}
