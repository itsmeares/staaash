import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PAGE_SIZE } from "@/src/pagination-controls";
import { lockedSearchQuery } from "@/src/workspace/locked/locked-client";
import {
  assertSearchPageExists,
  searchPageHref,
  searchPageSearch,
} from "@/src/workspace/search/search-page";
import { SearchPageBody } from "@/src/workspace/search/search-page-body";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

const buildHref = (query: string) => searchPageHref("/locked/search", query);

function LockedSearchPage() {
  const { q, page } = Route.useSearch();
  const query = q.trim();
  const { data } = useSuspenseQuery(lockedSearchQuery(query, page, PAGE_SIZE));
  return (
    <div className="grid content-start gap-4">
      <SearchPageBody
        buildHref={buildHref(query)}
        data={data}
        locked
        noMatch="Nothing in Locked matches"
        page={page}
        prompt="Search what is in Locked"
        query={query}
        title="Search Locked"
      />
    </div>
  );
}

export const Route = createFileRoute("/_workspace/locked/search")({
  validateSearch: searchPageSearch,
  loaderDeps: ({ search }) => search,
  loader: async ({ context: { queryClient, locked }, deps: { q, page } }) => {
    if (!locked.open) return;
    const query = q.trim();
    const data = await queryClient.ensureQueryData(
      lockedSearchQuery(query, page, PAGE_SIZE),
    );
    assertSearchPageExists(data.total, page, buildHref(query)(1));
  },
  pendingComponent: WorkspaceLoading,
  component: LockedSearchPage,
});
