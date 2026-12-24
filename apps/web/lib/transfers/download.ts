import { appPath } from "@/lib/app-path";

type ErrorPayload = {
  error?: string;
  message?: string;
};

export async function startValidatedDownload(
  url: string,
  fallbackMessage = "Download failed",
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(url, {
    headers: {
      Accept: "application/octet-stream, application/json",
      Range: "bytes=0-0",
    },
    signal,
  });

  if (!res.ok) {
    throw new Error(await downloadErrorMessage(res, fallbackMessage));
  }

  signal?.throwIfAborted();
  startBrowserDownload(url);
}

async function downloadErrorMessage(
  res: Response,
  fallbackMessage: string,
): Promise<string> {
  const payload = (await res.json().catch(() => null)) as ErrorPayload | null;
  if (payload?.error) return payload.error;
  if (payload?.message) return payload.message;

  const text = await res.text().catch(() => "");
  if (text.trim()) return text.trim();

  return `${fallbackMessage} (${res.status})`;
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
