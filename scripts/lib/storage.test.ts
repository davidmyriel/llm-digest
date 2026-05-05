import { describe, expect, it, vi } from "vitest";
import {
  fork,
  presign,
  snapshot,
  type StorageSdk,
  StorageError,
} from "./storage";

// ─────────────────────────────────────────────────────────────────────
// Mock SDK helpers
// ─────────────────────────────────────────────────────────────────────

type Result<T> = { data: T; error?: never } | { error: Error; data?: never };
const ok = <T>(data: T): Result<T> => ({ data });
const err = (msg: string): Result<never> => ({ error: new Error(msg) });

function makeMockSdk() {
  return {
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
// snapshot
// ─────────────────────────────────────────────────────────────────────

describe("snapshot", () => {
  it("returns { snapshotVersion } from the SDK response", async () => {
    const sdk = makeMockSdk();
    const result = await snapshot("llm-digest", "pre-ingest-test", {
      sdk: asSdk(sdk),
    });
    expect(result).toEqual({ snapshotVersion: "1730937600" });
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
