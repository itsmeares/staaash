import { useEffect, useRef } from "react";

import { TOUCH_SCREEN } from "@/lib/touch-screen";
import { cn } from "@staaash/ui/utils";

const LENGTH = 6;

/**
 * Six boxes over one real field, so pasting, a phone's own code suggestion and
 * screen readers work as in any other field. The last digit sends it.
 */
export function CodeBoxes({
  value,
  onChange,
  onComplete,
  describedBy,
  invalid,
  pending,
}: {
  value: string;
  onChange: (value: string) => void;
  onComplete: (code: string) => void;
  describedBy?: string;
  invalid: boolean;
  pending: boolean;
}) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // On a phone the keyboard would cover the QR code.
    if (!window.matchMedia(TOUCH_SCREEN).matches) field.current?.focus();
  }, []);
  return (
    <div className="group/code relative mt-1.5 grid w-full grid-cols-[repeat(3,minmax(0,1fr))_0_repeat(3,minmax(0,1fr))] gap-2">
      <input
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        aria-label="6-digit code"
        autoComplete="one-time-code"
        className="absolute inset-0 z-1 w-full cursor-text text-base opacity-0"
        inputMode="numeric"
        readOnly={pending}
        ref={field}
        value={value}
        onChange={(event) => {
          const code = event.target.value
            .replaceAll(/\D/g, "")
            .slice(0, LENGTH);
          onChange(code);
          if (code.length === LENGTH) onComplete(code);
        }}
      />
      {Array.from({ length: LENGTH }, (_, index) => (
        <span
          aria-hidden
          className={cn(
            "grid h-12 place-items-center rounded-lg border border-input bg-background text-2xl font-medium tabular-nums transition-colors",
            index === Math.min(value.length, LENGTH - 1) &&
              "group-focus-within/code:border-primary group-focus-within/code:ring-2 group-focus-within/code:ring-primary/30",
            // Three and three, with a gap between them.
            index === 3 && "col-start-5",
            invalid && "border-destructive/70",
            pending && "opacity-60",
          )}
          key={index}
        >
          {value[index]}
        </span>
      ))}
    </div>
  );
}
