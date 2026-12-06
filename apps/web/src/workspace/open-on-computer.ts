import type { DesktopOpen } from "@staaash/config/desktop-downloads";
import { toast, toastManager } from "@staaash/ui/components/toast";
import { appPath } from "@/lib/app-path";
import { api, read } from "@/lib/api";

declare global {
  interface Window {
    staaashOpen?: DesktopOpen;
  }
}

/** The desktop app's limit: a save is one request of up to 128 MB, form fields included. */
const OPEN_MAX_BYTES = 127 * 1024 * 1024;

/** A listed file the desktop app can open and save back. */
export const canOpenOnComputer = (item: {
  sizeBytes?: number;
  storageMutation?: unknown;
}) => (item.sizeBytes ?? 0) <= OPEN_MAX_BYTES && !item.storageMutation;

/**
 * Hands the file to Staaash Desktop with a short-lived ticket. Inside the
 * desktop app's own window the link goes straight to it; a browser asks the
 * system to open the staaash:// link.
 */
export async function openOnComputer(fileId: string) {
  try {
    const { ticket } = await read(
      api.api.desktop["open-ticket"].$post({ json: { fileId } }),
    );
    const link = `staaash://open?${new URLSearchParams({
      server: window.location.origin,
      ticket,
    })}`;
    if (window.staaashOpen) {
      const { error } = await window.staaashOpen.open(link);
      if (error) toast.error(error);
      return;
    }
    window.location.href = link;
    toastManager.add({
      title: "Opening in Staaash Desktop",
      actionProps: {
        children: "Get the app",
        onClick: () =>
          window.open(appPath("/api/desktop-app"), "_blank", "noopener"),
      },
    });
  } catch (caught) {
    toast.error(
      caught instanceof Error ? caught.message : "The file couldn't be opened.",
    );
  }
}
