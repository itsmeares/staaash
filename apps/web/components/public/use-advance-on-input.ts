import { useEffect, useRef } from "react";

const PASS_THROUGH = new Set([
  "Tab",
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
]);

const isOnButton = (event: Event) =>
  event.target instanceof Element && event.target.closest("button") !== null;

/**
 * Any click or key calls `advance`. Tab and modifier keys still move focus,
 * and a button keeps its own clicks and keys.
 */
export function useAdvanceOnInput(advance: () => void, active = true) {
  const advanceRef = useRef(advance);
  advanceRef.current = advance;

  useEffect(() => {
    if (!active) return;
    const handleClick = (event: MouseEvent) => {
      if (!isOnButton(event)) advanceRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
      if (event.altKey || PASS_THROUGH.has(event.key)) return;
      if (isOnButton(event)) return;
      event.preventDefault();
      advanceRef.current();
    };
    document.addEventListener("click", handleClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("click", handleClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [active]);
}
