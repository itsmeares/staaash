import { Check, Copy } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";

import { Button } from "@staaash/ui/components/button";
import { toast } from "@staaash/ui/components/toast";

import { COPY_FAILED } from "@/lib/clipboard";

/** Says "Copied" for a moment after it worked. */
export function CopyButton({
  copy,
  label = "Copy",
  compact = false,
  ...button
}: {
  copy: () => Promise<void>;
  label?: string;
  /** Just the icon, always or only on phones. */
  compact?: boolean | "phone";
} & Omit<ComponentProps<typeof Button>, "onClick" | "children">) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const text = copied ? "Copied" : label;
  return (
    <Button
      aria-label={compact ? text : undefined}
      size={compact === true ? "icon" : undefined}
      {...button}
      onClick={() =>
        void copy().then(
          () => setCopied(true),
          () => toast.error(COPY_FAILED),
        )
      }
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {compact === true ? null : (
        <span
          aria-live="polite"
          className={compact === "phone" ? "max-sm:hidden" : undefined}
        >
          {text}
        </span>
      )}
    </Button>
  );
}
