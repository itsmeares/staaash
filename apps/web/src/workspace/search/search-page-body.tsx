import { PageHeader } from "@/components/page-header";
import { ListEmpty } from "../list-empty";
import { PAGE_SIZE, PaginationControls } from "@/src/pagination-controls";

import { SearchResults } from "./search-results";
import type { ComponentProps } from "react";

/** What a search page shows: its results, or why there are none. */
export function SearchPageBody({
  data,
  query,
  page,
  buildHref,
  title,
  prompt,
  noMatch,
  locked,
}: {
  data: {
    items: ComponentProps<typeof SearchResults>["items"];
    total: number;
  };
  query: string;
  page: number;
  buildHref: (page: number) => string;
  title: string;
  prompt: string;
  noMatch: string;
  locked?: boolean;
}) {
  // The query stays in the top box, so the title stays quiet.
  const quietTitle = <span className="text-muted-foreground">{title}</span>;
  if (query.length === 0 || data.items.length === 0) {
    return (
      <>
        <PageHeader title={quietTitle} />
        <ListEmpty>
          {query.length === 0 ? prompt : `${noMatch} "${query}"`}
        </ListEmpty>
      </>
    );
  }
  return (
    <>
      <SearchResults
        items={data.items}
        locked={locked}
        query={query}
        title={quietTitle}
      />
      <PaginationControls
        buildHref={buildHref}
        page={page}
        totalPages={Math.ceil(data.total / PAGE_SIZE)}
      />
    </>
  );
}
