import { randomUUID } from "node:crypto";
import * as sdk from "@tigrisdata/storage";
import type { TigrisConfig } from "@tigrisdata/storage";

/**
 * Failures from the wiki agent's reasoning or output — slash command
 * non-zero exits, missing required output, etc. Thrown by Step 6's
 * agent.ts; exported here so callers can `instanceof` against one
 * import surface.
 */
export class AgentError extends Error {
  override name = "AgentError" as const;
}

/**
 * Failures from the Tigris SDK — `put` rejected, `list` permission
 * denied, `updateObject` rename failed, etc. Usually not retryable
 * within the same run.
 */
export class StorageError extends Error {
  override name = "StorageError" as const;
}

/**
 * Subset of `@tigrisdata/storage` we use. Tests inject a mock; production
 * passes the real module. Derived from `typeof sdk` so a future SDK
 * signature change surfaces as a compile error rather than a runtime one.
 */
export type StorageSdk = Pick<
  typeof sdk,
  | "put"
  | "list"
  | "remove"
  | "updateObject"
  | "createBucket"
  | "createBucketSnapshot"
  | "getPresignedUrl"
>;

const realSdk: StorageSdk = sdk;

// ─────────────────────────────────────────────────────────────────────
// withStagingPromote — same-run rollback mechanism
// ─────────────────────────────────────────────────────────────────────

export interface StageWriter {
  /** Unique per run; stable across all stage() calls within one withStagingPromote. */
  readonly runId: string;
  /**
   * Put `body` to `staging/<runId>/<path>`. The path is the live key
   * the staged object will be promoted to on success.
   */
  stage(
    path: string,
    body: string | ReadableStream | Blob | Buffer,
  ): Promise<void>;
}

export interface WithStagingPromoteOpts {
  /** Override the auto-generated runId (for tests, deterministic logs). */
  runId?: string;
  /** Override the SDK config (env-derived in production). */
  config?: TigrisConfig;
  /** Inject a mock SDK module (tests only). */
  sdk?: StorageSdk;
}

/**
 * Run `fn` inside a staging context. Each call to `writer.stage(path, body)`
 * puts to `staging/<runId>/<path>`. When `fn` resolves successfully, every
 * staged object is server-side renamed into its live `<path>` via
 * `updateObject(stagedKey, { key: livePath })`. When `fn` throws, the
 * staging prefix is left as garbage — the next run's `gcStagingPrefixes`
 * cleans it up.
 *
 * The throw-skips-promote behavior IS the same-run rollback mechanism.
 */
export async function withStagingPromote<T>(
  fn: (writer: StageWriter) => Promise<T>,
  opts: WithStagingPromoteOpts = {},
): Promise<T> {
  const s = opts.sdk ?? realSdk;
  const runId = opts.runId ?? generateRunId();
  const stagedPaths: string[] = [];

  const writer: StageWriter = {
    runId,
    async stage(path, body) {
      const stagedKey = `staging/${runId}/${path}`;
      const result = await s.put(stagedKey, body, {
        allowOverwrite: true,
        ...(opts.config && { config: opts.config }),
      });
      if (result.error) {
        throw new StorageError(
          `stage ${path} failed: ${result.error.message}`,
        );
      }
      stagedPaths.push(path);
    },
  };

  // fn throws → no promote, staging prefix orphaned for next run's GC.
  const value = await fn(writer);

  // Promote: server-side rename each staged object to its live key.
  for (const path of stagedPaths) {
    const stagedKey = `staging/${runId}/${path}`;
    const result = await s.updateObject(stagedKey, {
      key: path,
      ...(opts.config && { config: opts.config }),
    });
    if (result.error) {
      throw new StorageError(
        `promote ${path} failed: ${result.error.message}`,
      );
    }
  }

  return value;
}

function generateRunId(): string {
  // YYYY-MM-DDTHH-MM-SS-<uuid8> — sortable, filesystem-safe, unique.
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const uuid = randomUUID().replace(/-/g, "").slice(0, 8);
  return `${ts}-${uuid}`;
}

// ─────────────────────────────────────────────────────────────────────
// snapshot — daily history (TIGRIS_FEATURES.md Feature 2)
// ─────────────────────────────────────────────────────────────────────

export interface SnapshotOpts {
  config?: TigrisConfig;
  sdk?: StorageSdk;
}

/**
 * Take a named snapshot of `bucketName`. Returns the `snapshotVersion`
 * that `fork(..., { snapshotVersion })` consumes for manual recovery.
 */
export async function snapshot(
  bucketName: string,
  name: string,
  opts: SnapshotOpts = {},
): Promise<string> {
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
  return result.data.snapshotVersion;
}

// ─────────────────────────────────────────────────────────────────────
// fork — CoW copy-on-write of a bucket (Feature 3)
// ─────────────────────────────────────────────────────────────────────

export interface ForkOpts {
  /** Fork from a specific snapshot (manual recovery path). */
  snapshotVersion?: string;
  config?: TigrisConfig;
  sdk?: StorageSdk;
}

/**
 * Create a CoW fork of `srcBucket` named `dstBucket`. With
 * `opts.snapshotVersion` set, the fork sees the source as it was at
 * that snapshot — the documented multi-day recovery path.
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
// presign — time-limited GET URL (Feature 4)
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

// ─────────────────────────────────────────────────────────────────────
// gcStagingPrefixes — clean orphans from prior failed runs
// ─────────────────────────────────────────────────────────────────────

/** Default 24h. Workflow timeout is 30min; threshold can't accidentally GC a still-running run. */
export const DEFAULT_GC_OLDER_THAN_SEC = 86_400;

export interface GcOpts {
  /** Items with `lastModified` older than `now - olderThanSec` are deleted. Default 86400 (24h). */
  olderThanSec?: number;
  config?: TigrisConfig;
  sdk?: StorageSdk;
}

/**
 * Walk `staging/`, delete every object whose S3 `lastModified` is older
 * than the cutoff. Stays ignorant of the `runId` format on purpose —
 * `lastModified` is the property we actually care about.
 *
 * Called as the daily-ingest workflow's first action so any orphaned
 * prefix from a prior failed run is gone before the new run starts.
 */
export async function gcStagingPrefixes(
  opts: GcOpts = {},
): Promise<{ deleted: string[] }> {
  const s = opts.sdk ?? realSdk;
  const olderThanSec = opts.olderThanSec ?? DEFAULT_GC_OLDER_THAN_SEC;
  const cutoff = new Date(Date.now() - olderThanSec * 1000);
  const deleted: string[] = [];

  let paginationToken: string | undefined;
  do {
    const result = await s.list({
      prefix: "staging/",
      ...(paginationToken && { paginationToken }),
      ...(opts.config && { config: opts.config }),
    });
    if (result.error) {
      throw new StorageError(
        `gcStagingPrefixes list failed: ${result.error.message}`,
      );
    }

    for (const item of result.data.items) {
      if (item.lastModified < cutoff) {
        const removeResult = await s.remove(item.name, {
          ...(opts.config && { config: opts.config }),
        });
        if (removeResult.error) {
          throw new StorageError(
            `gcStagingPrefixes remove ${item.name} failed: ${removeResult.error.message}`,
          );
        }
        deleted.push(item.name);
      }
    }

    paginationToken = result.data.hasMore
      ? result.data.paginationToken
      : undefined;
  } while (paginationToken);

  return { deleted };
}
