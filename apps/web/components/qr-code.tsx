import { generate } from "lean-qr";
import { useMemo } from "react";

import { cn } from "@staaash/ui/utils";

/** The empty edge scanners need around a code, in squares. */
const EDGE = 4;

/** The same code as a PNG to save, sharp enough to print. */
export const qrCodePicture = (text: string) =>
  generate(text).toDataURL({
    off: [255, 255, 255],
    padX: EDGE,
    padY: EDGE,
    scale: 24,
  });

/** A QR code. Black on white in both themes, since many scanners need that. */
export function QrCode({
  text,
  label,
  className,
}: {
  text: string;
  /** What it opens, for people who can't see it. */
  label: string;
  className?: string;
}) {
  const { size, path } = useMemo(() => {
    const code = generate(text);
    let path = "";
    for (let y = 0; y < code.size; y++) {
      for (let x = 0; x < code.size; x++) {
        if (code.get(x, y)) path += `M${x} ${y}h1v1h-1z`;
      }
    }
    return { size: code.size, path };
  }, [text]);

  return (
    <svg
      aria-label={label}
      className={cn("rounded-xl bg-white text-black", className)}
      role="img"
      shapeRendering="crispEdges"
      viewBox={`${-EDGE} ${-EDGE} ${size + EDGE * 2} ${size + EDGE * 2}`}
    >
      <path d={path} fill="currentColor" />
    </svg>
  );
}
