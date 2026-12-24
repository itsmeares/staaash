import { appPath } from "@/lib/app-path";
import { useLocation } from "@tanstack/react-router";
import {
  BookOpen,
  Bug,
  Check,
  Keyboard,
  LifeBuoy,
  MessageCircleQuestion,
  Star,
  LogOut,
  MonitorDown,
  Settings2,
  Shield,
} from "lucide-react";
import { AppLink } from "@/components/app-link";
import type { ReactNode } from "react";

import { Avatar } from "@staaash/ui/components/avatar";
import {
  Menu,
  MenuItem,
  MenuLinkItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@staaash/ui/components/menu";

import { bugReportUrl, helpLinks } from "@/lib/help-links";

import { forgetFilesFromPhone } from "./from-phone";
import { openShortcuts } from "./shortcuts-dialog";
import { useUpdates } from "./updates";
import { isAdminPath } from "./workspace-nav";

/** An app link in the menu; on its own page it only shows a check. */
function PageLink({
  href,
  current,
  children,
}: {
  href: string;
  current: boolean;
  children: ReactNode;
}) {
  return (
    <MenuLinkItem
      aria-current={current ? "page" : undefined}
      render={<AppLink href={href} />}
      onClick={(event) => {
        if (current) event.preventDefault();
      }}
    >
      {children}
      {current ? (
        <span className="ms-auto flex text-primary">
          <Check aria-hidden className="size-4" />
        </span>
      ) : null}
    </MenuLinkItem>
  );
}

function ExternalItem({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <MenuItem
      render={<a href={href} rel="noopener noreferrer" target="_blank" />}
    >
      {children}
    </MenuItem>
  );
}

function HelpMenu() {
  const { appVersion } = useUpdates();
  return (
    <MenuSub>
      <MenuSubTrigger>
        <LifeBuoy aria-hidden />
        Help and feedback
      </MenuSubTrigger>
      <MenuSubPopup className="w-52">
        <ExternalItem href={helpLinks.guides}>
          <BookOpen aria-hidden />
          Guides
        </ExternalItem>
        <ExternalItem href={helpLinks.question}>
          <MessageCircleQuestion aria-hidden />
          Ask a question
        </ExternalItem>
        <ExternalItem href={bugReportUrl(appVersion)}>
          <Bug aria-hidden />
          Report a bug
        </ExternalItem>
        <ExternalItem href={helpLinks.repo}>
          <Star aria-hidden />
          Star on GitHub
        </ExternalItem>
      </MenuSubPopup>
    </MenuSub>
  );
}

type TopbarActionsProps = {
  userLabel: string | null;
  email: string;
  initials: string;
  isOwner: boolean;
  avatarUrl: string | null;
};

export function TopbarActions({
  userLabel,
  email,
  initials,
  isOwner,
  avatarUrl,
}: TopbarActionsProps) {
  const pathname = useLocation({ select: (location) => location.pathname });
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Menu>
        <MenuTrigger
          aria-label="Profile menu"
          className="ms-1 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Avatar avatarUrl={avatarUrl} initials={initials} />
        </MenuTrigger>
        <MenuPopup align="end" className="w-64">
          <div className="flex items-center gap-2.5 px-2 py-2">
            <Avatar avatarUrl={avatarUrl} initials={initials} />
            <div className="grid min-w-0 leading-tight">
              {userLabel ? (
                <span className="truncate text-body font-semibold">
                  {userLabel}
                </span>
              ) : null}
              <span className="truncate text-label text-muted-foreground">
                {email}
              </span>
            </div>
          </div>
          <MenuSeparator />
          <PageLink current={pathname === "/settings"} href="/settings">
            <Settings2 aria-hidden />
            Settings
          </PageLink>
          {isOwner ? (
            <PageLink current={isAdminPath(pathname)} href="/admin">
              <Shield aria-hidden />
              Admin
            </PageLink>
          ) : null}
          <MenuItem onClick={openShortcuts}>
            <Keyboard aria-hidden />
            Keyboard shortcuts
          </MenuItem>
          <ExternalItem href={appPath("/api/desktop-app")}>
            <MonitorDown aria-hidden />
            Get the desktop app
          </ExternalItem>
          <HelpMenu />
          <MenuSeparator />
          <form
            action={appPath("/api/auth/sign-out")}
            className="contents"
            method="post"
            onSubmit={forgetFilesFromPhone}
          >
            <MenuItem
              className="w-full"
              nativeButton
              render={<button type="submit" />}
            >
              <LogOut aria-hidden />
              Sign out
            </MenuItem>
          </form>
        </MenuPopup>
      </Menu>
    </div>
  );
}
