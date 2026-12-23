import { Copy } from "lucide-react";

import { copyText } from "@/lib/clipboard";
import { Button } from "@staaash/ui/components/button";
import { toast, toastManager } from "@staaash/ui/components/toast";

const copy = async (text: string) => {
  try {
    await copyText(text);
    toastManager.add({ title: "Copied", type: "success", timeout: 1500 });
  } catch {
    toast.error("Could not copy. Select the text and copy it yourself.");
  }
};

/** Text to paste somewhere else, with a copy button. */
export function CopyBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="relative">
      <pre className="m-0 max-h-60 scrollbar-thin overflow-auto rounded-xl bg-hover/60 p-3.5 pe-12 font-mono text-label leading-relaxed wrap-anywhere whitespace-pre-wrap text-foreground">
        {text}
      </pre>
      <Button
        aria-label={`Copy ${label}`}
        className="absolute end-2 top-2"
        size="icon-sm"
        type="button"
        variant="ghost-muted"
        onClick={() => void copy(text)}
      >
        <Copy aria-hidden />
      </Button>
    </div>
  );
}
