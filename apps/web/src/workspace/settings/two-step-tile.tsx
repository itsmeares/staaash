import { ChevronDown, Smartphone } from "lucide-react";
import { useState } from "react";

import {
  PasswordScreen,
  RecoveryCodesScreen,
  TwoStepSetup,
  type TwoStepScreen,
} from "@/components/two-step";
import { api, read } from "@/lib/api";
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
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@staaash/ui/components/menu";
import { toastManager } from "@staaash/ui/components/toast";

import { SignInTile } from "./sign-in-tiles";

export type TwoStep = {
  on: boolean;
  recoveryCodesLeft: number;
  /** The owner wants it for everyone, so it can't be turned off. */
  required: boolean;
};

type Task = "setup" | "codes" | "off";

const dialogFrame = ({ title, body, action }: TwoStepScreen) => (
  <>
    <DialogHeader>
      <DialogTitle>{title}</DialogTitle>
    </DialogHeader>
    <DialogPanel className="grid gap-4">{body}</DialogPanel>
    {action ? <DialogFooter>{action}</DialogFooter> : null}
  </>
);

/** New recovery codes, after the password. */
function RenewCodes({
  onBusy,
  onCodes,
  onDone,
}: {
  onBusy: (busy: boolean) => void;
  onCodes: () => void;
  onDone: () => void;
}) {
  const [codes, setCodes] = useState<string[] | null>(null);
  return codes ? (
    <RecoveryCodesScreen codes={codes} frame={dialogFrame} onDone={onDone} />
  ) : (
    <PasswordScreen
      frame={dialogFrame}
      submitLabel="Make new codes"
      text="Your old recovery codes stop working."
      title="New recovery codes"
      onBusy={onBusy}
      onPassword={async (password) => {
        const made = await read(
          api.api.user["two-step"]["recovery-codes"].$post({
            json: { password },
          }),
        );
        setCodes(made.recoveryCodes);
        onCodes();
      }}
    />
  );
}

const codesLeft = (count: number) =>
  count === 0
    ? "No recovery codes left"
    : `${count} recovery ${count === 1 ? "code" : "codes"} left`;

export function TwoStepTile({ twoStep }: { twoStep: TwoStep }) {
  const refresh = useRefresh();
  const [task, setTask] = useState<Task | null>(null);
  // Set while codes that are only shown once are on the screen.
  const [showingCodes, setShowingCodes] = useState(false);
  // The answer may hold codes, so nothing closes the dialog before it is here.
  const [busy, setBusy] = useState(false);
  const close = () => setTask(null);
  const open = (next: Task) => () => {
    setShowingCodes(false);
    setTask(next);
  };
  const onCodes = () => {
    setShowingCodes(true);
    void refresh();
  };

  return (
    <SignInTile
      detail={
        twoStep.on
          ? codesLeft(twoStep.recoveryCodesLeft)
          : "Asks for a code from your phone"
      }
      icon={Smartphone}
      isOn={twoStep.on}
      name="Two-step sign-in"
    >
      {twoStep.on ? (
        <Menu>
          <MenuTrigger render={<Button size="sm" variant="outline" />}>
            Manage
            <ChevronDown aria-hidden />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuItem onClick={open("codes")}>New recovery codes</MenuItem>
            <MenuItem onClick={open("setup")}>Use another app</MenuItem>
            {twoStep.required ? null : (
              <MenuItem variant="destructive" onClick={open("off")}>
                Turn off
              </MenuItem>
            )}
          </MenuPopup>
        </Menu>
      ) : (
        <Button size="sm" variant="outline" onClick={open("setup")}>
          Turn on
        </Button>
      )}
      <Dialog
        disablePointerDismissal={showingCodes}
        open={task !== null}
        onOpenChange={(next) => {
          if (!next && !busy) close();
        }}
      >
        <DialogPopup className="sm:max-w-100 sm:has-data-wide:max-w-170">
          {task === "setup" ? (
            <TwoStepSetup
              frame={dialogFrame}
              onBusy={setBusy}
              onCodes={onCodes}
              onDone={close}
            />
          ) : null}
          {task === "codes" ? (
            <RenewCodes onBusy={setBusy} onCodes={onCodes} onDone={close} />
          ) : null}
          {task === "off" ? (
            <PasswordScreen
              destructive
              frame={dialogFrame}
              submitLabel="Turn off"
              text="Your password alone signs you in again, and your recovery codes stop working."
              title="Turn off two-step sign-in?"
              onPassword={async (password) => {
                await read(
                  api.api.user["two-step"].off.$post({ json: { password } }),
                );
                close();
                toastManager.add({
                  title: "Two-step sign-in is off",
                  type: "success",
                });
                void refresh();
              }}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
    </SignInTile>
  );
}
