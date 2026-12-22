import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { ShareSenderName } from "@staaash/db/client";
import { getBrowserTimeZone } from "@staaash/config/time-zone";

import { useTime } from "@/components/time-provider";
import { formatDateTime } from "@/lib/time";
import { Button } from "@staaash/ui/components/button";
import { Input } from "@staaash/ui/components/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@staaash/ui/components/menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@staaash/ui/components/select";
import { Switch } from "@staaash/ui/components/switch";
import { Textarea } from "@staaash/ui/components/textarea";
import { toast } from "@staaash/ui/components/toast";
import { BYTES, UnitField } from "@staaash/ui/components/unit-field";
import { cn } from "@staaash/ui/utils";

import type { ShareLink, ShareLinks } from "./use-share-links";

type LinkProps = { links: ShareLinks; link: ShareLink };

const DAY_MS = 24 * 60 * 60 * 1000;
const LIFETIMES = [
  { days: 7, label: "In 7 days" },
  { days: 30, label: "In 30 days" },
  { days: 90, label: "In 90 days" },
  { days: 365, label: "In 1 year" },
];
const MIN_PASSWORD = 4;
const ASKS: Record<ShareSenderName, string> = {
  off: "No",
  optional: "Optional",
  required: "Required",
};

/** One setting on one line: what it is, then its control. */
export function SettingLine({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-h-11 items-center justify-between gap-4 text-body",
        className,
      )}
    >
      {children}
    </div>
  );
}

const pad = (value: number) => String(value).padStart(2, "0");
const dateField = (date: Date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const timeField = (date: Date) =>
  `${pad(date.getHours())}:${pad(date.getMinutes())}`;

function DateFields({
  links,
  link,
  onDone,
}: LinkProps & { onDone: () => void }) {
  const until = new Date(link.expiresAt);
  const [date, setDate] = useState(dateField(until));
  const [time, setTime] = useState(timeField(until));
  const save = async () => {
    const picked = new Date(`${date}T${time || "00:00"}`);
    if (!(picked.getTime() > Date.now())) {
      toast.error("Choose a future date and time");
      return;
    }
    if (await links.update(link.id, { expiresAt: picked.toISOString() }))
      onDone();
  };
  return (
    <form
      className="flex gap-2 pb-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Input
        aria-label="End date"
        autoFocus
        className="min-w-0 flex-1"
        size="sm"
        type="date"
        value={date}
        onChange={(event) => setDate(event.target.value)}
      />
      <Input
        aria-label="End time"
        className="w-28 shrink-0"
        size="sm"
        type="time"
        value={time}
        onChange={(event) => setTime(event.target.value)}
      />
      <Button
        disabled={links.busy || !date}
        size="sm"
        type="submit"
        variant="outline"
      >
        Set
      </Button>
    </form>
  );
}

function ExpiryLine({ links, link }: LinkProps) {
  const { clock } = useTime();
  const [picking, setPicking] = useState(false);
  return (
    <>
      <SettingLine>
        Open until
        <Menu>
          <MenuTrigger render={<Button size="sm" variant="outline" />}>
            {/* The browser's zone, like the date and time fields. */}
            {formatDateTime(link.expiresAt, getBrowserTimeZone(), clock)}
            <ChevronDown aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-40">
            {LIFETIMES.map(({ days, label }) => (
              <MenuItem
                key={days}
                onClick={() => {
                  setPicking(false);
                  void links.update(link.id, {
                    expiresAt: new Date(
                      Date.now() + days * DAY_MS,
                    ).toISOString(),
                  });
                }}
              >
                {label}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem onClick={() => setPicking(true)}>Pick a date</MenuItem>
          </MenuPopup>
        </Menu>
      </SettingLine>
      {picking ? (
        <DateFields
          link={link}
          links={links}
          onDone={() => setPicking(false)}
        />
      ) : null}
    </>
  );
}

function PasswordLine({ links, link }: LinkProps) {
  const [typing, setTyping] = useState(false);
  const [password, setPassword] = useState("");
  const done = () => {
    setTyping(false);
    setPassword("");
  };
  const tooShort = password.trim().length < MIN_PASSWORD;
  return (
    <>
      <SettingLine>
        <label className="flex-1" htmlFor={`password-${link.id}`}>
          Password
        </label>
        {link.hasPassword && !typing ? (
          <Button size="sm" variant="ghost" onClick={() => setTyping(true)}>
            Change
          </Button>
        ) : null}
        <Switch
          checked={link.hasPassword || typing}
          id={`password-${link.id}`}
          onCheckedChange={(on) => {
            if (on) setTyping(true);
            else {
              done();
              // One still being saved would come back on without this.
              if (link.hasPassword || links.busy)
                void links.setPassword(link.id, null);
            }
          }}
        />
      </SettingLine>
      {typing ? (
        <form
          className="flex gap-2 pb-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!tooShort)
              void links
                .setPassword(link.id, password)
                .then((saved) => saved && done());
          }}
        >
          <Input
            aria-label="New password"
            autoComplete="new-password"
            autoFocus
            className="min-w-0 flex-1"
            placeholder={`At least ${MIN_PASSWORD} characters`}
            size="sm"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <Button
            disabled={links.busy || tooShort}
            size="sm"
            type="submit"
            variant="outline"
          >
            Set
          </Button>
        </form>
      ) : null}
    </>
  );
}

/** Text saved when the field is left. */
const useSavedText = (saved: string | null, save: (text: string) => void) => {
  const [text, setText] = useState(saved ?? "");
  return {
    value: text,
    onChange: (event: { target: { value: string } }) =>
      setText(event.target.value),
    onBlur: () => {
      if (text.trim() !== (saved ?? "")) save(text.trim());
    },
  };
};

const leaveOnEnter = (event: React.KeyboardEvent<HTMLInputElement>) => {
  if (event.key === "Enter") event.currentTarget.blur();
};

function UploadLines({
  links,
  link,
  folderName,
}: LinkProps & { folderName?: string }) {
  const title = useSavedText(
    link.uploadTitle,
    (uploadTitle) => void links.update(link.id, { uploadTitle }),
  );
  const note = useSavedText(
    link.uploadNote,
    (uploadNote) => void links.update(link.id, { uploadNote }),
  );
  const [limit, setLimit] = useState(String(link.uploadLimitBytes ?? ""));
  return (
    <>
      <SettingLine>
        Ask for their name
        <Select
          value={link.senderName}
          onValueChange={(senderName) => {
            if (senderName) void links.update(link.id, { senderName });
          }}
        >
          <SelectTrigger
            aria-label="Ask for their name"
            className="w-32"
            size="sm"
          >
            <SelectValue>{(value: ShareSenderName) => ASKS[value]}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            {Object.entries(ASKS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingLine>
      <SettingLine>
        <label className="shrink-0" htmlFor={`limit-${link.id}`}>
          Size limit
        </label>
        <span className="flex w-52 justify-end">
          <UnitField
            emptyUnit="GB"
            id={`limit-${link.id}`}
            name="uploadLimitBytes"
            placeholder="No limit"
            units={BYTES}
            value={limit}
            onChange={setLimit}
            onCommit={(value) => {
              const next = value === "" ? null : Number(value);
              if (next !== link.uploadLimitBytes && (next === null || next > 0))
                void links.update(link.id, { uploadLimitBytes: next });
            }}
          />
        </span>
      </SettingLine>
      {link.access === "upload" ? (
        <SettingLine>
          <label className="shrink-0" htmlFor={`title-${link.id}`}>
            Title on the page
          </label>
          <Input
            className="w-52"
            id={`title-${link.id}`}
            maxLength={120}
            placeholder={folderName}
            size="sm"
            {...title}
            onKeyDown={leaveOnEnter}
          />
        </SettingLine>
      ) : null}
      <label className="grid gap-2 pt-2.5 pb-1 text-body">
        Note on the page
        <Textarea
          maxLength={1000}
          placeholder="What to send, and by when"
          rows={2}
          {...note}
        />
      </label>
    </>
  );
}

/** Everything one link can be set to, each saved as it changes. */
export function ShareLinkSettings({
  links,
  link,
  folderName,
}: LinkProps & { folderName?: string }) {
  const label = useSavedText(
    link.label,
    (text) => void links.update(link.id, { label: text || null }),
  );
  return (
    <div className="grid gap-0.5">
      <SettingLine>
        <label className="shrink-0" htmlFor={`label-${link.id}`}>
          Name
        </label>
        <Input
          className="w-52"
          id={`label-${link.id}`}
          maxLength={60}
          placeholder="Only you see this"
          size="sm"
          {...label}
          onKeyDown={leaveOnEnter}
        />
      </SettingLine>
      <ExpiryLine link={link} links={links} />
      <PasswordLine link={link} links={links} />
      {link.access === "upload" ? null : (
        <SettingLine>
          <label
            className="grid flex-1 gap-0.5"
            htmlFor={`downloads-${link.id}`}
          >
            Allow downloads
            {link.downloadDisabled ? (
              <span className="text-label text-muted-foreground">
                Photos, videos, music, PDFs and text still open in the browser.
              </span>
            ) : null}
          </label>
          <Switch
            checked={!link.downloadDisabled}
            id={`downloads-${link.id}`}
            onCheckedChange={(on) =>
              void links.update(link.id, { downloadDisabled: !on })
            }
          />
        </SettingLine>
      )}
      {link.access === "view" ? null : (
        <UploadLines folderName={folderName} link={link} links={links} />
      )}
    </div>
  );
}
