import { Fingerprint } from "lucide-react";
import { useState, type ReactNode } from "react";

import { confirmAction } from "@/components/confirm-dialog";
import { useTime } from "@/components/time-provider";
import { PasswordScreen, dialogFrame, useTry } from "@/components/two-step";
import { api, ApiError, read } from "@/lib/api";
import { addPasskey, canUsePasskeys } from "@/lib/passkeys";
import { formatDate, formatRelativeTime } from "@/lib/time";
import { useRefresh } from "@/lib/use-refresh";
import { Button } from "@staaash/ui/components/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@staaash/ui/components/dialog";

import { SignInTile } from "./sign-in-tiles";

export type Passkey = {
  id: string;
  name: string;
  host: string;
  createdAt: string;
  lastUsedAt: string | null;
};

const describe = (passkey: Passkey, now: Date, timeZone: string) =>
  [
    `Added ${formatDate(passkey.createdAt, timeZone)}`,
    passkey.lastUsedAt
      ? `Used ${formatRelativeTime(passkey.lastUsedAt, now, timeZone, "long")}`
      : "Never used",
    // Someone who moved the drive to a new address sees why it stopped working.
    passkey.host !== window.location.hostname && `Only at ${passkey.host}`,
  ]
    .filter(Boolean)
    .join(" · ");

function PasskeyList({
  passkeys,
  onDelete,
}: {
  passkeys: Passkey[];
  onDelete: (passkey: Passkey) => void;
}) {
  const { now, timeZone } = useTime();
  return (
    <ul className="m-0 grid list-none gap-1 p-0">
      {passkeys.map((passkey) => (
        <li className="flex min-h-12 items-center gap-3" key={passkey.id}>
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-hover text-muted-foreground">
            <Fingerprint aria-hidden className="size-4" />
          </span>
          <span className="grid min-w-0 flex-1">
            <span className="truncate text-body font-medium">
              {passkey.name}
            </span>
            <span className="text-label text-muted-foreground">
              {describe(passkey, now, timeZone)}
            </span>
          </span>
          <Button
            aria-label={`Delete ${passkey.name}`}
            size="sm"
            variant="ghost"
            onClick={() => onDelete(passkey)}
          >
            Delete
          </Button>
        </li>
      ))}
    </ul>
  );
}

const detailOf = (passkeys: Passkey[]) => {
  if (!passkeys.length) return "Sign in with your fingerprint or face";
  return passkeys.length > 2
    ? `${passkeys.length} passkeys`
    : passkeys.map(({ name }) => name).join(", ");
};

type Screen = "list" | "password";

function PasskeysDialog({
  screen,
  passkeys,
  problem,
  busy,
  onAdd,
  onClose,
  onDelete,
  onPassword,
}: {
  screen: Screen | null;
  passkeys: Passkey[];
  problem: ReactNode;
  busy: boolean;
  onAdd: () => void;
  onClose: () => void;
  onDelete: (passkey: Passkey) => void;
  onPassword: (password: string) => Promise<void>;
}) {
  return (
    <Dialog
      open={screen !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-100">
        {screen === "password" ? (
          <PasswordScreen
            frame={dialogFrame}
            submitLabel="Continue"
            title="Add a passkey"
            onPassword={onPassword}
          />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Passkeys</DialogTitle>
            </DialogHeader>
            <DialogPanel className="grid gap-4">
              <PasskeyList passkeys={passkeys} onDelete={onDelete} />
              {problem}
            </DialogPanel>
            {canUsePasskeys() ? (
              <DialogFooter>
                <Button disabled={busy} onClick={onAdd}>
                  Add a passkey
                </Button>
              </DialogFooter>
            ) : null}
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

export function PasskeysTile({ passkeys }: { passkeys: Passkey[] }) {
  const refresh = useRefresh();
  const { busy, error, attempt } = useTry();
  const [screen, setScreen] = useState<Screen | null>(null);

  const add = async (password?: string) => {
    const added = await addPasskey(password);
    // From the tile, a cancel leaves no window behind. A window that was closed
    // meanwhile stays closed.
    setScreen((shown) => {
      if (shown !== screen) return shown;
      return added || shown === "list" ? "list" : null;
    });
    if (added) await refresh();
  };
  const start = () =>
    attempt(async () => {
      try {
        await add();
      } catch (caught) {
        if (!(caught instanceof ApiError) || caught.code !== "PASSWORD_NEEDED")
          throw caught;
        setScreen((shown) => (shown === screen ? "password" : shown));
      }
    });
  const remove = async (passkey: Passkey) => {
    const confirmed = await confirmAction({
      title: `Delete the passkey "${passkey.name}"?`,
      description:
        "It stops signing you in. Your device may still offer it until you delete it there too.",
      confirmLabel: "Delete passkey",
      destructive: true,
    });
    if (!confirmed) return;
    await attempt(async () => {
      await read(
        api.api.user.passkeys[":passkeyId"].$delete({
          param: { passkeyId: passkey.id },
        }),
      );
      if (passkeys.length === 1) setScreen(null);
      await refresh();
    });
  };

  const problem = error ? (
    <p className="m-0 text-label text-destructive-foreground" role="alert">
      {error}
    </p>
  ) : null;

  return (
    <SignInTile
      detail={detailOf(passkeys)}
      icon={Fingerprint}
      isOn={passkeys.length > 0}
      name="Passkeys"
    >
      {screen ? null : problem}
      {passkeys.length === 0 ? (
        <Button
          disabled={busy}
          size="sm"
          variant="outline"
          onClick={() => void start()}
        >
          Add
        </Button>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setScreen("list")}>
          Manage
        </Button>
      )}
      <PasskeysDialog
        busy={busy}
        passkeys={passkeys}
        problem={problem}
        screen={screen}
        onAdd={() => void start()}
        onClose={() => setScreen(null)}
        onDelete={(passkey) => void remove(passkey)}
        onPassword={add}
      />
    </SignInTile>
  );
}
