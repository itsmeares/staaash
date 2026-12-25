import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { LockKeyhole } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { useShake } from "@/components/public/use-shake";
import { useTime } from "@/components/time-provider";
import { api, ApiError, read } from "@/lib/api";
import { appPath } from "@/lib/app-path";
import { formatDateTime } from "@/lib/time";
import { Alert, AlertDescription } from "@staaash/ui/components/alert";
import { Button } from "@staaash/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@staaash/ui/components/empty";
import { Field, FieldError, FieldLabel } from "@staaash/ui/components/field";
import { Form } from "@staaash/ui/components/form";
import { Input } from "@staaash/ui/components/input";

import {
  announceOpened,
  formText,
  pinInputProps,
  pinProblem,
  type LockedState,
} from "./locked-client";
import { NewPinFields } from "./pin-fields";

const locked = api.api.locked;

type Failure = { message: string | null; retryAt: string | null };

const failureOf = (caught: unknown): Failure => {
  if (!(caught instanceof ApiError)) {
    return { message: "Something went wrong. Try again.", retryAt: null };
  }
  const details = caught.body?.details as { retryAt?: unknown } | undefined;
  return {
    message: caught.message,
    retryAt: typeof details?.retryAt === "string" ? details.retryAt : null,
  };
};

/** Seconds left until `retryAt`, counting down; 0 once it passed. */
function useSecondsLeft(retryAt: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!retryAt) return;
    const end = new Date(retryAt).getTime();
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= end) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  return retryAt
    ? Math.max(0, Math.ceil((new Date(retryAt).getTime() - now) / 1000))
    : 0;
}

const clock = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
};

function Shell({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Empty className="min-h-full">
      <EmptyHeader>
        <span className="mb-4 flex size-12 items-center justify-center rounded-full bg-hover text-foreground/80">
          <LockKeyhole aria-hidden className="size-5" />
        </span>
        <EmptyTitle>{title}</EmptyTitle>
        {description ? (
          <EmptyDescription>{description}</EmptyDescription>
        ) : null}
      </EmptyHeader>
      <EmptyContent>{children}</EmptyContent>
    </Empty>
  );
}

const ErrorLine = ({ id, message }: { id: string; message: string | null }) =>
  message ? (
    <span
      className="text-start text-label text-destructive-foreground"
      id={id}
      role="alert"
    >
      {message}
    </span>
  ) : null;

/** Runs a Locked call, then reloads the page data so Locked opens in place. */
function useOpen() {
  const queryClient = useQueryClient();
  const router = useRouter();
  return async (call: () => Promise<unknown>) => {
    await call();
    await announceOpened(queryClient);
    await router.invalidate();
  };
}

/**
 * A counted try with the PIN or the password: its error, the wait after too
 * many wrong ones, and a shake of the field on a wrong one.
 */
function useCountedTry(
  state: LockedState,
  field: RefObject<HTMLInputElement | null>,
) {
  const open = useOpen();
  const [failure, setFailure] = useState<Failure>({
    message: null,
    retryAt: null,
  });
  const [pending, setPending] = useState(false);
  const secondsLeft = useSecondsLeft(failure.retryAt ?? state.retryAt);
  const waiting = secondsLeft > 0;
  const message = waiting
    ? `Too many wrong tries. Try again in ${clock(secondsLeft)}.`
    : failure.message;
  useShake(field, waiting ? null : failure.message);
  return {
    waiting,
    blocked: pending || waiting,
    message,
    invalid: failure.message !== null,
    fail: (text: string) => setFailure({ message: text, retryAt: null }),
    submit: async (call: () => Promise<unknown>) => {
      setPending(true);
      try {
        await open(call);
      } catch (caught) {
        setFailure(failureOf(caught));
        setPending(false);
      }
    },
  };
}

function EnterPin({
  state,
  onForgot,
}: {
  state: LockedState;
  onForgot: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const attempt = useCountedTry(state, input);

  return (
    <Shell
      description="Enter your PIN to see what is in Locked."
      title="Locked"
    >
      <form
        className="grid w-[min(100%,340px)] gap-2"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          const pin = input.current?.value ?? "";
          const problem = pinProblem(pin);
          if (problem) return attempt.fail(problem);
          void attempt.submit(() =>
            read(locked.unlock.$post({ json: { pin } })),
          );
        }}
      >
        <div className="flex items-end gap-2">
          <Field className="flex-1" name="pin">
            <FieldLabel>PIN</FieldLabel>
            <Input
              {...pinInputProps}
              aria-invalid={attempt.invalid || undefined}
              autoFocus
              disabled={attempt.waiting}
              ref={input}
              size="lg"
            />
          </Field>
          <Button disabled={attempt.blocked} size="lg" type="submit">
            Open
          </Button>
        </div>
        <ErrorLine id="locked-pin-error" message={attempt.message} />
        <Button
          className="justify-self-center"
          variant="link"
          onClick={onForgot}
        >
          Forgot PIN?
        </Button>
      </form>
    </Shell>
  );
}

/** A new PIN, typed twice: the first one, or a new one after signing in again. */
function NewPin({
  title,
  description,
  notice,
  action,
  save,
}: {
  title: string;
  description?: string;
  notice?: ReactNode;
  action: string;
  save: (pin: string) => Promise<unknown>;
}) {
  const open = useOpen();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  return (
    <Shell description={description} title={title}>
      <Form
        className="flex w-[min(100%,340px)] flex-col gap-4"
        validationMode="onBlur"
        onSubmit={async (event) => {
          event.preventDefault();
          const pin = formText(new FormData(event.currentTarget), "pin");
          setPending(true);
          try {
            await open(() => save(pin));
          } catch (caught) {
            setError(failureOf(caught).message);
            setPending(false);
          }
        }}
      >
        {notice}
        <NewPinFields autoFocus size="lg" />
        <ErrorLine id="locked-new-pin-error" message={error} />
        <Button className="mt-2" disabled={pending} size="lg" type="submit">
          {action}
        </Button>
      </Form>
    </Shell>
  );
}

function SetUpPin({ state }: { state: LockedState }) {
  const { timeZone, clock } = useTime();
  return (
    <NewPin
      action="Set PIN"
      notice={
        state.clearedAt ? (
          <Alert>
            <AlertDescription>
              The owner of this server cleared your PIN on{" "}
              {formatDateTime(state.clearedAt, timeZone, clock)}. Set a new one.
            </AlertDescription>
          </Alert>
        ) : null
      }
      save={(pin) => read(locked.pin.$post({ json: { pin } }))}
      title="Set up Locked"
    />
  );
}

/** Forgot PIN with no password: the sign-in provider proves who you are. */
function SignInAgain({
  providerName,
  onBack,
}: {
  providerName: string;
  onBack: () => void;
}) {
  return (
    <Shell
      description={`Your account has no password. Sign in with ${providerName} again, then pick a new PIN.`}
      title="Forgot PIN"
    >
      <form
        action={appPath("/api/auth/oidc/locked-reset")}
        className="flex w-[min(100%,340px)] flex-col gap-4"
        method="post"
      >
        <Button size="lg" type="submit">
          Sign in with {providerName}
        </Button>
        <Button
          className="self-center"
          type="button"
          variant="link"
          onClick={onBack}
        >
          Back
        </Button>
      </form>
    </Shell>
  );
}

function NoPasswordReset({ onBack }: { onBack: () => void }) {
  return (
    <Shell
      description="Your account has no password, so the owner of this server has to clear your PIN. Your files stay as they are."
      title="Forgot PIN"
    >
      <Button variant="outline" onClick={onBack}>
        Back
      </Button>
    </Shell>
  );
}

function ResetPin({
  state,
  onBack,
}: {
  state: LockedState;
  onBack: () => void;
}) {
  const password = useRef<HTMLInputElement>(null);
  const attempt = useCountedTry(state, password);

  return (
    <Shell
      description="Enter your account password, then pick a new PIN."
      title="Forgot PIN"
    >
      {/* The form only submits once every field is right, so a typo never costs a counted try. */}
      <Form
        className="flex w-[min(100%,340px)] flex-col gap-4"
        validationMode="onBlur"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const json = {
            password: formText(data, "password"),
            newPin: formText(data, "pin"),
          };
          void attempt.submit(() => read(locked.pin.reset.$post({ json })));
        }}
      >
        {/* Checked on submit only, so leaving it empty to go Back shows no error. */}
        <Field
          name="password"
          validate={(value) => (value ? null : "Enter your password.")}
          validationMode="onSubmit"
        >
          <FieldLabel>Account password</FieldLabel>
          <Input
            autoComplete="current-password"
            autoFocus
            disabled={attempt.waiting}
            ref={password}
            size="lg"
            type="password"
          />
          <FieldError />
        </Field>
        <NewPinFields size="lg" />
        <ErrorLine id="locked-reset-error" message={attempt.message} />
        <Button
          className="mt-2"
          disabled={attempt.blocked}
          size="lg"
          type="submit"
        >
          Reset PIN
        </Button>
        <Button
          className="self-center"
          type="button"
          variant="link"
          onClick={onBack}
        >
          Back
        </Button>
      </Form>
    </Shell>
  );
}

/** What Locked shows while it is closed: set up, enter the PIN, or reset it. */
export function LockedScreen({ state }: { state: LockedState }) {
  const [forgot, setForgot] = useState(false);
  const back = () => setForgot(false);
  if (!state.hasPin) return <SetUpPin state={state} />;
  if (state.resetReady) {
    return (
      <NewPin
        action="Save PIN"
        description="You signed in again. Pick a new PIN."
        save={(newPin) => read(locked.pin.reset.$post({ json: { newPin } }))}
        title="Forgot PIN"
      />
    );
  }
  if (!forgot) {
    return <EnterPin state={state} onForgot={() => setForgot(true)} />;
  }
  if (state.resetWith === "password") {
    return <ResetPin state={state} onBack={back} />;
  }
  return state.resetWith === "sign-in" && state.providerName ? (
    <SignInAgain providerName={state.providerName} onBack={back} />
  ) : (
    <NoPasswordReset onBack={back} />
  );
}
