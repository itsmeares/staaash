import { Copy, Download, ExternalLink } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";

import { CodeBoxes } from "@/components/code-boxes";
import { CopyBlock } from "@/components/copy-block";
import { QrCode } from "@/components/qr-code";
import { api, ApiError, read } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { Button } from "@staaash/ui/components/button";
import {
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@staaash/ui/components/dialog";
import { Field, FieldError, FieldLabel } from "@staaash/ui/components/field";
import { Input } from "@staaash/ui/components/input";
import { Spinner } from "@staaash/ui/components/spinner";
import { toast } from "@staaash/ui/components/toast";

/**
 * One screen of it. A dialog and a whole page each lay it out their own way,
 * and give more room to a body marked with `data-wide`.
 */
export type TwoStepScreen = {
  title: string;
  body: ReactNode;
  action?: ReactNode;
};

type Frame = (screen: TwoStepScreen) => ReactNode;

/** The screen inside a dialog. */
export const dialogFrame = ({ title, body, action }: TwoStepScreen) => (
  <>
    <DialogHeader>
      <DialogTitle>{title}</DialogTitle>
    </DialogHeader>
    <DialogPanel className="grid gap-4">{body}</DialogPanel>
    {action ? <DialogFooter>{action}</DialogFooter> : null}
  </>
);

/** Runs one request at a time and keeps the reason the last one failed. */
export const useTry = (onBusy?: (busy: boolean) => void) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = async (run: () => Promise<void>) => {
    setBusy(true);
    onBusy?.(true);
    setError(null);
    try {
      await run();
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : "Something went wrong. Try again.",
      );
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  };
  return { busy, error, attempt };
};

/** Asks for the password before something only its owner may do. */
export function PasswordScreen({
  title,
  text,
  submitLabel,
  destructive = false,
  frame,
  onBusy,
  onPassword,
}: {
  title: string;
  text?: string;
  submitLabel: string;
  destructive?: boolean;
  frame: Frame;
  onBusy?: (busy: boolean) => void;
  onPassword: (password: string) => Promise<void>;
}) {
  const { busy, error, attempt } = useTry(onBusy);
  const [password, setPassword] = useState("");
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        void attempt(() => onPassword(password));
      }}
    >
      {frame({
        title,
        body: (
          <>
            {text ? <p className="m-0 text-meta">{text}</p> : null}
            <Field invalid={Boolean(error)}>
              <FieldLabel>Your password</FieldLabel>
              <Input
                autoComplete="current-password"
                autoFocus
                required
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              {error ? (
                <FieldError match role="alert">
                  {error}
                </FieldError>
              ) : null}
            </Field>
          </>
        ),
        action: (
          <Button
            disabled={busy}
            type="submit"
            variant={destructive ? "destructive" : "default"}
          >
            {submitLabel}
          </Button>
        ),
      })}
    </form>
  );
}

const saveAsFile = (codes: string[]) => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob(
      [`Recovery codes for ${window.location.host}\n\n${codes.join("\n")}\n`],
      { type: "text/plain" },
    ),
  );
  link.download = "recovery-codes.txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
};

/** The ten codes that let someone in without their phone. Shown once. */
export function RecoveryCodesScreen({
  codes,
  frame,
  onDone,
}: {
  codes: string[];
  frame: Frame;
  onDone: () => void;
}) {
  const [isSaved, setIsSaved] = useState(false);
  return frame({
    title: "Save these for a lost phone",
    body: (
      <div className="@container grid gap-4" data-wide>
        <p className="m-0 text-meta text-muted-foreground">
          Each one signs you in once without your app. You won't see them again.
        </p>
        <ul
          aria-label="Recovery codes"
          className="m-0 grid list-none grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border p-0 font-mono text-meta @lg:grid-cols-5"
        >
          {codes.map((code) => (
            <li className="bg-background py-2.5 text-center" key={code}>
              {code}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              saveAsFile(codes);
              setIsSaved(true);
            }}
          >
            <Download aria-hidden />
            Download
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              copyText(codes.join("\n")).then(
                () => {
                  toast.success("Codes copied.");
                  setIsSaved(true);
                },
                () => toast.error("The codes could not be copied."),
              )
            }
          >
            <Copy aria-hidden />
            Copy
          </Button>
          <Button
            className="ms-auto"
            type="button"
            variant={isSaved ? "default" : "ghost"}
            onClick={onDone}
          >
            {isSaved ? "Done" : "I wrote them down"}
          </Button>
        </div>
      </div>
    ),
  });
}

type Setup = { setup: string; key: string; url: string };

function Step({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
      <span
        aria-hidden
        className="grid size-6 place-items-center rounded-full bg-primary/16 text-label font-semibold text-primary-ink"
      >
        {number}
      </span>
      <span className="text-body leading-6 font-medium">{title}</span>
      <div className="col-start-2 grid justify-items-start gap-2">
        {children}
      </div>
    </li>
  );
}

/** For an app that can't scan the code: a link on a phone, or the key as text. */
function WithoutScanning({ setup }: { setup: Setup }) {
  const [showsKey, setShowsKey] = useState(false);
  return (
    <>
      {/* A phone can't scan its own screen. */}
      <Button
        className="hidden pointer-coarse:inline-flex"
        render={<a href={setup.url} />}
        size="sm"
        variant="outline"
      >
        <ExternalLink aria-hidden />
        Open in an app on this phone
      </Button>
      {showsKey ? (
        <div className="w-full">
          <CopyBlock
            label="key"
            text={setup.key.replaceAll(/(.{4})(?=.)/g, "$1 ")}
          />
        </div>
      ) : (
        <Button
          className="-ms-2.5"
          size="sm"
          type="button"
          variant="ghost-muted"
          onClick={() => setShowsKey(true)}
        >
          Can't scan it?
        </Button>
      )}
    </>
  );
}

/** The QR code beside what to do with it, up to one code from the app. */
function ScanScreen({
  setup,
  frame,
  onBusy,
  onCodes,
  onExpired,
}: {
  setup: Setup;
  frame: Frame;
  onBusy?: (busy: boolean) => void;
  onCodes: (codes: string[]) => void;
  /** This QR code will never work again. */
  onExpired: (reason: string) => void;
}) {
  const { busy, error, attempt } = useTry(onBusy);
  const [code, setCode] = useState("");
  const errorId = useId();
  const send = (typed: string) =>
    attempt(async () => {
      try {
        const { recoveryCodes } = await read(
          api.api.user["two-step"].confirm.$post({
            json: { setup: setup.setup, code: typed },
          }),
        );
        onCodes(recoveryCodes);
      } catch (caught) {
        setCode("");
        if (
          !(caught instanceof ApiError) ||
          caught.code !== "TWO_STEP_SETUP_EXPIRED"
        )
          throw caught;
        onExpired(caught.message);
      }
    });
  return frame({
    title: "Set up two-step sign-in",
    body: (
      <div className="@container pb-2" data-wide>
        <div className="grid items-center gap-6 @lg:grid-cols-[15rem_minmax(0,1fr)] @lg:gap-8">
          <QrCode
            className="mx-auto w-full max-w-60"
            label="QR code for your authenticator app"
            text={setup.url}
          />
          <ol className="m-0 grid list-none gap-4 p-0">
            <Step number={1} title="Open your authenticator app">
              <span className="text-label text-muted-foreground">
                Google Authenticator, Authy or a password manager
              </span>
            </Step>
            <Step number={2} title="Scan the QR code with it">
              <WithoutScanning setup={setup} />
            </Step>
            <Step number={3} title="Type the code it shows">
              <CodeBoxes
                describedBy={error ? errorId : undefined}
                invalid={Boolean(error)}
                pending={busy}
                value={code}
                onChange={setCode}
                onComplete={(typed) => void send(typed)}
              />
              {error ? (
                <p
                  className="m-0 text-meta text-destructive-foreground"
                  id={errorId}
                  role="alert"
                >
                  {error}
                </p>
              ) : null}
            </Step>
          </ol>
        </div>
      </div>
    ),
  });
}

/**
 * Sets up two-step sign-in: the password unless it was typed a moment ago, the
 * QR code, then the recovery codes.
 */
export function TwoStepSetup({
  frame,
  onBusy,
  onCodes,
  onDone,
}: {
  frame: Frame;
  onBusy?: (busy: boolean) => void;
  /** It is on, and the recovery codes show. */
  onCodes?: () => void;
  onDone: () => void;
}) {
  const [step, setStep] = useState<
    | { at: "loading" }
    | { at: "failed"; message: string }
    | { at: "password" }
    | { at: "scan"; setup: Setup }
    | { at: "codes"; codes: string[] }
  >({ at: "loading" });

  const start = async (password?: string) => {
    const setup = await read(
      api.api.user["two-step"].start.$post({ json: { password } }),
    );
    setStep({ at: "scan", setup });
  };

  const begin = () => {
    setStep({ at: "loading" });
    start().catch((caught: unknown) => {
      setStep(
        caught instanceof ApiError && caught.code === "PASSWORD_NEEDED"
          ? { at: "password" }
          : {
              at: "failed",
              message:
                caught instanceof ApiError
                  ? caught.message
                  : "Something went wrong. Try again.",
            },
      );
    });
  };
  useEffect(begin, []);

  switch (step.at) {
    case "password":
      return (
        <PasswordScreen
          frame={frame}
          submitLabel="Continue"
          title="Two-step sign-in"
          onPassword={start}
        />
      );
    case "scan":
      return (
        <ScanScreen
          frame={frame}
          setup={step.setup}
          onBusy={onBusy}
          onExpired={(message) => setStep({ at: "failed", message })}
          onCodes={(codes) => {
            setStep({ at: "codes", codes });
            onCodes?.();
          }}
        />
      );
    case "codes":
      return (
        <RecoveryCodesScreen codes={step.codes} frame={frame} onDone={onDone} />
      );
    default:
      return frame({
        title: "Two-step sign-in",
        body:
          step.at === "failed" ? (
            <p
              className="m-0 text-meta text-destructive-foreground"
              role="alert"
            >
              {step.message}
            </p>
          ) : (
            <Spinner className="mx-auto my-12" />
          ),
        action:
          step.at === "failed" ? (
            <Button type="button" onClick={begin}>
              Start again
            </Button>
          ) : undefined,
      });
  }
}
