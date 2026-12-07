import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@staaash/ui/components/alert";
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
import { Input } from "@staaash/ui/components/input";
import { Spinner } from "@staaash/ui/components/spinner";
import { toastManager } from "@staaash/ui/components/toast";

import { AppLink } from "@/components/app-link";
import { confirmAction } from "@/components/confirm-dialog";
import { SettingsCard, SettingsRow } from "@/components/settings-layout";
import { ApiError } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { useRefresh } from "@/lib/use-refresh";
import { adminUserQuery } from "@/src/queries";

import { AdminGroup } from "./admin-panel";
import { sendAdmin } from "./temporary-password";

type Removal = {
  removable: boolean;
  disabledAt: string | null;
  deletingAt: string | null;
  stop:
    | { reason: "unknown_files"; files: number }
    | { reason: "review"; mutationId: string }
    | null;
  stuck: string | null;
  shareLinks: number;
  versions: number;
};

type Person = {
  id: string;
  /** Their name, or their email when they have none. */
  name: string;
  email: string;
};

type Stored = { used: string; files: number };

const plural = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

const failed = (caught: unknown) =>
  toastManager.add({
    title: caught instanceof Error ? caught.message : "Request failed.",
    type: "error",
  });

/** Turn off, turn on, and the way into Delete, for anyone but the owner. */
export function AccountRemoval({
  person,
  removal,
  stored,
}: {
  person: Person;
  removal: Removal;
  stored: Stored;
}) {
  if (!removal.removable) return null;
  return (
    <AdminGroup title="Access">
      {removal.deletingAt ? (
        <DeleteProgress person={person} removal={removal} />
      ) : (
        <AccessRows person={person} removal={removal} stored={stored} />
      )}
    </AdminGroup>
  );
}

function AccessRows({
  person,
  removal,
  stored,
}: {
  person: Person;
  removal: Removal;
  stored: Stored;
}) {
  const refresh = useRefresh();
  const [deleting, setDeleting] = useState(false);
  const off = Boolean(removal.disabledAt);

  const turnOff = async () => {
    const ok = await confirmAction({
      title: `Turn off ${person.name}?`,
      description:
        "They are signed out of every browser, desktop app and key at once and can't sign in. Their share links stop opening. Their files stay. Turning them on again lets them sign in, but devices and keys have to be set up again.",
      confirmLabel: "Turn off",
      destructive: true,
    });
    if (!ok) return;
    try {
      await sendAdmin(`/api/admin/users/${person.id}/turn-off`, "POST");
      toastManager.add({ title: "Turned off", type: "success" });
      void refresh();
    } catch (caught) {
      failed(caught);
    }
  };
  const turnOn = async () => {
    try {
      await sendAdmin(`/api/admin/users/${person.id}/turn-on`, "POST");
      toastManager.add({ title: "Turned on", type: "success" });
      void refresh();
    } catch (caught) {
      failed(caught);
    }
  };

  return (
    <SettingsCard>
      <SettingsRow
        hint={
          off
            ? "Can't sign in. Their share links don't open."
            : "Locks them out at once. Files stay."
        }
        label={off ? "Turned off" : "Account"}
      >
        {off ? (
          <Button size="sm" variant="outline" onClick={() => void turnOn()}>
            Turn on
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void turnOff()}>
            Turn off
          </Button>
        )}
      </SettingsRow>
      <SettingsRow
        hint={
          off
            ? "Removes their files and account for good"
            : "Turn the account off first"
        }
        label="Delete account"
      >
        <Button
          disabled={!off}
          size="sm"
          variant="destructive-outline"
          onClick={() => setDeleting(true)}
        >
          Delete account
        </Button>
      </SettingsRow>
      <DeleteDialog
        open={deleting}
        person={person}
        removal={removal}
        stored={stored}
        onClose={() => setDeleting(false)}
      />
    </SettingsCard>
  );
}

/** Names the loss in numbers, and opens only for the person's own email. */
function DeleteDialog({
  open,
  person,
  removal,
  stored,
  onClose,
}: {
  open: boolean;
  person: Person;
  removal: Removal;
  stored: Stored;
  onClose: () => void;
}) {
  const refresh = useRefresh();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const matches = typed.trim().toLowerCase() === person.email.toLowerCase();

  const close = () => {
    setTyped("");
    setError(null);
    onClose();
  };
  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      await sendAdmin(`/api/admin/users/${person.id}/delete`, "POST", {
        email: typed,
      });
      close();
      void refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Request failed.");
    } finally {
      setPending(false);
    }
  };

  const losses = [
    `${plural(stored.files, "file")}, ${formatBytes(BigInt(stored.used))}, Locked and trash included`,
    removal.versions > 0
      ? `${plural(removal.versions, "older version")}, every preview and download zip`
      : "Every preview and download zip",
    removal.shareLinks > 0
      ? `${plural(removal.shareLinks, "share link")} stop working for good`
      : null,
    "Their account, settings and sign-in history",
  ].filter((line): line is string => line !== null);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (matches && !pending) void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Delete {person.name}'s account?</DialogTitle>
            <DialogDescription>
              This deletes everything they stored. It can't be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="grid gap-4">
            {error ? <Alert variant="error">{error}</Alert> : null}
            <ul className="m-0 grid list-disc gap-1.5 rounded-xl border border-destructive/32 bg-destructive/4 py-3 ps-8 pe-3.5 text-body text-destructive-foreground">
              {losses.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <label className="grid gap-1.5 text-body" htmlFor="delete-confirm">
              <span>
                Type <strong className="wrap-anywhere">{person.email}</strong>{" "}
                to confirm.
              </span>
              <Input
                autoComplete="off"
                id="delete-confirm"
                spellCheck={false}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </label>
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              disabled={!matches}
              loading={pending}
              type="submit"
              variant="destructive"
            >
              Delete account
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** Runs a stopped delete's next step and reloads the page data. */
const useDeleteAction = (userId: string) => {
  const refresh = useRefresh();
  return async (path: string, body?: unknown) => {
    try {
      await sendAdmin(`/api/admin/users/${userId}/${path}`, "POST", body);
      void refresh();
    } catch (caught) {
      failed(caught);
    }
  };
};

/** A delete is running, stopped on unknown files, or stopped for another reason. */
function DeleteProgress({
  person,
  removal,
}: {
  person: Person;
  removal: Removal;
}) {
  if (removal.stop?.reason === "unknown_files") {
    return <UnknownFilesStop files={removal.stop.files} person={person} />;
  }
  if (removal.stop || removal.stuck) {
    return (
      <DeleteStopped
        mutationId={
          removal.stop?.reason === "review" ? removal.stop.mutationId : null
        }
        person={person}
        reason={
          removal.stop
            ? "One of their changes stopped and needs your choice first. Fix it, then try again."
            : removal.stuck!
        }
      />
    );
  }
  return <DeleteRunning person={person} />;
}

/** Checks every few seconds; leaves for the user list once they are gone. */
function DeleteRunning({ person }: { person: Person }) {
  const navigate = useNavigate();
  const { error } = useQuery({
    ...adminUserQuery(person.id),
    refetchInterval: 3000,
    retry: false,
  });
  const gone = error instanceof ApiError && error.code === "USER_NOT_FOUND";
  useEffect(() => {
    if (!gone) return;
    toastManager.add({ title: `${person.name} was deleted`, type: "success" });
    void navigate({ to: "/admin/users" });
  }, [gone, navigate, person.name]);
  return (
    <Alert>
      <Spinner />
      <AlertTitle>Deleting {person.name}'s account</AlertTitle>
      <AlertDescription>
        Their files are being removed. This page leaves when it's done.
      </AlertDescription>
    </Alert>
  );
}

function UnknownFilesStop({
  person,
  files,
}: {
  person: Person;
  files: number;
}) {
  const act = useDeleteAction(person.id);
  const deleteAnyway = async () => {
    const ok = await confirmAction({
      title: "Delete the unknown files too?",
      description:
        "They sit in this person's folders, so they are theirs. They are deleted with everything else.",
      confirmLabel: "Delete anyway",
      destructive: true,
    });
    if (ok) await act("delete/resume", { includeUnknown: true });
  };
  return (
    <Alert variant="warning">
      <AlertTitle>Delete stopped before removing anything</AlertTitle>
      <AlertDescription>
        <p className="m-0">
          Their folders hold {plural(files, "file")} that Staaash has no record
          of. Delete them too, or keep the account turned off with everything in
          it.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="destructive"
            onClick={() => void deleteAnyway()}
          >
            Delete anyway
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void act("delete/keep")}
          >
            Keep account
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function DeleteStopped({
  person,
  reason,
  mutationId,
}: {
  person: Person;
  reason: string;
  /** The change waiting on the review page, when that is why. */
  mutationId: string | null;
}) {
  const act = useDeleteAction(person.id);
  return (
    <Alert variant="warning">
      <AlertTitle>Delete stopped</AlertTitle>
      <AlertDescription>
        <p className="m-0">{reason}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {mutationId ? (
            <Button
              render={
                <AppLink href={`/admin/maintenance/changes/${mutationId}`} />
              }
              size="sm"
              variant="outline"
            >
              Open the change
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void act("delete/resume", { includeUnknown: false })}
          >
            Try again
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
