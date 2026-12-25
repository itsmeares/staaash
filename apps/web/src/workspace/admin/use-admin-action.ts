import { toastManager } from "@staaash/ui/components/toast";

import { useRefresh } from "@/lib/use-refresh";

/** Runs a change, reloads the page data, and says so when it fails. */
export const useAdminAction = () => {
  const refresh = useRefresh();
  return async (run: () => Promise<unknown>, doneTitle?: string) => {
    try {
      await run();
      if (doneTitle) toastManager.add({ title: doneTitle, type: "success" });
      void refresh();
    } catch (caught) {
      toastManager.add({
        title: caught instanceof Error ? caught.message : "Request failed.",
        type: "error",
      });
    }
  };
};
