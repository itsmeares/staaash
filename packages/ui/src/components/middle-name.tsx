import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "../utils";

/**
 * Cuts a name in the middle so its end stays visible: the extension and up to
 * six characters before it. `fits` says whether a candidate fits the space.
 */
export function middleCut(name: string, fits: (text: string) => boolean) {
  if (fits(name)) return name;
  const parts = [
    ...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name),
  ].map((part) => part.segment);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 8 ? name.length - dot : 0;
  let tailLength = Math.min(extension + 6, Math.floor(parts.length / 2));
  while (tailLength > 0 && !fits(`…${parts.slice(-tailLength).join("")}`)) {
    tailLength--;
  }
  const tail = tailLength ? parts.slice(-tailLength).join("") : "";
  let low = 0;
  let high = parts.length - tailLength;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(`${parts.slice(0, middle).join("")}…${tail}`)) low = middle;
    else high = middle - 1;
  }
  return `${parts.slice(0, low).join("")}…${tail}`;
}

type Measured = {
  name: string;
  lines: 1 | 3;
  box: HTMLSpanElement;
  shown: HTMLSpanElement;
  probe: HTMLSpanElement;
  sample: Text;
  show: (text: string) => void;
};

const measured = new Map<Element, Measured>();
let watcher: ResizeObserver | undefined;

// Reads only, so every name on the page shares one layout.
const fitsAsShown = ({ name, lines, shown }: Measured) => {
  if (shown.textContent !== name) return false;
  // Linux allows line feeds in names; the search counts them as lines.
  if (name.includes("\n")) return false;
  if (lines === 3) return shown.scrollHeight <= shown.clientHeight;
  // The box grows to the name's width when it has room, so compare the
  // text's exact width; scrollWidth rounds a slight overflow away.
  const text = document.createRange();
  text.selectNodeContents(shown);
  return (
    text.getBoundingClientRect().width <= shown.getBoundingClientRect().width
  );
};

// Candidates go through one text node's data. Replacing the probe's children
// instead makes the browser restyle much of the page before each read.
const findCut = ({ name, lines, probe, sample }: Measured) => {
  sample.data = "M";
  // scrollHeight rounds, so count lines instead of comparing heights.
  const line = probe.scrollHeight;
  const text = middleCut(name, (candidate) => {
    sample.data = candidate;
    return Math.round(probe.scrollHeight / line) <= lines;
  });
  sample.data = "";
  return text;
};

/**
 * Every name checks whether it fits before any name writes a candidate, so
 * a page of names that fit costs one layout instead of several per name.
 * Names that need a cut look for it on the next frame: the cut shows after
 * the first paint either way, so searching now only delays that paint.
 */
const fitAll = (names: Iterable<Measured | undefined>) => {
  const onScreen = [...names].filter(
    (entry): entry is Measured => !!entry && entry.box.clientWidth > 0,
  );
  const tooLong = new Set(onScreen.filter((entry) => !fitsAsShown(entry)));
  for (const entry of onScreen) {
    if (!tooLong.has(entry)) entry.show(entry.name);
  }
  if (tooLong.size === 0) return;
  requestAnimationFrame(() => {
    for (const entry of tooLong) {
      // Skip names that unmounted or changed since.
      if (measured.get(entry.box) === entry) entry.show(findCut(entry));
    }
  });
};

// One observer for all names. Observing a box reports its size once, which
// measures a name when it mounts or changes.
const watch = (entry: Measured) => {
  if (!watcher) {
    watcher = new ResizeObserver((changes) =>
      fitAll(changes.map((change) => measured.get(change.target))),
    );
    document.fonts.addEventListener("loadingdone", () =>
      fitAll(measured.values()),
    );
  }
  measured.set(entry.box, entry);
  watcher.observe(entry.box);
};

const unwatch = (box: Element) => {
  measured.delete(box);
  watcher?.unobserve(box);
};

/** Name that keeps its end visible when cut short, on one line or up to three. */
export function MiddleName({
  name,
  lines = 1,
  className,
}: {
  name: string;
  lines?: 1 | 3;
  className?: string;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const shown = useRef<HTMLSpanElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  // Keyed by name, so a renamed item never shows the old name's cut.
  const [cut, setCut] = useState({ name, text: name });
  const display = cut.name === name ? cut.text : name;

  useLayoutEffect(() => {
    if (!box.current || !shown.current || !probe.current) return;
    const sample = probe.current.appendChild(document.createTextNode(""));
    const container = box.current;
    watch({
      name,
      lines,
      box: container,
      shown: shown.current,
      probe: probe.current,
      sample,
      show: (text) =>
        setCut((current) =>
          current.name === name && current.text === text
            ? current
            : { name, text },
        ),
    });
    return () => {
      unwatch(container);
      sample.remove();
    };
  }, [name, lines]);

  const cutShort = display !== name;
  return (
    // The ::after copy of the name keeps a box sized by its content as wide as
    // the full name, so the name gets the room it needs and grows back after a
    // cut. It is generated content, so the page holds the name's text once.
    <span
      ref={box}
      className={cn(
        "relative grid min-w-0 grid-cols-1 after:invisible after:h-0 after:overflow-hidden after:whitespace-pre after:content-[attr(data-name)] after:[grid-area:1/1]",
        className,
      )}
      data-name={name}
      title={name}
    >
      {/* Screen readers get the whole name, not the shortened text. */}
      {cutShort ? <span className="sr-only">{name}</span> : null}
      {/* Pre keeps a space at the cut, which nowrap would drop. */}
      <span
        ref={shown}
        aria-hidden={cutShort || undefined}
        className={cn(
          "[grid-area:1/1]",
          lines === 1
            ? "truncate whitespace-pre"
            : "line-clamp-3 wrap-anywhere",
        )}
      >
        {display}
      </span>
      {/* Takes the box's width without adding to it, to test candidates. */}
      <span
        ref={probe}
        aria-hidden
        className="invisible h-0 w-0 min-w-full overflow-hidden wrap-anywhere whitespace-pre-wrap [grid-area:1/1]"
      />
    </span>
  );
}
