import { downloadAndTrash, liveItemMenu } from "../use-workspace-item-actions";
import { FilePanel } from "./panels";
import { Filters, Nothing } from "./parts";
import { ReviewList, useReview } from "./review-list";
import type { CleanUp } from "./use-clean-up";

// Kept copies are ordinary files among the biggest ones.
const noCopies = () => undefined;

export function BiggestFiles({ cleanUp }: { cleanUp: CleanUp }) {
  const { actions, files, filters } = cleanUp;
  const review = useReview("big", files, noCopies);
  const { viewer } = review;
  const { row } = viewer;
  return (
    <ReviewList
      bar={(picked, clear) => downloadAndTrash(actions, picked, clear)}
      empty={
        <Nothing
          cleaned={cleanUp.cleaned}
          title={cleanUp.cleaned ? "All done" : "Nothing matches"}
        />
      }
      filters={<Filters filters={filters} />}
      menu={(file, picked, clear) =>
        liveItemMenu(actions, file, picked, clear, {
          open: () => viewer.open(file),
        })
      }
      panel={
        row ? (
          <FilePanel
            file={row}
            key={row.id}
            onSkip={viewer.skip}
            onTrash={() => void viewer.answer(() => void actions.trash([row]))}
          />
        ) : null
      }
      review={review}
      title="Biggest files"
      onDelete={(picked) => void actions.trash(picked)}
    />
  );
}
