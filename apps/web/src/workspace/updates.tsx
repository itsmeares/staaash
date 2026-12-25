import {
  ExternalLink,
  RotateCw,
  Sparkle,
  TriangleAlert,
  Zap,
} from "lucide-react";
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { formatVersionLabel } from "@staaash/config/version";

import { DriveGlyph } from "@staaash/ui/drive-glyph";
import { useTime } from "@/components/time-provider";
import { Alert, AlertDescription } from "@staaash/ui/components/alert";
import { Button } from "@staaash/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@staaash/ui/components/dialog";
import { Tabs, TabsList, TabsTab } from "@staaash/ui/components/tabs";
import { toastManager } from "@staaash/ui/components/toast";
import { subscribeLive } from "@/lib/live-events";
import { formatDateTime, formatRelativeTime } from "@/lib/time";
import { checkForUpdatesNow } from "@/lib/update-check-client";

// Notes are opened rarely; the renderer loads when they are.
const MarkdownView = lazy(() => import("@/src/markdown-view"));
import { getUpdateStatusLabel, type UpdateState } from "@/lib/update-status";

type InstallKind = "windows" | "container";

const HOW_TO_UPDATE: Record<InstallKind, string> = {
  container: "Pull the new image to update.",
  windows: "Run the new Staaash-Server installer to update.",
};

type UpdatesContext = {
  /** Null for members: update news is for owners. */
  state: UpdateState | null;
  appVersion: string;
  nodeVersion: string;
  installKind: InstallKind;
  /** The owner's "Tell me about new versions" preference. */
  notify: boolean;
  openAbout: () => void;
  openNotes: () => void;
};

const Context = createContext<UpdatesContext | null>(null);

export const useUpdates = () => {
  const value = useContext(Context);
  if (!value)
    throw new Error("useUpdates must be used inside <UpdatesProvider>.");
  return value;
};

const TOLD_KEY = "staaash:update-told:";

const plainText = (markdown: string) =>
  markdown.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "");

/** The first sentence of the release summary, as plain text. */
const leadLine = (notes: string) => {
  const line = notes
    .split("\n")
    .filter((text) => !text.startsWith("#"))
    .map((text) => plainText(text.replace(/^[>*\-\s]+/, "")).trim())
    .find((text) => text.length > 12);
  if (!line) return null;
  return /^.+?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
};

// Release notes show whatever each release carries: name, date, link, notes.
// fallow-ignore-next-line complexity
function ReleaseNotesDialog({
  state,
  open,
  onOpenChange,
}: {
  state: UpdateState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const releases =
    state.missed.length > 0 ? state.missed : state.latest ? [state.latest] : [];
  const [version, setVersion] = useState(releases[0]?.version);
  const release =
    releases.find((entry) => entry.version === version) ?? releases[0];
  const { timeZone, clock } = useTime();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>What&apos;s new</DialogTitle>
          {state.missed.length > 1 ? (
            <DialogDescription>
              {state.missed.length} releases since{" "}
              {formatVersionLabel(state.currentVersion)}.
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel className="grid gap-4">
          {releases.length > 1 ? (
            <Tabs
              value={release?.version}
              onValueChange={(next) => setVersion(String(next))}
            >
              <TabsList
                aria-label="Releases"
                className="max-w-full overflow-x-auto"
              >
                {releases.map((entry) => (
                  <TabsTab key={entry.version} value={entry.version}>
                    {formatVersionLabel(entry.version)}
                  </TabsTab>
                ))}
              </TabsList>
            </Tabs>
          ) : null}
          {release ? (
            <article className="grid gap-3">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <h2 className="m-0 font-heading text-lg font-semibold">
                  {release.name ?? formatVersionLabel(release.version)}
                </h2>
                {release.publishedAt ? (
                  <span className="text-meta text-muted-foreground">
                    {formatDateTime(release.publishedAt, timeZone, clock)}
                  </span>
                ) : null}
              </div>
              {release.notes.trim() ? (
                <Suspense>
                  <MarkdownView
                    className="[&>:first-child]:mt-0"
                    text={release.notes}
                  />
                </Suspense>
              ) : (
                <p className="m-0 text-body text-muted-foreground">
                  No notes for this release.
                </p>
              )}
            </article>
          ) : (
            <p className="m-0 text-body text-muted-foreground">
              No releases checked yet.
            </p>
          )}
        </DialogPanel>
        {release?.url ? (
          <DialogFooter>
            <Button
              render={<a href={release.url} rel="noreferrer" target="_blank" />}
              variant="outline"
            >
              <ExternalLink aria-hidden />
              Open on GitHub
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

// The About dialog shows a different line for every update state.
// fallow-ignore-next-line complexity
function AboutDialog({
  open,
  onOpenChange,
  onOpenNotes,
  onState,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenNotes: () => void;
  onState: (state: UpdateState) => void;
}) {
  const { state, appVersion, nodeVersion, installKind } = useUpdates();
  const { now, timeZone } = useTime();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checkNow = async () => {
    setChecking(true);
    setError(null);
    try {
      onState(await checkForUpdatesNow());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The check failed.");
    } finally {
      setChecking(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="flex-row items-center gap-3">
          <DriveGlyph className="w-9" />
          <div className="grid">
            <DialogTitle>Staaash</DialogTitle>
            <DialogDescription>
              {formatVersionLabel(appVersion)} · Node.js{" "}
              {nodeVersion.replace(/^v/, "")}
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogPanel className="grid gap-4">
          {state ? (
            state.status === "update-available" ? (
              <div className="grid gap-2 rounded-xl border border-primary/35 bg-primary/9 p-3.5">
                <p className="m-0 flex items-center gap-2 font-semibold">
                  <Zap aria-hidden className="size-4 text-primary-ink" />
                  {getUpdateStatusLabel(state)}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" onClick={onOpenNotes}>
                    What&apos;s new
                  </Button>
                  <span className="text-meta text-muted-foreground">
                    {HOW_TO_UPDATE[installKind]}
                  </span>
                </div>
              </div>
            ) : (
              <div className="grid gap-1 rounded-xl border border-border bg-hover p-3.5">
                <p className="m-0 font-semibold">
                  {getUpdateStatusLabel(state)}
                </p>
                {state.status === "up-to-date" ? (
                  <p className="m-0 text-meta text-muted-foreground">
                    {formatVersionLabel(appVersion)} is the latest release.
                  </p>
                ) : state.error ? (
                  <p className="m-0 text-meta text-muted-foreground">
                    {state.error}
                  </p>
                ) : null}
              </div>
            )
          ) : (
            <p className="m-0 text-meta text-muted-foreground">
              Your admin keeps Staaash up to date.
            </p>
          )}
          {state ? (
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-meta">
              <dt className="text-muted-foreground">Version</dt>
              <dd className="m-0 text-right">
                {formatVersionLabel(appVersion)}
              </dd>
              <dt className="text-muted-foreground">Channel</dt>
              <dd className="m-0 text-right">
                {state.channel === "rc" ? "Release candidates" : "Stable"}
              </dd>
              <dt className="text-muted-foreground">Last checked</dt>
              <dd className="m-0 text-right">
                {state.lastCheckedAt
                  ? formatRelativeTime(
                      state.lastCheckedAt,
                      now,
                      timeZone,
                      "long",
                    )
                  : "Not yet"}
              </dd>
            </dl>
          ) : null}
          {error ? (
            <p
              className="m-0 text-meta text-destructive-foreground"
              role="status"
            >
              {error}
            </p>
          ) : null}
        </DialogPanel>
        {state ? (
          <DialogFooter className="items-center sm:justify-between">
            <span className="text-meta text-muted-foreground">
              {state.enabled
                ? "Checks hourly and when Staaash starts"
                : "Checks are off"}
            </span>
            <Button
              disabled={checking || !state.enabled}
              loading={checking}
              size="sm"
              variant="outline"
              onClick={() => void checkNow()}
            >
              <RotateCw aria-hidden />
              Check now
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** The "- " lines under the release notes heading that contains `title`. */
const sectionItems = (notes: string, title: string) => {
  const lines = notes.split("\n");
  const start = lines.findIndex(
    (line) => line.startsWith("## ") && line.includes(title),
  );
  if (start === -1) return [];
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (line.startsWith("- ")) items.push(line.slice(2));
  }
  return items;
};

/**
 * The bold titles of the hand-written Highlights, or the generated New
 * features list until the highlights are added after publishing.
 */
const highlightsOf = (notes: string) => {
  const highlights = sectionItems(notes, "Highlights").flatMap((item) => {
    const title = /^\*\*(.+?)\.?\*\*/.exec(item)?.[1];
    return title ? [plainText(title)] : [];
  });
  if (highlights.length) return highlights;
  return sectionItems(notes, "New features").map((item) =>
    plainText(
      item.replace(/^\*\([^)]*\)\*\s*/, "").replace(/\s*\(#\d+\).*$/, ""),
    ),
  );
};

const SHOWN_HIGHLIGHTS = 5;

function Announcement({
  state,
  open,
  onOpenChange,
  onOpenNotes,
}: {
  state: UpdateState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenNotes: () => void;
}) {
  const { installKind } = useUpdates();
  const release = state.missed[0];
  if (!release) return null;
  const lead = leadLine(release.notes);
  const highlights = highlightsOf(release.notes);
  const upgradeNotes = sectionItems(release.notes, "Upgrade notes").length;
  const hidden = highlights.length - SHOWN_HIGHLIGHTS;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="flex-row items-center gap-3">
          <DriveGlyph className="w-9 shrink-0" />
          <div className="grid gap-1">
            <DialogTitle>
              {formatVersionLabel(release.version)} is out
            </DialogTitle>
            <DialogDescription>
              You&apos;re on {formatVersionLabel(state.currentVersion)}.{" "}
              {HOW_TO_UPDATE[installKind]}
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogPanel className="grid gap-4">
          {lead ? (
            <p className="m-0 line-clamp-2 text-body text-muted-foreground">
              {lead}
            </p>
          ) : null}
          {highlights.length ? (
            <ul className="m-0 grid list-none gap-2 p-0">
              {highlights.slice(0, SHOWN_HIGHLIGHTS).map((title) => (
                <li className="flex items-center gap-2.5 text-body" key={title}>
                  <Sparkle
                    aria-hidden
                    className="size-3.5 shrink-0 text-primary-ink"
                  />
                  {title}
                </li>
              ))}
              {hidden > 0 ? (
                <li className="ps-6 text-meta text-muted-foreground">
                  and {hidden} more
                </li>
              ) : null}
            </ul>
          ) : null}
          {upgradeNotes ? (
            <Alert variant="warning">
              <TriangleAlert aria-hidden />
              <AlertDescription>
                {upgradeNotes === 1
                  ? "One upgrade note. Read it"
                  : `${upgradeNotes} upgrade notes. Read them`}{" "}
                in What&apos;s new before you update.
              </AlertDescription>
            </Alert>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Later
          </Button>
          <Button
            onClick={() => {
              onOpenChange(false);
              onOpenNotes();
            }}
          >
            What&apos;s new
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Update news for owners: live state from the server, the About dialog, the
 * release notes viewer, and one notice per version: a toast for patch and
 * release-candidate releases, a short announcement for minor and major ones.
 */
export function UpdatesProvider({
  initialState,
  appVersion,
  nodeVersion,
  installKind,
  notify,
  children,
}: {
  initialState: UpdateState | null;
  appVersion: string;
  nodeVersion: string;
  installKind: InstallKind;
  notify: boolean;
  children: ReactNode;
}) {
  const [state, setState] = useState(initialState);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [announceOpen, setAnnounceOpen] = useState(false);
  const isOwner = initialState !== null;

  useEffect(() => {
    if (!isOwner) return;
    return subscribeLive("update", setState);
  }, [isOwner]);

  const newest =
    state?.status === "update-available" ? state.missed[0] : undefined;
  // The toast fires once per version, and only for patch and release candidate updates.
  // fallow-ignore-next-line complexity
  useEffect(() => {
    if (!notify || !newest || !state) return;
    const key = `${TOLD_KEY}${newest.version}`;
    if (window.localStorage.getItem(key)) return;
    // The announcement counts as seen once the owner closes it, so a reload
    // before then shows it again.
    if (state.kind === "major" || state.kind === "minor") {
      setAnnounceOpen(true);
      return;
    }
    window.localStorage.setItem(key, "1");
    toastManager.add({
      title: `${formatVersionLabel(newest.version)} is out`,
      description:
        state.kind === "prerelease"
          ? "A release candidate to try."
          : (leadLine(newest.notes) ?? "A small fix release."),
      type: "info",
      actionProps: {
        children: "What's new",
        onClick: () => setNotesOpen(true),
      },
    });
  }, [newest, notify, state]);

  return (
    <Context
      value={{
        state,
        appVersion,
        nodeVersion,
        installKind,
        notify,
        openAbout: () => setAboutOpen(true),
        openNotes: () => setNotesOpen(true),
      }}
    >
      {children}
      <AboutDialog
        open={aboutOpen}
        onOpenChange={setAboutOpen}
        onOpenNotes={() => {
          setAboutOpen(false);
          setNotesOpen(true);
        }}
        onState={setState}
      />
      {state ? (
        <>
          <ReleaseNotesDialog
            key={state.missed[0]?.version ?? state.latest?.version}
            onOpenChange={setNotesOpen}
            open={notesOpen}
            state={state}
          />
          <Announcement
            onOpenChange={(next) => {
              if (!next && newest)
                window.localStorage.setItem(
                  `${TOLD_KEY}${newest.version}`,
                  "1",
                );
              setAnnounceOpen(next);
            }}
            onOpenNotes={() => setNotesOpen(true)}
            open={announceOpen}
            state={state}
          />
        </>
      ) : null}
    </Context>
  );
}
