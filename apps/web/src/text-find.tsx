import { ChevronDown, ChevronUp, Search, WrapText, X } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import { Button } from "@staaash/ui/components/button";
import { Input } from "@staaash/ui/components/input";

import type { CodeViewHandle, FindResult } from "./code-view";

// The browser's find only sees the lines on screen, so Ctrl+F opens ours.
// Pressed again in our field, it reaches the browser.
export function useFindShortcut(
  enabled: boolean,
  root: RefObject<HTMLElement | null>,
  input: RefObject<HTMLInputElement | null>,
  open: () => void,
) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      const { target } = event;
      const shortcut =
        event.key === "f" &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey;
      // Typing in another field on the page keeps the browser's find.
      const otherField =
        target instanceof HTMLElement &&
        !root.current?.contains(target) &&
        (target.isContentEditable || target.matches("input, textarea, select"));
      if (!shortcut || otherField || target === input.current) return;
      // A viewer kept mounted behind another view leaves the shortcut alone.
      if (root.current && !root.current.getClientRects().length) return;
      event.preventDefault();
      open();
      input.current?.focus();
      input.current?.select();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled, root, input, open]);
}

const NO_MATCHES: FindResult = { index: 0, total: 0, more: false };

function findStatus({ index, total, more }: FindResult, partial: boolean) {
  if (!total) return partial ? "Not in loaded text" : "No matches";
  const count = `${total.toLocaleString()}${more ? "+" : ""}`;
  return index ? `${index.toLocaleString()} of ${count}` : `${count} found`;
}

export function FindField({
  input,
  view,
  loaded,
  partial,
  onClose,
}: {
  input: RefObject<HTMLInputElement | null>;
  view: RefObject<CodeViewHandle | null>;
  /** Changes when a part is added, so the count is taken again. */
  loaded: unknown;
  /** Only part of the file is loaded, and find only sees that part. */
  partial: boolean;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState(NO_MATCHES);
  useEffect(() => {
    const timer = setTimeout(
      () => setResult(view.current?.find(query) ?? NO_MATCHES),
      150,
    );
    return () => clearTimeout(timer);
  }, [query, view]);
  const latestQuery = useRef(query);
  latestQuery.current = query;
  useEffect(() => {
    if (latestQuery.current)
      setResult(view.current?.find(latestQuery.current, 0) ?? NO_MATCHES);
  }, [loaded, view]);
  const step = (direction: 1 | -1) =>
    setResult(view.current?.find(query, direction) ?? result);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <Input
        ref={input}
        aria-label="Find in file"
        autoFocus
        className="max-w-64"
        placeholder={partial ? "Find in loaded text" : "Find in file"}
        size="sm"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            // Handled here, so the viewer window stays open.
            event.preventDefault();
            onClose();
          }
        }}
      />
      <span
        aria-live="polite"
        className="min-w-16 px-1 whitespace-nowrap text-muted-foreground tabular-nums"
      >
        {query ? findStatus(result, partial) : ""}
      </span>
      <Button
        aria-label="Previous match"
        disabled={!result.total}
        size="icon-sm"
        variant="ghost-muted"
        onClick={() => step(-1)}
      >
        <ChevronUp aria-hidden />
      </Button>
      <Button
        aria-label="Next match"
        disabled={!result.total}
        size="icon-sm"
        variant="ghost-muted"
        onClick={() => step(1)}
      >
        <ChevronDown aria-hidden />
      </Button>
      <Button
        aria-label="Close find"
        size="icon-sm"
        variant="ghost-muted"
        onClick={onClose}
      >
        <X aria-hidden />
      </Button>
    </div>
  );
}

export const FindButton = ({ onFind }: { onFind: () => void }) => (
  <Button aria-label="Find" size="sm" variant="ghost-muted" onClick={onFind}>
    <Search aria-hidden />
    <span className="max-sm:hidden">Find</span>
  </Button>
);

export const WrapButton = ({
  wrap,
  onWrap,
  className,
}: {
  wrap: boolean;
  onWrap: () => void;
  className?: string;
}) => (
  <Button
    aria-label="Wrap"
    aria-pressed={wrap}
    className={className}
    size="sm"
    variant="ghost-muted"
    onClick={onWrap}
  >
    <WrapText aria-hidden />
    <span className="max-sm:hidden">Wrap</span>
  </Button>
);
