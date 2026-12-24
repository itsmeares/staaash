import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Outlet } from "@tanstack/react-router";

import { Curtain } from "@/components/curtain";
import { FilesMissingGate } from "@/components/public/files-missing";
import { MissingPage } from "@/components/public/missing-page";
import { ThemeWatcher } from "@/components/theme-watcher";
import { TransferProvider } from "@/src/workspace/transfer-context";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()(
  {
    component: () => (
      <>
        <ThemeWatcher />
        <TransferProvider>
          <FilesMissingGate>
            <Outlet />
          </FilesMissingGate>
        </TransferProvider>
        <Curtain />
      </>
    ),
    notFoundComponent: MissingPage,
  },
);
