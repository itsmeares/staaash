import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { WorkspacePresetPageContextMenu } from "@/src/dashboard-context-menu";
import { PAGE_SIZE } from "@/src/pagination-controls";
import { searchQuery } from "@/src/queries";
import {
  assertSearchPageExists,
  searchPageHref,
  searchPageSearch,
} from "@/src/workspace/search/search-page";
import { SearchPageBody } from "@/src/workspace/search/search-page-body";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

const buildHref = (query: string) => searchPageHref("/search", query);

function SearchPage() {
  const { q, page } = Route.useSearch();
  const query = q.trim();
  const { data } = useSuspenseQuery(searchQuery(query, page, PAGE_SIZE));

  return (
    <WorkspacePresetPageContextMenu
      className="grid content-start gap-4 max-lg:min-w-0"
      preset="search"
    >
      <SearchPageBody
        buildHref={buildHref(query)}
        data={data}
        noMatch="Nothing matches"
        page={page}
        prompt="Search your files"
        query={query}
        title="Search"
      />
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
