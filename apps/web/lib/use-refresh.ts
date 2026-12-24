import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

/**
 * Long lists reload the rows they have when this fires, and add a promise to
 * its detail that settles once they show them.
 */
export const LIST_REFRESH_EVENT = "staaash:list-refresh";

/**
 * Reload the data on screen after a change, like reopening the page. Settles
 * once the new data is there.
 */
export const useRefresh = () => {
  const queryClient = useQueryClient();
  return useCallback(() => {
    // Unchanged page data keeps its identity, so lists are told directly.
    const lists: Array<Promise<void>> = [];
    window.dispatchEvent(
      new CustomEvent(LIST_REFRESH_EVENT, { detail: lists }),
    );
    return Promise.all([queryClient.invalidateQueries(), ...lists]);
  }, [queryClient]);
};
