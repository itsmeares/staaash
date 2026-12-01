import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PAGE_SIZE, PaginationControls } from "@/src/pagination-controls";
import { lockedSearchQuery } from "@/src/workspace/locked/locked-client";
import {
  assertSearchPageExists,
  searchPageHref,
  searchPageSearch,
} from "@/src/workspace/search/search-page";
import { SearchResults } from "@/src/workspace/search/search-results";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";
import { Empty, EmptyHeader, EmptyTitle } from "@staaash/ui/components/empty";
import { PageHeader } from "@/components/page-header";

const buildHref = (query: string) => searchPageHref("/locked/search", query);

function LockedSearchPage() {
  const { q, page } = Route.useSearch();
  const query = q.trim();
  const { data } = useSuspenseQuery(lockedSearchQuery(query, page, PAGE_SIZE));
  const title = <span className="text-muted-foreground">Search Locked</span>;
  if (query.length === 0 || data.items.length === 0) {
    return (
      <div className="grid content-start gap-4">
        <PageHeader title={title} />
        <Empty className="min-h-64">
          <EmptyHeader>
            <EmptyTitle>
              {query.length === 0
                ? "Search what is in Locked"
                : `Nothing in Locked matches "${query}"`}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }
  return (
    <div className="grid content-start gap-4">
      <SearchResults
        currentPath={buildHref(query)(1)}
        items={data.items}
        locked
        query={query}
        title={title}
      />
      <PaginationControls
        buildHref={buildHref(query)}
        page={page}
        totalPages={Math.ceil(data.total / PAGE_SIZE)}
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
