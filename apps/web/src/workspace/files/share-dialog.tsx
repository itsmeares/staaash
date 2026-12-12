import { useEffect, useRef, useState } from "react";
import { Check, Copy, Link2Off } from "lucide-react";
import type { ShareAccess, ShareSenderName } from "@staaash/db/client";
import { toast } from "@staaash/ui/components/toast";

import { Button } from "@staaash/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@staaash/ui/components/dialog";
import { Input } from "@staaash/ui/components/input";
import {
  InputGroup,
  InputGroupInput,
} from "@staaash/ui/components/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@staaash/ui/components/select";
import { Switch } from "@staaash/ui/components/switch";
import { Textarea } from "@staaash/ui/components/textarea";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@staaash/ui/components/toggle-group";
import { BYTES, UnitField } from "@staaash/ui/components/unit-field";
import { useTime } from "@/components/time-provider";
import { formatDateTime, formatRelativeTime } from "@/lib/time";
import { getBrowserTimeZone } from "@staaash/config/time-zone";
import { confirmAction } from "@/components/confirm-dialog";
import type { ShareLinkSummary as ServerShareLinkSummary } from "@/server/sharing";
import type { ManagedShareView } from "@/server/sharing/mutation-response";
import { copyText } from "@/lib/clipboard";
import type { Plain } from "@/lib/plain";

type ShareLinkSummary = Plain<ServerShareLinkSummary>;

type UploadSettings = {
  uploadTitle: string | null;
  uploadNote: string | null;
  senderName: ShareSenderName;
  uploadLimitBytes: number | null;
};

type DialogShare = UploadSettings & {
  id: string;
  shareUrl: string;
  hasPassword: boolean;
  downloadDisabled: boolean;
  access: ShareAccess;
  receivedFiles: number;
  receivedBytes: number;
  lastReceivedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  status: "active" | "expired" | "revoked";
};

const fromView = (
  s: ShareLinkSummary | ManagedShareView,
): Omit<DialogShare, "shareUrl" | "status"> => ({
  id: s.id,
  hasPassword: s.hasPassword,
  downloadDisabled: s.downloadDisabled,
  access: s.access,
  uploadTitle: s.uploadTitle,
  uploadNote: s.uploadNote,
  senderName: s.senderName,
  uploadLimitBytes: s.uploadLimitBytes,
  receivedFiles: s.receivedFiles,
  receivedBytes: s.receivedBytes,
  lastReceivedAt: s.lastReceivedAt ? new Date(s.lastReceivedAt) : null,
  expiresAt: new Date(s.expiresAt),
  revokedAt: s.revokedAt ? new Date(s.revokedAt) : null,
});

function fromSummary(s: ShareLinkSummary): DialogShare {
  return {
    ...fromView(s),
    shareUrl: s.shareUrl,
    status: s.status as "active" | "expired" | "revoked",
  };
}

function fromMutation(
  share: ManagedShareView,
  fallbackShareUrl: string,
): DialogShare {
  return {
    ...fromView(share),
    shareUrl: share.shareUrl ?? fallbackShareUrl,
    status: share.status,
  };
}

/** What an upload link has taken in: "12 files received, last 2 hours ago". */
export const receivedText = (
  {
    receivedFiles,
    lastReceivedAt,
  }: { receivedFiles: number; lastReceivedAt: Date | string | null },
  now: Date,
  timeZone: string,
) =>
  receivedFiles && lastReceivedAt
    ? `${receivedFiles} ${receivedFiles === 1 ? "file" : "files"}, last ${formatRelativeTime(lastReceivedAt, now, timeZone, "long").toLowerCase()}`
    : "Nothing received yet";

const ACCESS_OPTIONS: { value: ShareAccess; label: string; hint: string }[] = [
  {
    value: "view",
    label: "View",
    hint: "People with the link see the folder and what is in it.",
  },
  {
    value: "upload",
    label: "Upload only",
    hint: "People with the link send files. They never see what is in the folder.",
  },
];

const SENDER_NAME_OPTIONS: { value: ShareSenderName; label: string }[] = [
  { value: "off", label: "Don't ask" },
  { value: "optional", label: "Optional" },
  { value: "required", label: "Required" },
];

function toLocalDateString(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toLocalTimeString(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------

const EXPIRY_OPTIONS = [
  { value: "7", label: "In 7 days" },
  { value: "30", label: "In 30 days" },
  { value: "90", label: "In 90 days" },
  { value: "365", label: "In 1 year" },
  { value: "pick", label: "Pick a date" },
];

type ShareDialogProps = {
  /** Shown in the title. */
  name?: string;
  targetType: "file" | "folder";
  targetId: string;
  initialShare: ShareLinkSummary | null;
  onClose: () => void;
};

// fallow-ignore-next-line complexity
export function ShareDialog({
  name,
  targetType,
  targetId,
  initialShare,
  onClose,
}: ShareDialogProps) {
  const [dialogShare, setDialogShare] = useState<DialogShare | null>(() =>
    initialShare ? fromSummary(initialShare) : null,
  );
  const [isBusy, setIsBusy] = useState(false);
  const [access, setAccess] = useState<ShareAccess>("view");
  const { now, timeZone, clock } = useTime();
  const [copied, setCopied] = useState(false);
  const [passwordValue, setPasswordValue] = useState("");
  const [showPasswordField, setShowPasswordField] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);

  // Custom expiry state — kept in sync with dialogShare.expiresAt
  const [customDate, setCustomDate] = useState("");
  const [customTime, setCustomTime] = useState("");

  useEffect(() => {
    const opener = document.activeElement;
    openerRef.current = opener instanceof HTMLElement ? opener : null;
  }, []);

  const closeAndRestoreFocus = () => {
    onClose();
    requestAnimationFrame(() => openerRef.current?.focus());
  };

  // Sync custom date/time when share changes
  useEffect(() => {
    if (dialogShare?.expiresAt) {
      setCustomDate(toLocalDateString(dialogShare.expiresAt));
      setCustomTime(toLocalTimeString(dialogShare.expiresAt));
    }
  }, [dialogShare?.id, dialogShare?.expiresAt.getTime()]);

  // ---------------------------------------------------------------------------
  // API helper
  // ---------------------------------------------------------------------------

  const callApi = async (
    url: string,
    body: Record<string, unknown>,
  ): Promise<ManagedShareView | null> => {
    setIsBusy(true);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        share?: ManagedShareView;
      };
      if (!res.ok) {
        toast.error(data.error ?? "Something went wrong");
        return null;
      }
      return data.share ?? null;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Something went wrong");
      return null;
    } finally {
      setIsBusy(false);
    }
  };

  const applyResult = (result: ManagedShareView, successMsg?: string) => {
    setDialogShare(fromMutation(result, dialogShare?.shareUrl ?? ""));
    if (successMsg) toast.success(successMsg);
  };

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  const createLink = async () => {
    const result = await callApi("/api/shares", {
      targetType,
      [targetType === "file" ? "fileId" : "folderId"]: targetId,
      access,
    });
    if (result) applyResult(result, "Link created");
  };

  // A new address, so nobody holding the old link gets the new access.
  const changeAccess = async (next: ShareAccess) => {
    if (!dialogShare || next === dialogShare.access) return;
    const ok = await confirmAction({
      title:
        next === "upload"
          ? "Make it upload only?"
          : "Let people see the folder?",
      description: dialogShare.hasPassword
        ? "This makes a new link. The current one stops working, and its password is removed."
        : "This makes a new link. The current one stops working.",
      confirmLabel: "Make new link",
    });
    if (!ok) return;
    const result = await callApi("/api/shares", {
      targetType,
      folderId: targetId,
      access: next,
      expiresAt: dialogShare.expiresAt.toISOString(),
      downloadDisabled: dialogShare.downloadDisabled,
      uploadTitle: dialogShare.uploadTitle,
      uploadNote: dialogShare.uploadNote,
      senderName: dialogShare.senderName,
      uploadLimitBytes: dialogShare.uploadLimitBytes,
    });
    if (result) {
      setPasswordOn(false);
      applyResult(result, "New link made");
    }
  };

  const saveUploadSettings = async (patch: Partial<UploadSettings>) => {
    if (!dialogShare) return;
    const result = await callApi(`/api/shares/${dialogShare.id}/update`, {
      expiresAt: dialogShare.expiresAt.toISOString(),
      downloadDisabled: dialogShare.downloadDisabled,
      ...patch,
    });
    if (result) applyResult(result);
  };

  const reissueLink = async () => {
    if (!dialogShare) return;
    const result = await callApi("/api/shares", {
      mode: "reissue",
      shareId: dialogShare.id,
    });
    if (result) applyResult(result, "Link reissued");
  };

  // Set expiry to N days from now
  const setExpiryPreset = async (days: number) => {
    if (!dialogShare) return;
    const newExpiry = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const result = await callApi(`/api/shares/${dialogShare.id}/update`, {
      expiresAt: newExpiry.toISOString(),
      downloadDisabled: dialogShare.downloadDisabled,
    });
    if (result) applyResult(result, "Expiry updated");
  };

  const saveCustomExpiry = async () => {
    if (!dialogShare || !customDate) return;
    const combined = new Date(`${customDate}T${customTime || "00:00"}`);
    if (isNaN(combined.getTime()) || combined <= new Date()) {
      toast.error("Choose a future date and time");
      return;
    }
    const result = await callApi(`/api/shares/${dialogShare.id}/update`, {
      expiresAt: combined.toISOString(),
      downloadDisabled: dialogShare.downloadDisabled,
    });
    if (result) applyResult(result, "Expiry updated");
  };

  const toggleDownloads = async () => {
    if (!dialogShare) return;
    const newVal = !dialogShare.downloadDisabled;
    const result = await callApi(`/api/shares/${dialogShare.id}/update`, {
      expiresAt: dialogShare.expiresAt.toISOString(),
      downloadDisabled: newVal,
    });
    if (result) {
      applyResult(result);
      newVal
        ? toast.error("Downloads disabled")
        : toast.success("Downloads enabled");
    }
  };

  const handleSetPassword = async () => {
    if (!dialogShare || passwordValue.trim().length < 4) return;
    const result = await callApi(`/api/shares/${dialogShare.id}/password`, {
      password: passwordValue,
    });
    if (result) {
      applyResult(result, "Password set");
      setPasswordValue("");
      setShowPasswordField(false);
    }
  };

  const handleClearPassword = async () => {
    if (!dialogShare) return;
    const result = await callApi(`/api/shares/${dialogShare.id}/password`, {
      clear: true,
    });
    if (result) {
      applyResult(result);
      toast.error("Password removed");
      setShowPasswordField(false);
    }
  };

  const revokeLink = async () => {
    if (!dialogShare) return;
    const result = await callApi(`/api/shares/${dialogShare.id}/revoke`, {});
    if (result) {
      applyResult(result);
      toast.error("Link revoked");
    }
  };

  const copyUrl = async () => {
    if (!dialogShare?.shareUrl) return;
    try {
      await copyText(dialogShare.shareUrl);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = dialogShare.shareUrl;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    toast.success("Link copied");
    setTimeout(() => setCopied(false), 2000);
  };

  const isActive = dialogShare?.status === "active";
  const isInactive = dialogShare !== null && dialogShare.status !== "active";
  const [pickingDate, setPickingDate] = useState(false);
  const [passwordOn, setPasswordOn] = useState(false);

  const turnOff = async () => {
    const ok = await confirmAction({
      title: "Turn off this link?",
      description: "Anyone who has it can't open it any more.",
      confirmLabel: "Turn off",
      destructive: true,
    });
    if (ok) await revokeLink();
  };

  const row =
    "flex min-h-13 items-center gap-3 border-t border-border px-3.5 py-2 first:border-t-0";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeAndRestoreFocus();
      }}
    >
      <DialogContent className="sm:max-w-110">
        <DialogHeader>
          <DialogTitle className="truncate pe-8">
            {name ? `Share "${name}"` : "Share"}
          </DialogTitle>
        </DialogHeader>

        <div className="grid gap-4 px-6 pb-2">
          {!dialogShare ? (
            <>
              {targetType === "folder" ? (
                <AccessChoice value={access} onChange={setAccess} />
              ) : null}
              <Button onClick={createLink} disabled={isBusy}>
                {isBusy ? "Creating…" : "Create link"}
              </Button>
            </>
          ) : null}

          {isActive && dialogShare ? (
            <>
              <div className="flex items-center gap-2">
                <InputGroup className="min-w-0 flex-1">
                  <InputGroupInput
                    aria-label="Link"
                    className="text-muted-foreground"
                    readOnly
                    value={dialogShare.shareUrl}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </InputGroup>
                <Button onClick={copyUrl}>
                  {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
                  {copied ? "Copied" : "Copy link"}
                </Button>
              </div>

              {targetType === "folder" ? (
                <AccessChoice
                  disabled={isBusy}
                  value={dialogShare.access}
                  onChange={(next) => void changeAccess(next)}
                />
              ) : null}

              {dialogShare.access === "upload" ? (
                <p className="m-0 text-label text-muted-foreground">
                  {receivedText(dialogShare, now, timeZone)}
                </p>
              ) : null}

              <div className="overflow-hidden rounded-xl border border-border">
                <div className={row}>
                  <span className="grid flex-1 gap-0.5">
                    <span className="text-body font-medium">Expires</span>
                    <span className="text-label text-muted-foreground tabular-nums">
                      {/* The browser's zone, like the date and time fields. */}
                      {formatDateTime(
                        dialogShare.expiresAt,
                        getBrowserTimeZone(),
                        clock,
                      )}
                    </span>
                  </span>
                  <Select
                    value={null}
                    onValueChange={(value) => {
                      if (value === "pick") setPickingDate(true);
                      else if (value) void setExpiryPreset(Number(value));
                    }}
                  >
                    <SelectTrigger
                      aria-label="Change expiry"
                      className="w-36"
                      size="sm"
                    >
                      <SelectValue placeholder="Change" />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      {EXPIRY_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {pickingDate ? (
                  <div className={row}>
                    <Input
                      aria-label="Expiry date"
                      className="min-w-0 flex-1"
                      disabled={isBusy}
                      size="sm"
                      type="date"
                      value={customDate}
                      onChange={(e) => setCustomDate(e.target.value)}
                    />
                    <Input
                      aria-label="Expiry time"
                      className="w-28 shrink-0"
                      disabled={isBusy}
                      size="sm"
                      type="time"
                      value={customTime}
                      onChange={(e) => setCustomTime(e.target.value)}
                    />
                    <Button
                      disabled={isBusy || !customDate}
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        await saveCustomExpiry();
                        setPickingDate(false);
                      }}
                    >
                      Set
                    </Button>
                  </div>
                ) : null}
                {dialogShare.access === "view" ? (
                  <label className={row}>
                    <span className="grid flex-1 gap-0.5">
                      <span className="text-body font-medium">
                        Allow downloads
                      </span>
                      {dialogShare.downloadDisabled ? (
                        <span className="text-label text-muted-foreground">
                          Photos, videos, music, PDFs and text still open in the
                          browser.
                        </span>
                      ) : null}
                    </span>
                    <Switch
                      checked={!dialogShare.downloadDisabled}
                      disabled={isBusy}
                      onCheckedChange={toggleDownloads}
                    />
                  </label>
                ) : (
                  <UploadSettingsRows
                    disabled={isBusy}
                    folderName={name}
                    rowClassName={row}
                    share={dialogShare}
                    onSave={saveUploadSettings}
                  />
                )}
                <label className={row}>
                  <span className="flex-1 text-body font-medium">Password</span>
                  <Switch
                    checked={dialogShare.hasPassword || passwordOn}
                    disabled={isBusy}
                    onCheckedChange={(on) => {
                      if (on) setPasswordOn(true);
                      else {
                        setPasswordOn(false);
                        if (dialogShare.hasPassword) void handleClearPassword();
                      }
                    }}
                  />
                </label>
                {passwordOn ||
                (dialogShare.hasPassword && showPasswordField) ? (
                  <div className={row}>
                    <Input
                      autoComplete="new-password"
                      autoFocus
                      className="flex-1"
                      disabled={isBusy}
                      placeholder="At least 4 characters"
                      size="sm"
                      type="password"
                      value={passwordValue}
                      onChange={(e) => setPasswordValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          void handleSetPassword().then(() =>
                            setPasswordOn(false),
                          );
                        }
                      }}
                    />
                    <Button
                      disabled={isBusy || passwordValue.trim().length < 4}
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void handleSetPassword().then(() =>
                          setPasswordOn(false),
                        )
                      }
                    >
                      Set
                    </Button>
                  </div>
                ) : dialogShare.hasPassword ? (
                  <div className={row}>
                    <span className="flex-1 text-label text-muted-foreground">
                      Visitors need the password to open it.
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setShowPasswordField(true)}
                    >
                      Change
                    </Button>
                  </div>
                ) : null}
              </div>
            </>
          ) : null}

          {isInactive && dialogShare ? (
            <div className="grid gap-3">
              <p className="m-0 text-body text-muted-foreground">
                {dialogShare.status === "revoked"
                  ? "This link is turned off."
                  : "This link has expired."}
              </p>
              <Button onClick={reissueLink} disabled={isBusy}>
                {isBusy ? "Making a new link…" : "Make a new link"}
              </Button>
            </div>
          ) : null}
        </div>

        <DialogFooter variant="bare">
          {isActive ? (
            <Button
              className="sm:me-auto"
              variant="ghost-destructive"
              onClick={() => void turnOff()}
            >
              <Link2Off aria-hidden />
              Turn off link
            </Button>
          ) : null}
          <Button variant="outline" onClick={closeAndRestoreFocus}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AccessChoice({
  value,
  disabled,
  onChange,
}: {
  value: ShareAccess;
  disabled?: boolean;
  onChange: (value: ShareAccess) => void;
}) {
  return (
    <div className="grid gap-2">
      <ToggleGroup
        aria-label="What people can do"
        className="w-full *:flex-1"
        disabled={disabled}
        size="sm"
        value={[value]}
        variant="outline"
        onValueChange={(next) => {
          const picked = next[0] as ShareAccess | undefined;
          if (picked) onChange(picked);
        }}
      >
        {ACCESS_OPTIONS.map((option) => (
          <ToggleGroupItem key={option.value} value={option.value}>
            {option.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <p className="m-0 text-label text-muted-foreground">
        {ACCESS_OPTIONS.find((option) => option.value === value)?.hint}
      </p>
    </div>
  );
}

/** An upload link's own settings, each saved as soon as it changes. */
function UploadSettingsRows({
  share,
  folderName,
  disabled,
  rowClassName,
  onSave,
}: {
  share: UploadSettings;
  folderName?: string;
  disabled: boolean;
  rowClassName: string;
  onSave: (patch: Partial<UploadSettings>) => Promise<void>;
}) {
  const [title, setTitle] = useState(share.uploadTitle ?? "");
  const [note, setNote] = useState(share.uploadNote ?? "");
  const [limit, setLimit] = useState(
    share.uploadLimitBytes === null ? "" : String(share.uploadLimitBytes),
  );
  const saveText = (key: "uploadTitle" | "uploadNote", value: string) => {
    if (value.trim() !== (share[key] ?? "")) void onSave({ [key]: value });
  };
  const saveLimit = () => {
    const next = limit === "" ? null : Number(limit);
    if (next !== share.uploadLimitBytes && (next === null || next > 0))
      void onSave({ uploadLimitBytes: next });
  };

  return (
    <>
      <div className={rowClassName}>
        <span className="flex-1 text-body font-medium">Ask for their name</span>
        <Select
          value={share.senderName}
          onValueChange={(value) => {
            if (value) void onSave({ senderName: value });
          }}
        >
          <SelectTrigger
            aria-label="Ask for their name"
            className="w-36"
            disabled={disabled}
            size="sm"
          >
            <SelectValue>
              {(value: ShareSenderName) =>
                SENDER_NAME_OPTIONS.find((option) => option.value === value)
                  ?.label
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            {SENDER_NAME_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <label className={rowClassName} htmlFor="upload-limit">
        <span className="flex-1 text-body font-medium">Size limit</span>
        <UnitField
          emptyUnit="GB"
          id="upload-limit"
          name="uploadLimitBytes"
          placeholder="No limit"
          units={BYTES}
          value={limit}
          onChange={setLimit}
          onCommit={saveLimit}
        />
      </label>
      <div className="grid gap-2 border-t border-border px-3.5 py-3">
        <label className="text-body font-medium" htmlFor="upload-title">
          Title
        </label>
        <Input
          id="upload-title"
          maxLength={120}
          placeholder={folderName}
          size="sm"
          value={title}
          onBlur={() => saveText("uploadTitle", title)}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") saveText("uploadTitle", title);
          }}
        />
        <label className="text-body font-medium" htmlFor="upload-note">
          Note
        </label>
        <Textarea
          id="upload-note"
          maxLength={1000}
          placeholder="What to send, and by when"
          rows={3}
          value={note}
          onBlur={() => saveText("uploadNote", note)}
          onChange={(event) => setNote(event.target.value)}
        />
      </div>
    </>
  );
}
