import { CopyCheck, CopyMinus, Files, Undo2 } from "lucide-react";

import { AppLink } from "@/components/app-link";
import { toast } from "@staaash/ui/components/toast";

import { liveItemMenu } from "../use-workspace-item-actions";
import type { Row } from "./data";
import { CopyPicker } from "./panels";
import { ExtrasLine, Filters, Nothing } from "./parts";
import { ReviewList, useReview } from "./review-list";
import type { CleanUp } from "./use-clean-up";

// Sizes here are what trashing the extra copies takes away.
const toRows = (sets: CleanUp["sets"]) =>
  sets.map((set): Row => ({ ...set.main, sizeBytes: set.frees }));

/** What can be done with the picked files, for the menu and the bar. */
function useChoices(cleanUp: CleanUp, open: (row: Row) => void, kept: boolean) {
  const { setOf, trashExtras, keepAll } = cleanUp;
  const setsOf = (picked: Row[]) => picked.flatMap((row) => setOf(row) ?? []);
  const trash = (picked: Row[]) => {
    const chosen = setsOf(picked);
    const yours = chosen.filter((set) => !set.extras.length);
    if (yours.length === chosen.length) return open(picked[0]!);
    trashExtras(chosen);
    if (yours.length)
      toast.info(
        yours.length === 1
          ? `${yours[0]!.main.name} is left for you`
          : `${yours.length} files are left for you`,
        {
          description:
            "More than one copy is shared, a favorite, pinned or has older versions.",
        },
      );
  };
  const choicesFor = (picked: Row[]) => [
    ...(picked.length === 1
      ? [
          {
            label: "Choose which to keep",
            icon: Files,
            run: () => open(picked[0]!),
          },
        ]
      : []),
    ...(!kept && setsOf(picked).some((set) => set.extras.length)
      ? [
          {
            label: "Trash extra copies",
            icon: CopyMinus,
            run: () => trash(picked),
          },
        ]
      : []),
    {
      label: kept ? "Stop keeping all" : "Keep all copies",
      icon: kept ? Undo2 : CopyCheck,
      run: () => keepAll(setsOf(picked), !kept),
    },
  ];
  return { trash, choicesFor };
}

/** Under the list: what else there is. */
const notesFor = ({ sets, more, kept }: CleanUp) => [
  ...(more && sets.length
    ? [
        <p className="m-0" key="more">
          These take the most. More show after you clean them up.
        </p>,
      ]
    : []),
  ...(kept.length
    ? [
        <p className="m-0" key="kept">
          You keep all copies of{" "}
          {kept.length === 1 ? "1 file" : `${kept.length} files`}.{" "}
          <AppLink
            className="font-semibold text-foreground underline-offset-4 hover:underline"
            href="/clean-up?in=kept"
          >
            Show
          </AppLink>
        </p>,
      ]
    : []),
];

const pages = {
  duplicates: { title: "Duplicates", parents: [] },
  kept: {
    title: "Kept copies",
    parents: [
      {
        id: "duplicates",
        label: "Duplicates",
        href: "/clean-up?in=duplicates",
      },
    ],
  },
};

/** Files with extra copies, or with `kept` the ones whose copies all stay. */
export function Duplicates({
  cleanUp,
  kept = false,
}: {
  cleanUp: CleanUp;
  kept?: boolean;
}) {
  const { actions, sets, setOf } = cleanUp;
  const review = useReview("duplicates", toRows(sets), setOf);
  const { rows, viewer } = review;
  const { trash, choicesFor } = useChoices(cleanUp, viewer.open, kept);
  const shown = viewer.row && setOf(viewer.row);
  return (
    <ReviewList
      {...pages[kept ? "kept" : "duplicates"]}
      bar={(picked, clear) =>
        choicesFor(picked).map(({ run, ...choice }) => ({
          ...choice,
          onClick: () => {
            run();
            clear();
          },
        }))
      }
      empty={<NoDuplicates cleanUp={cleanUp} kept={kept} />}
      menu={(row, picked) => [
        {
          actions: choicesFor(picked).map(({ icon: Icon, label, run }) => ({
            icon: <Icon className="size-4" />,
            label,
            onSelect: run,
          })),
        },
        ...liveItemMenu(actions, row, picked, undefined, {
          open: () => viewer.open(row),
          favorite: undefined,
          move: undefined,
          trash: undefined,
        }),
      ]}
      panel={
        shown && viewer.copy ? (
          <CopyPicker
            key={shown.checksum}
            set={shown}
            shown={viewer.copy}
            onKeep={(copy) =>
              void viewer.answer(() => cleanUp.keep(shown, copy))
            }
            onKeepAll={(keep) =>
              void viewer.answer(() => cleanUp.keepAll([shown], keep))
            }
            onShow={viewer.swap}
            onSkip={viewer.skip}
          />
        ) : null
      }
      review={review}
      {...(kept
        ? {}
        : {
            filters: <Filters filters={cleanUp.filters} />,
            line: (
              <ExtrasLine
                cleanUp={cleanUp}
                onReview={() => viewer.open(rows[0]!)}
              />
            ),
            notes: notesFor(cleanUp),
            onDelete: trash,
          })}
    />
  );
}

/** The end of a clean-up, or nothing to do. */
function NoDuplicates({ cleanUp, kept }: { cleanUp: CleanUp; kept: boolean }) {
  const { cleaned, filters, hasDuplicates } = cleanUp;
  if (kept) return <Nothing title="Nothing here" />;
  if (hasDuplicates)
    return (
      <Nothing
        cleaned={cleaned}
        title={cleaned ? "All done" : "Nothing matches"}
        onShowSmaller={() => {
          filters.setMinSize("0");
          filters.setType("all");
        }}
      />
    );
  return (
    <Nothing
      cleaned={cleaned}
      title={cleaned || cleanUp.kept.length ? "All done" : "No duplicates"}
    />
  );
}
