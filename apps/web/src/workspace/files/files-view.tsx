import {
  blockedLabel,
  contentMissingLabel,
  showContentMissing,
} from "../storage-recovery";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useRefresh } from "@/lib/use-refresh";
import {
  startTransition,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  Copy,
  Download,
  FolderInput,
  FileText,
  FolderPlus,
  Info,
  Link2,
  LockKeyhole,
  LockKeyholeOpen,
  RefreshCw,
  Scissors,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  privateFileUrl,
  privateViewerFiles,
  nextLoadedViewer,
} from "@/lib/private-viewer";
import { useFolderList } from "./use-folder-list";
import { Spinner } from "@staaash/ui/components/spinner";
import { toast, toastManager } from "@staaash/ui/components/toast";

import { Button } from "@staaash/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@staaash/ui/components/empty";
import { NameField } from "@/components/file-list/name-field";
import { ViewToggle } from "@/components/view-toggle";
import { TypeFilter } from "@/components/file-list/type-filter";
import {
  DetailsPanel,
  DetailsSection,
  FOLDER_ICON_MAP,
  FolderIconPicker,
  MediaPreviewSection,
  useDetailsPanel,
  type DetailsContent,
} from "@/components/file-list/details-panel";
import {
  FileList,
  thumbnailUrlFor,
  type FileListColumn,
  type FileListItem,
} from "@/components/file-list/file-list";
import { buildItemActions } from "@/components/file-list/item-actions";
import { MediaViewer } from "@/components/file-list/media-viewer";
import { getRenameSelectionEnd } from "@/components/file-list/list-model";
import { useListSelection } from "@/components/file-list/use-list-selection";
import { useViewMode } from "@/components/file-list/use-view-mode";
import { useTime } from "@/components/time-provider";
import { randomClientId } from "@/lib/client-id";
import { copyText } from "@/lib/clipboard";
import { formatDateTime, formatRelativeTime } from "@/lib/time";
import { DashboardPageContextMenu } from "@/src/dashboard-context-menu";
import { submitStorageMutationPost } from "@/src/storage-mutation-submit";
import { followFolderOperation } from "@/src/workspace/folder-operation";
import { getItemVisual } from "@staaash/ui/item-visuals";
import { cn } from "@staaash/ui/utils";
import { startValidatedDownload } from "@/lib/transfers/download";
import {
  nameClipboardFiles,
  shouldIgnoreClipboardPaste,
} from "@/lib/transfers/clipboard-upload";
import {
  collectDirectoryDropSelection,
  createFolderUploadSelection,
  getDirectoryDropEntries,
  type FolderUploadSelection,
} from "@/lib/transfers/folder-upload";
import type {
  BatchMoveItem,
  BatchMoveOperationResponse,
  BatchMoveResult,
  BatchMoveResponse,
  FileSummary as ServerFileSummary,
  FilesListing as ServerFilesListing,
  FolderSummary as ServerFolderSummary,
} from "@/server/files/types";
import type { ShareFilesLookup as ServerShareFilesLookup } from "@/server/sharing";

import { Breadcrumbs } from "../breadcrumbs";
import { chooseMoveDestination } from "../move-dialog";
import {
  INTERNAL_ITEM_DRAG_TYPE,
  createDragPreview,
  canMoveToFolder,
  getDraggedItems,
  setDraggedItems,
  setDragTip,
  type DraggedItems,
} from "../drag-items";
import { SelectionBar, floatingBarClass } from "../selection-bar";
import { uploadCells } from "../transfers";
import { WorkspacePage } from "../workspace-page";
import {
  WORKSPACE_ITEM_FILTERS,
  filterWorkspaceItems,
  formatWorkspaceFileSize,
} from "../workspace-item-helpers";
import styles from "./explorer.module.css";
import { FileVersionsSection } from "./file-versions";
import {
  buildBatchMoveFailureMessage,
  getMoveItemsForInteraction,
  getOptimisticSourceMoveIds,
  getRetryableMoveItems,
  isBatchMoveOperationResponse,
  getStorageMutationItemIds,
  reconcileCutItems,
  submitCopy,
} from "./files-move";
import { ShareDialog } from "./share-dialog";
import { showMoveFailure } from "./move-notifications";
import { FolderColorPicker } from "@/components/file-list/folder-color-picker";
import {
  asNewItemKind,
  newItemDraft,
  NewItemSheet,
  type NewItemKind,
  type NewItemResult,
} from "./new-item-row";
import { canEditText } from "@/src/text-editing";
import { openOnComputer } from "../open-on-computer";
import { isLeavingForTrash, useMoveToTrash } from "../trash-moves";
import { useTransferContext, useUploads } from "../transfer-context";
import { useCoarsePointer } from "../use-coarse-pointer";
import { LockButton, LockedTabs } from "../locked/locked-header";
import { useKeepLockedOpenWhileUploading } from "../locked/locked-client";
import { moveToLocked } from "../locked/move-to-locked";
import type { ShareLinkSummary as ServerShareLinkSummary } from "@/server/sharing";
import type { Plain } from "@/lib/plain";

type FileSummary = Plain<ServerFileSummary>;
type FilesListing = Plain<ServerFilesListing> & {
  childFolders: Array<
    Plain<ServerFolderSummary> & { sizeBytes: number | null }
  >;
};
type FolderSummary = Plain<ServerFolderSummary>;
type ShareFilesLookup = Plain<ServerShareFilesLookup>;
type ShareLinkSummary = Plain<ServerShareLinkSummary>;

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

const CUT_STATE_KEY = "staaash:cut-items";
const COPY_MODE_KEY = "staaash:copy-mode";
// Longer than the mouse spends on a folder it only passes over.
const FOLDER_PRELOAD_DELAY_MS = 200;

type CutItem = { id: string; kind: "folder" | "file"; name: string };
type MoveRequestSource = "direct" | "paste";
type MoveOperation = {
  clientId: string;
  operationId: string | null;
  items: BatchMoveItem[];
  destinationFolderId: string;
  source: MoveRequestSource;
  initiallyListedIds: Set<string>;
  status: BatchMoveOperationResponse["status"] | "failed";
  response: BatchMoveResponse | null;
  preservedFailures: Extract<BatchMoveResult, { status: "failed" }>[];
  error: string | null;
  retrying: boolean;
};

const moveFailureKey = (operation: MoveOperation) =>
  `${operation.operationId ?? operation.clientId}:${operation.status}`;

const isFailedMove = (operation: MoveOperation) =>
  operation.status === "failed" ||
  operation.status === "recovery_required" ||
  (operation.status === "succeeded" &&
    (operation.response?.failedCount ?? 0) > 0);

const retryableMoveItems = (operation: MoveOperation) => {
  if (operation.response) return getRetryableMoveItems(operation.response);
  return operation.status === "failed" ? operation.items : [];
};

const loadCutItems = (): CutItem[] => {
  try {
    if (typeof window === "undefined") return [];
    return JSON.parse(sessionStorage.getItem(CUT_STATE_KEY) ?? "[]");
  } catch {
    return [];
  }
};

const persistCutItems = (items: CutItem[]) => {
  sessionStorage.setItem(CUT_STATE_KEY, JSON.stringify(items));
};

const clearCutItems = () => {
  sessionStorage.removeItem(CUT_STATE_KEY);
  sessionStorage.removeItem(COPY_MODE_KEY);
};

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

type FilesListItem = FileListItem & {
  data: FolderSummary | FileSummary;
  sizeBytes: number | null;
};

type FilesViewProps = {
  listing: FilesListing;
  currentPath: string;
  shareLookup: ShareFilesLookup;
  /** Photos peek out of folder cards in grid view (Settings → Appearance). */
  showFolderPreviews: boolean;
  favoriteFileIds: string[];
  favoriteFolderIds: string[];
  /** Everything inside the open folder, for Details with nothing selected. */
  folderSizeBytes: number;
};

const getListedItemIds = (listing: FilesListing) =>
  new Set([
    ...listing.childFolders.map((folder) => folder.id),
    ...listing.files.map((file) => file.id),
  ]);

/**
 * Many items or a folder go as a zip. A file the browser can't show isn't
 * offered alone, since Open already downloads it.
 */
const pickDownload = (choice: {
  many: boolean;
  viewable: boolean;
  all: () => void;
  one: () => void;
}) => (choice.many ? choice.all : choice.viewable ? choice.one : undefined);

/** A file or folder's name from what this page already loaded. */
const nameInListing = (
  listing: FilesListing,
  kind: "file" | "folder",
  id: string,
) =>
  kind === "file"
    ? listing.files.find((file) => file.id === id)?.name
    : [listing.currentFolder, ...listing.childFolders].find(
        (folder) => folder.id === id,
      )?.name;

const sameKeys = (a: string[], b: string[]) =>
  a.length === b.length && a.every((key, index) => key === b[index]);

// The Files page wires list, selection, moves, uploads, and the viewer; the logic lives in hooks and helpers.
// fallow-ignore-next-line complexity
export function FilesView({
  listing: initialListing,
  currentPath,
  shareLookup: initialShares,
  showFolderPreviews,
  favoriteFileIds: initialFavoriteFiles,
  favoriteFolderIds: initialFavoriteFolders,
  folderSizeBytes,
}: FilesViewProps) {
  const navigate = useNavigate();
  const router = useRouter();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  // Locked uses this page too, without sharing or favorites.
  const locked = initialListing.currentFolder.locked;
  const base = locked ? "/locked" : "/files";
  const pathname = useLocation({ select: (location) => location.pathname });
  const rawSearchParamsStr = useLocation({
    select: (location) => location.searchStr,
  });
  const rawSearchParams = useMemo(
    () => new URLSearchParams(rawSearchParamsStr),
    [rawSearchParamsStr],
  );
  const isCoarsePointer = useCoarsePointer();

  // ---- Transfer context (upload + download state lives in WorkspaceProvider) ----
  const { beginUpload, handleDownload, registerFileInput } =
    useTransferContext();
  const uploading = useUploads((uploads) =>
    uploads.some((upload) => upload.status === "uploading"),
  );
  useKeepLockedOpenWhileUploading(locked && uploading);
  const { now, timeZone } = useTime();
  const [view, setView] = useViewMode("files");
  const details = useDetailsPanel();
  const {
    continuous,
    listing,
    sort,
    filterType,
    setFilterType,
    finder,
    shareLookup,
    favoriteFileIds,
    favoriteFolderIds,
  } = useFolderList({
    listing: initialListing,
    shareLookup: initialShares,
    showFolderPreviews,
    favoriteFileIds: initialFavoriteFiles,
    favoriteFolderIds: initialFavoriteFolders,
    folderSizeBytes,
  });

  // ---- Optimistic trash ----
  // Items moved to trash leave the list before the server answers, and stay
  // out while the server finishes moving them.
  const trashMoves = useMoveToTrash(() =>
    startTransition(() => void refresh()),
  );
  const trashedIds = trashMoves.hiddenIds;
  const { reconcile: reconcileTrash } = trashMoves;
  const [moveOperations, setMoveOperations] = useState<
    Map<string, MoveOperation>
  >(new Map());
  const moveOperationsRef = useRef(moveOperations);
  moveOperationsRef.current = moveOperations;

  useEffect(() => {
    let cancelled = false;
    const hydrateMoveOperations = async () => {
      try {
        const response = await fetch("/api/files/move", {
          headers: { Accept: "application/json" },
        });
        if (!response.ok) return;
        const value = await response.json().catch(() => null);
        if (
          cancelled ||
          !Array.isArray(value) ||
          !value.every(isBatchMoveOperationResponse)
        ) {
          return;
        }
        // Persisted move state needs to reconcile every optional recovery field.
        // fallow-ignore-next-line complexity
        setMoveOperations((current) => {
          const next = new Map(current);
          for (const durable of value) {
            if (
              durable.status === "succeeded" &&
              (durable.response?.failedCount ?? 0) === 0
            ) {
              continue;
            }
            const existing = Array.from(next.values()).find(
              (operation) => operation.operationId === durable.operationId,
            );
            const clientId =
              existing?.clientId ?? `durable:${durable.operationId}`;
            next.set(clientId, {
              clientId,
              operationId: durable.operationId,
              items: durable.items ?? existing?.items ?? [],
              destinationFolderId:
                durable.destinationFolderId ??
                existing?.destinationFolderId ??
                "",
              source: durable.source ?? existing?.source ?? "direct",
              initiallyListedIds:
                existing?.initiallyListedIds ?? getListedItemIds(listing),
              status: durable.status,
              response: durable.response ?? existing?.response ?? null,
              preservedFailures: existing?.preservedFailures ?? [],
              error: durable.error ?? existing?.error ?? null,
              retrying: existing?.retrying ?? false,
            });
          }
          return next;
        });
      } catch {
        // The normal move request and manual refresh remain available.
      }
    };
    void hydrateMoveOperations();
    return () => {
      cancelled = true;
    };
    // Hydration only needs to run when this view mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [optimisticallyMovedIds, setOptimisticallyMovedIds] = useState<
    Set<string>
  >(new Set());
  useEffect(() => {
    reconcileTrash(getListedItemIds(listing));
  }, [listing, reconcileTrash]);
  useEffect(() => {
    const listedIds = getListedItemIds(listing);
    setOptimisticallyMovedIds((current) => {
      const next = new Set(
        Array.from(current).filter((id) => listedIds.has(id)),
      );
      return next.size === current.size ? current : next;
    });
  }, [listing]);

  // Retry creates a new durable move; request failures reuse the client ID.
  const toastedMoves = useRef(new Set<string>());
  useEffect(() => {
    for (const operation of moveOperations.values()) {
      if (operation.retrying) {
        toastedMoves.current.delete(`${operation.clientId}:failed`);
        continue;
      }
      if (!isFailedMove(operation)) continue;
      const failureKey = moveFailureKey(operation);
      if (toastedMoves.current.has(failureKey)) continue;
      toastedMoves.current.add(failureKey);
      const retryItems = retryableMoveItems(operation);
      showMoveFailure(operation.error ?? "Some items could not be moved.", {
        operationId: operation.operationId,
        status: operation.status,
        retry:
          retryItems.length > 0
            ? () => void retryFailedMove(operation.clientId)
            : undefined,
      });
    }
  }, [moveOperations]);

  // ---- Rename ----
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  // ---- Cut / paste ----
  const [cutItems, setCutItems] = useState<CutItem[]>([]);
  const cutItemsRef = useRef<CutItem[]>([]);
  cutItemsRef.current = cutItems;
  const updateCutItems = (items: CutItem[]) => {
    cutItemsRef.current = items;
    setCutItems(items);
  };
  // The held items are copies to make, not items to move.
  const [copyMode, setCopyMode] = useState(false);

  // ---- Folder icons ----
  // Color and icon changes show at once; the refreshed listing confirms them.
  const [appearance, setAppearance] = useState<
    Record<string, { color?: string | null; icon?: string | null }>
  >({});
  const colorOf = (folder: { id: string; color?: string | null }) =>
    appearance[folder.id]?.color !== undefined
      ? (appearance[folder.id]!.color ?? null)
      : (folder.color ?? null);
  const iconOf = (folder: { id: string; icon?: string | null }) =>
    appearance[folder.id]?.icon !== undefined
      ? (appearance[folder.id]!.icon ?? null)
      : (folder.icon ?? null);

  // ---- Upload drag state ----
  const [isDragOver, setIsDragOver] = useState(false);
  const dragCounterRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const storageMutationKeysRef = useRef(new Map<string, string>());
  const dragPreviewRef = useRef<ReturnType<typeof createDragPreview> | null>(
    null,
  );
  const getStorageMutationKey = (logicalAction: string) => {
    const existing = storageMutationKeysRef.current.get(logicalAction);
    if (existing) return existing;
    const created = randomClientId();
    storageMutationKeysRef.current.set(logicalAction, created);
    return created;
  };
  const finishStorageMutationKey = (
    logicalAction: string,
    response: Response,
  ) => {
    if (response.ok || response.status < 500) {
      storageMutationKeysRef.current.delete(logicalAction);
    }
  };
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  // Register fileInputRef + current folder ID with TransferProvider so the
  // topbar Upload button can trigger it and the panel can scope uploads by folder.
  useEffect(() => {
    registerFileInput(fileInputRef.current, listing.currentFolder.id);
    return () => registerFileInput(null);
  }, [listing.currentFolder.id, registerFileInput]);

  useEffect(() => {
    folderInputRef.current?.setAttribute("webkitdirectory", "");
    // The New menu's Upload folder targets the open folder.
    const pickFolder = () => folderInputRef.current?.click();
    window.addEventListener("staaash:upload-folder-click", pickFolder);
    return () =>
      window.removeEventListener("staaash:upload-folder-click", pickFolder);
  }, []);

  useEffect(() => {
    return () => {
      setDraggedItems(null);
      dragPreviewRef.current?.remove();
    };
  }, []);

  // Auto-open file picker when navigated here via Upload button from another route.
  useEffect(() => {
    const upload = rawSearchParams.get("upload");
    const wantsNew = asNewItemKind(rawSearchParams.get("new"));
    if (upload === "1" || upload === "folder" || wantsNew) {
      if (wantsNew) setNewItem(wantsNew);
      else
        (upload === "folder" ? folderInputRef : fileInputRef).current?.click();
      const next = new URLSearchParams(rawSearchParams.toString());
      next.delete("upload");
      next.delete("new");
      const qs = next.toString();
      void navigate({
        replace: true,
        href: `${pathname}${qs ? `?${qs}` : ""}`,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Paste animation ----
  const [justMovedIds, setJustMovedIds] = useState<Set<string>>(new Set());
  const [shownId, setShownId] = useState<string>();

  // ---- Share dialog ----
  const [shareDialogTarget, setShareDialogTarget] = useState<{
    targetType: "file" | "folder";
    targetId: string;
    shares: ShareLinkSummary[];
    name?: string;
  } | null>(null);

  // ---- New folder or file ----
  const [newItem, setNewItem] = useState<NewItemKind | null>(null);
  // The New menu, Home and ⌘⇧N all ask the open folder for a new item.
  useEffect(() => {
    const folder = () => setNewItem("folder");
    const file = (event: Event) => {
      const kind = asNewItemKind((event as CustomEvent<unknown>).detail);
      if (kind) setNewItem(kind);
    };
    window.addEventListener("staaash:new-folder", folder);
    window.addEventListener("staaash:new-file", file);
    return () => {
      window.removeEventListener("staaash:new-folder", folder);
      window.removeEventListener("staaash:new-file", file);
    };
  }, []);
  const finishNewItem = (made: NewItemResult | null) => {
    setNewItem(null);
    if (!made) return;
    startTransition(() => void refresh());
    // Its own page finds it wherever the list's sort puts it.
    if (made.kind === "file")
      void navigate({
        href: `${base}/view/${made.id}`,
        state: { editFileId: made.id },
      });
  };

  // ---- Sets ----
  const favoriteFileSet = new Set(favoriteFileIds);
  const favoriteFolderSet = new Set(favoriteFolderIds);
  const storageMutationItemIds = getStorageMutationItemIds(listing);
  // Rows stay disabled while a storage change finishes, such as the worker
  // saving a new thumbnail after a replace, so look again until they clear.
  const finishing = [...listing.childFolders, ...listing.files].some(
    (item) =>
      item.storageMutation &&
      item.storageMutation.status !== "recovery_required",
  );
  useEffect(() => {
    if (!finishing) return;
    const timer = setInterval(() => void refresh(), 2_000);
    return () => clearInterval(timer);
  }, [finishing, refresh]);
  const movingIds = new Set(
    Array.from(moveOperations.values())
      .filter(
        (operation) =>
          operation.status === "queued" || operation.status === "running",
      )
      .flatMap((operation) => operation.items.map((item) => item.id)),
  );
  // Moving items stay in place, faded, until the move is done.
  const hidden = (item: FolderSummary | FileSummary) =>
    trashedIds.has(item.id) ||
    optimisticallyMovedIds.has(item.id) ||
    isLeavingForTrash(item.storageMutation);
  const visibleFolders = listing.childFolders.filter((f) => !hidden(f));
  const visibleFiles = listing.files.filter((f) => !hidden(f));

  // Flat ordered list of all items (folders first, then files)
  const allItems: BatchMoveItem[] = [
    ...visibleFolders.map((f) => ({ kind: "folder" as const, id: f.id })),
    ...visibleFiles.map((f) => ({ kind: "file" as const, id: f.id })),
  ].filter(
    (item) => !storageMutationItemIds.has(item.id) && !movingIds.has(item.id),
  );

  // `?show=<id>` (from a link such as the recovered-copy toast) loads pages
  // until the item is listed, scrolls to it and flashes it, then leaves the
  // address.
  const show = rawSearchParams.get("show");
  const showLoaded = allItems.some((item) => item.id === show);
  const revealShown = useEffectEvent((id: string) => {
    selection.revealItem(id);
    setShownId(id);
    setTimeout(() => setShownId(undefined), 2000);
    const next = new URLSearchParams(rawSearchParams.toString());
    next.delete("show");
    const qs = next.toString();
    void navigate({ replace: true, href: `${pathname}${qs ? `?${qs}` : ""}` });
  });
  const loadTowardShown = useEffectEvent(() => void continuous.loadMore());
  const showEverything = useEffectEvent(() => {
    setFilterType("all");
    finder.clear();
  });
  useEffect(() => {
    if (!show) return;
    if (showLoaded) revealShown(show);
    // A type filter or a search could hide the item for good.
    else if (continuous.filtered) showEverything();
    // A failed page stops here; the list shows its own retry.
    else if (continuous.hasMore && !continuous.loading && !continuous.error) {
      loadTowardShown();
    }
  }, [
    show,
    showLoaded,
    continuous.filtered,
    continuous.hasMore,
    continuous.loading,
    continuous.error,
  ]);

  const itemData = new Map<string, FolderSummary | FileSummary>(
    [...visibleFolders, ...visibleFiles].map((item) => [item.id, item]),
  );
  const dataOf = (item: BatchMoveItem) => itemData.get(item.id);
  // Items mid-change can't be selected.
  const selectableIds = (
    items: Array<{ id: string; data: { storageMutation?: unknown } }>,
  ) =>
    items
      .filter(
        (item) =>
          !item.data.storageMutation &&
          !trashedIds.has(item.id) &&
          !optimisticallyMovedIds.has(item.id) &&
          !movingIds.has(item.id),
      )
      .map((item) => item.id);
  const selection = useListSelection({
    ids: allItems.map((item) => item.id),
    coarse: isCoarsePointer,
    loadAllIds: async () => selectableIds(await continuous.loadAll()),
    loadNextIds: async () => selectableIds(await continuous.loadMore()),
    onFind: finder.show,
    onOpen: (id) => openItem(id),
    onKey: (event, selected) => handleListKey(event, selected),
  });
  const selectedIds = selection.selected;

  const getSelectedItemIds = () =>
    allItems
      .filter((item) => selection.getSelected().has(item.id))
      .map((item) => item.id);

  const getItemName = (item: BatchMoveItem) => dataOf(item)?.name ?? item.id;

  const getInteractionItems = (
    id: string,
    kind: BatchMoveItem["kind"],
  ): BatchMoveItem[] =>
    getMoveItemsForInteraction({
      allItems,
      selectedIds: selection.getSelected(),
      target: { id, kind },
    });

  // ---- Load persisted state ----
  useEffect(() => {
    const saved = loadCutItems();
    if (saved.length > 0) updateCutItems(saved);
    setCopyMode(sessionStorage.getItem(COPY_MODE_KEY) === "1");
  }, []);

  // ---------------------------------------------------------------------------
  // Keyboard: the shared list handles moving and selecting; these are Files'
  // own keys.
  // ---------------------------------------------------------------------------

  // The Files keyboard map: one branch per shortcut.
  // fallow-ignore-next-line complexity
  const handleListKey = (
    event: KeyboardEvent<HTMLElement>,
    selected: string[],
  ) => {
    const ctrl = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (ctrl && key === "x" && selected.length > 0) {
      event.preventDefault();
      cutSelectedItems();
      return true;
    }
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      selected.length > 0
    ) {
      event.preventDefault();
      void handleTrashSelected();
      return true;
    }
    if (event.key === "Escape" && (cutItems.length > 0 || renamingId)) {
      setRenamingId(null);
      updateCutItems([]);
      clearCutItems();
      return false;
    }
    if (event.key === "F2" && selected.length === 1) {
      const id = selected[0]!;
      const file = listing.files.find((f) => f.id === id);
      const name =
        listing.childFolders.find((f) => f.id === id)?.name ?? file?.name;
      if (name) {
        event.preventDefault();
        if (file?.contentMissing) showContentMissing();
        else beginRename(id, name);
        return true;
      }
    }
    return false;
  };

  // ---------------------------------------------------------------------------
  // Item actions
  // ---------------------------------------------------------------------------

  const downloadFile = async (id: string) => {
    try {
      await startValidatedDownload(
        `/api/files/files/${id}/download`,
        "File download failed",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "File download failed", {
        retry: () => void downloadFile(id),
      });
      // The server may have just found out the content is missing.
      startTransition(() => void refresh());
    }
  };

  // Resting on a folder or the first click of a double click starts loading
  // it, so it opens sooner. A quick sweep across the grid loads nothing, and a
  // loaded folder stays cached, so repeat clicks ask the server once.
  const preloadTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const preloadFolder = (folderId: string) => {
    clearTimeout(preloadTimer.current);
    // Locked folders load only on their own pages, so Lock can forget them.
    if (locked || listing.childFolders.find((f) => f.id === folderId)?.locked)
      return;
    void router
      .preloadRoute({ to: "/files/f/$folderId", params: { folderId } })
      .catch(() => {});
  };
  const folderPreloadProps = (folderId: string) => ({
    onMouseEnter: () => {
      clearTimeout(preloadTimer.current);
      preloadTimer.current = setTimeout(
        () => preloadFolder(folderId),
        FOLDER_PRELOAD_DELAY_MS,
      );
    },
    onMouseLeave: () => clearTimeout(preloadTimer.current),
    onMouseDown: () => preloadFolder(folderId),
  });

  const openItem = (id: string) => {
    const folder = listing.childFolders.find((f) => f.id === id);
    if (folder) {
      if (folder.storageMutation) return;
      void navigate({
        href: folder.isFilesRoot ? "/files" : `${base}/f/${folder.id}`,
      });
      return;
    }
    const file = listing.files.find((f) => f.id === id);
    if (file && !file.storageMutation) openFile(file);
  };

  const openFile = (file: FileSummary) => {
    if (file.contentMissing) showContentMissing();
    else if (file.viewerKind) openViewer(file.id);
    else void downloadFile(file.id);
  };

  // ---------------------------------------------------------------------------
  // Viewer: opens over the list. The URL shows /files/view/<id> (a masked
  // route, the list stays mounted), so links, Back and refresh work; refresh
  // loads the standalone viewer page.
  // ---------------------------------------------------------------------------

  const viewerOrigin = useRef<DOMRect | null>(null);
  const pushedViewer = useRef(false);
  const maskedPath = useLocation({
    select: (location) => location.maskedLocation?.pathname ?? "",
  });
  const viewerId = maskedPath.startsWith(`${base}/view/`)
    ? decodeURIComponent(maskedPath.slice(`${base}/view/`.length))
    : null;
  // The real location stays this folder; the state makes it a new entry.
  const showViewer = (fileId: string, replace: boolean) => {
    const options = {
      to: ".",
      search: true,
      replace,
      state: { viewerFileId: fileId },
    } as const;
    void (locked
      ? navigate({
          ...options,
          mask: { to: "/locked/view/$fileId", params: { fileId } },
        })
      : navigate({
          ...options,
          mask: { to: "/files/view/$fileId", params: { fileId } },
        }));
  };
  const viewerFiles = privateViewerFiles(visibleFiles);
  const viewerIndex = viewerId
    ? viewerFiles.findIndex((file) => file.id === viewerId)
    : -1;

  // A save in the viewer refreshes the list once it closes: a refresh while
  // it is open could drop the edited file from the loaded rows, and the
  // editor with it.
  const savedInViewer = useRef(false);
  const viewerOpen = useRef(false);
  viewerOpen.current = viewerId !== null;
  const refreshAfterViewer = useEffectEvent(() => {
    if (!savedInViewer.current) return;
    savedInViewer.current = false;
    startTransition(() => void refresh());
  });
  useEffect(() => {
    if (viewerId) return;
    pushedViewer.current = false;
    refreshAfterViewer();
  }, [viewerId]);

  const reportOpened = (id: string) =>
    void fetch(`/api/files/files/${id}/opened`, { method: "POST" }).catch(
      () => {},
    );

  // Edit in a menu, or a new text file: the viewer opens in the editor.
  const [editFileId, setEditFileId] = useState<string | null>(null);
  const openToEdit = (id: string) => {
    openViewer(id);
    setEditFileId(id);
  };

  function openViewer(id: string) {
    // Open is not Edit, also after Back left an Edit behind.
    setEditFileId(null);
    const thumb = document.querySelector(
      `[data-list-item="${CSS.escape(id)}"] img`,
    );
    viewerOrigin.current = thumb?.getBoundingClientRect() ?? null;
    pushedViewer.current = true;
    showViewer(id, false);
    reportOpened(id);
  }

  const closeViewer = () => {
    const id = viewerId;
    setEditFileId(null);
    if (pushedViewer.current) {
      pushedViewer.current = false;
      window.history.back();
    } else {
      void navigate({ to: ".", search: true, replace: true });
    }
    // Back in the list with the item outlined.
    if (id) {
      selection.selectOnly(id);
      requestAnimationFrame(() => selection.focusItem(id));
    }
  };

  const viewerMoving = useRef(false);
  const moveViewer = async (index: number) => {
    if (viewerMoving.current) return;
    viewerMoving.current = true;
    try {
      const next = await nextLoadedViewer(
        index,
        continuous.items,
        continuous.total,
        new Set([...trashedIds, ...optimisticallyMovedIds]),
        continuous.loadMore,
      );
      if (!next) return;
      viewerOrigin.current = null;
      showViewer(next.id, true);
      reportOpened(next.id);
    } catch {
      toast.error("The next file could not load. Try again.");
    } finally {
      viewerMoving.current = false;
    }
  };

  const beginRename = (id: string, currentName: string) => {
    setRenamingId(id);
    setRenameValue(currentName);
  };

  const submitRename = async (id: string, kind: "folder" | "file") => {
    const name = renameValue.trim();
    setRenamingId(null);
    if (!name) return;

    const endpoint =
      kind === "folder"
        ? `/api/files/folders/${id}/rename`
        : `/api/files/files/${id}/rename`;

    const logicalAction = `rename:${kind}:${id}:${name}`;
    if (kind === "folder") {
      await followFolderOperation(
        () =>
          submitStorageMutationPost({
            action: endpoint,
            logicalAction,
            json: { name },
            headers: { Prefer: "respond-async" },
          }),
        `Renaming to ${name}`,
      ).catch((error: unknown) =>
        toast.error(`Couldn't rename to ${name}`, {
          description: error instanceof Error ? error.message : undefined,
        }),
      );
    } else {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": getStorageMutationKey(logicalAction),
        },
        body: JSON.stringify({ name }),
      });
      finishStorageMutationKey(logicalAction, response);
      if (!response.ok) {
        const { error } = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        toast.error(`Couldn't rename to ${name}`, { description: error });
      }
    }
    startTransition(() => void refresh());
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameValue("");
  };

  const toggleFavorite = async (
    id: string,
    kind: "folder" | "file",
    isFavorite: boolean,
  ) => {
    const endpoint =
      kind === "folder"
        ? `/api/files/folders/${id}/favorite`
        : `/api/files/files/${id}/favorite`;
    await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isFavorite: !isFavorite }),
    });
    startTransition(() => void refresh());
  };

  const trashItems = (items: BatchMoveItem[]) =>
    trashMoves.trash(
      items.map((item) => ({ ...item, name: dataOf(item)?.name })),
    );

  const trashItem = (id: string, kind: "folder" | "file") =>
    trashItems([{ id, kind }]);

  const handleTrashSelected = async () => {
    const items = allItems.filter((i) => selectedIds.has(i.id));
    selection.update(new Set());
    if (items.length > 0) await trashItems(items);
  };

  const finishPasteMove = (
    result: BatchMoveResponse,
    attemptedItems: BatchMoveItem[],
  ) => {
    const failedIds = new Set(
      result.results
        .filter((item) => item.status === "failed")
        .map((item) => item.id),
    );
    const remainingCutItems = reconcileCutItems({
      currentItems: cutItemsRef.current,
      attemptedItems,
      failedIds,
    });
    updateCutItems(remainingCutItems);
    if (remainingCutItems.length > 0) persistCutItems(remainingCutItems);
    else clearCutItems();

    const moved = new Set(
      result.results
        .filter((item) => item.status === "moved")
        .map((item) => item.id),
    );
    setJustMovedIds(moved);
    setTimeout(() => setJustMovedIds(new Set()), 800);
  };

  const updateMoveOperation = (
    clientId: string,
    update: (operation: MoveOperation) => MoveOperation,
    fallback?: MoveOperation,
  ) => {
    setMoveOperations((current) => {
      const stored = current.get(clientId);
      const operation =
        fallback && stored && stored.operationId !== fallback.operationId
          ? fallback
          : (stored ?? fallback);
      if (!operation) return current;
      const updated = update(operation);
      if (updated === operation) return current;
      const next = new Map(current);
      next.set(clientId, updated);
      return next;
    });
  };

  // This keeps terminal-result reconciliation in one place for queued moves.
  // fallow-ignore-next-line complexity
  const completeMoveOperation = (
    clientId: string,
    operationId: string,
    operationResponse: BatchMoveOperationResponse,
    operationOverride?: MoveOperation,
  ) => {
    const operation =
      operationOverride ?? moveOperationsRef.current.get(clientId);
    if (
      !operation ||
      (operation.operationId !== null && operation.operationId !== operationId)
    ) {
      return;
    }
    const updateOperation = (
      update: (current: MoveOperation) => MoveOperation,
    ) => updateMoveOperation(clientId, update, operation);

    if (
      operationResponse.status === "queued" ||
      operationResponse.status === "running"
    ) {
      if (operation.status === operationResponse.status) return;
      updateOperation((current) => ({
        ...current,
        status: operationResponse.status,
      }));
      return;
    }

    if (operationResponse.status === "recovery_required") {
      updateOperation((current) => ({
        ...current,
        status: "recovery_required",
        response: null,
        error:
          operationResponse.error ??
          "This move could not finish. Please check the file state.",
        retrying: false,
      }));
      startTransition(() => void refresh());
      return;
    }

    const result = operationResponse.response;
    if (!result) {
      updateOperation((current) => ({
        ...current,
        status: "recovery_required",
        response: null,
        error: "The move result is unavailable.",
        retrying: false,
      }));
      startTransition(() => void refresh());
      return;
    }

    const combinedResponse: BatchMoveResponse =
      operation.preservedFailures.length === 0
        ? result
        : {
            movedCount: result.movedCount,
            failedCount:
              operation.preservedFailures.length + result.failedCount,
            results: [...operation.preservedFailures, ...result.results],
          };
    const failures = combinedResponse.results.filter(
      (item) => item.status === "failed",
    );
    const failedIds = new Set(failures.map((item) => item.id));
    const movedFromCurrentFolderIds = getOptimisticSourceMoveIds({
      results: result.results,
      initiallyListedIds: operation.initiallyListedIds,
    });

    setOptimisticallyMovedIds((current) => {
      const next = new Set(current);
      for (const id of movedFromCurrentFolderIds) next.add(id);
      return next;
    });
    selection.update((current) => {
      const next = new Set(current);
      for (const item of operation.items) next.delete(item.id);
      for (const id of failedIds) next.add(id);
      return next;
    });
    offerMoveUndo(
      clientId,
      operation.destinationFolderId,
      result.results.flatMap((item) =>
        item.status === "moved" ? [{ id: item.id, kind: item.kind }] : [],
      ),
    );

    if (operation.source === "paste") {
      finishPasteMove(result, operation.items);
    }
    startTransition(() => void refresh());

    if (failures.length === 0) {
      setMoveOperations((current) => {
        if (!current.has(clientId)) return current;
        const next = new Map(current);
        next.delete(clientId);
        return next;
      });
      return;
    }

    updateOperation((current) => ({
      ...current,
      status: "succeeded",
      response: combinedResponse,
      preservedFailures: [],
      error: buildBatchMoveFailureMessage({
        response: combinedResponse,
        getItemName,
      }),
      retrying: false,
    }));
  };

  useEffect(() => {
    const activeOperations = Array.from(moveOperations.values()).filter(
      (operation) =>
        operation.operationId &&
        (operation.status === "queued" || operation.status === "running"),
    );
    if (activeOperations.length === 0) return;

    let cancelled = false;
    let timeoutId: number | undefined;
    // Most moves finish well under a second, so look early before slowing down.
    let waitMs = 250;
    const poll = async () => {
      await Promise.all(
        activeOperations.map(async (operation) => {
          try {
            const response = await fetch(
              `/api/files/move/${encodeURIComponent(operation.operationId!)}`,
              { headers: { Accept: "application/json" } },
            );
            if (response.status === 404) {
              if (!cancelled) {
                completeMoveOperation(
                  operation.clientId,
                  operation.operationId!,
                  {
                    operationId: operation.operationId!,
                    status: "recovery_required",
                    error:
                      "This move could not be tracked. Please check the file state.",
                  },
                );
              }
              return;
            }
            if (!response.ok) return;
            const value = await response.json().catch(() => null);
            if (!cancelled && isBatchMoveOperationResponse(value)) {
              completeMoveOperation(
                operation.clientId,
                operation.operationId!,
                value,
              );
            }
          } catch {
            // Keep polling. Refresh remains available as the manual fallback.
          }
        }),
      );
      if (cancelled) return;
      timeoutId = window.setTimeout(poll, waitMs);
      waitMs = Math.min(waitMs * 2, 2_000);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
    // The operation map is the polling trigger; the callback reads current refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moveOperations]);

  // Optimistic move with rollback; each branch is one outcome.
  // fallow-ignore-next-line complexity
  const moveItems = async (
    items: BatchMoveItem[],
    destinationFolderId: string,
    source: MoveRequestSource = "direct",
    clientId = randomClientId(),
    initiallyListedIds = getListedItemIds(listing),
    preservedFailures: Extract<BatchMoveResult, { status: "failed" }>[] = [],
  ): Promise<void> => {
    if (items.length === 0) return;
    const itemIds = new Set(items.map((item) => item.id));
    const previous = moveOperationsRef.current.get(clientId);
    const nextOperation: MoveOperation = {
      clientId,
      operationId: null,
      items,
      destinationFolderId,
      source,
      initiallyListedIds,
      status: "queued",
      response: null,
      preservedFailures,
      error: null,
      retrying: previous?.retrying ?? false,
    };
    setMoveOperations((current) => {
      const next = new Map(current);
      next.set(clientId, nextOperation);
      return next;
    });
    selection.update((current) => {
      const next = new Set(current);
      for (const id of itemIds) next.delete(id);
      return next;
    });

    const logicalAction = `move:${destinationFolderId}:${items
      .map((item) => `${item.kind}:${item.id}`)
      .join(",")}`;
    try {
      const response = await fetch("/api/files/move", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Idempotency-Key": getStorageMutationKey(logicalAction),
        },
        body: JSON.stringify({ items, destinationFolderId, source }),
      });
      finishStorageMutationKey(logicalAction, response);
      const value = await response.json().catch(() => null);
      const mutationId = response.headers.get("X-Storage-Mutation-Id");
      const errorMessage =
        value && typeof value === "object" && "error" in value
          ? typeof value.error === "string"
            ? value.error
            : null
          : null;

      if (isBatchMoveOperationResponse(value)) {
        updateMoveOperation(clientId, (operation) => ({
          ...operation,
          operationId: value.operationId,
          status: value.status,
          response: value.response ?? null,
          error: value.error ?? null,
          retrying: false,
        }));
        if (
          value.status === "succeeded" ||
          value.status === "recovery_required"
        ) {
          completeMoveOperation(clientId, value.operationId, value, {
            ...nextOperation,
            operationId: value.operationId,
            status: value.status,
            response: value.response ?? null,
            error: value.error ?? null,
            retrying: false,
          });
        }
        return;
      }

      if (mutationId) {
        updateMoveOperation(clientId, (operation) => ({
          ...operation,
          operationId: mutationId,
          status: "queued",
          error: null,
          retrying: false,
        }));
        return;
      }

      throw new Error(errorMessage ?? `Move failed (${response.status})`);
    } catch (error) {
      updateMoveOperation(clientId, (operation) => ({
        ...operation,
        operationId: null,
        status: "failed",
        response: previous?.response ?? null,
        error:
          error instanceof Error ? error.message : "Items could not be moved.",
        retrying: false,
      }));
      selection.update((current) => {
        const next = new Set(current);
        for (const id of itemIds) next.add(id);
        return next;
      });
    }
  };

  // Where user-started moves came from, for Undo, and destination names.
  const moveOrigins = useRef(new Map<string, { id: string; name: string }>());
  const folderNames = useRef(new Map<string, string>());

  const startMove = (
    items: BatchMoveItem[],
    destination: { id: string; name: string },
    source: MoveRequestSource = "direct",
  ) => {
    const clientId = randomClientId();
    folderNames.current.set(destination.id, destination.name);
    moveOrigins.current.set(clientId, {
      id: listing.currentFolder.id,
      name: listing.currentFolder.name,
    });
    return moveItems(items, destination.id, source, clientId);
  };

  const offerMoveUndo = (
    clientId: string,
    destinationId: string,
    moved: BatchMoveItem[],
  ) => {
    const origin = moveOrigins.current.get(clientId);
    moveOrigins.current.delete(clientId);
    if (!origin || moved.length === 0) return;
    const what = moved.length === 1 ? "1 item" : `${moved.length} items`;
    toastManager.add({
      title: `Moved ${what} to ${folderNames.current.get(destinationId) ?? "the folder"}`,
      actionProps: {
        children: "Undo",
        // The toast outlives this render's listing: what comes back must not
        // count as listed here, nor stay hidden as moved away.
        onClick: () => {
          const back = new Set(moved.map((item) => item.id));
          setOptimisticallyMovedIds(
            (current) => new Set([...current].filter((id) => !back.has(id))),
          );
          void moveItems(
            moved,
            origin.id,
            "direct",
            randomClientId(),
            new Set(),
          );
        },
      },
    });
  };

  const pickAndMove = async (
    items: BatchMoveItem[],
    { out = false }: { out?: boolean } = {},
  ) => {
    const destination = await chooseMoveDestination(
      items.map((item) => ({
        ...item,
        name: getItemName(item),
        parentId: listing.currentFolder.id,
      })),
      { locked: locked && !out },
    );
    if (destination) void startMove(items, destination);
  };
  const lockItems = (items: BatchMoveItem[]) =>
    void moveToLocked(items, {
      queryClient,
      refresh: () => startTransition(() => void refresh()),
      setUp: () => void navigate({ href: "/locked" }),
    });

  const folderNameIn = (id: string) =>
    listing.childFolders.find((folder) => folder.id === id)?.name ??
    listing.breadcrumbs.find((crumb) => crumb.id === id)?.name ??
    "the folder";

  const copyItems = async (
    items: BatchMoveItem[],
    destination: { id: string; name: string },
  ) => {
    const count = items.length === 1 ? "1 item" : `${items.length} items`;
    const toastId = toastManager.add({
      title: `Copying ${count}`,
      type: "loading",
      timeout: 0,
    });
    try {
      const copies = await submitCopy(items, destination.id);
      if (destination.id !== listing.currentFolder.id) {
        selection.clear();
        toast.success(`Copied ${count} to ${destination.name}`);
      }
      await refresh();
      setJustMovedIds(new Set(copies.map((copy) => copy.id)));
      setTimeout(() => setJustMovedIds(new Set()), 800);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "The copy could not be made.",
      );
      // A folder copy that failed partway still saved what it made.
      void refresh();
    } finally {
      toastManager.close(toastId);
    }
  };

  const pickAndCopy = async (items: BatchMoveItem[]) => {
    const destination = await chooseMoveDestination(
      items.map((item) => ({
        ...item,
        name: getItemName(item),
        parentId: listing.currentFolder.id,
      })),
      { locked, copy: true },
    );
    if (destination) void copyItems(items, destination);
  };

  const handlePaste = async () => {
    if (cutItems.length === 0) return;
    const dest = listing.currentFolder.id;
    if (copyMode) {
      await copyItems(cutItems, {
        id: dest,
        name: listing.currentFolder.name,
      });
      return;
    }
    const attemptedItems = cutItems
      .filter((item) => !storageMutationItemIds.has(item.id))
      .map(({ id, kind }) => ({ id, kind }));
    if (attemptedItems.length === 0) return;
    await startMove(
      attemptedItems,
      { id: dest, name: listing.currentFolder.name },
      "paste",
    );
  };

  // Each branch is one outcome of the retry.
  // fallow-ignore-next-line complexity
  const retryFailedMove = async (clientId: string) => {
    const operation = moveOperationsRef.current.get(clientId);
    if (
      !operation ||
      operation.retrying ||
      (operation.status !== "failed" && operation.status !== "succeeded")
    ) {
      return;
    }
    const retryItems = operation.response
      ? getRetryableMoveItems(operation.response)
      : operation.items;
    if (retryItems.length === 0) return;
    const preservedFailures = operation.response
      ? operation.response.results.filter(
          (result): result is Extract<BatchMoveResult, { status: "failed" }> =>
            result.status === "failed" && result.retryable !== true,
        )
      : operation.preservedFailures;
    updateMoveOperation(clientId, (current) => ({
      ...current,
      retrying: true,
    }));
    await moveItems(
      retryItems,
      operation.destinationFolderId,
      operation.source,
      clientId,
      operation.initiallyListedIds,
      preservedFailures,
    );
  };

  // ---------------------------------------------------------------------------
  // Folder icons
  // ---------------------------------------------------------------------------

  const previewAppearance = (
    folderId: string,
    patch: { color?: string | null; icon?: string | null },
  ) =>
    setAppearance((prev) => ({
      ...prev,
      [folderId]: { ...prev[folderId], ...patch },
    }));

  const saveAppearance = async (
    folderId: string,
    patch: { color?: string | null; icon?: string | null },
  ) => {
    previewAppearance(folderId, patch);
    const response = await fetch(`/api/files/folders/${folderId}/appearance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => null);
    if (!response?.ok) {
      setAppearance((prev) => {
        const next = { ...prev };
        delete next[folderId];
        return next;
      });
      toast.error("The folder could not be changed.");
      return;
    }
    startTransition(() => void refresh());
  };

  const handleShare = (targetType: "file" | "folder", targetId: string) => {
    setShareDialogTarget({
      targetType,
      targetId,
      shares: sharesOf(targetType, targetId),
      name: nameInListing(listing, targetType, targetId),
    });
  };
  // ---------------------------------------------------------------------------
  // Upload
  // ---------------------------------------------------------------------------

  const handleClipboardPaste = useEffectEvent((event: ClipboardEvent) => {
    if (viewerId || shouldIgnoreClipboardPaste(event)) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.files);
    if (files.length > 0) {
      event.preventDefault();
      beginUpload(
        listing.currentFolder.id,
        currentPath,
        createFolderUploadSelection(nameClipboardFiles(files)),
        listing.currentFolder.name,
      );
    } else if (clipboard.types.includes("Files")) {
      event.preventDefault();
      toast.error(
        "The clipboard files could not be read. Use Upload or drag and drop.",
      );
    } else if (cutItems.length > 0) {
      event.preventDefault();
      void handlePaste();
    }
  });

  // Copying items fills the computer's clipboard too, as a desktop does, so
  // the next paste brings them and not a file copied earlier.
  const handleClipboardCopy = useEffectEvent((event: ClipboardEvent) => {
    if (
      viewerId ||
      selectedIds.size === 0 ||
      !document.getSelection()?.isCollapsed ||
      shouldIgnoreClipboardPaste(event)
    )
      return;
    event.preventDefault();
    const held = holdItems(
      allItems.filter((item) => selectedIds.has(item.id)),
      true,
    );
    event.clipboardData?.setData(
      "text/plain",
      held.map((item) => item.name).join("\n"),
    );
  });

  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => handleClipboardCopy(event);
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, []);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => handleClipboardPaste(event);
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  const isInternalItemDrag = (event: React.DragEvent) =>
    getDraggedItems() !== null ||
    event.dataTransfer.types.includes(INTERNAL_ITEM_DRAG_TYPE);

  // Files dragged in from the computer, not items moved within the drive.
  const isFileDrag = (event: React.DragEvent) =>
    !isInternalItemDrag(event) && event.dataTransfer.types.includes("Files");

  const positionDragPreview = (clientX: number, clientY: number) =>
    dragPreviewRef.current?.move(clientX, clientY);

  const clearDragPreview = () => {
    dragPreviewRef.current?.remove();
    dragPreviewRef.current = null;
  };

  const handleDragEnter = (e: React.DragEvent) => {
    if (isInternalItemDrag(e)) {
      e.preventDefault();
      positionDragPreview(e.clientX, e.clientY);
      return;
    }
    e.preventDefault();
    dragCounterRef.current++;
    if (e.dataTransfer.types.includes("Files")) setIsDragOver(true);
  };

  const handleDragLeave = (event: React.DragEvent) => {
    if (isInternalItemDrag(event)) return;
    dragCounterRef.current--;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragOver(false);
      setDropTargetId(null);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (isInternalItemDrag(e)) {
      e.preventDefault();
      positionDragPreview(e.clientX, e.clientY);
      setDragTip("");
      e.dataTransfer.dropEffect = "none";
      return;
    }
    e.preventDefault();
  };

  const uploadDropped = (
    dataTransfer: DataTransfer,
    folder: { id: string; name: string },
  ) => {
    dragCounterRef.current = 0;
    setIsDragOver(false);
    setDropTargetId(null);
    const upload = (selection: FolderUploadSelection) =>
      beginUpload(folder.id, currentPath, selection, folder.name);
    const entries = getDirectoryDropEntries(Array.from(dataTransfer.items));
    const flatFileFallback = createFolderUploadSelection(
      Array.from(dataTransfer.files),
    );
    if (entries.length > 0) {
      void collectDirectoryDropSelection(entries)
        .then(upload)
        .catch(() => {
          // The browser can expose a directory entry without allowing its
          // contents to be read. Preserve the files as a flat upload.
          if (flatFileFallback.files.length > 0) {
            upload(flatFileFallback);
            return;
          }
          toast.error("The dropped folder could not be read.");
        });
      return;
    }

    if (flatFileFallback.files.length > 0) upload(flatFileFallback);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (isInternalItemDrag(e)) {
      setDraggedItems(null);
      clearDragPreview();
      setDropTargetId(null);
      return;
    }
    uploadDropped(e.dataTransfer, listing.currentFolder);
  };

  const handleItemDragStart = (
    id: string,
    kind: BatchMoveItem["kind"],
    event: React.DragEvent<HTMLDivElement>,
  ) => {
    const items = getInteractionItems(id, kind);
    if (!selection.getSelected().has(id)) selection.selectOnly(id);
    event.dataTransfer.effectAllowed = "move";
    const dragged: DraggedItems = { items, from: listing.currentFolder.id };
    setDraggedItems(dragged);
    event.dataTransfer.setData(
      INTERNAL_ITEM_DRAG_TYPE,
      JSON.stringify(dragged),
    );
    event.dataTransfer.setData("text/plain", `${items.length} Staaash item(s)`);

    clearDragPreview();
    dragPreviewRef.current = createDragPreview(
      items.map((item) => {
        const file =
          item.kind === "file"
            ? listing.files.find((candidate) => candidate.id === item.id)
            : undefined;
        return file ? thumbnailUrlFor({ ...file, kind: "file" }) : null;
      }),
      items.length,
    );
    positionDragPreview(event.clientX, event.clientY);

    const transparentDragImage = document.createElement("canvas");
    transparentDragImage.width = 1;
    transparentDragImage.height = 1;
    transparentDragImage.style.position = "fixed";
    transparentDragImage.style.top = "0";
    transparentDragImage.style.left = "0";
    transparentDragImage.style.opacity = "0";
    document.body.append(transparentDragImage);
    event.dataTransfer.setDragImage(transparentDragImage, 0, 0);
    requestAnimationFrame(() => {
      transparentDragImage.remove();
    });
  };

  const handleItemDragEnd = () => {
    setDraggedItems(null);
    clearDragPreview();
    setDropTargetId(null);
  };

  const handleFolderDragOver = (
    destinationFolderId: string,
    event: React.DragEvent,
  ) => {
    if (isFileDrag(event)) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      setDropTargetId(destinationFolderId);
      return;
    }
    if (!isInternalItemDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    positionDragPreview(event.clientX, event.clientY);
    if (!canMoveToFolder(getDraggedItems(), destinationFolderId)) {
      event.dataTransfer.dropEffect = "none";
      setDropTargetId(null);
      setDragTip("");
      return;
    }
    event.dataTransfer.dropEffect = "move";
    setDropTargetId(destinationFolderId);
    setDragTip(`Move to ${folderNameIn(destinationFolderId)}`);
  };

  const handleFolderDragLeave = (
    destinationFolderId: string,
    event: React.DragEvent,
  ) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) return;
    if (dropTargetId === destinationFolderId) setDropTargetId(null);
  };

  const handleFolderDrop = (
    destinationFolderId: string,
    event: React.DragEvent,
  ) => {
    if (isFileDrag(event)) {
      event.preventDefault();
      event.stopPropagation();
      uploadDropped(event.dataTransfer, {
        id: destinationFolderId,
        name: folderNameIn(destinationFolderId),
      });
      return;
    }
    if (!isInternalItemDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const dragged = getDraggedItems();
    setDraggedItems(null);
    clearDragPreview();
    setDropTargetId(null);
    if (!dragged || !canMoveToFolder(dragged, destinationFolderId)) {
      return;
    }
    void startMove(dragged.items, {
      id: destinationFolderId,
      name: folderNameIn(destinationFolderId),
    });
  };

  const handleUploadInputChange = (
    e: React.ChangeEvent<HTMLInputElement>,
    inputRef: { current: HTMLInputElement | null },
  ) => {
    const selection = createFolderUploadSelection(
      Array.from(e.target.files ?? []),
    );
    if (selection.files.length > 0) {
      beginUpload(
        listing.currentFolder.id,
        currentPath,
        selection,
        listing.currentFolder.name,
      );
    }
    if (inputRef.current) inputRef.current.value = "";
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) =>
    handleUploadInputChange(e, fileInputRef);

  const handleFolderInputChange = (e: React.ChangeEvent<HTMLInputElement>) =>
    handleUploadInputChange(e, folderInputRef);

  const cutSelectedItems = () =>
    holdItems(
      allItems.filter((item) => selectedIds.has(item.id)),
      false,
    );

  const backgroundMenuGroups = [
    {
      actions: [
        {
          icon: <FolderPlus size={13} />,
          label: "New folder",
          onSelect: () => setNewItem("folder"),
        },
        {
          icon: <FileText size={13} />,
          label: "New text file",
          onSelect: () => setNewItem("text"),
        },
        {
          icon: <FileText size={13} />,
          label: "New Markdown file",
          onSelect: () => setNewItem("markdown"),
        },
        {
          icon: <Upload size={13} />,
          label: "Upload files",
          onSelect: () => fileInputRef.current?.click(),
        },
        {
          icon: <FolderPlus size={13} />,
          label: "Upload folder",
          onSelect: () => folderInputRef.current?.click(),
        },
        {
          icon: <RefreshCw size={13} />,
          label: "Refresh",
          onSelect: () => startTransition(() => void refresh()),
        },
      ],
    },
    {
      actions: [
        {
          hidden: cutItems.length === 0,
          label: `Paste ${cutItems.length} item${cutItems.length !== 1 ? "s" : ""}`,
          shortcut: "⌘V",
          onSelect: handlePaste,
        },
        {
          label: "Select all",
          onSelect: () => void selection.selectAll(),
        },
      ],
    },
    {
      actions: [
        {
          hidden: selectedIds.size === 0,
          icon: <Download size={13} />,
          label: `Download ${selectedIds.size} item${selectedIds.size !== 1 ? "s" : ""} as zip`,
          onSelect: () => handleDownload(getSelectedItemIds()),
        },
        {
          hidden: selectedIds.size === 0,
          label: `Cut ${selectedIds.size} item${selectedIds.size !== 1 ? "s" : ""}`,
          shortcut: "⌘X",
          onSelect: cutSelectedItems,
        },
        {
          hidden: selectedIds.size === 0,
          label: `Move ${selectedIds.size} item${selectedIds.size !== 1 ? "s" : ""}…`,
          onSelect: () =>
            void pickAndMove(
              allItems.filter((item) => selection.getSelected().has(item.id)),
            ),
        },
        {
          destructive: true,
          hidden: selectedIds.size === 0,
          label: "Move to trash",
          shortcut: "Del",
          onSelect: handleTrashSelected,
        },
      ],
    },
  ];
  // ---------------------------------------------------------------------------
  // List items, columns and actions
  // ---------------------------------------------------------------------------

  const cutIds = new Set(copyMode ? [] : cutItems.map((item) => item.id));
  const sharesOf = (kind: "folder" | "file", id: string) =>
    (kind === "folder"
      ? shareLookup.sharesByFolderId[id]
      : shareLookup.sharesByFileId[id]) ?? [];
  const isShared = (shares: ShareLinkSummary[]) =>
    shares.some((share) => share.status === "active");
  const mutationLabel = (data: FolderSummary | FileSummary) =>
    blockedLabel(data.storageMutation?.status, data.storageMutation?.id);
  const flags = (kind: "folder" | "file", id: string) => {
    const shared = isShared(sharesOf(kind, id));
    return shared ? (
      <Link2
        aria-label="Shared"
        className="size-3.5 shrink-0 text-muted-foreground"
      />
    ) : null;
  };

  const movingMark = (
    <Spinner aria-hidden className="size-3.5 text-muted-foreground" />
  );
  const listItems: FilesListItem[] = [
    ...visibleFolders.map((folder) => ({
      id: folder.id,
      kind: "folder" as const,
      name: folder.name,
      icon: FOLDER_ICON_MAP[iconOf(folder) ?? ""],
      color: colorOf(folder),
      previewUrls: showFolderPreviews
        ? (listing.folderPreviews[folder.id] ?? []).map((file) =>
            privateFileUrl(file, "thumbnail"),
          )
        : undefined,
      blocked: movingIds.has(folder.id) ? "Moving…" : mutationLabel(folder),
      dimmed: cutIds.has(folder.id),
      flags: movingIds.has(folder.id) ? movingMark : flags("folder", folder.id),
      sub: () => formatRelativeTime(folder.modifiedAt, now, timeZone),
      data: folder,
      sizeBytes: null,
    })),
    ...visibleFiles.map((file) => ({
      id: file.id,
      kind: "file" as const,
      name: file.name,
      mimeType: file.mimeType,
      thumbnailUrl: thumbnailUrlFor({ ...file, kind: "file" }),
      blocked: movingIds.has(file.id) ? "Moving…" : mutationLabel(file),
      notice: contentMissingLabel(file.contentMissing),
      dimmed: cutIds.has(file.id),
      flags: movingIds.has(file.id) ? movingMark : flags("file", file.id),
      sub: () =>
        `${formatWorkspaceFileSize(file.sizeBytes)} · ${formatRelativeTime(file.modifiedAt, now, timeZone)}`,
      data: file,
      sizeBytes: file.sizeBytes,
    })),
  ];

  const columns: FileListColumn<FilesListItem>[] = [
    {
      key: "size",
      label: "Size",
      sortable: true,
      width: "6rem",
      align: "end",
      render: (item) =>
        item.sizeBytes === null ? "" : formatWorkspaceFileSize(item.sizeBytes),
    },
    {
      key: "modified",
      label: "Modified",
      sortable: true,
      width: "8rem",
      align: "end",
      render: (item) => (
        <span suppressHydrationWarning>
          {formatRelativeTime(item.data.modifiedAt, now, timeZone)}
        </span>
      ),
    },
  ];

  const sortedItems = filterWorkspaceItems(listItems, filterType);

  // Cut items fade in place; copied ones stay. The bar takes over from the selection.
  function holdItems(items: BatchMoveItem[], copy: boolean) {
    const held = items.map((item) => ({
      id: item.id,
      kind: item.kind,
      name: getItemName(item),
    }));
    updateCutItems(held);
    persistCutItems(held);
    setCopyMode(copy);
    if (copy) sessionStorage.setItem(COPY_MODE_KEY, "1");
    else sessionStorage.removeItem(COPY_MODE_KEY);
    selection.update(new Set());
    return held;
  }

  // Locked has no sharing or favorites, and its moves go in or out of it.
  const modeActions = (
    item: FilesListItem,
    targets: ReturnType<typeof getInteractionItems>,
  ) => {
    if (locked) {
      return { moveOut: () => void pickAndMove(targets, { out: true }) };
    }
    const isFavorite = (
      item.kind === "folder" ? favoriteFolderSet : favoriteFileSet
    ).has(item.id);
    return {
      share: {
        manage: sharesOf(item.kind, item.id).length > 0,
        run: () => handleShare(item.kind, item.id),
      },
      lock: () => lockItems(targets),
      favorite: {
        isFavorite,
        run: () => void toggleFavorite(item.id, item.kind, isFavorite),
      },
    };
  };

  // Locked files stay in the browser, and phones have no desktop app.
  const openInApp = (kind: FilesListItem["kind"], data: { id: string }) =>
    kind === "file" && !locked && !isCoarsePointer
      ? () => void openOnComputer(data.id)
      : undefined;

  const isLost = (data: FolderSummary | FileSummary) =>
    "contentMissing" in data && data.contentMissing === true;

  const getActions = (item: FilesListItem) => {
    const targets = getInteractionItems(item.id, item.kind);
    const bulk = targets.length > 1;
    const viewable =
      item.kind === "folder" ||
      ("viewerKind" in item.data && Boolean(item.data.viewerKind));
    const downloadAll = () =>
      void handleDownload(targets.map((target) => target.id));
    return buildItemActions({
      name: item.name,
      kind: item.kind,
      count: targets.length,
      contentMissing: isLost(item.data),
      open: () => openItem(item.id),
      openLabel: viewable ? "Open" : "Download",
      edit: canEditText(item.data) ? () => openToEdit(item.id) : undefined,
      openOnComputer: openInApp(item.kind, item.data),
      ...modeActions(item, targets),
      download: pickDownload({
        many: bulk || item.kind === "folder",
        viewable,
        all: downloadAll,
        one: () => void downloadFile(item.id),
      }),
      rename: () => beginRename(item.id, item.name),
      color:
        item.kind === "folder"
          ? {
              current: colorOf(item.data),
              run: (color) => void saveAppearance(item.id, { color }),
            }
          : undefined,
      cut: () => holdItems(targets, false),
      copy: () => {
        const held = holdItems(targets, true);
        void copyText(held.map((entry) => entry.name).join("\n")).catch(
          () => undefined,
        );
      },
      move: () => void pickAndMove(targets),
      copyTo: () => void pickAndCopy(targets),
      details: () => {
        selection.selectOnly(item.id);
        details.setOpen(true);
      },
      trash: () =>
        bulk ? void handleTrashSelected() : void trashItem(item.id, item.kind),
    });
  };

  // ---------------------------------------------------------------------------
  // Details panel
  // ---------------------------------------------------------------------------

  const detailsItem =
    selectedIds.size === 1
      ? listItems.find((item) => selectedIds.has(item.id))
      : undefined;
  const detailsSize =
    detailsItem?.kind === "folder"
      ? listing.childFolders.find((folder) => folder.id === detailsItem.id)
          ?.sizeBytes
      : detailsItem?.sizeBytes;
  const locationLabel = listing.breadcrumbs
    .map((crumb, index) => (index === 0 && !locked ? "Files" : crumb.name))
    .join(" / ");
  // Details dates read "2 days ago"; the exact time is on hover.
  const when = (value: Date | string) => (
    <span title={formatDateTime(value, timeZone)}>
      {formatRelativeTime(value, now, timeZone, "long")}
    </span>
  );
  const count = (n: number, one: string) =>
    n === 0 ? null : `${n} ${one}${n === 1 ? "" : "s"}`;
  const { currentFolder } = listing;
  // With nothing selected, Details describes the open folder.
  const folderSummary: DetailsContent = {
    item: {
      id: currentFolder.id,
      kind: "folder",
      name: currentFolder.name,
      color: colorOf(currentFolder),
      icon: FOLDER_ICON_MAP[iconOf(currentFolder) ?? ""],
    },
    rows: [
      ["Size", formatWorkspaceFileSize(folderSizeBytes)],
      [
        "Inside",
        [
          count(listing.counts.folders, "folder"),
          count(listing.counts.files, "file"),
        ]
          .filter(Boolean)
          .join(", ") || "Empty",
      ],
      ["Modified", when(currentFolder.modifiedAt)],
      ["Created", when(currentFolder.createdAt)],
    ],
    sections: locked ? null : (
      <DetailsSection title="Sharing">
        <p className="m-0 text-meta text-muted-foreground">
          {isShared(shareLookup.currentFolderShares)
            ? "Anyone with the link can open this."
            : "Not shared."}
        </p>
      </DetailsSection>
    ),
  };
  const detailsContent: DetailsContent | null = detailsItem
    ? // Details differ for files and folders, shared and favorite items.
      // fallow-ignore-next-line complexity
      (() => {
        const { data } = detailsItem;
        const shares = sharesOf(detailsItem.kind, detailsItem.id);
        const lost = isLost(data);
        const visual = getItemVisual(
          detailsItem.kind,
          detailsItem.mimeType,
          detailsItem.name,
        );
        const extension = detailsItem.name.includes(".")
          ? detailsItem.name.split(".").pop()?.toUpperCase()
          : null;
        return {
          item: detailsItem,
          actions: (
            <>
              {locked || (lost && !shares.length) ? null : (
                <Button
                  size="sm"
                  onClick={() => handleShare(detailsItem.kind, detailsItem.id)}
                >
                  <Link2 aria-hidden />
                  {shares.length ? "Manage links" : "Share"}
                </Button>
              )}
              {lost ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    detailsItem.kind === "folder"
                      ? void handleDownload([detailsItem.id])
                      : void downloadFile(detailsItem.id)
                  }
                >
                  <Download aria-hidden />
                  Download
                </Button>
              )}
            </>
          ),
          rows: [
            [
              "Kind",
              detailsItem.kind === "folder"
                ? "Folder"
                : `${visual.label}${extension ? ` · ${extension}` : ""}`,
            ],
            ...(detailsSize == null
              ? []
              : [
                  ["Size", formatWorkspaceFileSize(detailsSize)] as [
                    string,
                    string,
                  ],
                ]),
            ["Location", locationLabel],
            ["Modified", when(data.modifiedAt)],
            ["Created", when(data.createdAt)],
          ],
          sections: (
            <>
              {locked ? null : (
                <DetailsSection title="Sharing">
                  <p className="m-0 text-meta text-muted-foreground">
                    {shares.length
                      ? isShared(shares)
                        ? lost
                          ? "The link works again once the content is back."
                          : "Anyone with the link can open this."
                        : "The link is no longer active."
                      : "Not shared."}
                  </p>
                </DetailsSection>
              )}
              {detailsItem.mimeType?.startsWith("video/") && !lost ? (
                <MediaPreviewSection
                  fileId={detailsItem.id}
                  key={detailsItem.id}
                />
              ) : null}
              {detailsItem.kind === "file" && "sizeBytes" in data ? (
                <FileVersionsSection
                  file={{
                    id: detailsItem.id,
                    sizeBytes: data.sizeBytes,
                    storageRevision: data.storageRevision,
                    modifiedAt: data.modifiedAt,
                    contentMissing: lost,
                  }}
                  key={`versions:${detailsItem.id}`}
                  onChanged={() => startTransition(() => void refresh())}
                />
              ) : null}
              {detailsItem.kind === "folder" ? (
                <>
                  <DetailsSection title="Color">
                    <FolderColorPicker
                      key={detailsItem.id}
                      value={colorOf(detailsItem.data)}
                      onPick={(color) =>
                        void saveAppearance(detailsItem.id, { color })
                      }
                      onPreview={(color) =>
                        previewAppearance(detailsItem.id, { color })
                      }
                    />
                  </DetailsSection>
                  <FolderIconPicker
                    active={iconOf(detailsItem.data) ?? "Folder"}
                    onPick={(name) =>
                      void saveAppearance(detailsItem.id, {
                        icon: name === "Folder" ? null : name,
                      })
                    }
                  />
                </>
              ) : null}
            </>
          ),
        };
      })()
    : selectedIds.size === 0
      ? folderSummary
      : null;

  const selectedItems = allItems.filter((item) => selectedIds.has(item.id));
  const lostSelected =
    selectedItems.length > 0 &&
    listItems.every((item) => !selectedIds.has(item.id) || isLost(item.data));
  // Files on their way into this folder show before they land.
  const uploadsHere = useUploads(
    (uploads) =>
      uploads
        .filter(
          (upload) =>
            upload.status === "uploading" &&
            upload.folderId === listing.currentFolder.id &&
            !upload.name.includes("/"),
        )
        .map((upload) => upload.clientKey),
    sameKeys,
  );

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div className="flex items-start gap-4">
      <WorkspacePage className="min-w-0 flex-1">
        <DashboardPageContextMenu
          className="relative isolate grid min-h-[calc(100dvh-9rem)] content-start gap-3"
          groups={backgroundMenuGroups}
          ignoreSelector="[data-explorer-header]"
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
        >
          <header
            className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2"
            data-explorer-header
          >
            <Breadcrumbs
              // Locked's tabs and Lock button wrap below its name on phones.
              className={locked ? "min-w-0 flex-1 basis-40" : "min-w-0 flex-1"}
              items={listing.breadcrumbs.map((crumb, index) => ({
                id: crumb.id,
                label: index === 0 && !locked ? "Files" : crumb.name,
                href: crumb.href,
                isDropTarget: dropTargetId === crumb.id,
                onDragOver: (event) => handleFolderDragOver(crumb.id, event),
                onDragLeave: (event) => handleFolderDragLeave(crumb.id, event),
                onDrop: (event) => handleFolderDrop(crumb.id, event),
              }))}
            />
            {locked ? <LockedTabs value="files" /> : null}
            {finder.field}
            <TypeFilter
              options={WORKSPACE_ITEM_FILTERS}
              value={filterType}
              onValueChange={setFilterType}
            />
            <ViewToggle value={view} onValueChange={setView} />
            <Button
              aria-label="Details"
              aria-pressed={details.open}
              size="icon"
              title="Details (I)"
              variant={details.open ? "secondary" : "ghost-muted"}
              onClick={details.toggle}
            >
              <Info aria-hidden />
            </Button>
            {locked ? <LockButton /> : null}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={handleFileInputChange}
              aria-hidden
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              hidden
              onChange={handleFolderInputChange}
              aria-hidden
            />
          </header>
          <p className="sr-only" aria-live="polite">
            {selectedIds.size === 0
              ? "No items selected"
              : `${selectedIds.size} item${selectedIds.size === 1 ? "" : "s"} selected`}
          </p>

          <FileList
            loading={continuous}
            draft={
              newItem && !isCoarsePointer
                ? newItemDraft({
                    kind: newItem,
                    parentId: listing.currentFolder.id,
                    onDone: finishNewItem,
                  })
                : undefined
            }
            leading={uploadCells(uploadsHere, view)}
            coarse={isCoarsePointer}
            columns={columns}
            empty={
              continuous.filtered ? (
                <Empty className="min-h-64">
                  <EmptyHeader>
                    <EmptyTitle>Nothing matches</EmptyTitle>
                  </EmptyHeader>
                </Empty>
              ) : (
                <Empty className="min-h-[min(48vh,420px)]">
                  <EmptyHeader>
                    <EmptyTitle>
                      {listing.currentFolder.isLockedRoot
                        ? "Locked is empty"
                        : "This folder is empty"}
                    </EmptyTitle>
                    {listing.currentFolder.isLockedRoot ? (
                      <EmptyDescription>
                        Upload here, or pick Move to Locked on anything in
                        Files.
                      </EmptyDescription>
                    ) : null}
                  </EmptyHeader>
                  <EmptyContent className="flex-row flex-wrap justify-center">
                    <Button onClick={() => fileInputRef.current?.click()}>
                      <Upload aria-hidden />
                      Upload files
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => setNewItem("folder")}
                    >
                      <FolderPlus aria-hidden />
                      New folder
                    </Button>
                  </EmptyContent>
                </Empty>
              )
            }
            getActions={getActions}
            itemClassName={(item) =>
              dropTargetId === item.id
                ? "bg-primary/14 ring-1 ring-primary/50"
                : justMovedIds.has(item.id)
                  ? styles.justMoved
                  : shownId === item.id
                    ? styles.shown
                    : undefined
            }
            itemProps={(item) => ({
              draggable: !isCoarsePointer && renamingId !== item.id,
              onDragStart: (event) =>
                handleItemDragStart(item.id, item.kind, event),
              onDragEnd: handleItemDragEnd,
              ...(item.kind === "folder"
                ? {
                    onDragOver: (event) => handleFolderDragOver(item.id, event),
                    onDragLeave: (event) =>
                      handleFolderDragLeave(item.id, event),
                    onDrop: (event) => handleFolderDrop(item.id, event),
                    ...folderPreloadProps(item.id),
                  }
                : {}),
            })}
            items={sortedItems}
            sort={sort}
            label={`${listing.currentFolder.name} files`}
            renderName={(item) =>
              renamingId === item.id ? (
                <NameField
                  autoFocus
                  aria-label={`Rename ${item.name}`}
                  value={renameValue}
                  onBlur={() => void submitRename(item.id, item.kind)}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onClick={(event) => event.stopPropagation()}
                  onFocus={(event) => {
                    event.currentTarget.setSelectionRange(
                      0,
                      getRenameSelectionEnd(item.name, item.kind),
                    );
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void submitRename(item.id, item.kind);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelRename();
                    }
                    event.stopPropagation();
                  }}
                />
              ) : undefined
            }
            selection={selection}
            view={view}
          />

          {isDragOver ? (
            <>
              <div
                className={cn(
                  "pointer-events-none absolute -inset-2 z-30 rounded-2xl bg-primary/8 transition-opacity",
                  // A hovered folder is the target, so the open folder steps back.
                  dropTargetId && "opacity-0",
                )}
                aria-hidden
              />
              <div
                className={cn(
                  floatingBarClass,
                  "pointer-events-none gap-2 px-3 py-2",
                )}
                aria-hidden
              >
                <Upload className="size-4 text-primary" />
                <span className="text-body whitespace-nowrap">
                  Upload to{" "}
                  <span className="font-semibold">
                    {dropTargetId
                      ? folderNameIn(dropTargetId)
                      : listing.currentFolder.name}
                  </span>
                </span>
              </div>
            </>
          ) : null}
        </DashboardPageContextMenu>

        {cutItems.length > 0 && selectedIds.size === 0 ? (
          <div
            aria-label={copyMode ? "Copied items" : "Cut items"}
            className={floatingBarClass}
            role="toolbar"
          >
            {copyMode ? (
              <Copy aria-hidden className="ms-2 size-4 text-muted-foreground" />
            ) : (
              <Scissors
                aria-hidden
                className="ms-2 size-4 text-muted-foreground"
              />
            )}
            <span className="px-1.5 text-body font-medium whitespace-nowrap tabular-nums">
              {cutItems.length === 1 ? "1 item" : `${cutItems.length} items`}{" "}
              {copyMode ? "copied" : "cut"}
            </span>
            <Button size="sm" onClick={() => void handlePaste()}>
              Paste here
            </Button>
            <Button
              aria-label={copyMode ? "Forget copied items" : "Forget cut items"}
              size="icon-sm"
              variant="ghost-muted"
              onClick={() => {
                updateCutItems([]);
                clearCutItems();
              }}
            >
              <X aria-hidden />
            </Button>
          </div>
        ) : null}
        <SelectionBar
          actions={[
            ...(locked
              ? []
              : [
                  {
                    label: "Share",
                    icon: Link2,
                    disabled:
                      selectedItems.length !== 1 ||
                      (lostSelected &&
                        sharesOf("file", selectedItems[0]!.id).length === 0),
                    onClick: () => {
                      const only = selectedItems[0];
                      if (only) handleShare(only.kind, only.id);
                    },
                  },
                ]),
            {
              label: "Download",
              icon: Download,
              disabled: lostSelected,
              onClick: () => void handleDownload(getSelectedItemIds()),
            },
            {
              label: "Move",
              icon: FolderInput,
              disabled: lostSelected,
              onClick: () => void pickAndMove(selectedItems),
            },
            {
              label: "Copy",
              icon: Copy,
              disabled: lostSelected,
              onClick: () => void pickAndCopy(selectedItems),
            },
            locked
              ? {
                  label: "Move out",
                  icon: LockKeyholeOpen,
                  disabled: lostSelected,
                  onClick: () => void pickAndMove(selectedItems, { out: true }),
                }
              : {
                  label: "Locked",
                  icon: LockKeyhole,
                  disabled: lostSelected,
                  onClick: () => lockItems(selectedItems),
                },
            {
              label: "Trash",
              icon: Trash2,
              destructive: true,
              onClick: () => void handleTrashSelected(),
            },
          ]}
          count={selectedIds.size}
          onClear={selection.clear}
          onSelectAll={selection.selectAll}
        />

        {shareDialogTarget ? (
          <ShareDialog
            name={shareDialogTarget.name}
            targetType={shareDialogTarget.targetType}
            targetId={shareDialogTarget.targetId}
            initialShares={shareDialogTarget.shares}
            onClose={() => {
              setShareDialogTarget(null);
              startTransition(() => void refresh());
            }}
          />
        ) : null}

        {newItem && isCoarsePointer ? (
          <NewItemSheet
            kind={newItem}
            parentId={listing.currentFolder.id}
            onDone={finishNewItem}
          />
        ) : null}
      </WorkspacePage>

      {viewerIndex >= 0 ? (
        <MediaViewer
          files={viewerFiles}
          miniPlayer
          hasMore={continuous.hasMore}
          loadMore={continuous.loadMore}
          index={viewerIndex}
          origin={viewerOrigin.current}
          onClose={closeViewer}
          onIndexChange={moveViewer}
          edit={{
            startFileId: editFileId,
            onSaved: () => {
              // A save that lands after the viewer closed refreshes now.
              if (viewerOpen.current) savedInViewer.current = true;
              else startTransition(() => void refresh());
            },
          }}
          openOnComputer={(file) => openInApp("file", file)}
          actions={(file) => [
            ...(locked
              ? []
              : [
                  {
                    label: "Share",
                    icon: <Link2 aria-hidden />,
                    onClick: () => handleShare("file", file.id),
                  },
                ]),
            {
              label: "Download",
              icon: <Download aria-hidden />,
              onClick: () => void downloadFile(file.id),
            },
            {
              label: "Details",
              icon: <Info aria-hidden />,
              onClick: () => {
                closeViewer();
                selection.selectOnly(file.id);
                details.setOpen(true);
              },
            },
            {
              label: "Trash",
              icon: <Trash2 aria-hidden />,
              destructive: true,
              onClick: () => {
                closeViewer();
                void trashItem(file.id, "file");
              },
            },
          ]}
        />
      ) : null}

      {details.open ? (
        <DetailsPanel
          content={detailsContent}
          emptyText={
            selectedIds.size > 1
              ? `${selectedIds.size} items selected.`
              : "Select a file or folder to see its details."
          }
          onClose={() => {
            // Hand focus back before the pane unmounts so it doesn't fall to <body>.
            if (selectedIds.size === 1)
              selection.focusItem([...selectedIds][0]!);
            else
              document.querySelector<HTMLElement>("[data-file-list]")?.focus();
            details.setOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}
