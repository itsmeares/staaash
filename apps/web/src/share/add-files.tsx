import { useRef } from "react";
import { FileUp, FolderUp, Plus, Upload } from "lucide-react";

import { createFolderUploadSelection } from "@/lib/transfers/folder-upload";
import { Button } from "@staaash/ui/components/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@staaash/ui/components/menu";

import type { Sender } from "./use-sender";

/** One button for files and folders, like the drive's own New button. */
export function AddFilesButton({
  send,
  size,
}: {
  send: Sender["send"];
  size?: "lg";
}) {
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const pick = (input: HTMLInputElement) => {
    if (input.files?.length)
      void send(createFolderUploadSelection([...input.files]));
    input.value = "";
  };
  return (
    <>
      <Menu>
        <MenuTrigger render={<Button size={size} />}>
          <Plus aria-hidden />
          Add files
        </MenuTrigger>
        <MenuPopup align="end" className="min-w-44">
          <MenuItem onClick={() => filesInput.current?.click()}>
            <FileUp aria-hidden />
            Files
          </MenuItem>
          <MenuItem onClick={() => folderInput.current?.click()}>
            <FolderUp aria-hidden />
            Folder
          </MenuItem>
        </MenuPopup>
      </Menu>
      <input
        ref={filesInput}
        hidden
        multiple
        type="file"
        onChange={(event) => pick(event.currentTarget)}
      />
      <input
        ref={folderInput}
        hidden
        type="file"
        {...{ webkitdirectory: "" }}
        onChange={(event) => pick(event.currentTarget)}
      />
    </>
  );
}

/** Where nothing is yet: the whole window takes a drop, and this says so. */
export function DropArea({ send }: { send: Sender["send"] }) {
  return (
    <div className="grid min-h-56 place-items-center rounded-2xl border-2 border-dashed border-foreground/14 px-6 py-10">
      <div className="grid justify-items-center gap-4">
        <span className="grid size-12 place-items-center rounded-full bg-primary/12 text-primary">
          <Upload aria-hidden className="size-5" />
        </span>
        <p className="m-0 text-body font-medium pointer-coarse:hidden">
          Drop files or folders anywhere
        </p>
        <AddFilesButton send={send} size="lg" />
      </div>
    </div>
  );
}

/** Over the window while files are dragged across it. */
export function DropCurtain({ dragging }: { dragging: boolean }) {
  if (!dragging) return null;
  return (
    <div className="pointer-events-none fixed inset-0 z-40 grid place-items-center bg-background/80 p-3 backdrop-blur-sm">
      <div className="grid size-full place-items-center rounded-3xl border-2 border-dashed border-primary bg-primary/6">
        <span className="grid justify-items-center gap-3 font-heading text-headline font-semibold">
          <Upload aria-hidden className="size-8 text-primary" />
          Drop to add
        </span>
      </div>
    </div>
  );
}

/** The owner's words to the people they sent the link to. */
export function LinkNote({ children }: { children: string | null }) {
  return children ? (
    <p className="m-0 mt-1 max-w-prose text-body whitespace-pre-line text-foreground/80">
      {children}
    </p>
  ) : null;
}
