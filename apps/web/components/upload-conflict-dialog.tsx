import { useEffect, useState } from "react";

import { Button } from "@staaash/ui/components/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@staaash/ui/components/dialog";
import { Label } from "@staaash/ui/components/label";
import { Switch } from "@staaash/ui/components/switch";
import { countFiles } from "@/lib/transfers/transfer-list";

export type UploadConflictChoice = "replace" | "keep" | "skip";

type Question = {
  name: string;
  folderName: string;
  /** A folder holds the name, so only Keep both can work. */
  takenByFolder: boolean;
  /** A file with the name has lost its content, so Replace repairs it. */
  contentMissing: boolean;
  /** Clashes still to ask about after this one. */
  remaining: number;
  /** One answer for a dropped folder: its files with a taken name, and the rest. */
  dropped?: { taken: number; free: number };
};

type Answer = { choice: UploadConflictChoice; forAll: boolean };

type Request = Question & { resolve: (answer: Answer) => void };

let show: ((request: Request) => void) | null = null;

/**
 * Asks what to do with an upload whose name is taken. Closing the dialog
 * skips this file and every clash after it.
 */
export function askUploadConflict(question: Question): Promise<Answer> {
  return new Promise((resolve) => {
    if (!show) return resolve({ choice: "keep", forAll: true });
    show({ ...question, resolve });
  });
}

const whatIsTaken = ({ name, dropped }: Question) =>
  dropped && dropped.taken > 1
    ? `${countFiles(dropped.taken)} already exist`
    : `${name} already exists`;

const whatHappens = ({ takenByFolder, contentMissing, dropped }: Question) => {
  if (takenByFolder) {
    return "A folder has this name. Keep both saves the upload with a number added.";
  }
  if (contentMissing && !dropped) {
    return "The content of that file is missing from storage. Replace puts your upload in its place, and links to it open your upload.";
  }
  const replaces = contentMissing
    ? "Replace keeps the current content as an older version, except where it is already missing from storage."
    : "Replace keeps the current content as an older version, so nothing is lost.";
  return dropped?.free
    ? `${replaces} Skip uploads only the other ${dropped.free === 1 ? "file" : countFiles(dropped.free)}.`
    : replaces;
};

/** Mounted once in the app shell; renders whatever askUploadConflict asks. */
export function UploadConflictHost() {
  const [request, setRequest] = useState<Request | null>(null);
  const [forAll, setForAll] = useState(false);

  useEffect(() => {
    let asked: Request | null = null;
    show = (next) => {
      asked = next;
      setForAll(false);
      setRequest(next);
    };
    return () => {
      show = null;
      // Later uploads wait for this answer, and keeping both loses nothing.
      asked?.resolve({ choice: "keep", forAll: true });
    };
  }, []);

  const answer = (choice: UploadConflictChoice, all = forAll) => {
    request?.resolve({ choice, forAll: all });
    setRequest(null);
  };

  const many = (request?.remaining ?? 0) > 0;
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => !open && answer("skip", true)}
    >
      {request ? (
        <DialogPopup className="sm:max-w-110" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle className="break-all">
              {whatIsTaken(request)} in {request.folderName}
            </DialogTitle>
            <DialogDescription>{whatHappens(request)}</DialogDescription>
          </DialogHeader>
          {many ? (
            <DialogPanel scrollFade={false}>
              <Label>
                <Switch checked={forAll} onCheckedChange={setForAll} />
                {request.remaining === 1
                  ? "Do this for the other file too"
                  : `Do this for the other ${request.remaining} files`}
              </Label>
            </DialogPanel>
          ) : null}
          <ConflictButtons
            skips={many || request.dropped !== undefined}
            takenByFolder={request.takenByFolder}
            onAnswer={answer}
          />
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

function ConflictButtons({
  skips,
  takenByFolder,
  onAnswer,
}: {
  /** Leaves out some files instead of the whole upload. */
  skips: boolean;
  takenByFolder: boolean;
  onAnswer: (choice: UploadConflictChoice) => void;
}) {
  return (
    <DialogFooter>
      <Button variant="ghost" onClick={() => onAnswer("skip")}>
        {skips ? "Skip" : "Cancel"}
      </Button>
      <Button
        autoFocus={takenByFolder}
        variant={takenByFolder ? "default" : "outline"}
        onClick={() => onAnswer("keep")}
      >
        Keep both
      </Button>
      {takenByFolder ? null : (
        <Button autoFocus onClick={() => onAnswer("replace")}>
          Replace
        </Button>
      )}
    </DialogFooter>
  );
}
