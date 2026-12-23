import { Copy, Download, ExternalLink } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { CopyBlock } from "@/components/copy-block";
import { QrCode } from "@/components/qr-code";
import { api, ApiError, read } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { Button } from "@staaash/ui/components/button";
import { Field, FieldError, FieldLabel } from "@staaash/ui/components/field";
import { Input } from "@staaash/ui/components/input";
import { Spinner } from "@staaash/ui/components/spinner";
import { toast } from "@staaash/ui/components/toast";

/** One screen of it. A dialog and a whole page each lay it out their own way. */
export type TwoStepScreen = {
  title: string;
  body: ReactNode;
  action?: ReactNode;
};

type Frame = (screen: TwoStepScreen) => ReactNode;

/** Runs one request at a time and keeps the reason the last one failed. */
const useTry = (onBusy?: (busy: boolean) => void) => {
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
  return frame({
    title: "Save your recovery codes",
    body: (
      <>
        <p className="m-0 text-meta">
          Without your phone, one of these signs you in. Each works once. They
          are only shown now.
        </p>
        <ul
          aria-label="Recovery codes"
          className="m-0 grid list-none grid-cols-2 gap-x-6 gap-y-1.5 rounded-xl bg-hover/60 p-4 text-center font-mono text-body"
        >
          {codes.map((code) => (
            <li key={code}>{code}</li>
          ))}
        </ul>
        <div className="grid grid-cols-2 gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              copyText(codes.join("\n")).then(
                () => toast.success("Codes copied."),
                () => toast.error("The codes could not be copied."),
              )
            }
          >
            <Copy aria-hidden />
            Copy
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => saveAsFile(codes)}
          >
            <Download aria-hidden />
            Download
          </Button>
        </div>
      </>
    ),
    action: (
      <Button type="button" onClick={onDone}>
        I saved them
      </Button>
    ),
  });
}

type Setup = { setup: string; key: string; url: string };

/** The QR code, the same key as text, and one code to prove the app has it. */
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
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        void attempt(async () => {
          try {
            const { recoveryCodes } = await read(
              api.api.user["two-step"].confirm.$post({
                json: { setup: setup.setup, code },
              }),
            );
            onCodes(recoveryCodes);
          } catch (caught) {
            if (
              !(caught instanceof ApiError) ||
              caught.code !== "TWO_STEP_SETUP_EXPIRED"
            )
              throw caught;
            onExpired(caught.message);
          }
        });
      }}
    >
      {frame({
        title: "Scan with your authenticator app",
        body: (
          <>
            <p className="m-0 text-meta">
              Any of them works, such as Google Authenticator, Authy, or the one
              in your password manager.
            </p>
            <QrCode
              className="mx-auto size-56"
              label="QR code for your authenticator app"
              text={setup.url}
            />
            {/* A phone can't scan its own screen. */}
            <Button
              className="hidden pointer-coarse:inline-flex"
              render={<a href={setup.url} />}
              variant="outline"
            >
              <ExternalLink aria-hidden />
              Open in an app on this phone
            </Button>
            <div className="grid gap-2">
              <span className="text-meta">Or type this key into the app</span>
              <CopyBlock
                label="key"
                text={setup.key.replaceAll(/(.{4})(?=.)/g, "$1 ")}
              />
            </div>
            <Field invalid={Boolean(error)}>
              <FieldLabel>Code from the app</FieldLabel>
              <Input
                autoComplete="one-time-code"
                autoFocus={!window.matchMedia("(pointer: coarse)").matches}
                inputMode="numeric"
                maxLength={7}
                placeholder="123456"
                required
                value={code}
                onChange={(event) => setCode(event.target.value)}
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
          <Button disabled={busy} type="submit">
            Turn on
          </Button>
        ),
      })}
    </form>
  );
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
