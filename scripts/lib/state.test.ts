import { describe, expect, it, vi } from "vitest";
import { StorageError } from "./storage";
import {
  dedupe,
  INITIAL_STATE,
  MAX_INGESTED_URLS,
  read,
  type State,
  StateSchema,
  type StateSdk,
  write,
} from "./state";

// ─────────────────────────────────────────────────────────────────────
// Mock SDK helpers
// ─────────────────────────────────────────────────────────────────────

type Result<T> = { data: T; error?: never } | { error: Error; data?: never };
const ok = <T>(data: T): Result<T> => ({ data });
const err = (msg: string): Result<never> => ({ error: new Error(msg) });

type HeadShape = {
  path: string;
  size: number;
  modified: Date;
  contentType: string;
  contentDisposition: string;
  url: string;
};

function makeMockSdk() {
  return {
    head: vi.fn(
      async (_path: string, _opts?: { config?: unknown }) =>
        ok(undefined as HeadShape | undefined),
    ),
    get: vi.fn(
      async (
        _path: string,
        _format: "string",
        _opts?: { config?: unknown },
      ) => ok("" as string),
    ),
    put: vi.fn(
      async (
        _path: string,
        _body: unknown,
        _opts?: {
          contentType?: string;
          allowOverwrite?: boolean;
          config?: unknown;
        },
      ) =>
        ok({
          path: _path,
          size: 0,
          modified: new Date(),
          url: "x",
          contentType: undefined,
          contentDisposition: undefined,
        }),
    ),
  };
}

type MockSdk = ReturnType<typeof makeMockSdk>;
const asSdk = (m: MockSdk) => m as unknown as StateSdk;

const headPresent: HeadShape = {
  path: "state.json",
  size: 100,
  modified: new Date(),
  contentType: "application/json",
  contentDisposition: "",
  url: "x",
};

/** In-memory fake of get/head/put that round-trips a single state.json. */
function makeFsSdk(): MockSdk {
  const fs = new Map<string, string>();
  const m = makeMockSdk();
  m.head.mockImplementation(async (path: string) => {
    const stored = fs.get(path);
    if (stored === undefined) return ok(undefined);
    return ok({ ...headPresent, path, size: stored.length });
  });
  m.get.mockImplementation(async (path: string) => {
    const stored = fs.get(path);
    if (stored === undefined) return err("not found");
    return ok(stored);
  });
  m.put.mockImplementation(async (path: string, body: unknown) => {
    fs.set(path, typeof body === "string" ? body : "");
    return ok({
      path,
      size: 0,
      modified: new Date(),
      url: "x",
      contentType: undefined,
      contentDisposition: undefined,
    });
  });
  return m;
}

const FIXTURE: State = {
  ingestedUrls: ["https://a.com/1", "https://b.com/2"],
  lastRunAt: "2026-05-04T07:00:00.000Z",
  lastRunStatus: "ok",
  snapshots: [
    { name: "pre-ingest-2026-05-04", createdAt: "2026-05-04T07:00:00.000Z" },
  ],
};

// ─────────────────────────────────────────────────────────────────────
// read
// ─────────────────────────────────────────────────────────────────────

describe("read", () => {
  it("returns INITIAL_STATE when state.json is absent (head data undefined)", async () => {
    const sdk = makeMockSdk();
    expect(await read({ sdk: asSdk(sdk) })).toEqual(INITIAL_STATE);
    expect(sdk.get).not.toHaveBeenCalled();
  });

  it("parses a valid state file via head() then get()", async () => {
    const sdk = makeMockSdk();
    sdk.head.mockResolvedValueOnce(ok(headPresent));
    sdk.get.mockResolvedValueOnce(ok(JSON.stringify(FIXTURE)));
    expect(await read({ sdk: asSdk(sdk) })).toEqual(FIXTURE);
  });

  it("throws StorageError on invalid JSON", async () => {
    const sdk = makeMockSdk();
    sdk.head.mockResolvedValueOnce(ok(headPresent));
    sdk.get.mockResolvedValueOnce(ok("not json {"));
    await expect(read({ sdk: asSdk(sdk) })).rejects.toBeInstanceOf(
      StorageError,
    );
  });

  it("throws StorageError on schema violation (silent fallback would mask corruption)", async () => {
    const sdk = makeMockSdk();
    sdk.head.mockResolvedValueOnce(ok(headPresent));
    sdk.get.mockResolvedValueOnce(
      ok(JSON.stringify({ ingestedUrls: "not-an-array" })),
    );
    await expect(read({ sdk: asSdk(sdk) })).rejects.toBeInstanceOf(
      StorageError,
    );
  });

  it("throws StorageError on get failure (e.g. permission denied)", async () => {
    const sdk = makeMockSdk();
    sdk.head.mockResolvedValueOnce(ok(headPresent));
    sdk.get.mockResolvedValueOnce(err("permission denied"));
    await expect(read({ sdk: asSdk(sdk) })).rejects.toBeInstanceOf(
      StorageError,
    );
  });

  it("throws StorageError on head failure (network error etc)", async () => {
    const sdk = makeMockSdk();
    sdk.head.mockResolvedValueOnce(err("network"));
    await expect(read({ sdk: asSdk(sdk) })).rejects.toBeInstanceOf(
      StorageError,
    );
  });

  it("respects an explicit path override", async () => {
    const sdk = makeMockSdk();
    await read({ sdk: asSdk(sdk), path: "alt/state.json" });
    expect(sdk.head).toHaveBeenCalledWith("alt/state.json", {});
  });
});

// ─────────────────────────────────────────────────────────────────────
// write
// ─────────────────────────────────────────────────────────────────────

describe("write", () => {
  it("puts JSON-stringified state with contentType=application/json", async () => {
    const sdk = makeMockSdk();
    await write(FIXTURE, { sdk: asSdk(sdk) });
    expect(sdk.put).toHaveBeenCalledOnce();
    const [path, body, opts] = sdk.put.mock.calls[0]!;
    expect(path).toBe("state.json");
    expect(JSON.parse(body as string)).toEqual(FIXTURE);
    expect(opts?.contentType).toBe("application/json");
    expect(opts?.allowOverwrite).toBe(true);
  });

  it("rejects invalid state at the schema gate (no put attempted)", async () => {
    const sdk = makeMockSdk();
    await expect(
      // @ts-expect-error — deliberately invalid for the test
      write({ ingestedUrls: "not-array" }, { sdk: asSdk(sdk) }),
    ).rejects.toThrow();
    expect(sdk.put).not.toHaveBeenCalled();
  });

  it("throws StorageError on put failure", async () => {
    const sdk = makeMockSdk();
    sdk.put.mockResolvedValueOnce(err("disk full"));
    await expect(write(FIXTURE, { sdk: asSdk(sdk) })).rejects.toBeInstanceOf(
      StorageError,
    );
  });

  it("respects an explicit path override", async () => {
    const sdk = makeMockSdk();
    await write(FIXTURE, { sdk: asSdk(sdk), path: "alt/state.json" });
    expect(sdk.put.mock.calls[0]?.[0]).toBe("alt/state.json");
  });
});

// ─────────────────────────────────────────────────────────────────────
// round-trip
// ─────────────────────────────────────────────────────────────────────

describe("round-trip", () => {
  it("write then read returns equivalent state", async () => {
    const sdk = makeFsSdk();
    await write(FIXTURE, { sdk: asSdk(sdk) });
    expect(await read({ sdk: asSdk(sdk) })).toEqual(FIXTURE);
  });
});

// ─────────────────────────────────────────────────────────────────────
// dedupe
// ─────────────────────────────────────────────────────────────────────

describe("dedupe", () => {
  it("filters out URLs already in state.ingestedUrls", () => {
    expect(
      dedupe(FIXTURE, ["https://a.com/1", "https://c.com/3"]),
    ).toEqual(["https://c.com/3"]);
  });

  it("preserves order of new URLs", () => {
    expect(dedupe(INITIAL_STATE, ["c", "a", "b"])).toEqual(["c", "a", "b"]);
  });

  it("dedupes within the candidates themselves", () => {
    expect(dedupe(INITIAL_STATE, ["a", "a", "b", "a"])).toEqual(["a", "b"]);
  });

  it("returns empty when every candidate is already known", () => {
    expect(dedupe(FIXTURE, FIXTURE.ingestedUrls)).toEqual([]);
  });

  it("returns empty for empty candidates", () => {
    expect(dedupe(FIXTURE, [])).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────
// constants
// ─────────────────────────────────────────────────────────────────────

describe("INITIAL_STATE", () => {
  it("validates against StateSchema", () => {
    expect(StateSchema.safeParse(INITIAL_STATE).success).toBe(true);
  });
});

describe("MAX_INGESTED_URLS", () => {
  it("caps at 10_000 (matches Step 9's truncation)", () => {
    expect(MAX_INGESTED_URLS).toBe(10_000);
  });
});
