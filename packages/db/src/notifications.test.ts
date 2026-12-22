import { EventEmitter } from "node:events";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

type FakeClient = EventEmitter & {
  connect: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
};

const mocks = vi.hoisted(() => ({ clients: [] as FakeClient[] }));
vi.mock("pg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("pg")>()),
  Client: class {
    constructor() {
      const client = mocks.clients.shift();
      if (!client) throw new Error("No fake client left.");
      return client;
    }
  },
}));

const makeClient = (connect = () => Promise.resolve()) => {
  const client = new EventEmitter() as FakeClient;
  client.connect = vi.fn(connect);
  client.query = vi.fn().mockResolvedValue(undefined);
  // pg emits "end" when a client is closed.
  client.end = vi.fn(async () => {
    client.emit("end");
  });
  mocks.clients.push(client);
  return client;
};

const refusing = () =>
  makeClient(() => Promise.reject(new Error("connection refused")));

const subscriber = () => ({ onNotification: vi.fn(), onListening: vi.fn() });

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const load = async () => {
  vi.resetModules();
  delete (globalThis as { __staaashNotifications?: unknown })
    .__staaashNotifications;
  return (await import("./notifications")).listenForNotifications;
};

describe("database notifications", () => {
  const databaseUrl = process.env.DATABASE_URL;
  let warn: ReturnType<typeof vi.spyOn>;
  let info: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.clients = [];
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    info = vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env.DATABASE_URL = databaseUrl;
  });

  it("shares one connection that listens on every channel", async () => {
    const listen = await load();
    const client = makeClient();
    const first = subscriber();
    const second = subscriber();
    const stopFirst = listen(first);
    const stopSecond = listen(second);
    await flush();

    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
      "LISTEN staaash_job_state_changed",
      "LISTEN staaash_update_state_changed",
      "LISTEN storage_changes",
      "LISTEN staaash_file_text_changed",
      "LISTEN staaash_storage_mutation_ready",
    ]);
    expect(first.onListening).toHaveBeenCalledOnce();
    expect(second.onListening).toHaveBeenCalledOnce();
    client.emit("notification", { channel: "storage_changes", payload: "x" });
    client.emit("notification", { channel: "staaash_job_state_changed" });
    expect(first.onNotification.mock.calls).toEqual([
      ["storage_changes", "x"],
      ["staaash_job_state_changed", ""],
    ]);
    expect(second.onNotification).toHaveBeenCalledTimes(2);
    stopFirst();
    stopSecond();
  });

  it("tells a subscriber that joins a live connection once, right away", async () => {
    const listen = await load();
    makeClient();
    const first = subscriber();
    const stopFirst = listen(first);
    await flush();
    const late = subscriber();
    const stopLate = listen(late);
    expect(late.onListening).not.toHaveBeenCalled();
    await flush();
    expect(late.onListening).toHaveBeenCalledOnce();
    expect(first.onListening).toHaveBeenCalledOnce();
    stopFirst();
    stopLate();
  });

  it("reconnects by itself after PostgreSQL restarts, then says notices were missed", async () => {
    const listen = await load();
    const first = makeClient();
    const waiting = subscriber();
    const stop = listen(waiting);
    await flush();

    first.emit("error", new Error("terminating connection"));
    first.emit("end");
    expect(first.end).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    first.emit("notification", { channel: "storage_changes", payload: "" });
    expect(waiting.onNotification).not.toHaveBeenCalled();

    // Still shutting down at the first retry, back at the second.
    const refused = refusing();
    const second = makeClient();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refused.connect).toHaveBeenCalledOnce();
    expect(refused.end).toHaveBeenCalledOnce();
    expect(waiting.onListening).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.query).toHaveBeenCalledWith("LISTEN storage_changes");
    expect(waiting.onListening).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(
      "[db] Database notifications reconnected.",
    );

    second.emit("notification", { channel: "storage_changes", payload: "" });
    expect(waiting.onNotification).toHaveBeenCalledOnce();
    stop();
  });

  it("keeps retrying a first connection that fails, warning once", async () => {
    const listen = await load();
    refusing();
    refusing();
    const client = makeClient();
    const waiting = subscriber();
    const stop = listen(waiting);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.query).toHaveBeenCalledTimes(5);
    expect(waiting.onListening).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    stop();
  });

  it("closes the connection and stops retrying when the last subscriber leaves", async () => {
    const listen = await load();
    const client = makeClient();
    const stopFirst = listen(subscriber());
    const stopSecond = listen(subscriber());
    await flush();
    stopFirst();
    expect(client.end).not.toHaveBeenCalled();
    stopSecond();
    expect(client.end).toHaveBeenCalledOnce();

    const refused = refusing();
    const unused = makeClient();
    const stop = listen(subscriber());
    await flush();
    expect(refused.connect).toHaveBeenCalledOnce();
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(unused.connect).not.toHaveBeenCalled();
  });

  it("closes a connection that opens after everyone left", async () => {
    const listen = await load();
    let open = () => {};
    const client = makeClient(
      () =>
        new Promise<void>((resolve) => {
          open = resolve;
        }),
    );
    const waiting = subscriber();
    const stop = listen(waiting);
    await flush();
    stop();
    open();
    await flush();
    expect(client.end).toHaveBeenCalledOnce();
    expect(waiting.onListening).not.toHaveBeenCalled();
  });
});
