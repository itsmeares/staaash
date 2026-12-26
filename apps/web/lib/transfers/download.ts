import { appPath } from "@/lib/app-path";
import { reachServer } from "@/lib/reach-server";

import { readResponseError } from "./request-queue";

export async function startValidatedDownload(
  url: string,
  fallbackMessage = "Download failed",
  signal?: AbortSignal,
): Promise<void> {
  const res = await reachServer(
    fetch(url, {
      headers: {
        Accept: "application/octet-stream, application/json",
        Range: "bytes=0-0",
      },
      signal,
    }),
  );

  if (!res.ok) {
    throw new Error(
      await readResponseError(res, `${fallbackMessage} (${res.status})`),
    );
  }

  signal?.throwIfAborted();
  startBrowserDownload(url);
}

function startBrowserDownload(url: string) {
  const frame = ensureDownloadFrame(url);
  const a = document.createElement("a");
  a.href = appPath(url);
  a.target = frame.name;
  a.rel = "noopener noreferrer";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// One per file: a second download in the same frame stops the first.
function ensureDownloadFrame(url: string): HTMLIFrameElement {
  const id = `staaash-download:${url}`;
  const existing = document.getElementById(id);
  if (existing instanceof HTMLIFrameElement) return existing;

  const frame = document.createElement("iframe");
  frame.id = id;
  frame.name = id;
  frame.style.display = "none";
  frame.setAttribute("aria-hidden", "true");
  document.body.appendChild(frame);
  return frame;
}
