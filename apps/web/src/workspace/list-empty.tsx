import type { ReactNode } from "react";

import { Empty, EmptyHeader, EmptyTitle } from "@staaash/ui/components/empty";

/** What a list says when it has no rows. */
export const ListEmpty = ({ children }: { children: ReactNode }) => (
  <Empty className="min-h-64">
    <EmptyHeader>
      <EmptyTitle>{children}</EmptyTitle>
    </EmptyHeader>
  </Empty>
);
