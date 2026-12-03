import { redirect } from "@tanstack/react-router";
import { z } from "zod";

import { PAGE_SIZE } from "@/src/pagination-controls";

/** What a search page reads from its address. */
export const searchPageSearch = z.object({
  q: z.string().catch("").default(""),
  page: z.coerce.number().int().min(1).catch(1).default(1),
});

/** A search page's address for the words and a page number. */
export const searchPageHref =
  (path: string, query: string) => (page: number) => {
    const params = new URLSearchParams();
    if (query.length > 0) params.set("q", query);
    if (page > 1) params.set("page", String(page));
    const qs = params.toString();
    return qs ? `${path}?${qs}` : path;
  };

/** A page past the last one goes back to the first. */
export const assertSearchPageExists = (
  total: number,
  page: number,
  firstPage: string,
) => {
  const totalPages = Math.ceil(total / PAGE_SIZE);
  if (totalPages > 0 && page > totalPages) {
    throw redirect({ href: firstPage });
  }
};
