import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  cancelInRequest,
  createTransferStore,
  headline,
  refillPlaces,
  summarize,
  timeLeft,
  type TransferFile,
} from "@/lib/transfers/transfer-list";
import {
  markSessionsAlive,
  readUnfinishedUploads,
} from "@/lib/transfers/unfinished-uploads";
import { summarizeDownloads } from "@/src/workspace/desktop-downloads";
import type { BrowserDownload } from "@staaash/config/desktop-downloads";

const upload = (
  key: string,
  status: TransferFile["status"],
  size = 100,
  sentBytes = status === "sent" ? size : 0,
): TransferFile => ({
  key,
  name: key,
  file: { size } as File,
  status,
  sentBytes,
});

const download = (patch: Partial<BrowserDownload> = {}): BrowserDownload => ({
  id: "download",
  name: "Archive.zip",
  mimeType: "application/zip",
  receivedBytes: 40,
  totalBytes: 100,
  state: "downloading",
  canResume: false,
  ...patch,
});

it("keeps unknown-size downloads indeterminate instead of showing a false percent", () => {
  const summary = summarizeDownloads([
    download(),
    download({ totalBytes: null, receivedBytes: 200 }),
  ]);
  expect(summary.active).toHaveLength(2);
  expect(summary.percent).toBeNull();
});

it("does not let completed and failed downloads inflate active progress", () => {
  const summary = summarizeDownloads([
    download(),
    download({ state: "completed", receivedBytes: 100 }),
    download({ state: "failed", receivedBytes: 90 }),
    download({ state: "cancelled", receivedBytes: 80 }),
  ]);
  expect(summary.percent).toBe(40);
  expect(summary.completed).toHaveLength(1);
  expect(summary.failed).toHaveLength(1);
  expect(summary.cancelled).toHaveLength(1);
});

describe("summarize", () => {
  it("counts finished bytes as sent and leaves failed uploads out", () => {
    const summary = summarize([
      upload("a", "sent"),
      upload("b", "sending", 300, 100),
      upload("c", "failed", 1000),
    ]);
    expect(summary).toMatchObject({ count: 2, percent: 50, busy: true });
    expect(headline(summary)).toBe("Uploading 2 of 2");
  });

  it("moves on past files that are sent but not confirmed yet", () => {
    const summary = summarize([
      upload("a", "sending", 100, 100),
      upload("b", "sending", 100, 100),
      upload("c", "sending", 100, 10),
      upload("d", "waiting"),
    ]);
    expect(headline(summary)).toBe("Uploading 3 of 4");
  });

  it("says what worked and what failed", () => {
    const ended = (sent: number, failed: number) =>
      headline(
        summarize([
          ...Array.from({ length: sent }, (_, id) => upload(`s${id}`, "sent")),
          ...Array.from({ length: failed }, (_, id) =>
            upload(`f${id}`, "failed"),
          ),
        ]),
      );
    expect(ended(114, 6)).toBe("114 uploaded, 6 failed");
    expect(ended(0, 6)).toBe("6 files didn't upload");
    expect(ended(1, 0)).toBe("1 file uploaded");
    expect(summarize([upload("a", "failed", 1000)]).totalBytes).toBe(1000);
  });
});

it("rounds the time left so it does not flicker", () => {
  expect([1, 11, 55, 56, 90, 3_600, 90_000].map(timeLeft)).toEqual([
    "Almost done",
    "15 seconds left",
    "55 seconds left",
    "1 minute left",
    "2 minutes left",
    "1 hour left",
    "1 day left",
  ]);
});

describe("cancelInRequest", () => {
  const sending = [
    upload("a", "sending", 100, 100),
    upload("b", "sending", 100, 40),
  ];
  const sent = sending.map((file) => ({ ...file, sentBytes: 100 }));
  const cancel = (
    files: Parameters<typeof cancelInRequest>[0],
    keys: string[],
    isGroup: boolean,
    sentBefore?: boolean,
  ) => cancelInRequest(files, new Set(keys), isGroup, sentBefore);

  it("lets a group carry on when only one of its files is cancelled", () => {
    expect(cancel(sending, ["a"], true)).toBe("carry on");
    expect(cancel(sending, ["a", "b"], true)).toBe("stop");
    expect(cancel(sent, ["a", "b"], true)).toBe("carry on");
    // Sent again after a lost reply: the server may have both already.
    expect(cancel(sending, ["a", "b"], true, true)).toBe("carry on");
  });

  it("stops a group before a cancelled replacement can land", () => {
    const replacing = sending.map((file) => ({ ...file, replace: {} }));
    expect(cancel(replacing, ["a"], true)).toBe("stop");
  });

  it("says a lone file may still be saved after its last byte", () => {
    expect(cancel([sending[1]!], ["b"], false)).toBe("stop");
    expect(cancel([sent[1]!], ["b"], false)).toBe("stop, may be saved");
  });
});

describe("refillPlaces", () => {
  it("keeps a moving file in its place and refills only the free ones", () => {
    const files = [
      upload("a", "sent"),
      upload("b", "sending", 100, 50),
      upload("c", "sending", 100, 100),
      upload("d", "sending", 100, 10),
      upload("e", "waiting"),
      upload("f", "waiting"),
    ];
    expect(refillPlaces(["a", "b", "c", "e"], files)).toEqual([
      "d",
      "b",
      "c",
      "e",
    ]);
  });

  it("gives a cancelled file's place away and never shows one file twice", () => {
    const files = ["b", "c", "d", "e", "f"].map((key) =>
      upload(key, "waiting"),
    );
    const places = refillPlaces(["a", "b", "c", "d"], files);
    expect(places).toEqual(["e", "b", "c", "d"]);
  });

  it("keeps showing the last file when the others are cancelled", () => {
    const left = [upload("d", "sending", 100, 10)];
    expect(refillPlaces(["a", "b", "c", "d"], left)).toEqual(["d"]);
  });

  it("keeps the last files once everything is in", () => {
    const files = ["a", "b", "c", "d", "e"].map((key) => upload(key, "sent"));
    expect(refillPlaces(["b", "c", "d", "e"], files)).toEqual([
      "b",
      "c",
      "d",
      "e",
    ]);
    expect(refillPlaces([], files)).toHaveLength(4);
  });
});

describe("createTransferStore", () => {
  afterEach(() => void vi.useRealTimers());

  it("tells the screen a few times a second, however often files change", () => {
    vi.useFakeTimers();
    const store = createTransferStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.set([upload("a", "sending", 1000)]);
    for (let sentBytes = 1; sentBytes <= 500; sentBytes += 1) {
      store.patch(["a"], () => ({ sentBytes }));
    }
    expect(listener).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(200);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.snapshot()[0]!.sentBytes).toBe(500);
  });
});

describe("unfinished uploads", () => {
  afterEach(() => void vi.unstubAllGlobals());

  it("leaves out a file another tab is still sending", () => {
    const items = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return items.size;
      },
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    });
    const key = "staaash:upload-session:folder:Boat.mov:40:1";
    items.set(key, JSON.stringify({ sessionId: "s", fileName: "Boat.mov" }));
    items.set(
      "staaash:upload-session:folder:Old.mov:40:1",
      JSON.stringify({ sessionId: "o", fileName: "Old.mov" }),
    );
    items.set("unrelated", "1");
    expect(readUnfinishedUploads().map(({ name }) => name)).toEqual([
      "Boat.mov",
      "Old.mov",
    ]);
    markSessionsAlive([key]);
    expect(readUnfinishedUploads().map(({ name }) => name)).toEqual([
      "Old.mov",
    ]);
    // The tab closed.
    markSessionsAlive([key], 0);
    expect(readUnfinishedUploads()).toHaveLength(2);
  });
});
