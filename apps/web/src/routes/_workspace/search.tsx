import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { WorkspacePresetPageContextMenu } from "@/src/dashboard-context-menu";
import { PAGE_SIZE, PaginationControls } from "@/src/pagination-controls";
import { searchQuery } from "@/src/queries";
import {
  assertSearchPageExists,
  searchPageHref,
  searchPageSearch,
} from "@/src/workspace/search/search-page";
import { SearchResults } from "@/src/workspace/search/search-results";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";
import { Empty, EmptyHeader, EmptyTitle } from "@staaash/ui/components/empty";

const buildHref = (query: string) => searchPageHref("/search", query);

function SearchPage() {
  const { q, page } = Route.useSearch();
  const query = q.trim();
  const { data } = useSuspenseQuery(searchQuery(query, page, PAGE_SIZE));
  const totalPages = Math.ceil(data.total / PAGE_SIZE);
  // The query stays in the top box, so the title stays quiet.
  const title = <span className="text-muted-foreground">Search</span>;

  return (
    <WorkspacePresetPageContextMenu
      className="grid content-start gap-4 max-lg:min-w-0"
      preset="search"
    >
      {query.length === 0 || data.items.length === 0 ? (
        <>
          <PageHeader title={title} />
          <Empty className="min-h-64">
            <EmptyHeader>
              <EmptyTitle>
                {query.length === 0
                  ? "Search your files"
                  : `Nothing matches "${query}"`}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        </>
      ) : (
        <>
          <SearchResults
            currentPath={
              query.length > 0
                ? `/search?q=${encodeURIComponent(query)}`
                : "/search"
            }
            items={data.items}
            query={query}
            title={title}
          />
          <PaginationControls
            buildHref={buildHref(query)}
            page={page}
            totalPages={totalPages}
          />
        </>
      )}
    </WorkspacePresetPageContextMenu>
  );
}

export const Route = createFileRoute("/_workspace/search")({
  validateSearch: searchPageSearch,
  loaderDeps: ({ search }) => search,
  loader: async ({ context, deps: { q, page } }) => {
    const query = q.trim();
    const data = await context.queryClient.ensureQueryData(
      searchQuery(query, page, PAGE_SIZE),
    );
    assertSearchPageExists(data.total, page, buildHref(query)(1));
  },
  pendingComponent: WorkspaceLoading,
  component: SearchPage,
});
