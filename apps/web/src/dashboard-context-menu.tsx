import { useNavigate } from "@tanstack/react-router";
import { currentShortcutText } from "@/lib/platform";
import { useRefresh } from "@/lib/use-refresh";
import {
  cloneElement,
  Fragment,
  isValidElement,
  useEffect,
  useMemo,
  useState,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { emptyTrash } from "@/src/workspace/trash-moves";
import { FolderOpen, RefreshCw } from "lucide-react";

import {
  ContextMenu,
  ContextMenuPopup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubPopup,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@staaash/ui/components/context-menu";

import {
  MenuItem,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "@staaash/ui/components/menu";

import {
  getVisibleDashboardMenuGroups,
  type DashboardContextMenuActionModel,
  type DashboardContextMenuGroupModel,
} from "./dashboard-context-menu-model";

const ITEM_CONTEXT_TRIGGER_ATTR = "data-dashboard-item-context-trigger";

export type DashboardContextMenuAction = DashboardContextMenuActionModel & {
  icon?: ReactNode;
  label: string;
  onSelect?: () => void;
  shortcut?: string;
  destructive?: boolean;
  /** A short name for the phone sheet's big buttons, when it gets one. */
  quick?: string;
  subActions?: DashboardContextMenuAction[];
};

export type DashboardContextMenuGroup =
  DashboardContextMenuGroupModel<DashboardContextMenuAction>;

type DashboardContextMenuItemsProps = {
  groups: DashboardContextMenuGroup[];
};

function DashboardContextMenuItems({ groups }: DashboardContextMenuItemsProps) {
  const visibleGroups = getVisibleDashboardMenuGroups(groups);

  return (
    <>
      {visibleGroups.map((group, groupIndex) => (
        <Fragment key={groupIndex}>
          {groupIndex > 0 ? <ContextMenuSeparator /> : null}
          {group.actions.map((action) => (
            <Fragment key={action.label}>
              {action.subActions && action.subActions.length > 0 ? (
                <ContextMenuSub>
                  <ContextMenuSubTrigger>
                    {action.icon}
                    {action.label}
                  </ContextMenuSubTrigger>
                  <ContextMenuSubPopup>
                    <DashboardContextMenuItems
                      groups={[{ actions: action.subActions }]}
                    />
                  </ContextMenuSubPopup>
                </ContextMenuSub>
              ) : (
                <ContextMenuItem
                  disabled={action.disabled}
                  variant={action.destructive ? "destructive" : "default"}
                  onClick={() => {
                    if (action.disabled) return;
                    action.onSelect?.();
                  }}
                >
                  {action.icon}
                  {action.label}
                  {action.shortcut ? (
                    <ContextMenuShortcut>
                      {currentShortcutText(action.shortcut)}
                    </ContextMenuShortcut>
                  ) : null}
                </ContextMenuItem>
              )}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </>
  );
}

/** The same actions in a dropdown menu, for "More actions" buttons. */
export function DashboardMenuItems({ groups }: DashboardContextMenuItemsProps) {
  const visibleGroups = getVisibleDashboardMenuGroups(groups);

  return (
    <>
      {visibleGroups.map((group, groupIndex) => (
        <Fragment key={groupIndex}>
          {groupIndex > 0 ? <MenuSeparator /> : null}
          {group.actions.map((action) =>
            action.subActions && action.subActions.length > 0 ? (
              <MenuSub key={action.label}>
                <MenuSubTrigger>
                  {action.icon}
                  {action.label}
                </MenuSubTrigger>
                <MenuSubPopup>
                  <DashboardMenuItems
                    groups={[{ actions: action.subActions }]}
                  />
                </MenuSubPopup>
              </MenuSub>
            ) : (
              <MenuItem
                disabled={action.disabled}
                key={action.label}
                variant={action.destructive ? "destructive" : "default"}
                onClick={() => {
                  if (!action.disabled) action.onSelect?.();
                }}
              >
                {action.icon}
                {action.label}
                {action.shortcut ? (
                  <MenuShortcut>
                    {currentShortcutText(action.shortcut)}
                  </MenuShortcut>
                ) : null}
              </MenuItem>
            ),
          )}
        </Fragment>
      ))}
    </>
  );
}

/**
 * A right-click menu for one item. A few cards (Home, pins, search folders)
 * use it because it also opens on a long press on touch. Lists use
 * `useItemContextMenu` instead.
 */
export function DashboardItemContextMenu({
  children,
  disabled,
  groups,
}: {
  children: ReactElement;
  disabled?: boolean;
  groups: DashboardContextMenuGroup[];
}) {
  const trigger = isValidElement<Record<string, unknown>>(children)
    ? cloneElement(children, {
        [ITEM_CONTEXT_TRIGGER_ATTR]: "",
      })
    : children;

  return (
    <ContextMenu disabled={disabled}>
      <ContextMenuTrigger render={trigger} />
      <ContextMenuPopup>
        <DashboardContextMenuItems groups={groups} />
      </ContextMenuPopup>
    </ContextMenu>
  );
}

type Point = { x: number; y: number };

/** A right-click menu at the pointer, opened by whoever owns `at`. */
function PointerContextMenu({
  at,
  open,
  groups,
  onClose,
}: {
  at: Point | null;
  open: boolean;
  groups: DashboardContextMenuGroup[];
  onClose: () => void;
}) {
  const anchor = useMemo(
    () =>
      at
        ? {
            getBoundingClientRect: () => DOMRect.fromRect({ x: at.x, y: at.y }),
          }
        : undefined,
    [at],
  );
  return (
    <ContextMenu
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <ContextMenuPopup align="start" anchor={anchor} sideOffset={0}>
        <DashboardContextMenuItems groups={groups} />
      </ContextMenuPopup>
    </ContextMenu>
  );
}

/**
 * One right-click menu for a whole list. Items mark themselves with
 * `data-item-menu={id}`, and their actions are built only when it opens, so
 * a list of hundreds mounts one menu instead of one per item.
 */
export function useItemContextMenu(
  groupsFor: (id: string) => DashboardContextMenuGroup[],
  disabled = false,
) {
  const [menu, setMenu] = useState<(Point & { id: string }) | null>(null);
  const [open, setOpen] = useState(false);
  const onContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    const id = (event.target as Element).closest<HTMLElement>(
      "[data-item-menu]",
    )?.dataset.itemMenu;
    if (disabled || !id || groupsFor(id).length === 0) return;
    event.preventDefault();
    setMenu({ id, x: event.clientX, y: event.clientY });
    setOpen(true);
  };
  return {
    onContextMenu,
    // The last item stays in place while the menu fades out.
    menu: (
      <PointerContextMenu
        at={menu}
        groups={menu ? groupsFor(menu.id) : []}
        open={open}
        onClose={() => setOpen(false)}
      />
    ),
  };
}

type DashboardPageContextMenuProps = HTMLAttributes<HTMLDivElement> & {
  groups: DashboardContextMenuGroup[];
  ignoreSelector?: string;
};

export function DashboardPageContextMenu({
  children,
  groups,
  ignoreSelector,
  ...props
}: DashboardPageContextMenuProps) {
  const [position, setPosition] = useState<Point | null>(null);

  useEffect(() => {
    const onDocumentContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;

      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest("[data-workspace-content]")) return;
      if (target.closest(`[${ITEM_CONTEXT_TRIGGER_ATTR}]`)) return;
      if (ignoreSelector && target.closest(ignoreSelector)) return;

      event.preventDefault();
      setPosition({ x: event.clientX, y: event.clientY });
    };

    document.addEventListener("contextmenu", onDocumentContextMenu);
    return () =>
      document.removeEventListener("contextmenu", onDocumentContextMenu);
  }, [ignoreSelector]);

  return (
    <>
      <div {...props}>{children}</div>
      <PointerContextMenu
        at={position}
        groups={groups}
        open={position !== null}
        onClose={() => setPosition(null)}
      />
    </>
  );
}

export function WorkspacePresetPageContextMenu({
  children,
  isTrashEmpty,
  preset,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  isTrashEmpty?: boolean;
  preset: "home" | "search" | "shared" | "trash";
}) {
  const navigate = useNavigate();
  const refresh = useRefresh();
  const groups: DashboardContextMenuGroup[] = [
    {
      actions: [
        {
          icon: <RefreshCw size={13} />,
          label: "Refresh",
          onSelect: () => void refresh(),
        },
        {
          hidden: preset === "shared" || preset === "trash",
          icon: <FolderOpen size={13} />,
          label: "Open files",
          onSelect: () => void navigate({ href: "/files" }),
        },
        {
          hidden: preset !== "shared",
          label: "New share link",
          onSelect: () => void navigate({ href: "/files" }),
        },
        {
          destructive: true,
          disabled: isTrashEmpty,
          hidden: preset !== "trash",
          label: "Empty trash",
          onSelect: () => void emptyTrash(refresh),
        },
      ],
    },
  ];

  return (
    <DashboardPageContextMenu groups={groups} {...props}>
      {children}
    </DashboardPageContextMenu>
  );
}
