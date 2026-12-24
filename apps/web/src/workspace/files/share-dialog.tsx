import {
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  Eye,
  FolderInput,
  Link2Off,
  Plus,
  QrCode as QrCodeIcon,
  TriangleAlert,
  Upload,
} from "lucide-react";
import type { ShareAccess } from "@staaash/db/client";

import { QrCode, qrCodePicture } from "@/components/qr-code";
import { ShortDate } from "@/components/time-provider";
import { copyText } from "@/lib/clipboard";
import { Button } from "@staaash/ui/components/button";
import {
  Collapsible,
  CollapsiblePanel,
} from "@staaash/ui/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@staaash/ui/components/dialog";
import { Input } from "@staaash/ui/components/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@staaash/ui/components/menu";
import {
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "@staaash/ui/components/popover";
import { toast } from "@staaash/ui/components/toast";
import { cn } from "@staaash/ui/utils";

import { SettingLine, ShareLinkSettings } from "./share-link-settings";
import {
  useShareLinks,
  type ShareLink,
  type ShareLinks,
  type ShareLinkSummary,
  type ShareTarget,
} from "./use-share-links";

const ACCESS = {
  view: { label: "View", hint: "See what is in the folder", icon: Eye },
  view_upload: {
    label: "View and upload",
    hint: "See the folder and add files to it",
    icon: FolderInput,
  },
  upload: {
    label: "Upload only",
    hint: "Send files without seeing the folder",
    icon: Upload,
  },
};
const ACCESS_VALUES = Object.keys(ACCESS) as ShareAccess[];

export const accessLabel = (access: ShareAccess) => ACCESS[access].label;

function AccessText({ access }: { access: ShareAccess }) {
  return (
    <span className="grid gap-0.5 py-1">
      <span className="font-medium">{ACCESS[access].label}</span>
      <span className="text-label text-muted-foreground">
        {ACCESS[access].hint}
      </span>
    </span>
  );
}

function AccessIcon({ access, off }: { access: ShareAccess; off?: boolean }) {
  const Icon = off ? Link2Off : ACCESS[access].icon;
  return (
    <span
      className={cn(
        "grid size-9 shrink-0 place-items-center rounded-full",
        off ? "bg-muted text-muted-foreground" : "bg-primary/12 text-primary",
      )}
    >
      <Icon aria-hidden className="size-4" />
    </span>
  );
}

function AccessMenu({
  value,
  busy,
  onPick,
  render,
}: {
  value: ShareAccess;
  busy: boolean;
  onPick: (value: ShareAccess) => void;
  render: ReactElement;
}) {
  return (
    <Menu>
      <MenuTrigger render={render}>
        <span className="sr-only">People can: </span>
        {ACCESS[value].label}
        <ChevronDown aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end" className="w-72">
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => onPick(next as ShareAccess)}
        >
          {ACCESS_VALUES.map((access) => (
            // Whether a pick needs a warning depends on the change before it.
            <MenuRadioItem
              closeOnClick
              disabled={busy}
              key={access}
              value={access}
            >
              <AccessText access={access} />
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

type AddProps = { links: ShareLinks; onMade: (id: string) => void };

/** Picking what a new link does makes it. */
function AddLink({ links, onMade }: AddProps) {
  const add = async (access: ShareAccess) => {
    const id = await links.add(access);
    if (id) onMade(id);
  };
  const button = (
    <Button
      className="sm:me-auto"
      disabled={links.busy}
      variant="outline"
      onClick={links.folder ? undefined : () => void add("view")}
    >
      <Plus aria-hidden />
      Add link
    </Button>
  );
  if (!links.folder) return button;
  return (
    <Menu>
      <MenuTrigger render={button} />
      <MenuPopup align="start" className="w-72">
        {ACCESS_VALUES.map((access) => {
          const { icon: Icon } = ACCESS[access];
          return (
            <MenuItem key={access} onClick={() => void add(access)}>
              <Icon aria-hidden />
              <AccessText access={access} />
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}

/** Nothing shared yet: the choice is the button. */
function FirstLink({ links, onMade }: AddProps) {
  const add = async (access: ShareAccess) => {
    const id = await links.add(access);
    if (id) onMade(id);
  };
  if (!links.folder)
    return (
      <Button
        className="w-full"
        disabled={links.busy}
        size="lg"
        onClick={() => void add("view")}
      >
        Create link
      </Button>
    );
  return (
    <div className="grid gap-2">
      <p className="m-0 text-body text-foreground/80">
        What can people with the link do?
      </p>
      {ACCESS_VALUES.map((access) => (
        <button
          className="flex cursor-pointer items-center gap-3.5 rounded-xl border border-border px-3.5 py-2 text-start text-body outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
          disabled={links.busy}
          key={access}
          type="button"
          onClick={() => void add(access)}
        >
          <AccessIcon access={access} />
          <AccessText access={access} />
        </button>
      ))}
    </div>
  );
}

function CopyButton({
  thing,
  copy,
  compact,
  variant = compact ? "ghost" : "default",
}: {
  thing: "link" | "picture";
  copy: () => Promise<void>;
  compact?: boolean;
  variant?: "default" | "ghost" | "outline";
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const text = copied ? "Copied" : `Copy ${thing}`;
  return (
    <Button
      aria-label={compact ? text : undefined}
      size={compact ? "icon" : undefined}
      variant={variant}
      onClick={() =>
        void copy().then(
          () => setCopied(true),
          () => toast.error(`The ${thing} could not be copied.`),
        )
      }
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {compact ? null : text}
    </Button>
  );
}

function QrCodeActions({ url, name }: { url: string; name?: string }) {
  const picture = qrCodePicture(url);
  return (
    <div className="mt-3 flex gap-2">
      <Button
        className="flex-1"
        render={
          <a
            download={name ? `${name} QR code.png` : "QR code.png"}
            href={picture}
          />
        }
        variant="outline"
      >
        <Download aria-hidden />
        Save picture
      </Button>
      {/* Browsers copy pictures only over HTTPS. */}
      {window.isSecureContext ? (
        <CopyButton
          compact
          copy={() =>
            navigator.clipboard.write([
              // Safari only allows this when the write starts in the click.
              new ClipboardItem({
                "image/png": fetch(picture).then((response) => response.blob()),
              }),
            ])
          }
          thing="picture"
          variant="outline"
        />
      ) : null}
    </div>
  );
}

function LinkQrCode({ url, name }: { url: string; name?: string }) {
  return (
    <Popover>
      <PopoverTrigger
        render={<Button aria-label="QR code" size="icon" variant="outline" />}
      >
        <QrCodeIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup aria-label="QR code">
        <QrCode className="size-48" label="QR code for this link" text={url} />
        <QrCodeActions name={name} url={url} />
      </PopoverPopup>
    </Popover>
  );
}

const STOPPED = {
  revoked: { short: "Turned off", long: "This link is turned off." },
  expired: { short: "Expired", long: "This link has expired." },
  "target-unavailable": {
    short: "Unavailable",
    long: "What this link opens is gone.",
  },
};

function LinkFacts({ link }: { link: ShareLink }) {
  if (link.status !== "active") return STOPPED[link.status].short;
  return (
    <>
      Until <ShortDate value={link.expiresAt} />
      {link.hasPassword ? ", with password" : null}
      {link.receivedFiles
        ? `, ${link.receivedFiles} ${link.receivedFiles === 1 ? "file" : "files"} received`
        : null}
    </>
  );
}

function StoppedLink({
  links,
  link,
  status,
}: {
  links: ShareLinks;
  link: ShareLink;
  status: keyof typeof STOPPED;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="flex-1 text-body text-muted-foreground">
        {STOPPED[status].long}
      </span>
      <Button
        disabled={links.busy}
        size="sm"
        variant="ghost-destructive"
        onClick={() => void links.remove(link.id)}
      >
        Delete
      </Button>
      {status === "target-unavailable" ? null : (
        <Button
          disabled={links.busy}
          size="sm"
          variant="outline"
          onClick={() => void links.reissue(link.id)}
        >
          Make a new link
        </Button>
      )}
    </div>
  );
}

/**
 * What people can do. Leaving "Upload only" waits for a yes, since it changes
 * the address.
 */
function useAccessChange(links: ShareLinks, link: ShareLink) {
  const [wanted, setWanted] = useState<ShareAccess | null>(null);
  return {
    access: wanted ?? link.access,
    pick: (next: ShareAccess) => {
      if (next === link.access) setWanted(null);
      else if (link.access === "upload") setWanted(next);
      else void links.update(link.id, { access: next });
    },
    warning: wanted ? (
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pb-3"
        role="alert"
      >
        <p className="m-0 flex min-w-48 flex-1 items-center gap-2 text-meta text-warning-foreground">
          <TriangleAlert aria-hidden className="size-4 shrink-0" />
          The link will change. The old one stops working.
        </p>
        <span className="ms-auto flex gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => setWanted(null)}>
            Cancel
          </Button>
          <Button
            disabled={links.busy}
            size="sm"
            variant="outline"
            onClick={() =>
              void links
                .update(link.id, { access: wanted })
                .then(() => setWanted(null))
            }
          >
            Change link
          </Button>
        </span>
      </div>
    ) : null,
  };
}

function LinkDetails({
  links,
  link,
  folderName,
  accessMenu,
}: {
  links: ShareLinks;
  link: ShareLink;
  folderName?: string;
  accessMenu: ReactNode;
}) {
  if (link.status !== "active")
    return <StoppedLink link={link} links={links} status={link.status} />;
  return (
    <>
      {accessMenu ? (
        <SettingLine className="sm:hidden">
          People can
          {accessMenu}
        </SettingLine>
      ) : null}
      <div className="flex gap-2">
        <Input
          aria-label="Link"
          className="min-w-0 flex-1 text-muted-foreground"
          readOnly
          value={link.shareUrl}
          onFocus={(event) => event.currentTarget.select()}
        />
        <LinkQrCode name={folderName} url={link.shareUrl} />
        <CopyButton copy={() => copyText(link.shareUrl)} thing="link" />
      </div>
      <ShareLinkSettings folderName={folderName} link={link} links={links} />
      <div>
        <Button
          className="-ms-2.5"
          disabled={links.busy}
          size="sm"
          variant="ghost-destructive"
          onClick={() => void links.turnOff(link.id)}
        >
          <Link2Off aria-hidden />
          Turn off
        </Button>
      </div>
    </>
  );
}

function LinkRow({
  links,
  link,
  name,
  folderName,
  open,
  onToggle,
}: {
  links: ShareLinks;
  link: ShareLink;
  name: string;
  folderName?: string;
  open: boolean;
  onToggle: () => void;
}) {
  const { access, pick, warning } = useAccessChange(links, link);
  const active = link.status === "active";
  const accessMenu = (variant: "ghost-muted" | "outline") =>
    links.folder ? (
      <AccessMenu
        busy={links.busy}
        render={<Button size="sm" variant={variant} />}
        value={access}
        onPick={pick}
      />
    ) : null;
  return (
    <li
      className={cn(
        "rounded-xl border border-border transition-colors duration-150",
        open && "bg-foreground/2",
      )}
    >
      <div className="flex items-center gap-1 p-2 ps-3">
        <button
          aria-expanded={open}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg py-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
          type="button"
          onClick={onToggle}
        >
          <AccessIcon access={access} off={!active} />
          <span className="grid min-w-0 gap-0.5">
            <span className="truncate text-body font-medium">{name}</span>
            <span className="truncate text-label text-muted-foreground">
              <LinkFacts link={link} />
            </span>
          </span>
        </button>
        {active ? (
          <>
            <span className="max-sm:hidden">{accessMenu("ghost-muted")}</span>
            <CopyButton
              compact
              copy={() => copyText(link.shareUrl)}
              thing="link"
            />
          </>
        ) : null}
        <Button
          aria-expanded={open}
          aria-label={`Settings of ${name}`}
          className="group"
          size="icon"
          variant="ghost-muted"
          onClick={onToggle}
        >
          <ChevronDown
            aria-hidden
            className="transition-transform duration-150 group-aria-expanded:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      </div>
      {warning}
      <Collapsible open={open}>
        <CollapsiblePanel>
          <div className="mx-3 grid gap-2 border-t border-border py-3">
            <LinkDetails
              accessMenu={accessMenu("outline")}
              folderName={folderName}
              link={link}
              links={links}
            />
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

/** Every link of one file or folder in one list. A row opens in place. */
export function ShareDialog({
  name,
  initialShares,
  only,
  onClose,
  ...target
}: ShareTarget & {
  /** Shown in the title. */
  name?: string;
  initialShares: ShareLinkSummary[];
  /** Just this one link, from a list of links. */
  only?: boolean;
  onClose: () => void;
}) {
  const [openId, setOpenId] = useState(
    initialShares.length === 1 ? initialShares[0]!.id : null,
  );
  const opener = useRef(document.activeElement);
  const close = () => {
    onClose();
    requestAnimationFrame(() => {
      if (opener.current instanceof HTMLElement) opener.current.focus();
    });
  };
  const links = useShareLinks(target, initialShares, only ? close : undefined);
  const empty = links.links.length === 0;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="sm:max-w-148">
        <DialogHeader>
          <DialogTitle className="truncate pe-8">
            {name ? `Share "${name}"` : "Share"}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {empty ? (
            <FirstLink links={links} onMade={setOpenId} />
          ) : (
            <ul className="m-0 grid list-none gap-2 p-0">
              {links.links.map((link, index) => (
                <LinkRow
                  folderName={name}
                  key={link.id}
                  link={link}
                  links={links}
                  name={link.label || `Link ${index + 1}`}
                  open={openId === link.id}
                  onToggle={() =>
                    setOpenId(openId === link.id ? null : link.id)
                  }
                />
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {empty || only ? null : <AddLink links={links} onMade={setOpenId} />}
          <Button variant="outline" onClick={close}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
