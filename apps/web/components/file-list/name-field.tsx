import { cn } from "@staaash/ui/utils";
import { useLayoutEffect, useRef, type ComponentProps } from "react";

/**
 * Edits a name where it is shown, in the name's own font, line height and
 * place. The ring is an outline, which takes no room, and the field wraps
 * like the name does, so nothing moves when editing starts or ends.
 * A textarea, because an input cannot wrap; Enter and line breaks still act
 * like an input's.
 */
export function NameField({
  className,
  onChange,
  onKeyDown,
  ref,
  ...props
}: ComponentProps<"textarea">) {
  const own = useRef<HTMLTextAreaElement>(null);
  // Whole lines, so the field is exactly as tall as the name it replaces.
  const fit = () => {
    const field = own.current;
    if (!field) return;
    const line = parseFloat(getComputedStyle(field).lineHeight);
    field.style.height = "0";
    const lines = Math.max(1, Math.round(field.scrollHeight / line));
    field.style.height = `${lines * line}px`;
  };
  useLayoutEffect(fit, [props.value]);

  return (
    <textarea
      {...props}
      ref={(field) => {
        own.current = field;
        if (typeof ref === "function") return ref(field);
        if (ref) ref.current = field;
      }}
      className={cn(
        "block w-full min-w-0 resize-none overflow-hidden rounded-xs bg-transparent font-medium wrap-anywhere text-foreground outline-2 outline-offset-2 outline-ring disabled:opacity-64",
        className,
      )}
      rows={1}
      onChange={(event) => {
        // A pasted line break would end up in the name; an input drops them.
        const field = event.currentTarget;
        if (/[\r\n]/.test(field.value)) {
          field.value = field.value.replace(/[\r\n]+/g, "");
        }
        fit();
        onChange?.(event);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.preventDefault();
        onKeyDown?.(event);
      }}
    />
  );
}
