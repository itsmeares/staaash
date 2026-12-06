import { FileCode, Image } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { Button } from "@staaash/ui/components/button";
import { Spinner } from "@staaash/ui/components/spinner";

import {
  GCODE_HEAD_BYTES,
  GCODE_TAIL_BYTES,
  readGcodeSummary,
} from "@staaash/config/gcode";

type Summary = { picture: string; facts: Array<[string, string]> };

async function readPart(href: string, range: string, signal: AbortSignal) {
  const response = await fetch(href, { headers: { range }, signal });
  if (!response.ok) throw new Error(String(response.status));
  return response.text();
}

/**
 * G-code opens on the picture the slicer saved, with the print facts beside
 * it. The raw lines, `text`, are one click away; files without a picture,
 * or opened to edit, start on them.
 */
export default function GcodeViewer({
  contentHref,
  name,
  text,
  startOnText = false,
}: {
  contentHref: string;
  name: string;
  text: ReactNode;
  startOnText?: boolean;
}) {
  const [summary, setSummary] = useState<Summary | null | "none">(null);
  const [showText, setShowText] = useState(startOnText);

  useEffect(() => {
    const abort = new AbortController();
    let picture = "";
    Promise.all([
      readPart(contentHref, `bytes=0-${GCODE_HEAD_BYTES - 1}`, abort.signal),
      readPart(contentHref, `bytes=-${GCODE_TAIL_BYTES}`, abort.signal),
    ])
      .then(([head, tail]) => {
        if (abort.signal.aborted) return;
        const read = readGcodeSummary(head, tail);
        if (!read.picture) {
          setSummary("none");
          return;
        }
        picture = URL.createObjectURL(
          new Blob([read.picture.bytes as Uint8Array<ArrayBuffer>], {
            type: read.picture.type,
          }),
        );
        setSummary({ picture, facts: read.facts });
      })
      .catch(() => {
        if (!abort.signal.aborted) setSummary("none");
      });
    return () => {
      abort.abort();
      if (picture) URL.revokeObjectURL(picture);
    };
  }, [contentHref]);

  if (summary === null && !showText) {
    return (
      <Spinner aria-label="Opening G-code" className="size-6 text-white" />
    );
  }

  if (summary === null || summary === "none" || showText) {
    return (
      <div className="flex size-full max-w-4xl flex-col gap-2 has-data-split:max-w-7xl">
        {summary && summary !== "none" ? (
          <Button
            className="self-start"
            size="sm"
            variant="media"
            onClick={() => setShowText(false)}
          >
            <Image aria-hidden />
            Show picture
          </Button>
        ) : null}
        <div className="flex min-h-0 flex-1 overflow-hidden rounded-xl bg-card text-card-foreground">
          {text}
        </div>
      </div>
    );
  }

  const { picture, facts } = summary;
  return (
    <div className="flex max-h-full w-full max-w-4xl flex-col items-center justify-center gap-6 overflow-y-auto sm:flex-row sm:gap-10">
      <img
        alt={`Slicer preview of ${name}`}
        // Slicers save the picture on a clear background; dark filament
        // would vanish against the dark viewer.
        className="aspect-square w-full max-w-md min-w-0 rounded-2xl bg-white object-contain p-6"
        src={picture}
      />
      <div className="grid w-full max-w-xs shrink-0 gap-5">
        {facts.length > 0 ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-body">
            {facts.map(([label, value]) => (
              <div className="contents" key={label}>
                <dt className="text-white/80">{label}</dt>
                <dd className="font-medium text-white tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        <Button
          className="justify-self-start"
          size="sm"
          variant="media"
          onClick={() => setShowText(true)}
        >
          <FileCode aria-hidden />
          Show G-code
        </Button>
      </div>
    </div>
  );
}
