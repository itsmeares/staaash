import { useEffect, useState } from "react";

import { ItemIcon } from "@/components/file-list/file-list";
import { photoPreview } from "@/lib/transfers/photo-preview";
import { cn } from "@staaash/ui/utils";

/** A small ring that fills as the upload goes. */
export function ProgressRing({ value }: { value: number }) {
  const length = 2 * Math.PI * 8;
  return (
    <svg aria-hidden className="size-5 -rotate-90" viewBox="0 0 20 20">
      <circle
        className="stroke-foreground/15"
        cx="10"
        cy="10"
        fill="none"
        r="8"
        strokeWidth="2.5"
      />
      <circle
        className="stroke-primary transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none"
        cx="10"
        cy="10"
        fill="none"
        r="8"
        strokeDasharray={length}
        strokeDashoffset={length * (1 - value / 100)}
        strokeLinecap="round"
        strokeWidth="2.5"
      />
    </svg>
  );
}

/** The photo itself while it uploads; the type icon for everything else. */
export function UploadThumb({
  file,
  className = "size-9 rounded-md",
}: {
  file: File;
  className?: string;
}) {
  const [preview, setPreview] = useState<{ file: File; url: string } | null>(
    null,
  );
  useEffect(() => {
    if (!file.type.startsWith("image/")) return;
    let gone = false;
    void photoPreview(file).then((url) => {
      if (url && !gone) setPreview({ file, url });
    });
    return () => {
      gone = true;
    };
  }, [file]);
  return preview?.file === file ? (
    <img
      alt=""
      className={cn("shrink-0 bg-hover object-cover", className)}
      src={preview.url}
    />
  ) : (
    <span
      className={cn("grid shrink-0 place-items-center bg-hover", className)}
    >
      <ItemIcon item={{ kind: "file", mimeType: file.type, name: file.name }} />
    </span>
  );
}
