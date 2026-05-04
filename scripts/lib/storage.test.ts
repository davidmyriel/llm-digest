import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GC_OLDER_THAN_SEC,
  fork,
  gcStagingPrefixes,
  presign,
  snapshot,
  type StorageSdk,
  StorageError,
  withStagingPromote,
} from "./storage";

// ─────────────────────────────────────────────────────────────────────
// Mock SDK helpers
// ─────────────────────────────────────────────────────────────────────

type Result<T> = { data: T; error?: never } | { error: Error; data?: never };
const ok = <T>(data: T): Result<T> => ({ data });
const err = (msg: string): Result<never> => ({ error: new Error(msg) });

function makeMockSdk() {
  return {
    put: vi.fn(
      async (
        _path: string,
        _body: unknown,
        _opts?: { allowOverwrite?: boolean; config?: unknown },
      ) =>
        ok({
          path: "x",
          size: 0,
          modified: new Date(),
          url: "x",
          contentType: undefined,
          contentDisposition: undefined,
        }),
    ),
    list: vi.fn(
      async (_opts?: {
        prefix?: string;
        paginationToken?: string;
        config?: unknown;
      }) =>
        ok({
          items: [] as Array<{
            id: string;
            name: string;
            size: number;
            lastModified: Date;
          }>,
          commonPrefixes: [] as string[],
          paginationToken: undefined as string | undefined,
          hasMore: false,
        }),
    ),
    remove: vi.fn(async (_path: string, _opts?: unknown) => ok(undefined)),
    updateObject: vi.fn(
      async (_path: string, options?: { key?: string; config?: unknown }) =>
        ok({ path: options?.key ?? _path }),
    ),
    createBucket: vi.fn(
      async (
        _name: string,
        _opts?: {
          sourceBucketName?: string;
          sourceBucketSnapshot?: string;
          config?: unknown;
        },
      ) => ok({ bucket: "x", created: true, location: "iad" }),
    ),
    createBucketSnapshot: vi.fn(
      async (_bucket: string, _opts?: { name?: string; config?: unknown }) =>
        ok({ snapshotVersion: "1730937600" }),
    ),
    getPresignedUrl: vi.fn(
      async (
        _path: string,
        _opts: { method: "get" | "put"; expiresIn?: number; config?: unknown },
      ) =>
        ok({
          url: "https://t3.storage.dev/llm-digest/wiki/digest.md?X-Amz-...",
          expiresIn: 3600,
          method: "get" as const,
        }),
    ),
  };
}

type MockSdk = ReturnType<typeof makeMockSdk>;
const asSdk = (m: MockSdk) => m as unknown as StorageSdk;

// ─────────────────────────────────────────────────────────────────────
// withStagingPromote
// ─────────────────────────────────────────────────────────────────────

describe("withStagingPromote", () => {
  it("stages writes to staging/<runId>/<path>, then promotes via updateObject", async () => {
    const sdk = makeMockSdk();
    await withStagingPromote(
      async (writer) => {
        await writer.stage("wiki/foo.md", "hello");
        await writer.stage("sources/bar.md", "world");
      },
      { sdk: asSdk(sdk), runId: "test-run" },
    );

    expect(sdk.put).toHaveBeenCalledTimes(2);
    expect(sdk.put.mock.calls[0]?.[0]).toBe("staging/test-run/wiki/foo.md");
    expect(sdk.put.mock.calls[1]?.[0]).toBe("staging/test-run/sources/bar.md");

    expect(sdk.updateObject).toHaveBeenCalledTimes(2);
    expect(sdk.updateObject.mock.calls[0]?.[0]).toBe(
      "staging/test-run/wiki/foo.md",
    );
    expect(sdk.updateObject.mock.calls[0]?.[1]?.key).toBe("wiki/foo.md");
    expect(sdk.updateObject.mock.calls[1]?.[0]).toBe(
      "staging/test-run/sources/bar.md",
    );
    expect(sdk.updateObject.mock.calls[1]?.[1]?.key).toBe("sources/bar.md");
  });

  it("never promotes when fn throws — staging prefix orphaned (load-bearing rollback)", async () => {
    const sdk = makeMockSdk();
    await expect(
      withStagingPromote(
        async (writer) => {
          await writer.stage("wiki/foo.md", "hello");
          throw new Error("lint critical");
        },
        { sdk: asSdk(sdk), runId: "test-run" },
      ),
    ).rejects.toThrow("lint critical");

    expect(sdk.put).toHaveBeenCalledOnce();
    expect(sdk.updateObject).not.toHaveBeenCalled();
  });

  it("returns the inner function's value on success", async () => {
    const sdk = makeMockSdk();
    const result = await withStagingPromote(async () => 42, {
      sdk: asSdk(sdk),
    });
    expect(result).toBe(42);
  });

  it("auto-generates a sortable, filesystem-safe runId when not provided", async () => {
    const sdk = makeMockSdk();
    let captured = "";
    await withStagingPromote(
      async (writer) => {
        captured = writer.runId;
      },
      { sdk: asSdk(sdk) },
    );
    expect(captured).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f]{8}$/,
    );
  });

  it("passes allowOverwrite=true on every stage put", async () => {
    const sdk = makeMockSdk();
    await withStagingPromote(
      async (writer) => writer.stage("foo", "x"),
      { sdk: asSdk(sdk), runId: "test" },
    );
    expect(sdk.put.mock.calls[0]?.[2]?.allowOverwrite).toBe(true);
  });

  it("throws StorageError when stage put fails", async () => {
    const sdk = makeMockSdk();
    sdk.put.mockResolvedValueOnce(err("disk full"));
    await expect(
      withStagingPromote(
        async (writer) => writer.stage("foo", "x"),
        { sdk: asSdk(sdk), runId: "test" },
      ),
    ).rejects.toBeInstanceOf(StorageError);
  });

  it("throws StorageError when promote rename fails (partial state acknowledged)", async () => {
    const sdk = makeMockSdk();
    sdk.updateObject.mockResolvedValueOnce(err("not found"));
    await expect(
      withStagingPromote(
        async (writer) => writer.stage("foo", "x"),
        { sdk: asSdk(sdk), runId: "test" },
      ),
    ).rejects.toBeInstanceOf(StorageError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// snapshot
// ─────────────────────────────────────────────────────────────────────

describe("snapshot", () => {
  it("returns the snapshotVersion from the SDK response", async () => {
    const sdk = makeMockSdk();
    const ver = await snapshot("llm-digest", "pre-promote-test", {
      sdk: asSdk(sdk),
    });
    expect(ver).toBe("1730937600");
  });

  it("calls createBucketSnapshot with the bucket name and { name }", async () => {
    const sdk = makeMockSdk();
    await snapshot("my-bucket", "checkpoint-1", { sdk: asSdk(sdk) });
    expect(sdk.createBucketSnapshot).toHaveBeenCalledWith("my-bucket", {
      name: "checkpoint-1",
    });
  });

  it("throws StorageError on SDK error", async () => {
    const sdk = makeMockSdk();
    sdk.createBucketSnapshot.mockResolvedValueOnce(err("forbidden"));
    await expect(
      snapshot("b", "n", { sdk: asSdk(sdk) }),
    ).rejects.toBeInstanceOf(StorageError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// fork
// ─────────────────────────────────────────────────────────────────────

describe("fork", () => {
  it("calls createBucket with sourceBucketName and no sourceBucketSnapshot", async () => {
    const sdk = makeMockSdk();
    await fork("src", "dst", { sdk: asSdk(sdk) });
    expect(sdk.createBucket).toHaveBeenCalledWith("dst", {
      sourceBucketName: "src",
    });
  });

  it("includes sourceBucketSnapshot when snapshotVersion provided", async () => {
    const sdk = makeMockSdk();
    await fork("src", "dst", {
      sdk: asSdk(sdk),
      snapshotVersion: "1730937600",
    });
    expect(sdk.createBucket).toHaveBeenCalledWith("dst", {
      sourceBucketName: "src",
      sourceBucketSnapshot: "1730937600",
    });
  });

  it("throws StorageError on SDK error", async () => {
    const sdk = makeMockSdk();
    sdk.createBucket.mockResolvedValueOnce(err("name taken"));
    await expect(fork("s", "d", { sdk: asSdk(sdk) })).rejects.toBeInstanceOf(
      StorageError,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────
// presign
// ─────────────────────────────────────────────────────────────────────

describe("presign", () => {
  it("returns the URL from the SDK response", async () => {
    const sdk = makeMockSdk();
    const url = await presign("/wiki/digest.md", 86400, { sdk: asSdk(sdk) });
    expect(url).toBe(
      "https://t3.storage.dev/llm-digest/wiki/digest.md?X-Amz-...",
    );
  });

  it("calls getPresignedUrl with method='get' and the right expiresIn", async () => {
    const sdk = makeMockSdk();
    await presign("/wiki/foo.md", 2592000, { sdk: asSdk(sdk) });
    expect(sdk.getPresignedUrl).toHaveBeenCalledWith("/wiki/foo.md", {
      method: "get",
      expiresIn: 2592000,
    });
  });

  it("throws StorageError on SDK error", async () => {
    const sdk = makeMockSdk();
    sdk.getPresignedUrl.mockResolvedValueOnce(err("not found"));
    await expect(
      presign("/missing", 60, { sdk: asSdk(sdk) }),
    ).rejects.toBeInstanceOf(StorageError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// gcStagingPrefixes
// ─────────────────────────────────────────────────────────────────────

describe("gcStagingPrefixes", () => {
  it("default threshold is 24h", () => {
    expect(DEFAULT_GC_OLDER_THAN_SEC).toBe(86_400);
  });

  it("deletes items older than the cutoff", async () => {
    const sdk = makeMockSdk();
    const now = Date.now();
    sdk.list.mockResolvedValueOnce(
      ok({
        items: [
          {
            id: "a",
            name: "staging/old/foo",
            size: 0,
            lastModified: new Date(now - 25 * 3600 * 1000),
          },
          {
            id: "b",
            name: "staging/new/bar",
            size: 0,
            lastModified: new Date(now - 1 * 3600 * 1000),
          },
          {
            id: "c",
            name: "staging/older/baz",
            size: 0,
            lastModified: new Date(now - 48 * 3600 * 1000),
          },
        ],
        commonPrefixes: [],
        paginationToken: undefined,
        hasMore: false,
      }),
    );

    const result = await gcStagingPrefixes({ sdk: asSdk(sdk) });
    expect(result.deleted).toEqual(["staging/old/foo", "staging/older/baz"]);
    expect(sdk.remove).toHaveBeenCalledTimes(2);
  });

  it("respects custom olderThanSec", async () => {
    const sdk = makeMockSdk();
    const now = Date.now();
    sdk.list.mockResolvedValueOnce(
      ok({
        items: [
          {
            id: "a",
            name: "staging/2h-old",
            size: 0,
            lastModified: new Date(now - 2 * 3600 * 1000),
          },
          {
            id: "b",
            name: "staging/30min-old",
            size: 0,
            lastModified: new Date(now - 30 * 60 * 1000),
          },
        ],
        commonPrefixes: [],
        paginationToken: undefined,
        hasMore: false,
      }),
    );

    // 1h threshold
    const result = await gcStagingPrefixes({
      sdk: asSdk(sdk),
      olderThanSec: 3600,
    });
    expect(result.deleted).toEqual(["staging/2h-old"]);
  });

  it("paginates through results via paginationToken", async () => {
    const sdk = makeMockSdk();
    const now = Date.now();
    sdk.list
      .mockResolvedValueOnce(
        ok({
          items: [
            {
              id: "a",
              name: "staging/p1-old",
              size: 0,
              lastModified: new Date(now - 25 * 3600 * 1000),
            },
          ],
          commonPrefixes: [],
          paginationToken: "page2",
          hasMore: true,
        }),
      )
      .mockResolvedValueOnce(
        ok({
          items: [
            {
              id: "b",
              name: "staging/p2-old",
              size: 0,
              lastModified: new Date(now - 30 * 3600 * 1000),
            },
          ],
          commonPrefixes: [],
          paginationToken: undefined,
          hasMore: false,
        }),
      );

    const result = await gcStagingPrefixes({ sdk: asSdk(sdk) });
    expect(sdk.list).toHaveBeenCalledTimes(2);
    expect(sdk.list.mock.calls[1]?.[0]?.paginationToken).toBe("page2");
    expect(result.deleted).toEqual(["staging/p1-old", "staging/p2-old"]);
  });

  it("filters by prefix='staging/'", async () => {
    const sdk = makeMockSdk();
    await gcStagingPrefixes({ sdk: asSdk(sdk) });
    expect(sdk.list).toHaveBeenCalledWith({ prefix: "staging/" });
  });

  it("returns { deleted: [] } when nothing matches", async () => {
    const sdk = makeMockSdk();
    const now = Date.now();
    sdk.list.mockResolvedValueOnce(
      ok({
        items: [
          {
            id: "a",
            name: "staging/recent",
            size: 0,
            lastModified: new Date(now - 1 * 3600 * 1000),
          },
        ],
        commonPrefixes: [],
        paginationToken: undefined,
        hasMore: false,
      }),
    );

    const result = await gcStagingPrefixes({ sdk: asSdk(sdk) });
    expect(result.deleted).toEqual([]);
    expect(sdk.remove).not.toHaveBeenCalled();
  });

  it("throws StorageError on list error", async () => {
    const sdk = makeMockSdk();
    sdk.list.mockResolvedValueOnce(err("forbidden"));
    await expect(
      gcStagingPrefixes({ sdk: asSdk(sdk) }),
    ).rejects.toBeInstanceOf(StorageError);
  });

  it("throws StorageError on remove error", async () => {
    const sdk = makeMockSdk();
    const now = Date.now();
    sdk.list.mockResolvedValueOnce(
      ok({
        items: [
          {
            id: "a",
            name: "staging/old",
            size: 0,
            lastModified: new Date(now - 25 * 3600 * 1000),
          },
        ],
        commonPrefixes: [],
        paginationToken: undefined,
        hasMore: false,
      }),
    );
    sdk.remove.mockResolvedValueOnce(err("locked"));
    await expect(
      gcStagingPrefixes({ sdk: asSdk(sdk) }),
    ).rejects.toBeInstanceOf(StorageError);
  });
});
