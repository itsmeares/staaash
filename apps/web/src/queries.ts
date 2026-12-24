import { queryOptions } from "@tanstack/react-query";

import { api, read } from "@/lib/api";

const views = api.api.views;

export const entryQuery = queryOptions({
  queryKey: ["entry"],
  queryFn: () => read(views.entry.$get()),
});

export const shellQuery = queryOptions({
  queryKey: ["shell"],
  queryFn: () => read(views.shell.$get()),
});

export const homeQuery = queryOptions({
  queryKey: ["home"],
  queryFn: () => read(views.home.$get()),
});

export const filesQuery = (folderId?: string) =>
  queryOptions({
    queryKey: ["files", folderId ?? "root"],
    queryFn: () =>
      read(
        folderId
          ? views.files[":folderId"].$get({ param: { folderId } })
          : views.files.$get(),
      ),
  });

export const viewerQuery = (fileId: string) =>
  queryOptions({
    queryKey: ["viewer", fileId],
    queryFn: () => read(views.viewer[":fileId"].$get({ param: { fileId } })),
  });

export const storageUnavailableQuery = (folderId: string) =>
  queryOptions({
    queryKey: ["storage-unavailable", folderId],
    queryFn: () =>
      read(
        views["storage-unavailable"][":folderId"].$get({ param: { folderId } }),
      ),
    staleTime: 0,
  });

export const favoritesQuery = queryOptions({
  queryKey: ["favorites"],
  queryFn: () =>
    read(
      views.favorites[":selection{selection}?"].$post({
        param: { selection: undefined },
        json: { query: {} },
      }),
    ),
});

export const recentQuery = (show: "activity" | "added", grouped: boolean) =>
  queryOptions({
    queryKey: ["recent", show, grouped],
    queryFn: () =>
      read(
        views.recent[":show{activity|added}"][":selection{selection}?"].$post({
          // Named even when empty, or the client leaves the pattern in the URL.
          param: { show, selection: undefined },
          json: { query: { grouped } },
        }),
      ),
  });

export const trashQuery = queryOptions({
  queryKey: ["trash"],
  queryFn: () => read(views.trash.$post({ json: { query: {} } })),
});

export const sharesQuery = (state: "live" | "off") =>
  queryOptions({
    queryKey: ["shares", state],
    queryFn: () =>
      read(
        views.shares[":state{live|off}"].$post({
          param: { state },
          json: { query: {} },
        }),
      ),
  });

export const searchQuery = (q: string, page: number, pageSize: number) =>
  queryOptions({
    queryKey: ["search", q, page, pageSize],
    queryFn: () =>
      read(
        views.search.$get({
          query: { q, page: String(page), pageSize: String(pageSize) },
        }),
      ),
  });

export const settingsQuery = queryOptions({
  queryKey: ["settings"],
  queryFn: () => read(views.settings.$get()),
});

const admin = views.admin;

export const adminOverviewQuery = queryOptions({
  queryKey: ["admin", "overview"],
  queryFn: () => read(admin.overview.$get()),
});

export const adminStorageQuery = (mutationId?: string) =>
  queryOptions({
    queryKey: ["admin", "storage", "list", mutationId],
    queryFn: () => read(admin.storage.$get({ query: { mutationId } })),
    staleTime: 0,
  });

// Under "storage" so a storage review refreshes it too.
export const adminMaintenanceQuery = queryOptions({
  queryKey: ["admin", "storage", "maintenance"],
  queryFn: () => read(admin.maintenance.$get()),
  staleTime: 0,
  // Nothing pushes when a restore check or an unfinished storage change ends.
  refetchInterval: ({ state: { data } }) =>
    ["queued", "running"].includes(data?.restore.runStatus ?? "") ||
    data?.storage?.finishing
      ? 2_000
      : false,
});

export const adminStorageChangeQuery = (mutationId: string) =>
  queryOptions({
    queryKey: ["admin", "storage", "change", mutationId],
    queryFn: () =>
      read(
        admin.storage.changes[":mutationId"].$get({ param: { mutationId } }),
      ),
    staleTime: 0,
  });

export const recoveredNoticeQuery = queryOptions({
  queryKey: ["recovered-notice"],
  queryFn: () => read(views["recovered-notice"].$get()),
  // The worker can keep a copy while the page is open; focus checks again.
  staleTime: 5 * 60_000,
});

export const adminUsersQuery = queryOptions({
  queryKey: ["admin", "users"],
  queryFn: () => read(admin.users.$get()),
});

export const adminUserQuery = (userId: string) =>
  queryOptions({
    queryKey: ["admin", "users", userId],
    queryFn: () => read(admin.users[":userId"].$get({ param: { userId } })),
  });

export const adminJobsQuery = queryOptions({
  queryKey: ["admin", "jobs"],
  queryFn: () => read(admin.jobs.$get()),
});

export const adminBackupsQuery = queryOptions({
  queryKey: ["admin", "backups"],
  queryFn: () => read(admin.backups.$get()),
  staleTime: 0,
  // Nothing pushes how far a copy is, or that the worker planned the next one.
  refetchInterval: ({ state: { data } }) =>
    data?.run || data?.isChecking ? 1_500 : 20_000,
});

export const adminSettingsQuery = queryOptions({
  queryKey: ["admin", "settings"],
  queryFn: () => read(admin.settings.$get()),
});

export const shareQuery = (token: string, folderId?: string) =>
  queryOptions({
    queryKey: ["share", token, folderId ?? null],
    queryFn: () =>
      read(
        api.s[":token"].view.$get({
          param: { token },
          query: folderId ? { folderId } : {},
        }),
      ),
  });

export const sharedFileQuery = (token: string, fileId: string) =>
  queryOptions({
    queryKey: ["share", token, "file", fileId],
    queryFn: () =>
      read(
        api.s[":token"].view.files[":fileId"].$get({
          param: { token, fileId },
        }),
      ),
  });
