import * as sdk from "@tigrisdata/storage";
import type { TigrisConfig } from "@tigrisdata/storage";

/**
 * Failures from @tigrisdata/storage — `createBucketSnapshot` rejected,
 * `getPresignedUrl` returned an error, `createBucket` (fork) failed.
 * Distinct from agent-shell or agent-loop errors so callers can decide
 * whether a retry might help.
 */
export class StorageError extends Error {
  override name = "StorageError" as const;
}

/**
 * Subset of `@tigrisdata/storage` this module uses. Tests inject a mock;
 * production uses the real module. Derived from `typeof sdk` so a future
 * SDK signature change surfaces at compile time.
 */
export type StorageSdk = Pick<
  typeof sdk,
  "createBucket" | "createBucketSnapshot" | "getPresignedUrl"
>;

const realSdk: StorageSdk = sdk;

// ─────────────────────────────────────────────────────────────────────
// snapshot — daily history (TIGRIS_FEATURES.md Tigris-2)
// ─────────────────────────────────────────────────────────────────────

export interface SnapshotOpts {
  config?: TigrisConfig;
  sdk?: StorageSdk;
}

/**
 * Take a named snapshot of `bucketName`. Returns the `snapshotVersion`
 * that `fork(..., { snapshotVersion })` consumes for manual recovery.
 *
 * Object-shaped return so future Tigris snapshot metadata can be added
 * without breaking callers.
 */
export async function snapshot(
  bucketName: string,
  name: string,
  opts: SnapshotOpts = {},
): Promise<{ snapshotVersion: string }> {
  const s = opts.sdk ?? realSdk;
  const result = await s.createBucketSnapshot(bucketName, {
    name,
    ...(opts.config && { config: opts.config }),
  });
  if (result.error) {
    throw new StorageError(
      `snapshot ${bucketName} (${name}) failed: ${result.error.message}`,
    );
  }
  return { snapshotVersion: result.data.snapshotVersion };
}

// ─────────────────────────────────────────────────────────────────────
// fork — CoW copy-on-write of a bucket (TIGRIS_FEATURES.md Tigris-3)
// ─────────────────────────────────────────────────────────────────────

export interface ForkOpts {
  /** Fork from a specific snapshot (the manual recovery path). */
  snapshotVersion?: string;
  config?: TigrisConfig;
  sdk?: StorageSdk;
}

/**
 * Create a CoW fork of `srcBucket` named `dstBucket`. With
 * `opts.snapshotVersion`, the fork sees the source as it was at that
 * snapshot — the documented multi-day recovery path in
 * `docs/06-snapshot-and-rollback.md`.
 */
export async function fork(
  srcBucket: string,
  dstBucket: string,
  opts: ForkOpts = {},
): Promise<void> {
  const s = opts.sdk ?? realSdk;
  const result = await s.createBucket(dstBucket, {
    sourceBucketName: srcBucket,
    ...(opts.snapshotVersion && {
      sourceBucketSnapshot: opts.snapshotVersion,
    }),
    ...(opts.config && { config: opts.config }),
  });
  if (result.error) {
    throw new StorageError(
      `fork ${srcBucket} -> ${dstBucket} failed: ${result.error.message}`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────
// presign — time-limited GET URL (TIGRIS_FEATURES.md Tigris-4)
// ─────────────────────────────────────────────────────────────────────

export interface PresignOpts {
  config?: TigrisConfig;
  sdk?: StorageSdk;
}

/** Generate a time-limited GET URL for `path`. */
export async function presign(
  path: string,
  expiresSec: number,
  opts: PresignOpts = {},
): Promise<string> {
  const s = opts.sdk ?? realSdk;
  const result = await s.getPresignedUrl(path, {
    method: "get",
    expiresIn: expiresSec,
    ...(opts.config && { config: opts.config }),
  });
  if (result.error) {
    throw new StorageError(
      `presign ${path} failed: ${result.error.message}`,
    );
  }
  return result.data.url;
}
