import { useEffect, useRef, useState } from "react";

import { Button } from "@staaash/ui/components/button";
import { Input } from "@staaash/ui/components/input";
import { cn } from "@staaash/ui/utils";

import styles from "./entry-experience.module.css";
import { useShake } from "./use-shake";

const KINDS = {
  app: {
    label: "Code from your authenticator app",
    placeholder: "123456",
    inputMode: "numeric",
    switchLabel: "Use a recovery code",
  },
  recovery: {
    label: "One of your recovery codes",
    placeholder: "xxxxx-xxxxx",
    inputMode: "text",
    switchLabel: "Use your authenticator app",
  },
} as const;

/** The second step of signing in, in place of the email and password. */
export function CodeForm({
  error,
  pending,
  onCode,
  onBack,
  onSwitch,
}: {
  error: string | null;
  pending: boolean;
  onCode: (code: string) => void;
  onBack: () => void;
  /** The other kind of code, so the last error no longer fits. */
  onSwitch: () => void;
}) {
  const [kind, setKind] = useState<keyof typeof KINDS>("app");
  const codeRef = useRef<HTMLInputElement>(null);
  const { label, placeholder, inputMode, switchLabel } = KINDS[kind];
  useShake(codeRef, error);
  useEffect(() => codeRef.current?.focus(), [kind]);

  return (
    <form
      data-entry-form
      className={cn(
        "grid w-[min(100%,340px)] gap-4",
        styles.readable,
        styles.formEntering,
      )}
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending) onCode(codeRef.current?.value ?? "");
      }}
    >
      <h1 className="mb-3 text-center font-heading text-[clamp(1.75rem,5vw,2.5rem)] leading-none font-normal tracking-tight">
        Two-step sign-in
      </h1>
      <label className="grid gap-1.5 text-meta text-foreground/80">
        {label}
        <Input
          key={kind}
          ref={codeRef}
          aria-describedby={error ? "code-error" : undefined}
          aria-invalid={error ? true : undefined}
          autoCapitalize="none"
          autoComplete="one-time-code"
          className={cn(
            "border-white/18 bg-black/30 backdrop-blur-sm placeholder:text-white/40",
            error && "border-destructive/70",
          )}
          inputMode={inputMode}
          maxLength={kind === "app" ? 7 : 20}
          name="code"
          placeholder={placeholder}
          readOnly={pending}
          required
          size="lg"
          spellCheck={false}
          onChange={(event) => {
            // The last digit is the end of it, so nobody has to press a button.
            const code = event.target.value.replaceAll(" ", "");
            if (kind === "app" && !pending && /^\d{6}$/.test(code))
              onCode(code);
          }}
        />
        {error ? (
          <span
            className="text-label text-destructive-foreground"
            id="code-error"
            role="alert"
          >
            {error}
          </span>
        ) : null}
      </label>
      <Button
        className="mt-2 w-full"
        disabled={pending}
        size="lg"
        type="submit"
      >
        {pending ? "Signing in…" : "Sign in"}
      </Button>
      <div className="flex justify-between">
        {/* The answer that is on its way belongs to this field. */}
        <Button
          disabled={pending}
          size="sm"
          type="button"
          variant="ghost"
          onClick={onBack}
        >
          Back
        </Button>
        <Button
          disabled={pending}
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => {
            setKind(kind === "app" ? "recovery" : "app");
            onSwitch();
          }}
        >
          {switchLabel}
        </Button>
      </div>
    </form>
  );
}
