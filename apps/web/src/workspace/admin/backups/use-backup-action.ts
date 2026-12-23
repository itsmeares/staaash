import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { adminBackupsQuery } from "@/src/queries";
import { toast } from "@staaash/ui/components/toast";

export type BackupsData = Awaited<
  ReturnType<typeof adminBackupsQuery.queryFn & {}>
>;

/** Runs a change, shows why it failed, and reads the page's data again. */
export function useBackupAction() {
  const queryClient = useQueryClient();
  return useCallback(
    async (change: () => Promise<unknown>) => {
      try {
        await change();
        return true;
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "That didn't work.",
        );
        return false;
      } finally {
        await queryClient.invalidateQueries({
          queryKey: adminBackupsQuery.queryKey,
        });
      }
    },
    [queryClient],
  );
}
